/**
 * Fastify 装配（T-04）。
 *
 * 这一层只做三件事：
 * 1. 统一响应信封（成功 `{ok:true,data}` / 失败 `{ok:false,code,...}`，见 domain 的 EabError）
 * 2. 统一错误处理（永远不把裸 Error / 500 细节暴露给页面）
 * 3. 静态页面（开发期直接读盘，改页面刷新即可，不需要构建）
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import multipart from '@fastify/multipart'
import websocket from '@fastify/websocket'
import { EC, EabError, toEabError } from '@eab/domain'
import type { ServerDeps } from './deps.js'
import { createChatCapacity } from './chat/chat-capacity.js'
import { processLogStream, resolveLogDir } from './log/log-sink.js'
import { API_CONTRACT_VERSION, readVersion } from './http.js'
import { buildSecurityHeaders, requestIsSecure } from './security-headers.js'
import { hasConsoleSession, configureConsoleAuth, memberSessionFromRequest } from './console/console-auth.js'
import { readConsoleMemberSession } from './console/console-member-session.js'
import { hasAnyConsolePagePermission } from './console/console-permissions.js'
import { enforceConsoleMemberAccess } from './console/console-guard.js'
import { registerConsoleAccessRoutes } from './routes/console-access.js'
import { initChatEventBridge } from './chat/chat-events.js'
import { initRealtimeControl } from './runtime/realtime-control.js'
import { getBackendRuntime } from './backends/runtime.js'
import { configureDingTalkClarifyCardStore } from './dingtalk/dingtalk-card.js'
import { createDingTalkClarifyCardStore } from './dingtalk/dingtalk-clarify-store.js'
import { readSessionUserId } from './auth/employee-session.js'
import { findActivePerson } from './auth/session.js'
import { registerAdminRoutes } from './routes/admin.js'
import { registerAuthRoutes } from './routes/auth.js'
import { registerBootRoutes } from './routes/boot.js'
import { registerBrowserRoutes } from './routes/browser.js'
import { registerDesktopDownloadRoutes } from './routes/desktop-download.js'
import { registerMobileAppRoutes } from './routes/mobile-app.js'
import { registerMobileUploadRoutes } from './routes/mobile-upload.js'
import { registerChatSearchRoutes } from './routes/chat-search.js'
import { registerChatSyncRoutes } from './routes/chat-sync.js'
import { registerConsoleDesktopReleaseRoutes } from './routes/console-desktop-releases.js'
import { registerChannelRoutes } from './routes/channel.js'
import { registerChatRoutes } from './routes/chat.js'
import { registerVoiceDuplexRoutes } from './routes/voice-duplex.js'
import { registerChatDraftRoutes } from './routes/chat-draft.js'
import { registerVoiceSpeculateRoutes } from './routes/voice-speculate.js'
import { registerChatShareRoutes } from './routes/chat-share.js'
import { registerWorkTaskRoutes } from './routes/work-tasks.js'
import { registerContentRoutes } from './routes/content.js'
import { registerLocalProjectRoutes } from './routes/local-projects.js'
import { registerDesktopBridgeRoutes } from './routes/desktop-bridge.js'
import { registerDesktopObserveRoutes } from './routes/desktop-observe.js'
import { registerDesktopLeaseRoutes } from './routes/desktop-lease.js'
import { leaseIssuerFor } from './capability/capability-lease.js'
import { createDesktopBridgeHub } from './desktop/desktop-bridge.js'
import { registerConsoleRoutes } from './routes/console.js'
import { registerConsoleDatabaseRoutes } from './routes/console-databases.js'
import { registerConsoleMcpRoutes } from './routes/console-mcp.js'
import { registerConsoleRemoteBotRoutes } from './routes/console-remote-bots.js'
import { registerConnectorRoutes } from './routes/connectors.js'
import { registerMyMcpRoutes } from './routes/my-mcp.js'
import { registerMyExpertRoutes } from './routes/my-experts.js'
import { registerConnectorConnectionRoutes } from './routes/connector-connections.js'
import { registerConnectorOAuthRoutes } from './routes/connector-oauth.js'
import { registerConsoleConnectorRoutes } from './routes/console-connectors.js'
import { registerExpertRoutes } from './routes/experts.js'
import { registerConsoleA2ARoutes } from './routes/console-a2a.js'
import { registerConsoleExpertRoutes } from './routes/console-experts.js'
import { registerA2AInboundRoutes } from './routes/a2a-inbound.js'
import { registerConsoleOnlyOfficeRoutes } from './routes/console-onlyoffice.js'
import { registerConsoleScheduleRoutes } from './routes/console-schedules.js'
import { registerKbRoutes } from './routes/kb.js'
import { registerMemoryRoutes } from './routes/memory.js'
import { registerOrgRoutes } from './routes/org.js'
import { registerOrgSyncRoutes } from './routes/org-sync.js'
import { registerPermissionRoutes } from './routes/permissions.js'
import { registerPluginRoutes } from './routes/plugins.js'
import { registerMarketplaceRoutes } from './marketplace/routes.js'
import { registerQuotaRoutes } from './routes/quota.js'
import { registerSettingsRoutes } from './routes/settings.js'
import { registerScheduleRoutes } from './routes/schedules.js'
import { registerSkillRoutes } from './routes/skills.js'
import { registerSystemRoutes } from './routes/system.js'
import { registerToolRoutes } from './routes/tools.js'
import { registerUpdateRoutes } from './routes/update.js'
import { registerWorkspaceRoutes } from './routes/workspace.js'

const CONTENT_TYPES: Record<string, string> = {
  'index.html': 'text/html; charset=utf-8',
  'admin-gate.html': 'text/html; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'app.css': 'text/css; charset=utf-8',
  'theme.css': 'text/css; charset=utf-8',
  'theme.js': 'text/javascript; charset=utf-8',
  'brand.js': 'text/javascript; charset=utf-8',
  'boot-splash.css': 'text/css; charset=utf-8',
  'boot-splash.js': 'text/javascript; charset=utf-8',
  'chat.html': 'text/html; charset=utf-8',
  'chat.js': 'text/javascript; charset=utf-8',
  'voice-pcm-player-worklet.js': 'text/javascript; charset=utf-8',
  'chat.css': 'text/css; charset=utf-8',
  'm-relay.html': 'text/html; charset=utf-8',
  'plugin-host.html': 'text/html; charset=utf-8',
  'plugin-kernel.html': 'text/html; charset=utf-8',
  'dsh-runtime.js': 'text/javascript; charset=utf-8',
  'vendor/react.production.min.js': 'text/javascript; charset=utf-8',
  'vendor/react-dom.production.min.js': 'text/javascript; charset=utf-8',
  'vendor/pbkdf2-sha256.js': 'text/javascript; charset=utf-8',
}

/** 静态文件按扩展名兜底；显式表优先，避免新增 lab 文件时反复补白名单。 */
const EXTENSION_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
}

