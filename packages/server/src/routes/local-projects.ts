/**
 * 项目 REST 接口（本地文件夹工作空间）。
 * 新项目只允许桌面端创建：服务端不接收网页手填路径，而是校验桌面设备在线后，
 * 让桌面端在它自己的电脑上校验目录，再把真实路径登记回来。
 */
import type { FastifyInstance } from 'fastify'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { extname } from 'node:path'
import { hostname } from 'node:os'
import { EC, EabError, SC } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok, requireScope } from '../http.js'
import { resolveActor, actorFor, findActivePerson, type RequestActor } from '../auth/session.js'
import { verifyPreviewTicket } from '../project/preview-ticket.js'
import { assertDesktopOrigin } from '../desktop/desktop-bridge.js'
import { assertChatPrimaryWritable } from '../chat/chat-primary-guard.js'
import {
  deleteProjectEntry,
  describeDesktopRoot,
  listProjectEntries,
  makeProjectDir,
  moveProjectEntry,
  readProjectBinary,
  readProjectText,
  renameProjectEntry,
  statProjectEntry,
  writeProjectText,
} from '../project/project-files.js'
import { buildOfficePreview, isOfficePreviewExt } from '../office/office-preview.js'
import { renderPdfPage } from '../office/pdf-preview.js'
import {
  cloudProjectPrefix,
  createCloudProject,
  createLocalProject,
  deleteLocalProject,
  getLocalProject,
  listLocalProjects,
  resolveLocalProjectPath,
  updateLocalProject,
  type LocalProject,
} from '../project/local-project.js'
import { deleteUserWorkspaceFile, userScopeDir } from './workspace.js'
import { publishChatEvent } from '../chat/chat-events.js'

/**
 * 项目列表变化：同一员工的其他页面（网页端、桌面端、多标签）收到后重拉项目快照。
 * 不带项目名和路径，只带 id 与来源，避免个人数据跟着广播走。
 */
function publishProjectListEvent(
  companyId: string,
  userId: string,
  project: LocalProject,
  action: 'created' | 'updated' | 'deleted',
): void {
  publishChatEvent({
    type: 'project',
    companyId,
    userId,
    projectId: project.id,
    origin: project.origin === 'cloud' ? 'cloud' : 'local',
    action,
    occurredAt: Date.now(),
  })
}

/**
 * 服务端与项目绑定的桌面端在同一台电脑时，网页预览直接读本地磁盘。
 * 这避免了“网页端看自己电脑的文件”还要绕桌面桥排队，任务执行中尤其容易等满 30 秒。
 * 只有设备名与当前主机名一致时才走这条快路径，避免远程服务端误读同名路径。
 */
/**
 * 云空间项目删除时，项目目录里的文件不能就这么留在云空间里：
 * 逐个走个人云空间的删除流程——物理文件移进 `_recycle/<文件id>-<名>`、库行记 `recycled_path` 并软删、容量扣回，
 * 再把清空后的 `projects/<名>/` 目录去掉。用户仍能在回收区看到这些文件，云空间列表里则不再出现。
 * 本地项目不走这里：本机目录不属于 EAB，删项目只解除绑定，不碰磁盘。
 */
function recycleCloudProjectFiles(
  deps: ServerDeps,
  actor: RequestActor,
  project: LocalProject,
): { files: number; skipped: number; dir: string } {
  const prefix = `${cloudProjectPrefix(project)}/`
  const rows = deps.db
    .prepare(
      `SELECT id FROM workspace_files
        WHERE company_id = ? AND owner_user_id = ? AND deleted_at IS NULL AND rel_path LIKE ?
        ORDER BY rel_path`,
    )
    .all(actor.subject.companyId, actor.subject.userId, `${prefix}%`) as unknown as Array<{ id: string }>
  let files = 0
  let skipped = 0
  for (const row of rows) {
    try {
      deleteUserWorkspaceFile(deps, actor, row.id)
      files += 1
    } catch {
      // 单个文件回收失败不阻塞删项目；剩下的一并算进 skipped，让审计里有据可查。
      skipped += 1
    }
  }
  const dir = project.rootRealPath
  try {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  } catch {
    // 目录删不掉不影响项目记录已软删，留待运维清理。
  }
  return { files, skipped, dir }
}

