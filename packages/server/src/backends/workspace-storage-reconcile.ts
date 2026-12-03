/**
 * P3d：工作区配额与对象存储对账。
 *
 * 只读扫描 `workspace_files` / `workspace_file_versions` 与 StoragePool 里的实际对象，
 * 输出：
 * - 配额账本 `storage_quotas.used_bytes` 与元数据/对象实际大小的偏差；
 * - 元数据有、对象缺失或大小不一致；
 * - 已软删但回收站对象仍在（未 GC）；
 * - 对象存在但没有元数据引用（孤儿对象）；
 * - 同大小同 ETag 的疑似重复对象。
 *
 * 对账只报告，不自动删除对象；修复只允许把 `storage_quotas.used_bytes` 拉回元数据值。
 * 本地 provider 的 ETag 由 size+mtime 生成，因此重复对象检测对本地部署只是启发式；
 * S3/MinIO 的 ETag 更接近内容指纹。
 */
import type { Db } from '@eab/storage'
import { isAbsolute, relative, resolve } from 'node:path'
import { toSlug } from '@eab/workspace'
import { workspaceObjectKey } from './workspace-storage-cache.js'
import type { StorageObjectInfo, StoragePool } from './storage-pool.js'

export type WorkspaceObjectKind = 'active' | 'recycled' | 'version'

export interface WorkspaceObjectReference {
  readonly key: string
  readonly kind: WorkspaceObjectKind
  readonly fileId: string
  readonly scopeType: string
  readonly scopeId: string
  readonly size: number
}

export interface WorkspaceReconcileOptions {
  readonly db: Db
  /** 只扫这家公司；生产单公司部署固定传 deps.companyId。 */
  readonly companyId: string
  readonly pool: StoragePool
  /** 本地工作副本根；用于把 version/recycled 的绝对路径还原成对象键。 */
  readonly root: string
  /** 公司 bucket 硬上限；不传时用 storage_quotas 里的 company 行。 */
  readonly companyLimitBytes?: number
  /** 样本最多返回多少条，默认 20，避免控制台被大数组拖慢。 */
  readonly sampleLimit?: number
}

export interface WorkspaceReconcileSample {
  readonly key: string
  readonly kind?: WorkspaceObjectKind | 'orphan'
  readonly fileId?: string
  readonly scopeType?: string
  readonly scopeId?: string
  readonly dbSize?: number
  readonly objectSize?: number
  readonly reason?: string
}

export interface WorkspaceQuotaLine {
  readonly scopeType: string
  readonly scopeId: string
  readonly limitBytes: number
  readonly ledgerUsedBytes: number
  readonly dbUsedBytes: number
  readonly objectUsedBytes: number
  readonly ledgerDriftBytes: number
  readonly ledgerMissing: boolean
}

export interface WorkspaceDuplicateGroup {
  readonly size: number
  readonly etag: string
  readonly count: number
  readonly wastedBytes: number
  readonly keys: string[]
}

export interface WorkspaceReconcileReport {
  readonly checkedAt: number
  readonly durationMs: number
  readonly companyId: string
  readonly objectCount: number
  readonly objectBytes: number
  readonly activeFiles: number
  readonly deletedFiles: number
  readonly versionObjects: number
  readonly dbActiveBytes: number
  readonly activeObjectBytes: number
  readonly retainedBytes: number
  readonly missingObjects: number
  readonly sizeMismatches: number
  readonly softDeletedObjects: number
  readonly softDeletedBytes: number
  readonly orphanObjects: number
  readonly orphanBytes: number
  readonly duplicateGroups: number
  readonly duplicateWastedBytes: number
  readonly company: {
    readonly limitBytes: number
    readonly objectBytes: number
    readonly overLimit: boolean
  }
  readonly quotas: WorkspaceQuotaLine[]
  readonly samples: {
    readonly missing: WorkspaceReconcileSample[]
    readonly sizeMismatch: WorkspaceReconcileSample[]
    readonly softDeleted: WorkspaceReconcileSample[]
    readonly orphan: WorkspaceReconcileSample[]
    readonly duplicates: WorkspaceDuplicateGroup[]
  }
}

export interface WorkspaceQuotaRepairResult {
  readonly updated: Array<{
    scopeType: string
    scopeId: string
    before: number
    after: number
  }>
  readonly skipped: number
}

interface FileRow {
  id: string
  company_id: string
  scope_type: string
  scope_id: string
  owner_user_id: string
  rel_path: string
  name: string
  size: number
  deleted_at: number | null
  recycled_path: string | null
}