/** 服务面：员工对话页 / 管理控制台。`all` 只给测试与老装配用。 */
export type AppSurface = 'all' | 'chat' | 'console'

function isPath(path: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => path === prefix || path.startsWith(prefix))
}

/**
 * 两个端口不是"同一个服务换了个 URL"，而是两套入口：
 * - 对话端口不暴露任何 `/api/console/*` 与管理页；
 * - 管理端口不暴露 `/chat`、员工对话接口、记忆、工作区。
 * 这样即使浏览器同时有两个 Cookie，也不会从对话页调到管理接口。
 */
function installSurfaceGuard(app: FastifyInstance, surface: AppSurface): void {
  if (surface === 'all') return
  const consoleOnly = ['/admin', '/admin.html', '/app.js', '/api/console']
  const chatOnly = ['/chat', '/chat.html', '/chat.js', '/chat.css', '/api/chat', '/api/work-tasks', '/api/browser', '/api/content', '/api/memories', '/api/workspace', '/api/local-projects', '/api/desktop/bridge', '/api/schedules', '/api/auth']
  app.addHook('onRequest', async (req, reply) => {
    const path = (req.raw.url ?? '').split('?')[0] ?? ''
    if (surface === 'chat' && isPath(path, consoleOnly)) {
      return reply.code(404).send({
        ok: false,
        code: 'EAB_NOT_FOUND',
        message: `这是员工对话端口，不提供管理接口：${req.method} ${path}。管理控制台请访问另一个端口。`,
      })
    }
    if (surface === 'console' && isPath(path, chatOnly)) {
      return reply.code(404).send({
        ok: false,
        code: 'EAB_NOT_FOUND',
        message: `这是管理控制台端口，不提供员工对话入口：${req.method} ${path}。员工工作台请访问另一个端口。`,
      })
    }
  })
}

/**
 * 移动壳的跨源许可（2026-12-11）。
 *
 * UI 打包在 APK 里，页面自身的源是 `https://localhost` / `capacitor://localhost`，
 * 调服务器接口属于跨源，必须显式放行；白名单只收壳自己的源，不能用 `*`。
 * `null` 只在开发预览开启时放行，方便 file:// 起的自动化测试。
 */
const SHELL_ORIGINS = [
  'https://localhost',
  'http://localhost',
  'capacitor://localhost',
  'ionic://localhost',
  // 桌面端新渲染层走 Electron 自定义标准协议，页面源固定为 app://eab。
  'app://eab',
]

