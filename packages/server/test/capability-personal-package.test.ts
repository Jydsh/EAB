import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  addTrustKey,
  ensureDevKey,
  installCapability,
  listCapabilities,
  removeTrustKey,
  trustKeysOf,
} from '../../desktop/capability-sandbox.mjs'
import { runCapability } from '../../desktop/capability-run.mjs'

const desktopDir = resolve(__dirname, '../../desktop')
const buildScript = join(desktopDir, 'scripts', 'build-capability-package.mjs')

describe('个人开发能力包：本机自签 + 首次确认信任', () => {
  let workDir = ''
  let userDataDir = ''
  let archive = ''

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'eab-personal-cap-'))
    userDataDir = join(workDir, 'userData')
    const sourceDir = join(workDir, 'source')
    await mkdir(join(sourceDir, 'bin'), { recursive: true })
    await writeFile(join(sourceDir, 'capability.json'), JSON.stringify({
      id: 'eab-personal-test',
      name: '个人包测试',
      version: '1.0.0',
      entry: 'bin/run.mjs',
      publisher: '个人开发者',
      timeoutMs: 30000,
      fs: ['workdir'],
    }, null, 2))
    await writeFile(join(sourceDir, 'bin', 'run.mjs'), 'console.log("personal-ok")\n')
    const key = await ensureDevKey(userDataDir)
    archive = join(workDir, 'personal-test.tar.gz')
    execFileSync(process.execPath, [buildScript, sourceDir, archive, '--key', key.privateKeyPath], {
      cwd: desktopDir,
      stdio: 'pipe',
    })
  }, 30000)

  afterAll(async () => {
    if (workDir) await rm(workDir, { recursive: true, force: true })
  })

  it('生成固定的本机开发密钥，只返回指纹不返回私钥内容', async () => {
    const first = await ensureDevKey(userDataDir)
    const second = await ensureDevKey(userDataDir)
    expect(first.id).toMatch(/^dev-[a-f0-9]{8}$/)
    expect(first.fingerprint).toMatch(/^(?:[a-f0-9]{4} ){7}[a-f0-9]{4}$/)
    expect(second.id).toBe(first.id)
    expect(second.publicKey).toBe(first.publicKey)
    expect(JSON.stringify(first)).not.toContain('BEGIN PRIVATE KEY')
  })

  it('未信任的个人包先报发布者未信任，并带上可展示的指纹与包信息', async () => {
    let failure: { code?: string; details?: { publisher: { id: string; fingerprint: string }; package: Record<string, unknown> } } = {}
    try {
      await installCapability(userDataDir, archive)
    } catch (error) {
      failure = error as typeof failure
    }
    expect(failure.code).toBe('EAB_UNTRUSTED_PUBLISHER')
    expect(failure.details?.publisher.id).toMatch(/^dev-[a-f0-9]{8}$/)
    expect(failure.details?.publisher.fingerprint).toContain(' ')
    expect(failure.details?.package).toMatchObject({ id: 'eab-personal-test', version: '1.0.0' })
  })

  it('确认信任后安装成功，并能直接运行入口', async () => {
    const key = await ensureDevKey(userDataDir)
    await addTrustKey(userDataDir, key)
    const installed = await installCapability(userDataDir, archive)
    expect(installed).toMatchObject({ id: 'eab-personal-test', activeVersion: '1.0.0' })
    expect((await listCapabilities(userDataDir)).some((item) => item.id === 'eab-personal-test')).toBe(true)
    expect((await trustKeysOf(userDataDir)).some((item) => item.id === key.id)).toBe(true)
    const result = await runCapability(userDataDir, 'eab-personal-test', { timeoutMs: 30000 })
    expect(result.code).toBe(0)
    expect(result.events.some((event: { text?: string }) => String(event.text || '').includes('personal-ok'))).toBe(true)
  }, 30000)

  it('信任列表带指纹并能移除本地发布者，官方内置公钥保持受信', async () => {
    const key = await ensureDevKey(userDataDir)
    type TrustKey = { id?: string; builtin?: boolean; fingerprint?: string }
    const before = (await trustKeysOf(userDataDir)) as TrustKey[]
    const local = before.find((item) => item.id === key.id)
    expect(local).toMatchObject({ id: key.id, builtin: false })
    expect(local?.fingerprint).toBe(key.fingerprint)
    expect(before.some((item) => item.builtin)).toBe(true)
    const after = (await removeTrustKey(userDataDir, key.id)) as TrustKey[]
    expect(after.some((item) => item.id === key.id)).toBe(false)
    expect(after.some((item) => item.builtin)).toBe(true)
  })
})
