// 桌面动作幂等与瞬时失败重试的判定规则。
// 与 Electron 无关，纯函数 + 一个按会话隔离的小仓库，单独放出来便于单测。

// 只登记「重复执行几乎一定是错误」的动作与窗口。
// scroll（还要继续滚）、move（移动光标）、key（连按方向键）都是合法重复，故意不在表里。
export const COMPUTER_DEDUPE_WINDOW_MS = {
  click: 6_000,
  axClick: 6_000,
  axInvoke: 6_000,
  axToggle: 6_000,
  axSelect: 8_000,
  axSetValue: 8_000,
  type: 6_000,
  launch: 15_000,
  window: 10_000,
  // 独立桌面（P2）：建/起/关都是「重复执行等于重复开一个」的动作，按同样口径拦一遍
  virtualCreate: 15_000,
  virtualLaunch: 15_000,
  virtualClose: 10_000,
}

// 这些键只影响「怎么回传」，不影响「做了什么」，指纹里剔掉，否则 observe 一变去重就失效。
const FINGERPRINT_SKIP_KEYS = new Set([
  'observe', 'maxDimension', 'displayId', 'sessionId', 'timeout', 'timeoutMs', 'reason', 'note', 'requestId',
])

// 读动作没有副作用，瞬时失败可以安全重试一次。
const READONLY_ACTIONS = new Set(['windows', 'status', 'clipboardRead', 'axFind', 'axSnapshot', 'virtualStatus', 'menuList'])

const TRANSIENT_ERROR = /超时|timeout|忙|0x8001010A|RPC_E|目标应用|正在准备|稍后重试/i

const SUMMARY_KEYS = ['via', 'windowId', 'title', 'count', 'chars', 'focused', 'mode', 'controlType', 'name', 'value']

export function dedupeWindowFor(action, args = {}) {
  const window = COMPUTER_DEDUPE_WINDOW_MS[action] || 0
  if (window <= 0) return 0
  // 已经明确要求「回带截图」时不走缓存，模型要的是最新画面。
  if (args.observe === true || args.force === true) return 0
  // 单字符输入不拦：在不同输入框里连续敲同一个字母是正常操作。
  if (
    action === 'type'
    && String(args.text ?? '').length < 3
    && !args.target && !args.ref && !args.window && !args.windowId
  ) {
    return 0
  }
  return window
}

export function computerActionFingerprint(action, args = {}) {
  const keys = Object.keys(args || {})
    .filter((key) => !FINGERPRINT_SKIP_KEYS.has(key))
    .sort()
  const body = keys
    .map((key) => `${key}=${typeof args[key] === 'string' ? args[key] : JSON.stringify(args[key])}`)
    .join('\u0001')
  return `${action}\u0000${body}`
}

export function summarizeComputerOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object') return null
  const summary = {}
  for (const key of SUMMARY_KEYS) {
    if (outcome[key] !== undefined && outcome[key] !== null && outcome[key] !== '') summary[key] = outcome[key]
  }
  return Object.keys(summary).length ? summary : null
}

export function isReadonlyComputerAction(action) {
  return READONLY_ACTIONS.has(String(action || ''))
}

export function isTransientComputerError(error) {
  if (!error) return false
  const text = typeof error === 'string' ? error : `${error.message || ''} ${error.status || ''}`
  return TRANSIENT_ERROR.test(text)
}

export function createComputerActionTrace({ ttlMs = 120_000, now = () => Date.now() } = {}) {
  let sessionId = ''
  let entries = []

  function prune(at) {
    entries = entries.filter((item) => at - item.at < ttlMs)
  }

  return {
    note(session, fingerprint, outcome) {
      if (!fingerprint) return
      const at = now()
      if (sessionId !== session) {
        sessionId = session
        entries = []
      }
      prune(at)
      entries.push({ fp: fingerprint, at, ok: outcome?.ok === true, summary: summarizeComputerOutcome(outcome) })
    },
    // 只在窗口内、同一会话、同一指纹且上次成功时才算重复。
    find(session, fingerprint, windowMs) {
      if (!fingerprint || sessionId !== session) return null
      const at = now()
      const hits = entries.filter((item) => item.fp === fingerprint && at - item.at <= windowMs)
      return hits.length ? hits[hits.length - 1] : null
    },
    reset() {
      sessionId = ''
      entries = []
    },
    snapshot() {
      return entries.slice()
    },
  }
}