function installShellCors(app: FastifyInstance, deps: ServerDeps): void {
  /**
   * 壳的源有两种写法：Capacitor 固定 `https://localhost`，
   * 本机联调时端口不固定（`http://localhost:5500`），所以按主机名认，不按整串比。
   */
  const isShellOrigin = (origin: string): boolean => {
    if (SHELL_ORIGINS.includes(origin)) return true
    if (/^(capacitor|ionic):\/\/localhost$/u.test(origin)) return true
    const m = /^(https?):\/\/(localhost|127\.0\.0\.1)(?::\d+)?$/u.exec(origin)
    return Boolean(m)
  }
  app.addHook('onRequest', async (req, reply) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : ''
    if (!origin) return
    const allowed = isShellOrigin(origin) || (deps.config.devAuth && origin === 'null')
    if (!allowed) return
    const corsHeaders: Record<string, string> = {
      'access-control-allow-origin': origin,
      vary: 'origin',
      'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      // x-eab-device / x-eab-desktop 必须在这里：少了它们，壳里带设备号或桌面来源标记的请求
      // 会在预检被拦成 Failed to fetch；新建本地项目正好两个头都带。
      'access-control-allow-headers':
        'authorization, content-type, x-eab-client, x-eab-client-version, x-eab-mobile-token, x-eab-device, x-eab-desktop, x-eab-desktop-device, x-eab-observe-control',
      // 音频流的采样率、音色方案指纹都靠响应头回传；没 expose 的话跨源 fetch 读不到，
      // 会静默掉回默认 24kHz、缓存永远分不清音色。
      'access-control-expose-headers':
        'x-eab-api-version, x-eab-version, x-audio-sample-rate, x-audio-channels, x-audio-format, x-tts-scheme',
      'access-control-max-age': '600',
      // Chromium 的 Private Network Access：壳页面在内网地址上请求同一内网的服务时，
      // 预检会带上 Access-Control-Request-Private-Network，不回这个头请求就被拦成 Failed to fetch。
      'access-control-allow-private-network': 'true',
    }
    for (const [name, value] of Object.entries(corsHeaders)) reply.header(name, value)
    /**
     * SSE、音频这些接口是 hijack 之后直接 `reply.raw.writeHead(...)` 的，
     * Fastify 这一层加的头根本不会出现在响应里，跨源读流就会被拦成 Failed to fetch。
     * 所以在这里把 raw 的 writeHead 包一层，保证流式响应也带上同一套头。
     */
    const raw = reply.raw as unknown as {
      writeHead: ((code: number, headers?: unknown, ...rest: unknown[]) => unknown) & { __eabCors?: boolean }
    }
    if (!raw.writeHead.__eabCors) {
      const original = raw.writeHead.bind(raw)
      const patched = (code: number, headers?: unknown, ...rest: unknown[]) => {
        if (headers && typeof headers === 'object') {
          return original(code, { ...corsHeaders, ...(headers as Record<string, string>) }, ...rest)
        }
        return original(code, headers, ...rest)
      }
      ;(patched as unknown as { __eabCors?: boolean }).__eabCors = true
      raw.writeHead = patched
    }
    // 预检不落到业务路由，也不会碰身份解析
    if (req.method === 'OPTIONS') return reply.code(204).send()
  })
}

/**
 * 大请求体在 Fastify 解析前就按 Content-Length 记账，避免几十个 60MB 附件
 * 同时被读进内存。预算按“声明大小之和”粗算；base64/JSON 的实际开销更高，
 * 所以这里故意留了余量。
 */
function installBodyBudgetGuard(app: FastifyInstance, deps: ServerDeps): void {
  const budgetBytes = (deps.config.maxInflightBodyMb ?? 256) * 1024 * 1024
  let inflightBytes = 0
  const reservations = new WeakMap<FastifyRequest, () => void>()

  app.addHook('onRequest', async (req, reply) => {
    // 桌面安装包是流式直写磁盘，不进入内存预算；其它 JSON / 附件上传仍按原预算限制。
    if (req.method === 'POST' && req.url.startsWith('/api/console/desktop-releases')) return
    const header = req.headers['content-length']
    if (header === undefined) return
    const bytes = Number(Array.isArray(header) ? header[0] : header)
    if (!Number.isFinite(bytes) || bytes <= 0) return
    if (bytes > budgetBytes || inflightBytes + bytes > budgetBytes) {
      throw new EabError(EC.RATE_LIMITED, '当前同时上传或提交的数据太多，请稍后重试', {
        hint: `同时在内存中的请求体预算约 ${Math.round(budgetBytes / 1024 / 1024)}MB`,
        details: { inflightBytes, requestBytes: bytes, budgetBytes },
      })
    }

    inflightBytes += bytes
    let released = false
    const release = () => {
      if (released) return
      released = true
      inflightBytes = Math.max(0, inflightBytes - bytes)
    }
    reservations.set(req, release)
    // 客户端中途断开时 onResponse 不一定触发，这里兜底。
    reply.raw.once('close', release)
  })

  app.addHook('onResponse', async (req) => {
    reservations.get(req)?.()
  })
}

function servePublic(name: string, reply: FastifyReply, cacheControl = 'no-store'): FastifyReply {
  const publicDir = process.env.EAB_PUBLIC_DIR || fileURLToPath(new URL('../public', import.meta.url))
  const body = readFileSync(join(publicDir, name))
  reply.type(CONTENT_TYPES[name] ?? EXTENSION_CONTENT_TYPES[extname(name)] ?? 'application/octet-stream')
  reply.header('cache-control', cacheControl)
  return reply.send(body)
}

/**
 * PDF.js 由服务端自托管，避免预览依赖外网 CDN。
 * 只放行渲染真正需要的构建产物、CMap、标准字体、WASM 和 ICC，不把 node_modules 变成通配静态站。
 */
const requireFromServer = createRequire(import.meta.url)
let pdfjsDistRoot = ''
const PDFJS_ASSET_RE =
  /^(?:build\/pdf(?:\.worker)?(?:\.min)?\.mjs|cmaps\/[A-Za-z0-9._-]+\.bcmap|standard_fonts\/[A-Za-z0-9._-]+\.(?:pfb|ttf|otf)|wasm\/[A-Za-z0-9._-]+\.(?:wasm|js)|iccs\/[A-Za-z0-9._-]+\.icc)$/u

