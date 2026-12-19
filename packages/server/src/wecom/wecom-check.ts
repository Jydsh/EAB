/**
 * 企业微信渠道自检。
 *
 * 为什么需要它：企微回调是「加密 + 签名 + 5 秒 ack」的组合，
 * 任何一环配错（Secret、AgentId、EncodingAESKey、Token、公网地址、成员没绑）
 * 表现都一样——员工发消息，EAB 那边安静得像没收到。控制台必须能一次说清是哪一环。
 *
 * 自检只读不写：不发主动消息、不改配置；网络探测有 8 秒超时，结果缓存 60 秒。
 */
import type { ServerDeps } from '../deps.js'
import { resolveSecret } from '../auth/secrets.js'
import { decodeEncodingAesKey } from './wecom-crypt.js'

export interface WeComCheckItem {
  key: string
  label: string
  ok: boolean
  /** 通过时给“当前值”，失败时给“该怎么改” */
  detail: string
}

export interface WeComSetupCheck {
  checkedAt: number
  ok: boolean
  /** 只要有一项失败就压成一句话给按钮旁边用 */
  message: string
  items: WeComCheckItem[]
  issues: string[]
  appName: string | null
  corpId: string | null
  boundMembers: number
  callbackUrl: string
}

const WECOM_API = 'https://qyapi.weixin.qq.com/cgi-bin'
const TIMEOUT_MS = 8_000
const CACHE_MS = 60_000

let cache: { at: number; companyId: string; publicUrl: string; value: WeComSetupCheck } | null = null

interface ChannelRow {
  corp_id: string | null
  agent_id: string | null
  secret_ref: string | null
  encoding_aes_key_ref: string | null
  callback_token: string | null
  enabled: number | null
  status: string | null
}

