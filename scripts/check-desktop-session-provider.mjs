import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  createDesktopSessionProvider,
  createLocalHiddenProvider,
  createProviderRegistry,
  createUnavailableProvider,
  normalizeDesktopSessionKind,
} from '../packages/desktop/desktop-session-provider.mjs'

assert.equal(normalizeDesktopSessionKind('hyper-v-vm'), 'hyper-v-vm')
assert.equal(normalizeDesktopSessionKind('unknown'), 'local-hidden')

const calls = []
const manager = {
  normalizeName: (name) => String(name || 'EAB-Agent-VD'),
  status: async (name, timeout) => { calls.push(['status', name, timeout]); return { ok: true, name } },
  frame: async (name, args, timeout) => { calls.push(['frame', name, args, timeout]); return { ok: true, args } },
  input: async (name, args, timeout) => { calls.push(['input', name, args, timeout]); return { ok: true, args } },
  create: async (name, args) => { calls.push(['create', name, args]); return { ok: true } },
  close: async (name, timeout) => { calls.push(['close', name, timeout]); return { ok: true, closed: true } },
}

const provider = createLocalHiddenProvider(manager, { name: 'demo' })
assert.equal(provider.kind, 'local-hidden')
assert.equal(provider.desktopName, 'demo')
assert.equal(provider.capabilities.isolated, false)
assert.equal(provider.capabilities.remote, false)
assert.equal(provider.capabilities.frame, true)

await provider.status(1000)
await provider.frame({ windowId: 7 }, 2000)
await provider.input({ kind: 'wheel', axis: 'horizontal', delta: 3 }, 3000)
await provider.create({ target: 'notepad.exe' })
await provider.close(4000)

assert.deepEqual(calls[0], ['status', 'demo', 1000])
assert.deepEqual(calls[1], ['frame', 'demo', { windowId: 7 }, 2000])
assert.deepEqual(calls[2], ['input', 'demo', { kind: 'wheel', axis: 'horizontal', delta: 3 }, 3000])
assert.deepEqual(calls[3], ['create', 'demo', { target: 'notepad.exe' }])
assert.deepEqual(calls[4], ['close', 'demo', 4000])

const registry = createProviderRegistry()
registry.register(provider)
assert.equal(registry.get('local-hidden'), provider)
assert.equal(registry.get('hyper-v-vm'), null)
assert.equal(registry.list().length, 1)
assert.throws(() => registry.register(provider), /已注册/)

assert.throws(() => createDesktopSessionProvider({ desktopName: 'x', adapter: {} }), /缺少 status/)
assert.throws(() => createDesktopSessionProvider({ desktopName: '', adapter: { status() {}, frame() {}, input() {} } }), /desktopName/)

for (const kind of ['windows-sandbox', 'hyper-v-vm', 'rdp-gateway']) {
  const placeholder = createUnavailableProvider(kind)
  assert.equal(placeholder.kind, kind)
  assert.equal(placeholder.capabilities.frame, false)
  assert.equal((await placeholder.status()).unavailable, true)
  assert.equal((await placeholder.frame()).unavailable, true)
  assert.equal((await placeholder.input()).unavailable, true)
  assert.equal((await placeholder.close()).closed, false)
}
assert.throws(() => createUnavailableProvider('local-hidden'), /不使用占位/)

const mainText = readFileSync(new URL('../packages/desktop/main.mjs', import.meta.url), 'utf8')
assert.ok(mainText.includes('provider=${encodeURIComponent(provider)}'))
assert.ok(mainText.includes('createLocalHiddenProvider'))
const previewText = readFileSync(new URL('../packages/desktop/virtual-desktop-preview.html', import.meta.url), 'utf8')
assert.ok(previewText.includes('本机隐藏桌面 · 非隔离'))
assert.ok(previewText.includes('id="shareQr"'))
assert.ok(mainText.includes('qrDataUrl'))
assert.ok(mainText.includes('eab:virtual-desktop-share-copy'))

console.log(JSON.stringify({ ok: true, checks: 30, provider: provider.kind }))