function servePdfjsAsset(asset: string, reply: FastifyReply): FastifyReply {
  if (!PDFJS_ASSET_RE.test(asset)) {
    return reply.code(404).send({ ok: false, code: 'EAB_NOT_FOUND', message: 'unknown pdfjs asset' })
  }
  if (!pdfjsDistRoot) pdfjsDistRoot = dirname(requireFromServer.resolve('pdfjs-dist/package.json'))
  let body: Buffer
  try {
    body = readFileSync(join(pdfjsDistRoot, asset))
  } catch {
    return reply.code(404).send({ ok: false, code: 'EAB_NOT_FOUND', message: 'unknown pdfjs asset' })
  }
  const ext = extname(asset).toLowerCase()
  const type =
    ext === '.mjs' || ext === '.js'
      ? 'text/javascript; charset=utf-8'
      : ext === '.wasm'
        ? 'application/wasm'
        : ext === '.pfb'
          ? 'application/x-font-type1'
          : ext === '.ttf'
            ? 'font/ttf'
            : ext === '.otf'
              ? 'font/otf'
              : ext === '.icc'
                ? 'application/vnd.iccprofile'
                : 'application/octet-stream'
  reply.type(type)
  reply.header('cache-control', 'private, max-age=3600, must-revalidate')
  return reply.send(body)
}

/** 只允许读取 lab 自己的静态目录，避免把整个 public 变成通配静态站。 */
function serveKernelVendor(file: string, reply: FastifyReply): FastifyReply {
  if (!/^[A-Za-z0-9._-]+\.(?:js|css)$/u.test(file)) {
    return reply.code(404).send({ ok: false, code: 'EAB_NOT_FOUND', message: 'unknown kernel asset' })
  }
  // 内核 vendor 是共享静态资源：每次都 no-store 会让每个插件 iframe 重新下载
  // primitives.js（约 4.2MB）和 CSS，点击插件页面时体感就是“一直在准备内核”。
  // 用私有缓存 + 1 小时有效期；插件页/控制台 HTML 仍保持 no-store。
  return servePublic(`vendor/dsh-kernel/${file}`, reply, 'private, max-age=3600, must-revalidate')
}

function toChat(req: FastifyRequest, reply: FastifyReply): FastifyReply {
  const raw = req.query as Record<string, unknown> | undefined
  const as = typeof raw?.as === 'string' && raw.as ? raw.as : ''
  const target = as ? `/chat?as=${encodeURIComponent(as)}` : '/chat'
  reply.header('cache-control', 'no-store')
  return reply.redirect(target, 302)
}

/** 控制台页面门：平台超管会话，或已开通后台页面权限的公司成员。 */
function consoleAuthorized(req: FastifyRequest, db: ServerDeps['db']): boolean {
  if (hasConsoleSession(req)) return true
  if (!memberSessionFromRequest(req)) return false
  const session = readConsoleMemberSession(db, req)
  if (!session) return false
  return hasAnyConsolePagePermission(db, session.companyId, session.userId)
}

/**
 * 设计验收 / 内核原型 lab 页门禁：只对已授权后台身份开放。
 * 这类页面是内部验收原型，不面向员工；未授权一律 404，不回登录门页，避免暴露原型入口。
 */
function labPageGate(
  req: FastifyRequest,
  reply: FastifyReply,
  db: ServerDeps['db'],
): FastifyReply | null {
  if (consoleAuthorized(req, db)) return null
  return reply.code(404).send({ ok: false, code: 'EAB_NOT_FOUND', message: '接口不存在' })
}

/**
 * 插件页入口门。
 * 插件页是独立 HTML，不能只靠前端传的 `scope`：直接打开时也必须按
 * 员工 Cookie 或控制台 Cookie 校验；未登录的 scope 分别回员工登录页 /
 * 管理员登录门，已登录但身份不匹配的返回 403，不泄露另一身份的插件数据。
 */
function pluginPageGate(
  req: FastifyRequest,
  reply: FastifyReply,
  config: { companyId: string },
  db: ServerDeps['db'],
): FastifyReply {
  const query = (req.query ?? {}) as Record<string, unknown>
  const scope = typeof query.scope === 'string' ? query.scope : 'console'
  const company = typeof query.company === 'string' ? query.company : ''
  if (company && company !== config.companyId) {
    return reply
      .code(403)
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send('<!doctype html><meta charset="utf-8"><title>插件页不可用</title><p>插件页不属于当前公司。</p>')
  }
  if (scope !== 'user') {
    return consoleAuthorized(req, db) ? servePublic('plugin-kernel.html', reply) : servePublic('admin-gate.html', reply)
  }
  const sessionUserId = readSessionUserId(db, req)
  if (!sessionUserId) {
    const loginQuery = company
      ? `?company=${encodeURIComponent(company)}&login=1`
      : '?login=1'
    reply.header('cache-control', 'no-store')
    return reply.redirect(`/chat${loginQuery}`, 302)
  }
  const person = findActivePerson(db, sessionUserId)
  if (!person || person.companyId !== config.companyId) {
    return reply
      .code(403)
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send('<!doctype html><meta charset="utf-8"><title>插件页不可用</title><p>当前员工身份不能打开该插件页。</p>')
  }
  const requestedAs = typeof query.as === 'string' ? query.as : ''
  if (requestedAs && requestedAs !== sessionUserId) {
    return reply
      .code(403)
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send('<!doctype html><meta charset="utf-8"><title>插件页不可用</title><p>插件页身份与当前登录身份不一致。</p>')
  }
  return servePublic('plugin-kernel.html', reply)
}

