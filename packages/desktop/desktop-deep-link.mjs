/**
 * 桌面壳自定义协议（eab://）深链解析纯函数。
 *
 * 两类深链：
 * - session：唤起壳并定位到指定会话 / 消息（沿用既有通知打开链路）；
 * - oauth：连接器第三方授权回跳，把授权结果（connected/error）或待换码的
 *   code/state（callback）交给渲染层，由壳内凭会话调后端回调落库。
 *
 * 解析不做任何外部副作用，便于单测；非法/不认识的链接返回 null。
 */

const MAX_FIELD = 200

function trimParam(value) {
  return String(value ?? '').trim().slice(0, MAX_FIELD)
}

/** 解析 oauth 段：host 与 pathname 段合并识别，形如 eab://oauth/connected，或直接用 query 的 status。 */
function parseOauthTarget(parsed) {
  const hostParts = parsed.hostname.split('.').filter(Boolean)
  const pathParts = parsed.pathname.split('/').filter(Boolean)
  const parts = [...hostParts, ...pathParts]
  const queryAction = parsed.searchParams.get('action') || parsed.searchParams.get('kind')
  const queryStatus = parsed.searchParams.get('status')
  const explicitOauth = parts[0] === 'oauth' || queryAction === 'oauth' || ['connected', 'error', 'callback'].includes(queryStatus || '')
  if (!explicitOauth) return null
  const statusRaw = parts[1] || queryStatus || 'callback'
  const status = ['connected', 'error', 'callback'].includes(statusRaw) ? statusRaw : 'callback'
  return {
    status,
    provider: trimParam(parsed.searchParams.get('provider')),
    msg: trimParam(parsed.searchParams.get('msg') || parsed.searchParams.get('message')),
    code: trimParam(parsed.searchParams.get('code')),
    state: trimParam(parsed.searchParams.get('state')),
  }
}

/**
 * 解析 eab:// 深链。
 * @param {string} raw 原始链接
 * @returns {null | {
 *   kind: 'session' | 'oauth',
 *   sessionId: string,
 *   messageId: string,
 *   oauth: null | { status: string, provider: string, msg: string, code: string, state: string },
 * }}
 */
export function parseDesktopDeepLink(raw) {
  const text = String(raw || '').trim()
  if (!/^eab:\/\//i.test(text)) return null
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'eab:') return null

    const oauth = parseOauthTarget(parsed)
    if (oauth) {
      // 仅 callback 态才需要 code/state；connected/error 不需要凭证，避免误带。
      if (oauth.status !== 'callback') {
        oauth.code = ''
        oauth.state = ''
      }
      return { kind: 'oauth', sessionId: '', messageId: '', oauth }
    }

    const sessionId = trimParam(parsed.searchParams.get('session') || parsed.searchParams.get('sessionId'))
    const messageId = trimParam(parsed.searchParams.get('message') || parsed.searchParams.get('messageId'))
    if (!sessionId && !messageId) return null
    return { kind: 'session', sessionId, messageId, oauth: null }
  } catch {
    return null
  }
}