function scopeDirName(scopeType: string, scopeId: string): string {
  return `${toSlug(scopeType, 's')}-${toSlug(scopeId, 'x')}`
}

/**
 * 对象键前缀：
 * - S3/MinIO 的对象命名空间是 `workspace/<company>/...`；
 * - LocalStoragePool 直接以工作区根为桶，键就是 `<company>/...`。
 * 两种 provider 都要能对账，不能把本地部署误报成“全部对象缺失”。
 */
function objectNamespaceOf(pool: StoragePool): string {
  return pool.id === 'local' ? '' : 'workspace/'
}

function companyKeyPrefix(companyId: string, namespace: string): string {
  return `${namespace}${toSlug(companyId, 'c')}/`
}

function activeKey(row: FileRow, namespace: string): string {
  const key = workspaceObjectKey(
    `${toSlug(row.company_id, 'c')}/${scopeDirName(row.scope_type, row.scope_id)}/${row.rel_path.replace(/\\/g, '/')}`,
  )
  return namespace ? key : key.slice('workspace/'.length)
}

/** 把版本/回收站的绝对路径还原成对象键；不在工作区根内时返回 null。 */
function keyOfAbsolutePath(
  root: string,
  path: string | null | undefined,
  namespace: string,
): string | null {
  if (!path) return null
  const rel = relative(resolve(root), resolve(path))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  const key = workspaceObjectKey(rel.replace(/\\/g, '/'))
  return namespace ? key : key.slice('workspace/'.length)
}

function pushSample<T>(list: T[], item: T, limit: number): void {
  if (list.length < limit) list.push(item)
}

async function listAllObjects(pool: StoragePool, prefix: string): Promise<StorageObjectInfo[]> {
  const result: StorageObjectInfo[] = []
  let cursor: string | undefined
  for (let page = 0; page < 10_000; page += 1) {
    const listed = await pool.list(prefix, cursor ? { cursor } : undefined)
    result.push(...listed.entries)
    if (!listed.nextCursor || listed.entries.length === 0) break
    cursor = listed.nextCursor
  }
  return result
}

function isIgnorableObject(key: string): boolean {
  const name = key.slice(key.lastIndexOf('/') + 1)
  // 空文件夹占位与上传临时文件不参与孤儿统计。
  return name === '.gitkeep' || name.startsWith('.eab-')
}

function readReferences(
  db: Db,
  companyId: string,
  root: string,
  namespace: string,
): {
  refs: WorkspaceObjectReference[]
  files: number
  deleted: number
  versions: number
} {
  const rows = db
    .prepare(
      `SELECT id, company_id, scope_type, scope_id, owner_user_id, rel_path, name, size, deleted_at, recycled_path
         FROM workspace_files
        WHERE company_id = ?`,
    )
    .all(companyId) as unknown as FileRow[]
  const versions = db
    .prepare(
      `SELECT id, file_id, size, storage_path
         FROM workspace_file_versions
        WHERE company_id = ?`,
    )
    .all(companyId) as unknown as Array<{
    id: string
    file_id: string
    size: number
    storage_path: string
  }>
  const fileById = new Map(rows.map((row) => [row.id, row]))
  const refs: WorkspaceObjectReference[] = []
  let deleted = 0
  for (const row of rows) {
    if (!row.deleted_at) {
      refs.push({
        key: activeKey(row, namespace),
        kind: 'active',
        fileId: row.id,
        scopeType: row.scope_type,
        scopeId: row.scope_id,
        size: Number(row.size) || 0,
      })
      continue
    }
    deleted += 1
    const fallback = keyOfAbsolutePath(
      root,
      resolve(root, toSlug(row.company_id, 'c'), scopeDirName(row.scope_type, row.scope_id), '_recycle', `${row.id}-${row.name}`),
      namespace,
    )
    const key = keyOfAbsolutePath(root, row.recycled_path, namespace) ?? fallback
    if (key) {
      refs.push({
        key,
        kind: 'recycled',
        fileId: row.id,
        scopeType: row.scope_type,
        scopeId: row.scope_id,
        size: Number(row.size) || 0,
      })
    }
  }
  for (const version of versions) {
    const file = fileById.get(version.file_id)
    const key = keyOfAbsolutePath(root, version.storage_path, namespace)
    if (!key || !file) continue
    refs.push({
      key,
      kind: 'version',
      fileId: version.file_id,
      scopeType: file.scope_type,
      scopeId: file.scope_id,
      size: Number(version.size) || 0,
    })
  }
  return { refs, files: rows.length, deleted, versions: versions.length }
}

