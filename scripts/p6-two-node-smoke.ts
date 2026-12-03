/**
 * P6 双 API 节点冒烟：同一数据目录启动两个 api 进程，验证
 * 1. 控制台管理员凭据只生成一份，两个节点都能用同一口令登录；
 * 2. 节点 A 登录的控制台 Cookie 到节点 B 仍然有效（无状态签名会话）；
 * 3. 节点 A 创建的对话，节点 B 能立即列出；
 * 4. 队列作业在节点 A 被杀死后仍能在节点 B 查到。
 *
 * 只使用本机临时 SQLite，不连接 PostgreSQL/Redis。
 * 运行：pnpm smoke:p6-nodes
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { migrate, openDatabase } from '@eab/storage'
import { ensureDemoData, ensureModelCatalog } from '../packages/server/src/dev-seed.js'
import { submitJob } from '../packages/server/src/job-queue.js'
import { relationalStoreFor } from '../packages/server/src/backends/relational-store.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const serverDir = join(repoRoot, 'packages', 'server')

const home = mkdtempSync(join(tmpdir(), 'eab-p6-nodes-'))
const dbPath = join(home, 'eab.db')
const pluginsDir = join(home, 'plugins')
mkdirSync(pluginsDir, { recursive: true })

const db = openDatabase({ path: dbPath })
migrate(db)
ensureDemoData(db)
ensureModelCatalog(db)
db.close()

const nodes = [
  { name: 'A', port: 19087, adminPort: 19088 },
  { name: 'B', port: 19097, adminPort: 19098 },
] as const

const children: ChildProcess[] = []

function nodeEnv(port: number, adminPort: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    EAB_DB: dbPath,
    EAB_PLUGINS_DIR: pluginsDir,
    EAB_HOST: '127.0.0.1',
    EAB_PORT: String(port),
    EAB_ADMIN_PORT: String(adminPort),
    EAB_MULTI_INSTANCE: '1',
    EAB_SERVER_ROLE: 'api',
    EAB_DEV_AUTH: '1',
    EAB_CONSOLE_ALLOW_REMOTE: '1',
    EAB_ADMIN_PASSWORD: '',
    // 冒烟只验证本机共享 SQLite，显式清掉可能从父进程继承的 PG/Redis 配置。
    EAB_RELATIONAL_STORE: 'sqlite',
    EAB_CHAT_WRITE: 'sqlite',
    EAB_CHAT_READ: 'sqlite',
    EAB_AUDIT_WRITE: 'sqlite',
    EAB_AUDIT_READ: 'sqlite',
    EAB_REDIS_URL: '',
    EAB_POSTGRES_URL: '',
    EAB_DATABASE_URL: '',
    EAB_TEST_POSTGRES_URL: '',
    EAB_PG_AUTO_MIGRATE: '0',
  }
}

function startNode(node: (typeof nodes)[number]): ChildProcess {
  const child = spawn(process.execPath, [tsxCli, 'src/main.ts'], {
    cwd: serverDir,
    env: nodeEnv(node.port, node.adminPort),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.push(child)
  const prefix = `[node ${node.name}]`
  child.stdout?.on('data', (chunk: Buffer) => process.stdout.write(`${prefix} ${chunk.toString()}`))
  child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(`${prefix} ${chunk.toString()}`))
  child.on('exit', (code) => console.log(`${prefix} exit=${code ?? 'null'}`))
  return child
}

async function waitHealth(node: (typeof nodes)[number], timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${node.port}/api/health`, { signal: AbortSignal.timeout(2000) })
      if (res.ok) {
        const body = (await res.json()) as { ok?: boolean }
        if (body.ok !== false) return
      }
    } catch {
      // 启动中
    }
    await sleep(500)
  }
  throw new Error(`节点 ${node.name} 在 ${timeoutMs}ms 内没有通过健康检查`)
}

async function json<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(5000) })
  const text = await res.text()
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  return { status: res.status, body: body as T }
}

function adminPassword(): string {
  const text = readFileSync(join(home, 'admin-credentials.txt'), 'utf8')
  const password = text.match(/^password=(.+)$/m)?.[1]?.trim()
  if (!password) throw new Error('没有读到 admin-credentials.txt 中的 password')
  return password
}

async function login(node: (typeof nodes)[number], password: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${node.adminPort}/api/console/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
    signal: AbortSignal.timeout(5000),
  })
  if (res.status !== 200) throw new Error(`节点 ${node.name} 控制台登录失败：${res.status} ${await res.text()}`)
  const cookie = (res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') ?? ''])
    .map((item) => item.split(';')[0])
    .find((item) => item.startsWith('eab_console_sid='))
  if (!cookie) throw new Error(`节点 ${node.name} 登录没有返回 eab_console_sid`)
  return cookie
}

async function killNode(child: ChildProcess, name: string): Promise<void> {
  if (!child.pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    child.kill('SIGTERM')
  }
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return
    await sleep(200)
  }
  throw new Error(`节点 ${name} 没有按时退出`)
}

let failure: unknown
try {
  console.log(`临时数据目录：${home}`)
  const a = startNode(nodes[0])
  const b = startNode(nodes[1])
  await Promise.all([waitHealth(nodes[0]), waitHealth(nodes[1])])
  console.log('两个 api 节点均已健康')

  const password = adminPassword()
  const cookieA = await login(nodes[0], password)
  const cookieB = await login(nodes[1], password)
  console.log('两个节点使用同一个自动生成口令登录成功')

  const jobsFromB = await json<{ ok: boolean; data?: { jobs: Array<{ id: string }> } }>(
    `http://127.0.0.1:${nodes[1].adminPort}/api/console/jobs`,
    { headers: { cookie: cookieA, 'x-eab-console': '1' } },
  )
  if (jobsFromB.status !== 200) throw new Error(`节点 A 的 Cookie 在节点 B 无效：${jobsFromB.status}`)
  console.log('节点 A 的控制台 Cookie 在节点 B 验签通过')

  const created = await json<{ ok: boolean; data?: { session: { id: string } } }>(
    `http://127.0.0.1:${nodes[0].port}/api/chat/sessions?as=u_zt`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ spaceKind: 'none' }),
    },
  )
  const sessionId = created.body.data?.session.id
  if (created.status !== 200 || !sessionId) throw new Error(`节点 A 创建会话失败：${created.status}`)

  const readOnB = await json<{ ok: boolean; data?: { session: { id: string } } }>(
    `http://127.0.0.1:${nodes[1].port}/api/chat/sessions/${sessionId}/messages?as=u_zt`,
  )
  if (readOnB.status !== 200 || readOnB.body.data?.session.id !== sessionId) {
    throw new Error(`节点 B 读不到节点 A 创建的会话：${readOnB.status} ${JSON.stringify(readOnB.body)}`)
  }
  console.log(`会话 ${sessionId} 在节点 B 可读`)

  const writeDb = openDatabase({ path: dbPath })
  const job = await submitJob(relationalStoreFor(writeDb), {
    companyId: 'c1',
    kind: 'p6.smoke',
    title: 'P6 双节点持久性',
    payload: { sessionId },
  })
  writeDb.close()
  console.log(`已写入队列作业 ${job.id}`)

  await killNode(a, 'A')
  await sleep(1500)

  const sessionAfterKill = await json<{ ok: boolean; data?: { session: { id: string } } }>(
    `http://127.0.0.1:${nodes[1].port}/api/chat/sessions/${sessionId}/messages?as=u_zt`,
  )
  if (sessionAfterKill.status !== 200 || sessionAfterKill.body.data?.session.id !== sessionId) {
    throw new Error('节点 A 被杀后，节点 B 读不到原会话')
  }

  const jobsAfterKill = await json<{ ok: boolean; data?: { jobs: Array<{ id: string }> } }>(
    `http://127.0.0.1:${nodes[1].adminPort}/api/console/jobs`,
    { headers: { cookie: cookieB, 'x-eab-console': '1' } },
  )
  if (!jobsAfterKill.body.data?.jobs.some((item) => item.id === job.id)) {
    throw new Error('节点 A 被杀后，队列作业没有保留')
  }
  console.log('杀掉节点 A 后，节点 B 仍能读到会话和队列作业')

  const restartedA = startNode(nodes[0])
  await waitHealth(nodes[0])
  const cookieFromRestarted = await login(nodes[0], password)
  if (!cookieFromRestarted.startsWith('eab_console_sid=')) throw new Error('重启后的节点 A 登录失败')
  const jobsOnRestarted = await json<{ ok: boolean; data?: { jobs: Array<{ id: string; title?: string }> } }>(
    `http://127.0.0.1:${nodes[0].adminPort}/api/console/jobs`,
    { headers: { cookie: cookieB, 'x-eab-console': '1' } },
  )
  if (!jobsOnRestarted.body.data?.jobs.some((item) => item.id === job.id)) {
    throw new Error('节点 A 重启后读不到节点 B 时期的队列作业')
  }
  console.log('节点 A 重启后沿用同一口令，且能看到既有队列作业')
  await killNode(restartedA, 'A-restarted')
  await killNode(b, 'B')
  console.log('P6 双节点冒烟通过')
} catch (error) {
  failure = error
  console.error('P6 双节点冒烟失败：', error)
} finally {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (process.platform === 'win32' && child.pid) {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
        } else {
          child.kill('SIGKILL')
        }
      } catch {
        // 已退出
      }
    }
  }
  if (failure) {
    console.error(`冒烟失败，保留临时目录以便排查：${home}`)
  } else {
    rmSync(home, { recursive: true, force: true })
  }
}

if (failure) process.exitCode = 1
