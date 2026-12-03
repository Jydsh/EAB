/**
 * P4a 第一条垂直切片：PostgreSQL 审计链主表 + 单行头 + 行锁。
 *
 * 现有 SQLite `appendAudit` 是同步接口，130+ 调用点还没改成异步仓储；
 * 这里先把「PG 作为可写权威链」所需的表、事务和并发约束做出来：
 * - 每个公司一条 head 行，记录最后 seq 与 hash；
 * - append 在事务里 `SELECT ... FOR UPDATE` 锁 head，校验 seq/prevHash 后插入；
 * - 对账函数比较 SQLite 投影与 PG 链的头、条数、最大 seq/hash。
 *
 * 已提供 `appendEntry`：以 PG 链为权威分配 seq/hash，供异步写路径直接使用；
 * 历史 SQLite 审计用 `audit:pg-backfill` 回填。
 */
import { ulid } from '@eab/domain'
import { canonicalJson, sha256Hex, type AuditEntry, type AuditRecord } from '@eab/storage'
import { withPgInitLock, type AuditMirrorRecord, type PgQueryable } from './postgres.js'

interface PgClient extends PgQueryable {
  release?(): void
}

export interface PgPool extends PgQueryable {
  connect?(): Promise<PgClient>
}

export interface AuditHead {
  readonly companyId: string
  readonly seq: number
  readonly lastHash: string
}

export interface AuditProjection {
  readonly companyId: string
  readonly count: number
  readonly maxSeq: number
  readonly maxHash: string
}

export interface AuditReconcileResult {
  readonly ok: boolean
  readonly head: AuditHead
  readonly pgCount: number
  readonly pgMaxSeq: number
  readonly pgMaxHash: string
  readonly issues: string[]
}