export const MAX_ROUTE_PARAM_LENGTH = 1024

export function buildApp(deps: ServerDeps, surface: AppSurface = 'all'): FastifyInstance {
  // 控制台会话是签名 Cookie：先把当前管理员密码登记成签名密钥，
  // 这样多实例/重启后彼此的 Cookie 都认，改密码时旧 Cookie 自动失效。
  configureConsoleAuth(deps.config)
  // 钉钉答题卡状态落库：进程重启后旧卡仍能翻页/提交。
  configureDingTalkClarifyCardStore(createDingTalkClarifyCardStore(deps.db, deps.companyId))
  // 配了 Redis 的话，SSE 的实时事件同时跨实例广播；没配就是纯进程内。
  initChatEventBridge(getBackendRuntime()?.pubsub ?? null)
  // 「停止生成 / 取消 Agent 任务树」跨实例转发，同样只在接了 Redis 时生效。
  initRealtimeControl(getBackendRuntime()?.pubsub ?? null, deps.db)
  const httpsOptions = deps.config.tls
    ? {
        cert: readFileSync(deps.config.tls.certPath),
        key: readFileSync(deps.config.tls.keyPath),
        ...(deps.config.tls.caPath ? { ca: readFileSync(deps.config.tls.caPath) } : {}),
      }
    : undefined
  const localHost = hostname()
  const instanceId =
    (process.env.EAB_INSTANCE_ID ?? '').trim() || `${localHost}:${process.pid}`
  const logDir = resolveLogDir(deps.config)
  const app = Fastify({
    logger: {
      level: deps.config.logLevel,
      stream: processLogStream(deps.config),
      base: {
        pid: process.pid,
        hostname: localHost,
        instance: instanceId,
        role: deps.config.serverRole ?? 'all',
        logDir,
      },
      timestamp: () => `,"time":"${new Date().toISOString()}"`,
    },
    // OnlyOffice 内容/回调令牌约 300+ 字符，Fastify 默认 100 会在进入路由前返回 414。
    routerOptions: { maxParamLength: MAX_ROUTE_PARAM_LENGTH },
    ...(httpsOptions ? { https: httpsOptions } : {}),
  })
  // 知识库文件上传走流式 multipart；单文件 50MB、单次 20 个，总量在路由里再按 200MB 兜底。
  app.register(multipart, {
    limits: {
      fileSize: 50 * 1024 * 1024,
      files: 20,
      fields: 20,
    },
  })
  // §284 语音双工要一条长连接。@fastify/websocket 的 onRoute 钩子只在它自己的封装作用域内生效：
  // 在顶层 app.get(..., { websocket: true }) 会被当成普通 HTTP 路由（handler 收到的是 req/reply，
  // 一调 socket.send 就 500）。所以插件和这条路由必须一起放进同一个 register 作用域。
  app.register(async (scope) => {
    await scope.register(websocket, { options: { maxPayload: 512 * 1024 } })
    registerVoiceDuplexRoutes(scope, bridgeDeps)
  })

  installSurfaceGuard(app, surface)
  installShellCors(app, deps)
  installBodyBudgetGuard(app, deps)
  // 成员后台会话的页面权限守卫：必须在所有 console 路由注册前挂上。
  app.addHook('onRequest', async (req) => enforceConsoleMemberAccess(req, deps))

  const runtimeDeps: ServerDeps = deps.chatCapacity
    ? deps
    : {
        ...deps,
        chatCapacity: createChatCapacity({
          maxConcurrent: deps.config.chatMaxConcurrent ?? 8,
          queueLimit: deps.config.chatQueueLimit ?? 100,
          queueTimeoutMs: deps.config.chatQueueTimeoutMs ?? 240_000,
          maxInFlightPerUser: deps.config.chatUserMaxInFlight ?? 0,
          messagesPerMinute: deps.config.chatUserMessagesPerMinute ?? 20,
          modelMaxConcurrent: deps.config.chatModelMaxConcurrent ?? 4,
          companyMaxConcurrent: deps.config.chatCompanyMaxConcurrent ?? deps.config.chatMaxConcurrent ?? 8,
        }),
      }
  // 文件桥是进程内长轮询调度器；缺省时自动创建，测试可直接注入替身。
  const bridgeDeps: ServerDeps = runtimeDeps.desktopBridge
    ? runtimeDeps
    : { ...runtimeDeps, desktopBridge: createDesktopBridgeHub() }
  // D10：桥任务也要带租约，桌面端才能把每个本地动作和 leaseId 对上
  bridgeDeps.desktopBridge?.attachLeaseIssuer(leaseIssuerFor(deps.config.dbPath))

  app.addHook('onSend', async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('x-eab-version', readVersion())
    reply.header('x-eab-api-version', API_CONTRACT_VERSION)
    // 安全头对所有响应生效（含 SSE 与静态资源）：以前只回版本号，
    // 控制台可被第三方 iframe 套壳、也没有任何注入缓解。
    const security = buildSecurityHeaders({
      secure: requestIsSecure(req.headers as Record<string, unknown>, req.protocol),
      // 钉钉扫码内嵌页要被桌面端 app://eab 的登录页 iframe 起来，单独放宽 frame-ancestors。
      embedFramable: req.url.startsWith('/auth/dingtalk-embed'),
    })
    for (const [name, value] of Object.entries(security)) {
      // 预览通道要按自己的策略下发（sandbox 隔离），否则会被这层统一 CSP 覆盖回去。
      if (name === 'content-security-policy' && reply.hasHeader(name)) continue
      reply.header(name, value)
    }
  })

  // 两端共用的启动层样式与控制器；只含视觉与状态机，不暴露配置或管理能力。
  app.get('/boot-splash.css', async (_req, reply) => servePublic('boot-splash.css', reply))
  app.get('/boot-splash.js', async (_req, reply) => servePublic('boot-splash.js', reply))
  // 两端共用的动效语言：token、组件协议与按需运行时。
  app.get('/ui-motion.css', async (_req, reply) => servePublic('ui-motion.css', reply))
  app.get('/ui-motion.js', async (_req, reply) => servePublic('ui-motion.js', reply))
  // 两端共用的浮层语言：Toast 语气/暂停态与锚定 Popconfirm。
  app.get('/ui-overlay.css', async (_req, reply) => servePublic('ui-overlay.css', reply))
  app.get('/ui-overlay.js', async (_req, reply) => servePublic('ui-overlay.js', reply))
  // D9 小窗形态：只是聊天页的紧凑皮肤与外壳脚本，不含任何数据接口。
  app.get('/launcher-embed.css', async (_req, reply) => servePublic('launcher-embed.css', reply))
  app.get('/launcher-embed.js', async (_req, reply) => servePublic('launcher-embed.js', reply))

  // ---- 页面 ----
  /**
   * 员工入口就是对话。`/` 不再落到管理控制台：
   * 员工登录后只应该看到对话页，组织/权限/渠道是服务器侧管理员的事（12.8）。
   */
  if (surface === 'all' || surface === 'chat') {
    app.get('/', async (req, reply) => toChat(req, reply))
    app.get('/index.html', async (req, reply) => toChat(req, reply))
    app.get('/chat', async (_req, reply) => servePublic('chat.html', reply))
    app.get('/chat.html', async (_req, reply) => servePublic('chat.html', reply))
    // R3-B0 只读共享查看页：页面公开，数据接口按登录账号和会话归属再校验。
    app.get('/observe', async (_req, reply) => servePublic('observe.html', reply))
    app.get('/observe.html', async (_req, reply) => servePublic('observe.html', reply))
    /**
     * 网页端只读工作空间：项目目录 + 文本 / 图片 / Office / PDF 预览。
     * 页面本身只是壳，真正取数的接口按员工身份与项目归属再校验一次。
     */
    app.get('/workspace', async (_req, reply) => {
      reply.header('cache-control', 'no-store')
      return servePublic('workspace.html', reply)
    })
    /**
     * 手机接力扫码页（D16）：唯一一个「不需要登录」的员工页面。
     * 它自己带着交接码去 /api/chat/relay/claim 换 cookie，换到 cookie 再跳到 /chat。
     */
    app.get('/m/relay', async (_req, reply) => servePublic('m-relay.html', reply))
    /**
     * 移动端页面已改为打包进 APK（2026-12-11）：服务端不再托管 /m，
     * 手机端 UI 随壳发布，这里只提供接口。
     * 下面这个探针就是壳判断"这台服务能不能用、版本够不够"的入口。
     */
    app.get('/api/mobile/hello', async (_req, reply) => {
      reply.header('cache-control', 'no-store')
      return {
        ok: true,
        data: {
          status: 'ok',
          version: readVersion(),
          mobileApi: 1,
          // 壳需要知道服务端支持哪些能力，避免"能连上但按下去报错"
          chat: true,
          tasks: true,
          stream: true,
        },
      }
    })
    app.get('/chat.js', async (_req, reply) => servePublic('chat.js', reply))
  app.get('/task-workspace.js', async (_req, reply) => servePublic('task-workspace.js', reply))
    // AudioWorklet 模块必须由同源脚本 URL 加载，不能塞进普通 JS 闭包。
    app.get('/voice-pcm-player-worklet.js', async (_req, reply) =>
      servePublic('voice-pcm-player-worklet.js', reply),
    )
    app.get('/chat.css', async (_req, reply) => servePublic('chat.css', reply))
    // 深/浅色主题在聊天页与控制台共用同一份令牌和开关脚本。
    app.get('/theme.css', async (_req, reply) => servePublic('theme.css', reply))
    app.get('/theme.js', async (_req, reply) => servePublic('theme.js', reply))
    // 控制台与对话页共用的品牌图标 / 标签文字渲染脚本。
    app.get('/brand.js', async (_req, reply) => servePublic('brand.js', reply))
    // 设计令牌与共享组件都在 app.css；对话页只读这份静态样式，不因此获得任何管理接口。
    app.get('/app.css', async (_req, reply) => servePublic('app.css', reply))
    // 知识库上传/流水线专用样式，只在控制台文档区使用。
    app.get('/kb-pipeline.css', async (_req, reply) => servePublic('kb-pipeline.css', reply))
    /** xterm.js 终端渲染资源：只放行终端需要的这几个文件。 */
    const xtermAssets = new Set(['xterm.js', 'xterm.css', 'addon-fit.js', 'LICENSE', 'addon-fit.LICENSE'])
    app.get<{ Params: { file: string } }>('/vendor/xterm/:file', async (req, reply) => {
      const file = req.params.file
      if (!xtermAssets.has(file)) {
        return reply.code(404).send({ ok: false, code: 'EAB_NOT_FOUND', message: 'unknown xterm asset' })
      }
      return servePublic(`vendor/xterm/${file}`, reply, 'private, max-age=3600, must-revalidate')
    })
    /** PDF 降级预览的 PDF.js 资源；只放行预览需要的文件。 */
    app.get<{ Params: { '*': string } }>('/vendor/pdfjs/*', async (req, reply) =>
      servePdfjsAsset(req.params['*'], reply),
    )
    /**
     * EAB OnlyOffice 插件静态资源。
     * 只放行插件自己的三个文件，不把 public 变成通配静态站；config.json 走
     * `/api/workspace/office/plugin/config` 动态签发，不在这里暴露。
     */
    const onlyOfficePluginAssets = new Set(['index.html', 'plugin.js', 'icon.png'])
    app.get<{ Params: { file: string } }>('/onlyoffice-plugin/:file', async (req, reply) => {
      const file = req.params.file
      if (!onlyOfficePluginAssets.has(file)) {
        return reply.code(404).send({ ok: false, code: 'EAB_NOT_FOUND', message: 'unknown onlyoffice plugin asset' })
      }
      return servePublic(`onlyoffice-plugin/${file}`, reply, 'no-store')
    })
    /**
     * 个人工作台的 DSH 插件页面宿主。
     * 页面本身不碰控制台接口：带 `scope=user` 时会走 `/api/my/plugins/:id/{host,rpc}`，
     * 所以员工端口也要能加载同一份 host 页与 React/DSH 运行时。
     */
    if (surface === 'chat') {
      app.get('/plugin-host.html', async (_req, reply) => servePublic('plugin-host.html', reply))
      app.get('/dsh-runtime.js', async (_req, reply) => servePublic('dsh-runtime.js', reply))
      app.get('/vendor/react.production.min.js', async (_req, reply) =>
        servePublic('vendor/react.production.min.js', reply, 'private, max-age=3600, must-revalidate'),
      )
      app.get('/vendor/react-dom.production.min.js', async (_req, reply) =>
        servePublic('vendor/react-dom.production.min.js', reply, 'private, max-age=3600, must-revalidate'),
      )
    }
  }

  // 前端口令派生库：对话页与控制台门页共用，两处 HTML 都引用它。
  app.get('/vendor/pbkdf2-sha256.js', async (_req, reply) =>
    servePublic('vendor/pbkdf2-sha256.js', reply, 'private, max-age=3600, must-revalidate'),
  )

  // 正式插件页：官方 Cordis + slots + renderer 内核；员工端与控制台共用同一份页面。
  // 入口必须校验对应 scope 的会话，不能只信查询参数里的 scope。
  app.get('/plugin-kernel.html', async (req, reply) =>
    pluginPageGate(req, reply, deps.config, deps.db),
  )
  app.get('/vendor/dsh-kernel/:file', async (req, reply) =>
    serveKernelVendor((req.params as { file: string }).file, reply),
  )

  /**
   * 管理控制台是服务器侧的管理面，不登录任何组织成员：
   * 有控制台口令才出页面，没有就先出"输入口令"的门（不是员工登录）。
   */
  if (surface === 'all' || surface === 'console') {
    const adminPage = async (req: FastifyRequest, reply: FastifyReply) =>
      consoleAuthorized(req, deps.db) ? servePublic('index.html', reply) : servePublic('admin-gate.html', reply)
    if (surface === 'console') app.get('/', async (_req, reply) => reply.redirect('/admin', 302))
    app.get('/admin', adminPage)
    app.get('/admin.html', adminPage)
    app.get('/app.js', async (_req, reply) => servePublic('app.js', reply))
    app.get('/app.css', async (_req, reply) => servePublic('app.css', reply))
    // 控制台概览专用的视觉收敛层，最后加载，避免被主题层通用卡片规则覆盖。
    app.get('/admin-refresh.css', async (_req, reply) => servePublic('admin-refresh.css', reply))
    app.get('/kb-pipeline.css', async (_req, reply) => servePublic('kb-pipeline.css', reply))
    app.get('/theme.css', async (_req, reply) => servePublic('theme.css', reply))
    app.get('/theme.js', async (_req, reply) => servePublic('theme.js', reply))
    app.get('/brand.js', async (_req, reply) => servePublic('brand.js', reply))
    // DSH 插件页面宿主：独立的 iframe 页面 + React UMD + DSH client 兼容运行时
    app.get('/plugin-host.html', async (_req, reply) => servePublic('plugin-host.html', reply))
    app.get('/dsh-runtime.js', async (_req, reply) => servePublic('dsh-runtime.js', reply))
    app.get('/vendor/react.production.min.js', async (_req, reply) =>
      servePublic('vendor/react.production.min.js', reply, 'private, max-age=3600, must-revalidate'),
    )
    app.get('/vendor/react-dom.production.min.js', async (_req, reply) =>
      servePublic('vendor/react-dom.production.min.js', reply, 'private, max-age=3600, must-revalidate'),
    )
    // 内部验收 / 原型 lab 页：仅后台授权身份可访问，对话端口不注册；未授权 404。
    app.get('/ui-motion-lab.html', async (req, reply) => {
      const denied = labPageGate(req, reply, deps.db)
      return denied ?? servePublic('ui-motion-lab.html', reply)
    })
    app.get('/ui-motion-lab.css', async (_req, reply) => servePublic('ui-motion-lab.css', reply))
    app.get('/ui-overlay-lab.html', async (req, reply) => {
      const denied = labPageGate(req, reply, deps.db)
      return denied ?? servePublic('ui-overlay-lab.html', reply)
    })
    app.get('/ui-overlay-lab.css', async (_req, reply) => servePublic('ui-overlay-lab.css', reply))
    app.get('/plugin-kernel-lab.html', async (req, reply) => {
      const denied = labPageGate(req, reply, deps.db)
      return denied ?? servePublic('plugin-kernel-lab.html', reply)
    })
  }

  // 品牌图标：手机端桌面图标与网页标签页来自同一份母版（assets/brand/eab-icon.svg），
  // 位图由 scripts/build-brand-icons.mjs 生成，这里只按白名单放行这几个文件。
  const brandIcons = ['favicon.svg', 'favicon-32.png', 'favicon-192.png', 'apple-touch-icon.png', 'app-icon-512.png']
  for (const file of brandIcons) {
    app.get(`/${file}`, async (_req, reply) => servePublic(file, reply, 'public, max-age=3600'))
  }
  app.get('/favicon.ico', async (_req, reply) => reply.code(204).send())

  // ---- API ----
  registerSystemRoutes(app, runtimeDeps)
  // A2A 入站只挂在员工端口：管理端口不暴露 Agent Card 和外部任务端点。
  if (surface !== 'console') registerA2AInboundRoutes(app, runtimeDeps)
  registerAuthRoutes(app, deps)
  registerBootRoutes(app, deps)
  registerOrgRoutes(app, deps)
  registerChannelRoutes(app, deps)
  registerOrgSyncRoutes(app, deps)
  registerPermissionRoutes(app, deps)
  registerKbRoutes(app, deps)
  registerChatRoutes(app, bridgeDeps)
  registerChatDraftRoutes(app, bridgeDeps)
  // D375 半句投机：桌面端半句没命中本地规则表时来问一步（只回白名单短动作，不执行）
  registerVoiceSpeculateRoutes(app, bridgeDeps)
  registerChatShareRoutes(app, bridgeDeps)
  registerWorkTaskRoutes(app, bridgeDeps)
  registerLocalProjectRoutes(app, bridgeDeps)
  registerDesktopBridgeRoutes(app, bridgeDeps)
  registerDesktopObserveRoutes(app, bridgeDeps)
  registerDesktopLeaseRoutes(app, bridgeDeps)
  if (surface !== 'console') registerContentRoutes(app, runtimeDeps)
  registerMemoryRoutes(app, deps)
  registerPluginRoutes(app, deps)
  registerSkillRoutes(app, deps)
  registerConnectorRoutes(app, deps)
  registerMyMcpRoutes(app, deps)
