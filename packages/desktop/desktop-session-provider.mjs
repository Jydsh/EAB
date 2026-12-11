// 桌面会话提供者抽象：把“桌面从哪里来”和“帧/输入怎么过边界”从现有
// virtual-desktop-host.ps1 里拆出来。R3-A 的 Hyper-V、Sandbox 和 R3-B 的
// 远程网关以后都实现同一套合同；本轮不启用 Hyper-V，只落地可测试的骨架。

export const DESKTOP_SESSION_KINDS = Object.freeze([
  'local-hidden',
  'windows-sandbox',
  'hyper-v-vm',
  'rdp-gateway',
])

const BASE_CAPABILITIES = Object.freeze({
  isolated: false,
  persistent: false,
  multiClient: false,
  remote: false,
  fileMount: false,
  snapshot: false,
  networkPolicy: false,
  clipboard: false,
  frame: true,
  input: true,
  windowSwitch: true,
})

export function normalizeDesktopSessionKind(value) {
  const kind = String(value ?? '').trim()
  return DESKTOP_SESSION_KINDS.includes(kind) ? kind : 'local-hidden'
}

function assertFunction(value, name) {
  if (typeof value !== 'function') throw new TypeError(`桌面会话 provider 缺少 ${name}()`)
}

/**
 * 统一 provider 合同。adapter 只负责实际动作，provider 负责能力声明和
 * 桌面名规范化，避免调用方直接碰宿主进程或 VM 细节。
 * @param {{
 *   kind?: string,
 *   desktopName: string,
 *   capabilities?: Partial<typeof BASE_CAPABILITIES>,
 *   adapter: {
 *     status: (timeoutMs?: number) => Promise<any>,
 *     frame: (args?: object, timeoutMs?: number) => Promise<any>,
 *     input: (args?: object, timeoutMs?: number) => Promise<any>,
 *     create?: (args?: object) => Promise<any>,
 *     close?: (timeoutMs?: number) => Promise<any>,
 *   }
 * }} options
 */
export function createDesktopSessionProvider(options = {}) {
  const kind = normalizeDesktopSessionKind(options.kind)
  const desktopName = String(options.desktopName || '').trim()
  if (!desktopName) throw new TypeError('桌面会话 provider 缺少 desktopName')
  const adapter = options.adapter || {}
  for (const name of ['status', 'frame', 'input']) assertFunction(adapter[name], name)
  const capabilities = Object.freeze({ ...BASE_CAPABILITIES, ...(options.capabilities || {}) })

  return Object.freeze({
    kind,
    desktopName,
    capabilities,
    status: (timeoutMs) => adapter.status(timeoutMs),
    frame: (args, timeoutMs) => adapter.frame(args || {}, timeoutMs),
    input: (args, timeoutMs) => adapter.input(args || {}, timeoutMs),
    create: adapter.create ? (args) => adapter.create(args || {}) : async () => ({ ok: true, note: 'provider 不需要单独创建' }),
    close: adapter.close ? (timeoutMs) => adapter.close(timeoutMs) : async () => ({ ok: true, closed: false }),
  })
}

/**
 * 现有 R1/R2 隐藏桌面的 provider 包装。它只声明“非隔离、非远程”，
 * 不能因为接了 provider 就把当前隐藏桌面宣传成安全沙箱。
 * @param {ReturnType<typeof import('./virtual-desktop-manager.mjs').createVirtualDesktopManager>} manager
 * @param {{ name?: string, kind?: string }} [options]
 */
export function createLocalHiddenProvider(manager, options = {}) {
  if (!manager || typeof manager.normalizeName !== 'function') {
    throw new TypeError('createLocalHiddenProvider 需要 virtual-desktop-manager')
  }
  const desktopName = manager.normalizeName(options.name)
  return createDesktopSessionProvider({
    kind: options.kind || 'local-hidden',
    desktopName,
    capabilities: {
      isolated: false,
      persistent: true,
      multiClient: false,
      remote: false,
      fileMount: false,
      snapshot: false,
      networkPolicy: false,
      clipboard: false,
      frame: true,
      input: true,
      windowSwitch: true,
    },
    adapter: {
      status: (timeoutMs) => manager.status(desktopName, timeoutMs),
      frame: (args, timeoutMs) => manager.frame(desktopName, args, timeoutMs),
      input: (args, timeoutMs) => manager.input(desktopName, args, timeoutMs),
      create: (args) => manager.create(desktopName, args),
      close: (timeoutMs) => manager.close(desktopName, timeoutMs),
    },
  })
}

/**
 * 未来 provider 的占位实现：契约齐全，但所有动作都回 unavailable。
 * 这样预览窗和多端网关可以先按统一合同接线，不会因为 provider 未启用而崩。
 * @param {'windows-sandbox'|'hyper-v-vm'|'rdp-gateway'} kind
 * @param {{ desktopName?: string }} [options]
 */
export function createUnavailableProvider(kind, options = {}) {
  const normalized = normalizeDesktopSessionKind(kind)
  if (normalized === 'local-hidden') throw new TypeError('local-hidden 不使用占位 provider')
  const desktopName = String(options.desktopName || `EAB-${normalized}`).trim()
  const unavailable = async () => ({
    ok: false,
    unavailable: true,
    kind: normalized,
    desktopName,
    error: `${normalized} 执行环境尚未启用`,
  })
  return createDesktopSessionProvider({
    kind: normalized,
    desktopName,
    capabilities: {
      isolated: false,
      persistent: false,
      multiClient: false,
      remote: normalized === 'rdp-gateway',
      fileMount: false,
      snapshot: false,
      networkPolicy: false,
      clipboard: false,
      frame: false,
      input: false,
      windowSwitch: false,
    },
    adapter: {
      status: unavailable,
      frame: unavailable,
      input: unavailable,
      close: async () => ({ ok: true, closed: false, kind: normalized, note: '占位 provider 没有可关闭的会话' }),
    },
  })
}

export function createProviderRegistry() {
  const providers = new Map()
  return {
    register(provider) {
      if (!provider || !DESKTOP_SESSION_KINDS.includes(provider.kind)) {
        throw new TypeError('provider.kind 不受支持')
      }
      if (providers.has(provider.kind)) throw new Error(`provider 已注册：${provider.kind}`)
      providers.set(provider.kind, provider)
      return provider
    },
    get(kind) {
      return providers.get(normalizeDesktopSessionKind(kind)) || null
    },
    list() {
      return [...providers.values()]
    },
  }
}