const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS eab_audit_primary (
     id text PRIMARY KEY,
     seq bigint NOT NULL,
     company_id text NOT NULL,
     actor_user_id text,
     action text NOT NULL,
     resource_type text,
     resource_id text,
     resource_scope text,
     result text NOT NULL,
     detail_json jsonb,
     trace_id text,
     ip text,
     channel text,
     prev_hash text NOT NULL,
     hash text NOT NULL,
     created_at bigint NOT NULL
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_eab_audit_primary_company_seq
     ON eab_audit_primary (company_id, seq)`,
  `CREATE TABLE IF NOT EXISTS eab_audit_chain_head (
     company_id text PRIMARY KEY,
     seq bigint NOT NULL,
     last_hash text NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // P4d-1c：审计主表保持只追加，UPDATE / DELETE 在数据库层直接拒绝。
  // 这是 SQLite `trg_audit_no_update` / `trg_audit_no_delete` 的 PG 版本。
  `CREATE OR REPLACE FUNCTION eab_audit_primary_append_only()
   RETURNS trigger
   LANGUAGE plpgsql
   AS $$
   BEGIN
     RAISE EXCEPTION 'eab_audit_primary is append-only';
   END;
   $$`,
  `DROP TRIGGER IF EXISTS trg_eab_audit_primary_no_update ON eab_audit_primary`,
  // 多实例会同时 init；DROP + CREATE 之间存在竞态，后到者会撞 duplicate_object。
  // 用 DO 块吞掉 duplicate_object，让两个进程都能完成启动。
  `DO $$
   BEGIN
     CREATE TRIGGER trg_eab_audit_primary_no_update
       BEFORE UPDATE ON eab_audit_primary
       FOR EACH ROW EXECUTE FUNCTION eab_audit_primary_append_only();
   EXCEPTION WHEN duplicate_object THEN NULL;
   END;
   $$`,
  `DROP TRIGGER IF EXISTS trg_eab_audit_primary_no_delete ON eab_audit_primary`,
  `DO $$
   BEGIN
     CREATE TRIGGER trg_eab_audit_primary_no_delete
       BEFORE DELETE ON eab_audit_primary
       FOR EACH ROW EXECUTE FUNCTION eab_audit_primary_append_only();
   EXCEPTION WHEN duplicate_object THEN NULL;
   END;
   $$`,
]

const INSERT_SQL = `
INSERT INTO eab_audit_primary (
  id, seq, company_id, actor_user_id, action, resource_type, resource_id, resource_scope,
  result, detail_json, trace_id, ip, channel, prev_hash, hash, created_at
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
`

function valuesOf(record: AuditMirrorRecord): unknown[] {
  return [
    record.id,
    record.seq,
    record.companyId,
    record.actorUserId,
    record.action,
    record.resourceType,
    record.resourceId,
    record.resourceScope,
    record.result,
    record.detailJson,
    record.traceId,
    record.ip,
    record.channel,
    record.prevHash,
    record.hash,
    record.createdAt,
  ]
}

export class AuditChainConflictError extends Error {
  readonly code = 'AUDIT_CHAIN_CONFLICT'
}

export class PostgresAuditPrimary {
  readonly id = 'postgres-audit-primary'

  constructor(private readonly pool: PgPool) {}

  async init(): Promise<void> {
    await withPgInitLock(this.pool, async (queryable) => {
      for (const sql of SCHEMA_SQL) await queryable.query(sql)
    })
  }

  async head(companyId: string): Promise<AuditHead> {
    const result = await this.pool.query(
      'SELECT seq, last_hash FROM eab_audit_chain_head WHERE company_id = $1',
      [companyId],
    )
    const row = result.rows[0] as { seq?: unknown; last_hash?: unknown } | undefined
    return {
      companyId,
      seq: Number(row?.seq ?? 0),
      lastHash: String(row?.last_hash ?? 'EAB-GENESIS'),
    }
  }

  /**
   * 以 PG 链为权威分配 seq 并追加一条审计。
   *
   * 与 `append(record)` 的区别是：这里不依赖调用方先算 seq/hash，而是在
   * `SELECT ... FOR UPDATE` 锁住公司 head 后现场计算。异步调用点可直接使用，
   * 不会出现两个进程各自算同一 seq 再冲突的问题。
   */
  async appendEntry(entry: AuditEntry, now: number = Date.now()): Promise<AuditRecord> {
    const client = this.pool.connect ? await this.pool.connect() : null
    const query = client ?? this.pool
    try {
      await query.query('BEGIN')
      await query.query(
        `INSERT INTO eab_audit_chain_head (company_id, seq, last_hash)
         VALUES ($1, 0, 'EAB-GENESIS')
         ON CONFLICT (company_id) DO NOTHING`,
        [entry.companyId],
      )
      const current = await query.query(
        'SELECT seq, last_hash FROM eab_audit_chain_head WHERE company_id = $1 FOR UPDATE',
        [entry.companyId],
      )
      const head = current.rows[0] as { seq?: unknown; last_hash?: unknown } | undefined
      const seq = Number(head?.seq ?? 0) + 1
      const prevHash = String(head?.last_hash ?? 'EAB-GENESIS')
      const id = ulid(now)
      const detailJson = entry.detail === undefined ? null : canonicalJson(entry.detail)
      const payload = {
        id,
        seq,
        companyId: entry.companyId,
        actorUserId: entry.actorUserId ?? null,
        action: entry.action,
        resourceType: entry.resourceType ?? null,
        resourceId: entry.resourceId ?? null,
        resourceScope: entry.resourceScope ?? null,
        result: entry.result,
        detailJson,
        traceId: entry.traceId ?? null,
        ip: entry.ip ?? null,
        channel: entry.channel ?? null,
        createdAt: now,
      }
      const hash = sha256Hex(`${prevHash}|${canonicalJson(payload)}`)
      await query.query(INSERT_SQL, [
        id,
        seq,
        payload.companyId,
        payload.actorUserId,
        payload.action,
        payload.resourceType,
        payload.resourceId,
        payload.resourceScope,
        payload.result,
        payload.detailJson,
        payload.traceId,
        payload.ip,
        payload.channel,
        prevHash,
        hash,
        now,
      ])
      await query.query(
        `UPDATE eab_audit_chain_head
            SET seq = $2, last_hash = $3, updated_at = now()
          WHERE company_id = $1`,
        [entry.companyId, seq, hash],
      )
      await query.query('COMMIT')
      return { id, seq, hash, prevHash, createdAt: now }
    } catch (error) {
      await query.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client?.release?.()
    }
  }

  /** 追加一条已算好 hash 的记录；seq/prevHash 不连续直接拒绝。 */
  async append(record: AuditMirrorRecord): Promise<AuditHead> {
    const client = this.pool.connect ? await this.pool.connect() : null
    const query = client ?? this.pool
    try {
      await query.query('BEGIN')
      await query.query(
        `INSERT INTO eab_audit_chain_head (company_id, seq, last_hash)
         VALUES ($1, 0, 'EAB-GENESIS')
         ON CONFLICT (company_id) DO NOTHING`,
        [record.companyId],
      )
      const current = await query.query(
        'SELECT seq, last_hash FROM eab_audit_chain_head WHERE company_id = $1 FOR UPDATE',
        [record.companyId],
      )
      const head = current.rows[0] as { seq?: unknown; last_hash?: unknown } | undefined
      const seq = Number(head?.seq ?? 0)
      const lastHash = String(head?.last_hash ?? 'EAB-GENESIS')
      if (record.seq !== seq + 1 || record.prevHash !== lastHash) {
        throw new AuditChainConflictError(
          `审计链不连续：head=(${seq}, ${lastHash})，待写=( ${record.seq}, ${record.prevHash})`,
        )
      }
      await query.query(INSERT_SQL, valuesOf(record))
      await query.query(
        `UPDATE eab_audit_chain_head
            SET seq = $2, last_hash = $3, updated_at = now()
          WHERE company_id = $1`,
        [record.companyId, record.seq, record.hash],
      )
      await query.query('COMMIT')
      return { companyId: record.companyId, seq: record.seq, lastHash: record.hash }
    } catch (error) {
      await query.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client?.release?.()
    }
  }

  async reconcile(projection: AuditProjection): Promise<AuditReconcileResult> {
    const head = await this.head(projection.companyId)
    const aggregate = await this.pool.query(
      `SELECT COUNT(*)::bigint AS n, COALESCE(MAX(seq), 0)::bigint AS max_seq
         FROM eab_audit_primary WHERE company_id = $1`,
      [projection.companyId],
    )
    const row = aggregate.rows[0] as { n?: unknown; max_seq?: unknown } | undefined
    const pgCount = Number(row?.n ?? 0)
    const pgMaxSeq = Number(row?.max_seq ?? 0)
    const maxRow = await this.pool.query(
      'SELECT hash FROM eab_audit_primary WHERE company_id = $1 AND seq = $2',
      [projection.companyId, pgMaxSeq],
    )
    const pgMaxHash = String((maxRow.rows[0] as { hash?: unknown } | undefined)?.hash ?? '')
    const issues: string[] = []
    if (pgCount !== projection.count) issues.push(`条数不一致：sqlite=${projection.count} pg=${pgCount}`)
    if (pgMaxSeq !== projection.maxSeq) issues.push(`最大 seq 不一致：sqlite=${projection.maxSeq} pg=${pgMaxSeq}`)
    if (pgMaxHash !== projection.maxHash) issues.push('最大 seq 的 hash 不一致')
    if (head.seq !== pgMaxSeq) issues.push(`head.seq 落后/超前：head=${head.seq} pg=${pgMaxSeq}`)
    if (head.lastHash !== pgMaxHash) issues.push('head.lastHash 与链尾不一致')
    return { ok: issues.length === 0, head, pgCount, pgMaxSeq, pgMaxHash, issues }
  }
}