/** Office 内嵌预览的大小上限：再大就不是「看一眼」而是「打开文档」，交给默认应用。 */
const OFFICE_PREVIEW_MAX_BYTES = 20 * 1024 * 1024
/** PDF 按页出图的上限：每页都要解码整份文档，50 MB 已经是「别在这儿看」了。 */
const PDF_PREVIEW_MAX_BYTES = 50 * 1024 * 1024
/** 网页端只读浏览时单文件原始下发的上限：图片、字体这类小文件够用，再大就交给默认应用。 */
const RAW_FILE_MAX_BYTES = 12 * 1024 * 1024

function canReadProjectOnServer(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  project: { deviceId: string | null; rootRealPath: string },
): boolean {
  if (!project.deviceId) return true
  if (!project.rootRealPath) return false
  try {
    const device = deps.desktopBridge?.status(companyId, userId, project.deviceId)
    return Boolean(device?.name && device.name.trim().toLowerCase() === hostname().toLowerCase())
  } catch {
    return false
  }
}

/** 网页端预览用的静态资源类型表：只覆盖网页项目常见文件，其余按二进制下发。 */
const PREVIEW_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
}

/** 预览失败时给浏览器一张能看懂的页面，而不是一段 JSON。 */
function previewErrorPage(message: string, hint: string): string {
  const esc = (value: string) =>
    String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />
<title>无法预览这个网页文件</title>
<style>
  html,body{height:100%;margin:0}
  body{display:flex;align-items:center;justify-content:center;background:#f7f8f9;color:#1a1a1a;
       font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
  .box{max-width:420px;padding:28px 30px;background:#fff;border:1px solid #ececf0;border-radius:16px;
       box-shadow:0 8px 24px rgba(16,24,40,.06)}
  h1{margin:0 0 10px;font-size:15px;font-weight:600}
  p{margin:0;color:#5b6169}
  .hint{margin-top:10px;color:#8a9099;font-size:12.5px}
</style></head><body><div class="box">
  <h1>${esc(message)}</h1>
  <p>可以关闭这个标签页，回到对话里继续操作。</p>
  ${hint ? `<p class="hint">${esc(hint)}</p>` : ''}
</div></body></html>`
}

function deviceNameOf(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string | null,
): string {
  if (!deviceId) return ''
  try {
    return deps.desktopBridge?.status(companyId, userId, deviceId).name || ''
  } catch {
    return ''
  }
}

function projectPublicView(
  project: ReturnType<typeof listLocalProjects>[number],
  online: boolean,
  deviceName = '',
  usage: { fileCount: number; fileBytes: number } = { fileCount: 0, fileBytes: 0 },
) {
  return {
    id: project.id,
    name: project.name,
    /** local=那台电脑上的目录；cloud=个人云空间里的 projects/<名>/。 */
    origin: project.origin,
    projectPath: project.origin === 'cloud' ? cloudProjectPrefix(project) : '',
    rootPath: project.rootPath,
    rootRealPath: project.rootRealPath,
    mode: project.mode,
    allowSensitive: project.allowSensitive,
    deviceId: project.deviceId,
    deviceName,
    deviceOnline: online,
    /** 云项目在个人云空间里占用的文件数与字节数；只做展示，配额仍按整片云空间算。 */
    fileCount: usage.fileCount,
    fileBytes: usage.fileBytes,
    instructions: project.instructions,
    cloudRefs: project.cloudRefs,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    lastUsedAt: project.lastUsedAt,
  }
}

/** 云项目用量：按 `projects/<名>/` 前缀统计未删除文件，项目名里的 % _ \ 先转义再 LIKE。 */
function cloudProjectUsageOf(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  project: ReturnType<typeof listLocalProjects>[number],
): { fileCount: number; fileBytes: number } {
  if (project.origin !== 'cloud') return { fileCount: 0, fileBytes: 0 }
  const prefix = `${cloudProjectPrefix(project).replace(/[\\%_]/g, (char) => `\\${char}`)}/%`
  const row = deps.db
    .prepare(
      `SELECT COUNT(*) AS file_count, COALESCE(SUM(size), 0) AS file_bytes
         FROM workspace_files
        WHERE company_id = ? AND owner_user_id = ? AND deleted_at IS NULL
          AND rel_path LIKE ? ESCAPE '\\'`,
    )
    .get(companyId, userId, prefix) as { file_count: number; file_bytes: number } | undefined
  return { fileCount: Number(row?.file_count) || 0, fileBytes: Number(row?.file_bytes) || 0 }
}

export function registerLocalProjectRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const ownerOf = (req: Parameters<typeof resolveActor>[2]) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    return { actor, companyId: actor.subject.companyId, userId: actor.person.id }
  }

  /**
   * 内置浏览器打开项目预览时没有工作台 Cookie，凭票据认人。
   * 票据绑公司 + 人 + 项目，10 分钟有效；页面请求带 `pt=`，子资源用同票据
   * 下发的 path 级 Cookie，所以 css/js/图片也能取到。
   */
  const ticketOwnerOf = (req: Parameters<typeof resolveActor>[2]) => {
    const query = (req.query ?? {}) as Record<string, unknown>
    const queryTicket = typeof query.pt === 'string' ? query.pt : ''
    const cookieTicket = String(req.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('eab_preview_ticket='))
      ?.slice('eab_preview_ticket='.length) ?? ''
    const payload = verifyPreviewTicket(deps.config.dbPath, queryTicket || decodeURIComponent(cookieTicket))
    if (!payload) return null
    const person = findActivePerson(deps.db, payload.userId)
    if (!person || person.companyId !== payload.companyId) return null
    return {
      actor: actorFor(deps.db, person),
      companyId: payload.companyId,
      userId: payload.userId,
      projectId: payload.projectId,
      fromQuery: Boolean(queryTicket),
    }
  }

  app.get<{ Querystring: { origin?: string } }>('/api/local-projects', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    // origin 缺省返回全部；输入区项目胶囊按「在哪执行」分别取 cloud / local 两份。
    const originParam = String(req.query?.origin ?? '').trim()
    const origin = originParam === 'cloud' || originParam === 'local' ? originParam : undefined
    return ok({
      projects: await Promise.all(
        listLocalProjects(deps.db, companyId, userId, origin).map(async (project) =>
          projectPublicView(
            project,
            project.origin === 'cloud'
              ? true
              : await deps.desktopBridge?.isOnlineAsync(companyId, userId, project.deviceId) === true,
            deviceNameOf(deps, companyId, userId, project.deviceId),
            cloudProjectUsageOf(deps, companyId, userId, project),
          ),
        ),
      ),
    })
  })

  app.post<{
    Body: {
      /** cloud：在个人云空间建项目；缺省 local：在桌面电脑上登记目录。 */
      origin?: 'local' | 'cloud'
      path?: string
      name?: string
      mode?: 'read_write' | 'read_only'
      allowSensitive?: boolean
      deviceId?: string
      instructions?: string
      cloudRefs?: string[]
    }
  }>('/api/local-projects', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_WRITE)

    // 云项目：只给名字，服务端在自己的个人云空间里建 projects/<名>/，不碰任何一台电脑的磁盘。
    if (req.body?.origin === 'cloud') {
      const { project, created } = createCloudProject(
        deps.db,
        companyId,
        userId,
        userScopeDir(deps, companyId, userId),
        {
          name: req.body?.name,
          instructions: req.body?.instructions,
          cloudRefs: req.body?.cloudRefs,
        },
      )
      appendAudit(deps.db, {
        companyId,
        actorUserId: userId,
        action: created ? 'cloud_project.create' : 'cloud_project.reuse',
        resourceType: 'local_project',
        resourceId: project.id,
        result: 'success',
        detail: { name: project.name, rootPath: project.rootPath, origin: 'cloud' },
        ip: req.ip,
      })
      publishProjectListEvent(companyId, userId, project, created ? 'created' : 'updated')
      return ok({
        project: projectPublicView(project, true, ''),
        created,
      })
    }

    assertDesktopOrigin(req.headers as Record<string, unknown>)
    const rawPath = String(req.body?.path ?? '').trim()
    if (!rawPath) throw new EabError(EC.VALIDATION, '需要项目文件夹路径')
    const deviceId = String(req.body?.deviceId ?? '').trim()
    if (!deviceId) throw new EabError(EC.VALIDATION, '缺少桌面设备标识')
    if (!(await deps.desktopBridge?.isOnlineAsync(companyId, userId, deviceId))) {
      throw new EabError(EC.CONFLICT, '桌面端文件服务未连接，请保持 EAB 桌面端打开后重试', {
        hint: '本地项目目录在桌面客户端电脑上，服务端无法直接选择或访问。',
      })
    }
    // 目录是否存在、是否可写，由桌面端在自己的电脑上校验；服务端只信任回传的真实路径。
    const descriptor = await describeDesktopRoot(deps, companyId, userId, deviceId, rawPath)
    const { project, created } = createLocalProject(deps.db, companyId, userId, {
      path: descriptor.rootPath,
      rootRealPath: descriptor.rootRealPath,
      name: req.body?.name,
      mode: req.body?.mode,
      allowSensitive: req.body?.allowSensitive,
      deviceId,
      instructions: req.body?.instructions,
      cloudRefs: req.body?.cloudRefs,
    })
    appendAudit(deps.db, {
      companyId,
      actorUserId: userId,
      action: created ? 'local_project.create' : 'local_project.reuse',
      resourceType: 'local_project',
      resourceId: project.id,
      result: 'success',
      detail: { rootPath: project.rootPath, name: project.name, mode: project.mode, deviceId },
      ip: req.ip,
    })
    publishProjectListEvent(companyId, userId, project, created ? 'created' : 'updated')
    return ok({
      project: projectPublicView(
        project,
        true,
        deviceNameOf(deps, companyId, userId, project.deviceId),
      ),
      created,
    })
  })

  app.patch<{
    Params: { id: string }
    Body: {
      name?: string
      mode?: 'read_write' | 'read_only'
      allowSensitive?: boolean
      instructions?: string
      cloudRefs?: string[]
    }
  }>('/api/local-projects/:id', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_WRITE)
    const project = updateLocalProject(deps.db, companyId, userId, req.params.id, {
      name: req.body?.name,
      mode: req.body?.mode,
      allowSensitive: req.body?.allowSensitive,
      instructions: req.body?.instructions,
      cloudRefs: req.body?.cloudRefs,
    })
    appendAudit(deps.db, {
      companyId,
      actorUserId: userId,
      action: 'local_project.update',
      resourceType: 'local_project',
      resourceId: project.id,
      result: 'success',
      detail: { name: project.name, mode: project.mode, allowSensitive: project.allowSensitive },
      ip: req.ip,
    })
    publishProjectListEvent(companyId, userId, project, 'updated')
    return ok({
      project: projectPublicView(
        project,
        await deps.desktopBridge?.isOnlineAsync(companyId, userId, project.deviceId) === true,
        deviceNameOf(deps, companyId, userId, project.deviceId),
      ),
    })
  })

  app.delete<{ Params: { id: string } }>('/api/local-projects/:id', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_WRITE)
    const project = getLocalProject(deps.db, companyId, userId, req.params.id)
    if (!project) throw new EabError(EC.NOT_FOUND, '项目不存在或已删除')
    await assertChatPrimaryWritable(deps)
    const recycled = project.origin === 'cloud' ? recycleCloudProjectFiles(deps, actor, project) : null
    deleteLocalProject(deps.db, companyId, userId, req.params.id, deps.backends?.chatTxStore)
    appendAudit(deps.db, {
      companyId,
      actorUserId: userId,
      action: 'local_project.delete',
      resourceType: 'local_project',
      resourceId: req.params.id,
      result: 'success',
      detail: recycled
        ? { origin: 'cloud', rootPath: project.rootPath, recycledFiles: recycled.files, skipped: recycled.skipped }
        : { origin: 'local', rootPath: project.rootPath, note: '只解除绑定，不删除磁盘文件' },
      ip: req.ip,
    })
    publishProjectListEvent(companyId, userId, project, 'deleted')
    return ok({
      deleted: true,
      origin: project.origin,
      ...(recycled ? { recycled: true, recycledFiles: recycled.files, skippedFiles: recycled.skipped } : {}),
    })
  })

  app.get<{
    Params: { id: string }
    Querystring: { path?: string; offset?: string; limit?: string }
  }>('/api/local-projects/:id/file', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    const project = getLocalProject(deps.db, companyId, userId, req.params.id)
    if (!project) throw new EabError(EC.NOT_FOUND, '项目不存在或已删除')
    const rawPath = String(req.query.path ?? '').trim()
    if (!rawPath) throw new EabError(EC.VALIDATION, '缺少文件路径')
    const content = await readProjectText(deps, project, companyId, userId, rawPath, {
      offset: req.query.offset === undefined ? 1 : Number(req.query.offset),
      limit: req.query.limit === undefined ? 2000 : Number(req.query.limit),
      preferLocalDisk: canReadProjectOnServer(deps, companyId, userId, project),
    })
    return ok({
      project: {
        id: project.id,
        name: project.name,
        rootPath: project.rootPath,
      },
      ...content,
    })
  })

  /**
   * 保存文本：文件浏览器里「人」改完写回磁盘的唯一通道。
   * 冲突口径照 WorkBuddy——文件被别的程序占用 → 直接拒绝并说清原因；
   * 外部已经改过（mtime 对不上）→ 409，让界面问「重新加载 / 覆盖」；
   * 只有带 force 才允许盖掉别人刚写进去的内容。
   */
  app.put<{
    Params: { id: string }
    Body: { path?: string; text?: string; baseUpdatedAt?: number; force?: boolean; mustBeNew?: boolean }
  }>('/api/local-projects/:id/file', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_WRITE)
    const project = getLocalProject(deps.db, companyId, userId, req.params.id)
    if (!project) throw new EabError(EC.NOT_FOUND, '项目不存在或已删除')
    if (project.mode === 'read_only') throw new EabError(EC.FORBIDDEN, '当前项目是只读模式')
    const rawPath = String(req.body?.path ?? '').trim()
    if (!rawPath) throw new EabError(EC.VALIDATION, '缺少文件路径')
    const text = String(req.body?.text ?? '')
    const baseUpdatedAt = Number(req.body?.baseUpdatedAt) || 0
    const force = req.body?.force === true
    // 另存为要落地到一个「还不存在」的位置：已有同名文件就停下，让用户自己决定覆盖不覆盖。
    const mustBeNew = req.body?.mustBeNew === true

    let current: { updatedAt: number; locked: boolean } | null = null
    try {
      const stat = await statProjectEntry(deps, project, companyId, userId, rawPath)
      if (stat.type !== 'file') throw new EabError(EC.VALIDATION, '目标路径不是文件')
      current = { updatedAt: Number(stat.updatedAt) || 0, locked: Boolean(stat.locked) }
    } catch (error) {
      // 文件不存在属于正常情况（新建），其余错误原样往上抛。
      if (String((error as { code?: string })?.code || '') !== EC.NOT_FOUND) throw error
      current = null
    }
    if (current && mustBeNew) {
      throw new EabError(EC.CONFLICT, '目标位置已经有同名文件了，换个名字或者直接覆盖')
    }
    if (current?.locked) {
      throw new EabError(EC.CONFLICT, '文件正被其他程序占用，先关掉那个程序再保存')
    }
    // 允许 1 秒抖动：网络共享与桌面端回的 mtime 都到不了毫秒精度。
    if (current && baseUpdatedAt > 0 && !force && Math.abs(current.updatedAt - baseUpdatedAt) > 1000) {
      throw new EabError(EC.CONFLICT, '文件在别处已经改过了，先看一眼再决定要不要覆盖')
    }

    const written = await writeProjectText(deps, project, companyId, userId, rawPath, text)
    let updatedAt = Date.now()
    try {
      const after = await statProjectEntry(deps, project, companyId, userId, written.path || rawPath)
      updatedAt = Number(after.updatedAt) || updatedAt
    } catch {
      /* stat 失败不影响「已经写进去了」这个结论 */
    }
    appendAudit(deps.db, {
      companyId,
      actorUserId: userId,
      action: 'local_project.file_save',
      resourceType: 'local_project',
      resourceId: project.id,
      result: 'success',
      detail: {
        path: written.path,
        size: written.size,
        created: written.created,
        overwritten: written.overwritten,
        forced: force,
        mustBeNew,
      },
      ip: req.ip,
    })
    return ok({
      path: written.path,
      size: written.size,
      created: written.created,
      overwritten: written.overwritten,
      updatedAt,
      forced: force,
      mustBeNew,
    })
  })

  /**
   * 新建文件夹：网页端目录树上的「+ 文件夹」。
   * 同名目录已存在时按「本来就在」返回，界面连点两次不该看到红色失败。
   */
  app.post<{
    Params: { id: string }
    Body: { path?: string }
  }>('/api/local-projects/:id/mkdir', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_WRITE)
    const project = getLocalProject(deps.db, companyId, userId, req.params.id)
    if (!project) throw new EabError(EC.NOT_FOUND, '项目不存在或已删除')
    const rawPath = String(req.body?.path ?? '').trim()
    if (!rawPath) throw new EabError(EC.VALIDATION, '缺少文件夹路径')
    const created = await makeProjectDir(deps, project, companyId, userId, rawPath)
    appendAudit(deps.db, {
      companyId,
      actorUserId: userId,
      action: 'local_project.dir_create',
      resourceType: 'local_project',
      resourceId: project.id,
      result: 'success',
      detail: { path: created.path, created: created.created },
      ip: req.ip,
    })
    return ok(created)
  })

  /**
   * 改名：只换最后一段名字，不移动位置，默认不覆盖同名条目。
   * 桌面端会核对占用与敏感名，服务端原样把错误抛给界面。
   */
  app.post<{
    Params: { id: string }
    Body: { path?: string; name?: string }
  }>('/api/local-projects/:id/rename', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_WRITE)
    const project = getLocalProject(deps.db, companyId, userId, req.params.id)
    if (!project) throw new EabError(EC.NOT_FOUND, '项目不存在或已删除')
    const rawPath = String(req.body?.path ?? '').trim()
    if (!rawPath) throw new EabError(EC.VALIDATION, '缺少原路径')
    const renamed = await renameProjectEntry(deps, project, companyId, userId, rawPath, req.body?.name)
    if (renamed.renamed) {
      appendAudit(deps.db, {
        companyId,
        actorUserId: userId,
        action: 'local_project.file_rename',
        resourceType: 'local_project',
        resourceId: project.id,
        result: 'success',
        detail: { from: renamed.from, to: renamed.to, type: renamed.type },
        ip: req.ip,
      })
    }
    return ok(renamed)
  })

  /**
   * 移动：把文件或文件夹搬到项目里另一个目录，名字不变，默认不覆盖。
   * 空 `to` 代表项目根；桌面端同盘移动可撤回一次，跨盘移动不给撤回。
   */
  app.post<{
    Params: { id: string }
    Body: { path?: string; to?: string }
  }>('/api/local-projects/:id/move', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_WRITE)
    const project = getLocalProject(deps.db, companyId, userId, req.params.id)
    if (!project) throw new EabError(EC.NOT_FOUND, '项目不存在或已删除')
    const rawPath = String(req.body?.path ?? '').trim()
    if (!rawPath) throw new EabError(EC.VALIDATION, '缺少原路径')
    const toDir = String(req.body?.to ?? '').trim()
    const moved = await moveProjectEntry(deps, project, companyId, userId, rawPath, toDir)
    if (moved.moved) {
      appendAudit(deps.db, {
        companyId,
        actorUserId: userId,
        action: 'local_project.file_move',
        resourceType: 'local_project',
        resourceId: project.id,
        result: 'success',
        detail: { from: moved.from, to: moved.to, type: moved.type, files: moved.files, crossDisk: moved.crossDisk === true },
        ip: req.ip,
      })
    }
    return ok(moved)
  })

  /** 删除一个文件或一个文件夹。文件夹整棵删；绑设备的项目里由桌面端把原件挪进变更集，可撤回一次。 */
  app.delete<{
    Params: { id: string }
    Querystring: { path?: string }
  }>('/api/local-projects/:id/file', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_WRITE)
    const project = getLocalProject(deps.db, companyId, userId, req.params.id)
    if (!project) throw new EabError(EC.NOT_FOUND, '项目不存在或已删除')
    const rawPath = String(req.query.path ?? '').trim()
    if (!rawPath) throw new EabError(EC.VALIDATION, '缺少文件路径')
    const deleted = await deleteProjectEntry(deps, project, companyId, userId, rawPath)
    appendAudit(deps.db, {
      companyId,
      actorUserId: userId,
      action: 'local_project.file_delete',
      resourceType: 'local_project',
      resourceId: project.id,
      result: 'success',
      detail: { path: deleted.path, type: deleted.type, files: deleted.files, size: deleted.size },
      ip: req.ip,
    })
    return ok({
      path: deleted.path,
      deleted: true,
      type: deleted.type,
      files: deleted.files,
      size: deleted.size,
      undoId: deleted.undoId,
    })
  })

  /**
   * 网页端只读浏览用：按字节把项目里的一个文件原样下发（图片、字体等拿不到文本的内容）。
   * 与文本/Office/PDF 预览同一条读文件通道，因此绑设备的项目读的也是那台电脑上的文件。
   */
  app.get<{
    Params: { id: string }
    Querystring: { path?: string }
  }>('/api/local-projects/:id/raw', async (req, reply) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    const project = getLocalProject(deps.db, companyId, userId, req.params.id)
    if (!project) throw new EabError(EC.NOT_FOUND, '项目不存在或已删除')
    const rawPath = String(req.query.path ?? '').trim()
    if (!rawPath) throw new EabError(EC.VALIDATION, '缺少文件路径')
    const file = await readProjectBinary(deps, project, companyId, userId, rawPath, {
      preferLocalDisk: canReadProjectOnServer(deps, companyId, userId, project),
    })
    if (file.size > RAW_FILE_MAX_BYTES) {
      throw new EabError(EC.VALIDATION, `文件超过 ${RAW_FILE_MAX_BYTES / 1024 / 1024} MB，请用默认应用打开`)
    }
    const ext = extname(rawPath).toLowerCase()
    reply.header('cache-control', 'no-store')
    reply.header('x-content-type-options', 'nosniff')
    reply.type(PREVIEW_MIME[ext] || 'application/octet-stream')
    return reply.send(file.buffer)
  })

  /**
   * Office 文档内嵌预览：把 docx / xlsx / pptx 拆成「标题、段落、表格、单元格、幻灯片文字」，
   * 让文件浏览器点开就能看，不必弹到 Word 里再回来。
   * 只读、只给本人、只解析前若干元素；图片、字体、页眉页脚和版式不在这一层。
   */
  app.get<{
    Params: { id: string }
    Querystring: { path?: string }
  }>('/api/local-projects/:id/office', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    const project = getLocalProject(deps.db, companyId, userId, req.params.id)
    if (!project) throw new EabError(EC.NOT_FOUND, '项目不存在或已删除')
    const rawPath = String(req.query.path ?? '').trim()
    if (!rawPath) throw new EabError(EC.VALIDATION, '缺少文件路径')
    const ext = extname(rawPath).slice(1).toLowerCase()
    if (!isOfficePreviewExt(ext)) throw new EabError(EC.VALIDATION, '这个格式不支持内嵌预览')
    const file = await readProjectBinary(deps, project, companyId, userId, rawPath, {
      preferLocalDisk: canReadProjectOnServer(deps, companyId, userId, project),
    })
    if (file.size > OFFICE_PREVIEW_MAX_BYTES) {
      throw new EabError(EC.VALIDATION, `文档超过 ${OFFICE_PREVIEW_MAX_BYTES / 1024 / 1024} MB，请用默认应用打开`)
    }
    let preview
    try {
      preview = buildOfficePreview(file.buffer, ext)
    } catch (error) {
      throw new EabError(EC.VALIDATION, (error as Error)?.message || '这个文档打不开')
    }
    return ok({
      project: {
        id: project.id,
        name: project.name,
        rootPath: project.rootPath,
      },
      path: file.path,
      name: file.name,
      size: file.size,
      updatedAt: file.updatedAt,
      preview,
    })
  })

  /**
   * PDF 单页渲染：服务端出 PNG，界面一次拿一页。
   * 走同一套「读项目二进制」通道，因此绑设备的项目读的是那台电脑上的真实文件。
   */
  app.get<{
    Params: { id: string }
    Querystring: { path?: string; page?: string }
  }>('/api/local-projects/:id/pdf', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    const project = getLocalProject(deps.db, companyId, userId, req.params.id)
    if (!project) throw new EabError(EC.NOT_FOUND, '项目不存在或已删除')
    const rawPath = String(req.query.path ?? '').trim()
    if (!rawPath) throw new EabError(EC.VALIDATION, '缺少文件路径')
    if (extname(rawPath).slice(1).toLowerCase() !== 'pdf') throw new EabError(EC.VALIDATION, '只有 PDF 可以按页渲染')
    const file = await readProjectBinary(deps, project, companyId, userId, rawPath, {
      preferLocalDisk: canReadProjectOnServer(deps, companyId, userId, project),
    })
    if (file.size > PDF_PREVIEW_MAX_BYTES) {
      throw new EabError(EC.VALIDATION, `PDF 超过 ${PDF_PREVIEW_MAX_BYTES / 1024 / 1024} MB，请用默认应用打开`)
    }
    // 缓存键带上 mtime：外部改过文件就重建文档，不会拿旧页面糊弄人。
    const key = `${project.id}:${file.path}:${Math.trunc(file.updatedAt)}`
    let view
    try {
      view = await renderPdfPage(file.buffer, key, Number(req.query.page) || 1)
    } catch (error) {
      throw new EabError(EC.VALIDATION, (error as Error)?.message || '这个 PDF 打不开')
    }
    return ok({
      project: {
        id: project.id,
        name: project.name,
        rootPath: project.rootPath,
      },
      path: file.path,
      name: file.name,
      size: file.size,
      updatedAt: file.updatedAt,
      ...view,
    })
  })

  app.get<{
    Params: { id: string }
    Querystring: { path?: string; depth?: string; limit?: string }
  }>('/api/local-projects/:id/files', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    const project = getLocalProject(deps.db, companyId, userId, req.params.id)
    if (!project) throw new EabError(EC.NOT_FOUND, '项目不存在或已删除')
    const listing = await listProjectEntries(deps, project, companyId, userId, req.query.path ?? '', {
      depth: req.query.depth === undefined ? 1 : Number(req.query.depth),
      limit: req.query.limit === undefined ? 200 : Number(req.query.limit),
    })
    return ok({
      project: {
        id: project.id,
        name: project.name,
        rootPath: project.rootPath,
        mode: project.mode,
      },
      ...listing,
    })
  })

  /**
   * 网页端项目内网页文件预览：按原目录结构把静态资源吐出来，页面里的 `css/x.css`、
   * `js/main.js`、图片才能跟着加载。桌面端走 `eab-preview://` 原生标签页，网页端只能走这里。
   * 只读、只给本人、只给服务端本机确实放着一份的项目；返回的 HTML 用 sandbox CSP 隔离，
   * 页面脚本能跑，但拿不到本工作台的会话与接口。
   */
  app.get<{
    Params: { id: string; '*': string }
  }>('/api/local-projects/:id/preview/*', async (req, reply) => {
    const wantsHtml = String(req.headers.accept || '').includes('text/html')
    try {
      const ticketOwner = ticketOwnerOf(req)
      if (ticketOwner && ticketOwner.projectId !== req.params.id) {
        throw new EabError(EC.FORBIDDEN, '预览票据与项目不匹配')
      }
      const owner = ticketOwner ?? ownerOf(req)
      const { actor, companyId, userId } = owner
      requireScope(actor.subject, SC.LOCAL_SPACE_READ)
      if (ticketOwner?.fromQuery) {
        // 票据落成 path 级 Cookie，页面里的相对资源请求才带得上身份。
        reply.header(
          'set-cookie',
          `eab_preview_ticket=${encodeURIComponent(
            String(((req.query ?? {}) as Record<string, unknown>).pt ?? ''),
          )}; Path=/api/local-projects/${req.params.id}/preview/; HttpOnly; SameSite=Lax; Max-Age=600`,
        )
      }
      const project = getLocalProject(deps.db, companyId, userId, req.params.id)
      if (!project) throw new EabError(EC.NOT_FOUND, '项目不存在或已删除')
      if (!canReadProjectOnServer(deps, companyId, userId, project)) {
        throw new EabError(EC.CONFLICT, '这个项目不在服务端这台电脑上', {
          hint: '网页端只能预览服务端所在电脑上的项目文件；其它电脑的项目请用 EAB 桌面端打开。',
        })
      }
      const relPath = decodeURIComponent(req.params['*'] || '')
      if (!relPath) throw new EabError(EC.VALIDATION, '缺少文件路径')
      const target = resolveLocalProjectPath(project, relPath)
      if (!existsSync(target) || !statSync(target).isFile()) {
        throw new EabError(EC.NOT_FOUND, `项目文件不存在：${relPath}`)
      }
      const ext = extname(target).toLowerCase()
      const mime = PREVIEW_MIME[ext] || 'application/octet-stream'
      reply.header('cache-control', 'no-store')
      reply.header('x-content-type-options', 'nosniff')
      if (mime.startsWith('text/html')) {
        // 预览页与工作台同源，样式/脚本要带 cookie 才拿得到，所以不能加 sandbox（加过：CSS 直接 401 掉、页面变纯文本）。
        // 改用“关掉所有对外出口”的 CSP：不发请求、不嵌外部框架、不提交表单，页面本体照常跑。
        reply.header(
          'content-security-policy',
          [
            "default-src 'self' data: blob:",
            "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            "font-src 'self' data:",
            "media-src 'self' data: blob:",
            "connect-src 'none'",
            "frame-src 'none'",
            "object-src 'none'",
            "base-uri 'self'",
            "form-action 'none'",
          ].join('; '),
        )
      }
      reply.type(mime)
      return reply.send(readFileSync(target))
    } catch (err) {
      if (!wantsHtml) throw err
      const message = err instanceof EabError ? err.message : '预览失败'
      const hint = err instanceof EabError ? String(err.hint || '') : ''
      reply.type('text/html; charset=utf-8')
      return reply.code(200).send(previewErrorPage(message, hint))
    }
  })
}