function isPublicHttps(url: URL): boolean {
  if (url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase()
  if (host === 'localhost' || host === '0.0.0.0' || host === '[::1]' || host === '::1') return false
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return false
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false
  return true
}

/**
 * 跑一次企微自检。publicUrl 传控制台看到的 origin，用于判断回调地址能不能被企微访问到。
 */
export async function checkWeComSetup(
  deps: ServerDeps,
  options: { publicUrl?: string; force?: boolean } = {},
): Promise<WeComSetupCheck> {
  const now = Date.now()
  const companyId = deps.companyId
  const publicUrl = String(options.publicUrl ?? process.env.EAB_PUBLIC_URL ?? '').trim()
  if (!options.force && cache && cache.companyId === companyId && cache.publicUrl === publicUrl && now - cache.at < CACHE_MS) {
    return cache.value
  }

  const row = deps.db
    .prepare(
      `SELECT corp_id, agent_id, secret_ref, encoding_aes_key_ref, callback_token, enabled, status
         FROM channel_configs WHERE company_id = ? AND provider = 'wecom' LIMIT 1`,
    )
    .get(companyId) as ChannelRow | undefined

  const items: WeComCheckItem[] = []
  const issues: string[] = []
  const plug = (item: WeComCheckItem): void => {
    items.push(item)
    if (!item.ok) issues.push(item.detail)
  }

  const corpId = String(row?.corp_id ?? '').trim()
  const agentId = String(row?.agent_id ?? '').trim()
  const appSecret = row?.secret_ref ? String(resolveSecret(deps.config.dbPath, row.secret_ref) ?? '').trim() : ''
  const encodingAesKey = row?.encoding_aes_key_ref
    ? String(resolveSecret(deps.config.dbPath, row.encoding_aes_key_ref) ?? '').trim()
    : ''
  const callbackToken = String(row?.callback_token ?? '').trim()

  if (!row) {
    plug({
      key: 'channel',
      label: '渠道配置',
      ok: false,
      detail: '还没有保存企业微信渠道配置；先在上面的「配置接入」里填 CorpId、应用 Secret 和 AgentId。',
    })
    return finish(
      { items, issues, appName: null, corpId: null, boundMembers: 0, callbackUrl: '' },
      { companyId, publicUrl },
    )
  }

  // 1. CorpId：企微企业 ID 固定 ww 开头，18 位。
  plug({
    key: 'corp',
    label: '企业 CorpId',
    ok: /^ww[0-9a-zA-Z]{16}$/.test(corpId),
    detail: corpId
      ? `当前 ${corpId} 不是企微企业 ID 的形态（应以 ww 开头、共 18 位）；请在企微后台「我的企业 → 企业信息」复制企业 ID。`
      : '没有填 CorpId；在企微后台「我的企业 → 企业信息」底部复制企业 ID。',
  })

  // 2. AgentId：应用 ID，纯数字，必须和获取 Secret 的那个自建应用一致。
  plug({
    key: 'agent',
    label: '应用 AgentId',
    ok: /^\d{1,12}$/.test(agentId),
    detail: agentId
      ? `当前 ${agentId} 不是数字形态；请填自建应用详情页里的 AgentId（纯数字）。`
      : '没有填 AgentId；在企微后台「应用管理 → 自建应用 → 你的应用」详情页顶部复制 AgentId。',
  })

  // 3. 应用 Secret 能否换到 access_token：这一步同时验证 CorpId 与 Secret 是否配对。
  let accessToken = ''
  let appName: string | null = null
  if (!appSecret) {
    plug({
      key: 'secret',
      label: '应用 Secret',
      ok: false,
      detail: '应用 Secret 没有保存或已丢失；请重新保存一次。',
    })
  } else if (corpId) {
    try {
      const url = new URL(`${WECOM_API}/gettoken`)
      url.searchParams.set('corpid', corpId)
      url.searchParams.set('corpsecret', appSecret)
      const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      const body = (await response.json()) as { errcode?: number; errmsg?: string; access_token?: string }
      if ((body.errcode ?? 0) === 0 && body.access_token) {
        accessToken = body.access_token
        plug({ key: 'secret', label: '应用 Secret', ok: true, detail: 'CorpId 与应用 Secret 配对有效，已换到 access_token。' })
      } else {
        plug({
          key: 'secret',
          label: '应用 Secret',
          ok: false,
          detail: `企业微信拒绝了这个 CorpId/Secret 组合：${body.errcode ?? response.status} ${body.errmsg ?? ''}。请确认 Secret 来自「自建应用」而不是通讯录同步或群机器人。`.trim(),
        })
      }
    } catch (error) {
      plug({
        key: 'secret',
        label: '应用 Secret',
        ok: false,
        detail: `请求企业微信失败：${(error as Error).message}。检查本机能否访问 qyapi.weixin.qq.com。`,
      })
    }
  }

  // 4. AgentId 是否属于本企业：agent/get 能读回应用名就说明应用存在且 AgentId 正确。
  if (accessToken && /^\d+$/.test(agentId)) {
    try {
      const url = new URL(`${WECOM_API}/agent/get`)
      url.searchParams.set('access_token', accessToken)
      url.searchParams.set('agentid', agentId)
      const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      const body = (await response.json()) as { errcode?: number; errmsg?: string; name?: string }
      if ((body.errcode ?? 0) === 0) {
        appName = body.name ?? null
        plug({
          key: 'agent-app',
          label: '应用存在性',
          ok: true,
          detail: appName ? `AgentId 对得上应用「${appName}」。` : 'AgentId 对得上一个有效应用。',
        })
      } else {
        plug({
          key: 'agent-app',
          label: '应用存在性',
          ok: false,
          detail: `用这个 AgentId 读不到应用：${body.errcode ?? response.status} ${body.errmsg ?? ''}。通常说明 AgentId 与应用 Secret 不是同一个应用。`.trim(),
        })
      }
    } catch (error) {
      plug({
        key: 'agent-app',
        label: '应用存在性',
        ok: false,
        detail: `校验应用失败：${(error as Error).message}`,
      })
    }
  }

  // 5. EncodingAESKey：43 位且必须能解出 32 字节密钥，否则所有回调都会解密失败。
  if (!encodingAesKey) {
    plug({
      key: 'aes',
      label: 'EncodingAESKey',
      ok: false,
      detail: '没有保存 EncodingAESKey；在企微后台「接收消息 → 设置 API 接收」里随机生成后复制过来（43 位）。',
    })
  } else {
    try {
      decodeEncodingAesKey(encodingAesKey)
      plug({ key: 'aes', label: 'EncodingAESKey', ok: true, detail: '43 位，能解出 32 字节密钥。' })
    } catch (error) {
      plug({
        key: 'aes',
        label: 'EncodingAESKey',
        ok: false,
        detail: `EncodingAESKey 不可用：${(error as Error).message}。请重新从企微后台复制，注意不要带上空格或换行。`,
      })
    }
  }

  // 6. 回调 Token：和企微后台「接收消息」里的 Token 必须逐字符一致。
  const tokenOk = callbackToken.length >= 8
  plug({
    key: 'token',
    label: '回调 Token',
    ok: tokenOk,
    detail: tokenOk
      ? `已生成（${callbackToken.slice(0, 6)}…），把它原样填进企微后台「接收消息 → 设置 API 接收」的 Token。`
      : '回调 Token 还没生成或过短；保存一次渠道配置即可生成，再把它填回企微后台。',
  })

  // 7. 公网回调地址：企微只从公网 POST 过来，127.0.0.1 / 局域网地址一定失败。
  const callbackUrl = publicUrl ? `${publicUrl.replace(/\/+$/, '')}/api/channel/webhooks/wecom` : ''
  if (!callbackUrl) {
    plug({
      key: 'public',
      label: '公网回调地址',
      ok: false,
      detail: '没有配置公网地址（EAB_PUBLIC_URL）；真实回调需要 https 域名，本机部署可用内网穿透把地址填进企微后台。',    })
  } else {
    let reachable = false
    try {
      reachable = isPublicHttps(new URL(callbackUrl))
    } catch {
      reachable = false
    }
    plug({
      key: 'public',
      label: '公网回调地址',
      ok: reachable,
      detail: reachable
        ? `回调地址 ${callbackUrl} 是 https 公网地址。`
        : `当前回调地址 ${callbackUrl} 是内网/本机地址，企业微信服务器访问不到；需要 https 公网域名或内网穿透地址。`,
    })
  }

  // 8. 成员绑定：组织同步或手动绑定之后才有人能对话。
  const boundRaw = deps.db
    .prepare(
      `SELECT COUNT(*) AS n FROM channel_identities ci
         JOIN users u ON u.id = ci.user_id
        WHERE ci.company_id = ? AND ci.provider = 'wecom' AND ci.revoked_at IS NULL
          AND u.deleted_at IS NULL AND u.status = 'active'`,
    )
    .get(companyId) as { n: number }
  const boundMembers = Number(boundRaw.n)
  plug({
    key: 'members',
    label: '成员绑定',
    ok: boundMembers > 0,
    detail:
      boundMembers > 0
        ? `已绑定 ${boundMembers} 个成员。`
        : '还没有任何成员绑定企微身份；员工发消息只会收到“未绑定”提示。请先同步企业通讯录，或到「外部账号绑定」手动绑。',
  })

  // 9. 渠道开关：关着的渠道不会接消息。
  plug({
    key: 'enabled',
    label: '渠道开关',
    ok: Boolean(row.enabled),
    detail: '企业微信渠道当前是关闭状态；打开「启用该渠道」后才会接收消息。',
  })

  return finish(
    { items, issues, appName, corpId: corpId || null, boundMembers, callbackUrl },
    { companyId, publicUrl },
  )
}

function finish(
  input: {
    items: WeComCheckItem[]
    issues: string[]
    appName: string | null
    corpId: string | null
    boundMembers: number
    callbackUrl: string
  },
  cacheKey: { companyId: string; publicUrl: string },
): WeComSetupCheck {
  const failed = input.items.filter((item) => !item.ok)
  const ok = input.items.length > 0 && failed.length === 0
  const value: WeComSetupCheck = {
    checkedAt: Date.now(),
    ok,
    message: ok
      ? `企业微信自检通过${input.appName ? `：应用「${input.appName}」` : ''}`
      : `企业微信自检发现 ${failed.length} 项问题：${failed.map((item) => item.label).join('、')}`,
    items: input.items,
    issues: input.issues,
    appName: input.appName,
    corpId: input.corpId,
    boundMembers: input.boundMembers,
    callbackUrl: input.callbackUrl,
  }
  cache = { at: value.checkedAt, ...cacheKey, value }
  return value
}

/** 测试与排障用：丢掉缓存强制重算。 */
export function clearWeComCheckCache(): void {
  cache = null
}
