/**
 * 项目 REST 接口（本地文件夹工作空间）。
 * 新项目只允许桌面端创建：服务端不接收网页手填路径，而是校验桌面设备在线后，
 * 让桌面端在它自己的电脑上校验目录，再把真实路径登记回来。
 */
import type { FastifyInstance } from 'fastify'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname } from 'node:path'
import { hostname } from 'node:os'
import { EC, EabError, SC } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok, requireScope } from '../http.js'
import { resolveActor } from '../session.js'
import { assertDesktopOrigin } from '../desktop-bridge.js'
import { assertChatPrimaryWritable } from '../chat-primary-guard.js'
import { describeDesktopRoot, listProjectEntries, readProjectText } from '../project-files.js'
import {
  createLocalProject,
  deleteLocalProject,
  getLocalProject,
  listLocalProjects,
  resolveLocalProjectPath,
  updateLocalProject,
} from '../local-project.js'

/**
 * 服务端与项目绑定的桌面端在同一台电脑时，网页预览直接读本地磁盘。
 * 这避免了“网页端看自己电脑的文件”还要绕桌面桥排队，任务执行中尤其容易等满 30 秒。
 * 只有设备名与当前主机名一致时才走这条快路径，避免远程服务端误读同名路径。
 */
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
) {
  return {
    id: project.id,
    name: project.name,
    rootPath: project.rootPath,
    rootRealPath: project.rootRealPath,
    mode: project.mode,
    allowSensitive: project.allowSensitive,
    deviceId: project.deviceId,
    deviceName,
    deviceOnline: online,
    instructions: project.instructions,
    cloudRefs: project.cloudRefs,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    lastUsedAt: project.lastUsedAt,
  }
}

export function registerLocalProjectRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const ownerOf = (req: Parameters<typeof resolveActor>[2]) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    return { actor, companyId: actor.subject.companyId, userId: actor.person.id }
  }

  app.get('/api/local-projects', async (req) => {
    const { actor, companyId, userId } = ownerOf(req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    return ok({
      projects: await Promise.all(
        listLocalProjects(deps.db, companyId, userId).map(async (project) =>
          projectPublicView(
            project,
            await deps.desktopBridge?.isOnlineAsync(companyId, userId, project.deviceId) === true,
            deviceNameOf(deps, companyId, userId, project.deviceId),
          ),
        ),
      ),
    })
  })

  app.post<{
    Body: {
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
    deleteLocalProject(deps.db, companyId, userId, req.params.id, deps.backends?.chatTxStore)
    appendAudit(deps.db, {
      companyId,
      actorUserId: userId,
      action: 'local_project.delete',
      resourceType: 'local_project',
      resourceId: req.params.id,
      result: 'success',
      detail: { rootPath: project.rootPath, note: '只解除绑定，不删除磁盘文件' },
      ip: req.ip,
    })
    return ok({ deleted: true })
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
      const { actor, companyId, userId } = ownerOf(req)
      requireScope(actor.subject, SC.LOCAL_SPACE_READ)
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