function quotaRows(db: Db, companyId: string): Array<{
  scope_type: string
  scope_id: string
  limit_bytes: number
  used_bytes: number
}> {
  return db
    .prepare(
      `SELECT scope_type, scope_id, limit_bytes, used_bytes
         FROM storage_quotas
        WHERE company_id = ?`,
    )
    .all(companyId) as unknown as Array<{
    scope_type: string
    scope_id: string
    limit_bytes: number
    used_bytes: number
  }>
}

export async function reconcileWorkspaceStorage(
  options: WorkspaceReconcileOptions,
): Promise<WorkspaceReconcileReport> {
  const started = Date.now()
  const sampleLimit = Math.max(1, Math.min(200, Number(options.sampleLimit) || 20))
  const companyId = options.companyId
  const root = resolve(options.root)
  const namespace = objectNamespaceOf(options.pool)
  const { refs, files, deleted, versions } = readReferences(
    options.db,
    companyId,
    root,
    namespace,
  )
  const objects = await listAllObjects(
    options.pool,
    companyKeyPrefix(companyId, namespace),
  )
  const byKey = new Map(objects.map((item) => [item.key, item]))
  const refByKey = new Map<string, WorkspaceObjectReference>()
  for (const ref of refs) {
    if (!refByKey.has(ref.key)) refByKey.set(ref.key, ref)
  }

  let activeObjectBytes = 0
  let retainedBytes = 0
  let dbActiveBytes = 0
  let missingObjects = 0
  let sizeMismatches = 0
  let softDeletedObjects = 0
  let softDeletedBytes = 0
  const missing: WorkspaceReconcileSample[] = []
  const sizeMismatch: WorkspaceReconcileSample[] = []
  const softDeleted: WorkspaceReconcileSample[] = []
  const scopeDb = new Map<string, number>()
  const scopeObjects = new Map<string, number>()

  for (const ref of refs) {
    if (ref.kind === 'active') {
      dbActiveBytes += ref.size
      const scopeKey = `${ref.scopeType}:${ref.scopeId}`
      scopeDb.set(scopeKey, (scopeDb.get(scopeKey) ?? 0) + ref.size)
    }
    const object = byKey.get(ref.key)
    if (ref.kind === 'active') {
      if (!object) {
        missingObjects += 1
        pushSample(
          missing,
          {
            key: ref.key,
            kind: ref.kind,
            fileId: ref.fileId,
            scopeType: ref.scopeType,
            scopeId: ref.scopeId,
            dbSize: ref.size,
            reason: '元数据存在、对象缺失',
          },
          sampleLimit,
        )
        continue
      }
      activeObjectBytes += object.size
      const scopeKey = `${ref.scopeType}:${ref.scopeId}`
      scopeObjects.set(scopeKey, (scopeObjects.get(scopeKey) ?? 0) + object.size)
      if (Number(object.size) !== ref.size) {
        sizeMismatches += 1
        pushSample(
          sizeMismatch,
          {
            key: ref.key,
            kind: ref.kind,
            fileId: ref.fileId,
            scopeType: ref.scopeType,
            scopeId: ref.scopeId,
            dbSize: ref.size,
            objectSize: object.size,
            reason: '元数据大小与对象大小不一致',
          },
          sampleLimit,
        )
      }
      continue
    }
    if (object) {
      retainedBytes += object.size
      if (ref.kind === 'recycled') {
        softDeletedObjects += 1
        softDeletedBytes += object.size
        pushSample(
          softDeleted,
          {
            key: ref.key,
            kind: ref.kind,
            fileId: ref.fileId,
            scopeType: ref.scopeType,
            scopeId: ref.scopeId,
            objectSize: object.size,
            reason: '已软删，回收站对象仍在',
          },
          sampleLimit,
        )
      }
    }
  }

  let orphanObjects = 0
  let orphanBytes = 0
  const orphan: WorkspaceReconcileSample[] = []
  for (const object of objects) {
    if (isIgnorableObject(object.key)) continue
    if (refByKey.has(object.key)) continue
    orphanObjects += 1
    orphanBytes += object.size
    pushSample(orphan, { key: object.key, kind: 'orphan', objectSize: object.size, reason: '对象存在但无元数据引用' }, sampleLimit)
  }

  const duplicateMap = new Map<string, StorageObjectInfo[]>()
  for (const object of objects) {
    if (isIgnorableObject(object.key) || !object.etag || object.size <= 0) continue
    const groupKey = `${object.size}:${object.etag}`
    const group = duplicateMap.get(groupKey) ?? []
    group.push(object)
    duplicateMap.set(groupKey, group)
  }
  const duplicates: WorkspaceDuplicateGroup[] = []
  let duplicateGroups = 0
  let duplicateWastedBytes = 0
  for (const group of duplicateMap.values()) {
    if (group.length <= 1) continue
    duplicateGroups += 1
    const wastedBytes = group.slice(1).reduce((sum, item) => sum + item.size, 0)
    duplicateWastedBytes += wastedBytes
    if (duplicates.length < sampleLimit) {
      duplicates.push({
        size: group[0].size,
        etag: group[0].etag,
        count: group.length,
        wastedBytes,
        keys: group.slice(0, 5).map((item) => item.key),
      })
    }
  }

  const ledger = quotaRows(options.db, companyId)
  const quotaMap = new Map(ledger.map((row) => [`${row.scope_type}:${row.scope_id}`, row]))
  const allScopeKeys = new Set<string>([...scopeDb.keys(), ...scopeObjects.keys(), ...quotaMap.keys()])
  const quotas: WorkspaceQuotaLine[] = []
  for (const key of allScopeKeys) {
    const [scopeType, scopeId] = key.split(':')
    const row = quotaMap.get(key)
    // 公司配额是用户/部门配额的汇总：按全部活跃文件与对象聚合，不能只取 company scope 那一行。
    const isCompanyScope = scopeType === 'company' && scopeId === companyId
    const dbUsed = isCompanyScope ? dbActiveBytes : (scopeDb.get(key) ?? 0)
    const objectUsed = isCompanyScope ? activeObjectBytes : (scopeObjects.get(key) ?? 0)
    quotas.push({
      scopeType,
      scopeId,
      limitBytes: Number(row?.limit_bytes ?? 0),
      ledgerUsedBytes: Number(row?.used_bytes ?? 0),
      dbUsedBytes: dbUsed,
      objectUsedBytes: objectUsed,
      ledgerDriftBytes: Number(row?.used_bytes ?? 0) - dbUsed,
      ledgerMissing: !row,
    })
  }
  quotas.sort((a, b) => a.scopeType.localeCompare(b.scopeType) || a.scopeId.localeCompare(b.scopeId))

  const companyRow = quotaMap.get(`company:${companyId}`)
  const companyLimit = Number(options.companyLimitBytes ?? companyRow?.limit_bytes ?? 0)
  const companyObjects = objects.filter((item) => !isIgnorableObject(item.key))
  const companyBytes = companyObjects.reduce((sum, item) => sum + item.size, 0)

  return {
    checkedAt: Date.now(),
    durationMs: Date.now() - started,
    companyId,
    objectCount: objects.length,
    objectBytes: objects.reduce((sum, item) => sum + item.size, 0),
    activeFiles: files - deleted,
    deletedFiles: deleted,
    versionObjects: versions,
    dbActiveBytes,
    activeObjectBytes,
    retainedBytes,
    missingObjects,
    sizeMismatches,
    softDeletedObjects,
    softDeletedBytes,
    orphanObjects,
    orphanBytes,
    duplicateGroups,
    duplicateWastedBytes,
    company: {
      limitBytes: companyLimit,
      objectBytes: companyBytes,
      overLimit: companyLimit > 0 && companyBytes > companyLimit,
    },
    quotas,
    samples: { missing, sizeMismatch, softDeleted, orphan, duplicates },
  }
}

/**
 * 只修复配额账本：把现有 `storage_quotas.used_bytes` 拉回元数据实际值。
 * 不创建缺失账本、不删除对象、不改 limit；这些交给人工/后续容量池任务。
 */
export function repairWorkspaceQuotaLedger(
  db: Db,
  report: WorkspaceReconcileReport,
): WorkspaceQuotaRepairResult {
  const updated: WorkspaceQuotaRepairResult['updated'] = []
  let skipped = 0
  const update = db.prepare(
    `UPDATE storage_quotas SET used_bytes = ?, updated_at = ?
      WHERE company_id = ? AND scope_type = ? AND scope_id = ?`,
  )
  for (const line of report.quotas) {
    if (line.ledgerMissing) {
      skipped += 1
      continue
    }
    if (line.ledgerUsedBytes === line.dbUsedBytes) continue
    update.run(line.dbUsedBytes, Date.now(), report.companyId, line.scopeType, line.scopeId)
    updated.push({
      scopeType: line.scopeType,
      scopeId: line.scopeId,
      before: line.ledgerUsedBytes,
      after: line.dbUsedBytes,
    })
  }
  return { updated, skipped }
}