registerMyExpertRoutes(app, deps)
  registerMarketplaceRoutes(app, deps)
  registerConnectorConnectionRoutes(app, deps)
  registerConnectorOAuthRoutes(app, deps)
  registerExpertRoutes(app, deps)
  registerConsoleAccessRoutes(app, deps)
  registerConsoleRoutes(app, deps)
  registerConsoleDatabaseRoutes(app, deps)
  registerConsoleMcpRoutes(app, deps)
  registerConsoleRemoteBotRoutes(app, deps)
  registerConsoleConnectorRoutes(app, deps)
  registerConsoleA2ARoutes(app, deps)
registerConsoleExpertRoutes(app, deps)
  registerConsoleOnlyOfficeRoutes(app, deps)
  registerConsoleScheduleRoutes(app, deps)
  registerConsoleDesktopReleaseRoutes(app, deps)
  registerAdminRoutes(app, deps)
  registerQuotaRoutes(app, deps)
  registerSettingsRoutes(app, deps)
  registerUpdateRoutes(app, deps)
  registerScheduleRoutes(app, deps)
  registerWorkspaceRoutes(app, deps)
  registerBrowserRoutes(app, deps)
  registerDesktopDownloadRoutes(app, deps)
  registerMobileAppRoutes(app, deps)
  registerMobileUploadRoutes(app, deps)
  registerChatSearchRoutes(app, deps)
  registerChatSyncRoutes(app, deps)
  registerToolRoutes(app, bridgeDeps)

  app.setNotFoundHandler((req, reply) => {
    const err = new EabError(EC.NOT_FOUND, `接口不存在: ${req.method} ${req.url}`)
    reply.code(404).send(err.toEnvelope())
  })

  app.setErrorHandler((error, req, reply) => {
    const traceId = randomUUID()
    const eab = toEabError(error)
    if (eab.code === EC.INTERNAL) {
      req.log.error({ err: error, traceId }, '未预期的内部错误')
    } else {
      req.log.info({ code: eab.code, traceId, path: req.url }, '请求被拒绝')
    }
    reply.code(eab.httpStatus).header('x-trace-id', traceId).send(eab.toEnvelope(traceId))
  })

  return app
}

