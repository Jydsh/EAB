/**
 * P6 共享后端双节点冒烟：两个真实 api 进程同时连同一套 PostgreSQL + Redis。
 *
 * 验证：
 * 1. 节点 A 创建的会话写入 PG，节点 B 立刻能读；
 * 2. 节点 A 的会话列表事件经 Redis Pub/Sub 广播到节点 B 的 SSE；
 * 3. 队列作业写入 PG 后，杀掉节点 A，节点 B 仍能通过控制台读到；
 * 4. 重启节点 A，仍能读到同一会话与作业。
 *
 * 与 smoke:p6-nodes 的区别：那个用同机 SQLite，只验证文件共享；
 * 这个走 PG 会话主写 + Redis 广播 + PG 队列，覆盖分布式共享后端。
 *
 * 需要两个显式环境变量，避免误连生产：
 *   EAB_TEST_POSTGRES_URL=postgres://...
 *   EAB_TEST_REDIS_URL=redis://127.0.0.1:6379/0
 * 运行：pnpm smoke:p6-distributed
 *
 * 注意：使用真实 schema 的 eab，但所有会话/作业 ID 都带随机前缀，结束时清理。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { migrate, openDatabase } from '@eab/storage'
import pg from 'pg'
import { ensureDemoData, ensureModelCatalog } from '../packages/server/src/dev-seed.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const serverDir = join(repoRoot, 'packages', 'server')

const postgresUrl = (process.env.EAB_TEST_POSTGRES_URL ?? '').trim()
const redisUrl = (process.env.EAB_TEST_REDIS_URL ?? '').trim()
if (!postgresUrl) throw new Error('缺少 EAB_TEST_POSTGRES_URL')
if (!redisUrl) throw new Error('缺少 EAB_TEST_REDIS_URL')

const token = randomBytes(4).toString('hex')
const schema = (process.env.EAB_TEST_PG_SCHEMA ?? 'eab').trim() || 'eab'
const redisPrefix = `eab:p6d:${token}:`
const adminPassword = `p6d-${randomBytes(12).toString('base64url')}`
const home = mkdtempSync(join(tmpdir(), 'eab-p6-distributed-'))
const dbPath = join(home, 'eab.db')
const pluginsDir = join(home, 'plugins')
mkdirSync(pluginsDir, { recursive: true })

const db = openDatabase({ path: dbPath })
migrate(db)
ensureDemoData(db)
ensureModelCatalog(db)
db.close()

const nodes = [
  { name: 'A', port: 19187, adminPort: 19188 },
  { name: 'B', port: 19197, adminPort: 19198 },
] as const
const children: ChildProcess[] = []
let pgClient: pg.Client | null = null
let sessionId = ''
let jobId = ''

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
    EAB_RUNTIME_PROFILE: 'distributed',
    EAB_DEV_AUTH: '1',
    EAB_CONSOLE_ALLOW_REMOTE: '1',
    EAB_ADMIN_PASSWORD: adminPassword,
    EAB_BACKENDS_FROM_ENV: '1',
    EAB_BACKENDS_STRICT: '0',
    EAB_POSTGRES_URL: postgresUrl,
    EAB_PG_SCHEMA: schema,
    EAB_PG_AUTO_MIGRATE: '0',
    EAB_CHAT_WRITE: 'postgres',
    EAB_CHAT_READ: 'postgres',
    EAB_RELATIONAL_STORE: 'postgres',
    EAB_RELATIONAL_STORE_ALLOW_PARTIAL: '1',
    EAB_AUDIT_WRITE: 'sqlite',
    EAB_AUDIT_READ: 'sqlite',
    EAB_CACHE: 'redis',
    EAB_REDIS_URL: redisUrl,
    EAB_REDIS_PREFIX: redisPrefix,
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

async function waitHealth(node: (typeof nodes)[number], timeoutMs = 90_000): Promise<void> {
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
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) })
  const text = await res.text()
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  return { status: res.status, body: body as T }
}

async function login(node: (typeof nodes)[number]): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${node.adminPort}/api/console/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: adminPassword }),
    signal: AbortSignal.timeout(5000),
  })
  if (res.status !== 200) throw new Error(`节点 ${node.name} 控制台登录失败：${res.status}`)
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

/** 在节点 B 打开 SSE，等一条指定会话的 session 事件从 Redis 广播过来。 */
async function expectSessionEventViaRedis(
  node: (typeof nodes)[number],
  targetSessionId: string,
  timeoutMs = 15_000,
): Promise<void> {
  const controller = new AbortController()
  const res = await fetch(`http://127.0.0.1:${node.port}/api/chat/events?as=u_zt`, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal,
  })
  if (res.status !== 200 || !res.body) throw new Error(`节点 ${node.name} SSE 连接失败：${res.status}`)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  const deadline = Date.now() + timeoutMs
  try {
    while (Date.now() < deadline) {
      const { value, done } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
      if (text.includes(`"sessionId":"${targetSessionId}"`) && text.includes('"type":"session"')) return
    }
  } finally {
    controller.abort()
    await reader.cancel().catch(() => undefined)
  }
  throw new Error(`节点 ${node.name} 没有在 ${timeoutMs}ms 内收到 Redis 广播的会话事件`)
}

async function waitSessionEventReady(): Promise<void> {
  // SSE 先建立、Redis subscribe 有短暂握手；提前 1 秒再创建会话。
  await sleep(1000)
}

/** 建立 SSE 并读到 ready 事件，确认这条连接真的进了事件流。 */
async function expectSseReady(node: (typeof nodes)[number], timeoutMs = 10_000): Promise<void> {
  const controller = new AbortController()
  const res = await fetch(`http://127.0.0.1:${node.port}/api/chat/events?as=u_zt`, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal,
  })
  if (res.status !== 200 || !res.body) throw new Error(`节点 ${node.name} SSE 连接失败：${res.status}`)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  const deadline = Date.now() + timeoutMs
  try {
    while (Date.now() < deadline) {
      const { value, done } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
      if (text.includes('event: ready')) return
    }
  } finally {
    controller.abort()
    await reader.cancel().catch(() => undefined)
  }
  throw new Error(`节点 ${node.name} 的 SSE 没有收到 ready 事件`)
}

async function cleanup(): Promise<void> {
  if (!pgClient) return
  const client = pgClient
  const tables = [
    'eab_chat_messages_mirror',
    'eab_chat_sessions_mirror',
    'eab_chat_messages',
    'eab_chat_sessions',
  ] as const
  for (const table of tables) {
    try {
      if (table.endsWith('messages') || table.endsWith('messages_mirror')) {
        await client.query(`DELETE FROM "${schema}"."${table}" WHERE session_id = $1`, [sessionId])
      } else {
        await client.query(`DELETE FROM "${schema}"."${table}" WHERE id = $1`, [sessionId])
      }
    } catch (error) {
      console.error(`清理 ${table} 失败（继续）：`, (error as Error).message)
    }
  }
  if (jobId) {
    try {
      await client.query(`DELETE FROM "${schema}"."async_jobs" WHERE id = $1`, [jobId])
    } catch (error) {
      console.error('清理 async_jobs 失败（继续）：', (error as Error).message)
    }
  }
}

let failure: unknown
try {
  console.log(`临时数据目录：${home}`)
  console.log(`PG schema=${schema}，Redis 前缀=${redisPrefix}`)
  pgClient = new pg.Client({ connectionString: postgresUrl })
  await pgClient.connect()
  const migrated = await pgClient.query(
    `SELECT count(*)::int AS n FROM "${schema}"."_migrations"`,
  )
  const migrationCount = Number((migrated.rows[0] as { n: number }).n)
  if (migrationCount < 125) throw new Error(`PG schema ${schema} 迁移不完整：${migrationCount}/125`)
  console.log(`PG schema ${schema} 已回放 ${migrationCount} 个迁移`)

  const a = startNode(nodes[0])
  const b = startNode(nodes[1])
  await Promise.all([waitHealth(nodes[0]), waitHealth(nodes[1])])
  console.log('两个 api 节点均已健康（PG 会话 + Redis 广播）')

  // 桌面端只连在 A 上；B 必须靠 Redis 共享心跳判断它在线，才能远程派活。
  const desktopDeviceId = `p6d-pc-${token}`
  const registered = await json(
    `http://127.0.0.1:${nodes[0].port}/api/desktop/bridge/register?as=u_zt`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-eab-desktop': '1' },
      body: JSON.stringify({ deviceId: desktopDeviceId, name: 'P6 冒烟桌面', platform: 'win32' }),
    },
  )
  if (registered.status !== 200) throw new Error(`节点 A 注册桌面设备失败：${registered.status}`)
  const deviceOnB = await json<{ ok: boolean; data?: { online: boolean; device?: { name: string } } }>(
    `http://127.0.0.1:${nodes[1].port}/api/desktop/bridge/status?deviceId=${desktopDeviceId}&as=u_zt`,
  )
  if (deviceOnB.status !== 200 || deviceOnB.body.data?.online !== true) {
    throw new Error('节点 B 没有通过 Redis 共享心跳识别到节点 A 的桌面设备')
  }
  console.log('节点 A 注册的桌面设备，节点 B 判定在线')

  await waitSessionEventReady()
  const created = await json<{ ok: boolean; data?: { session: { id: string } } }>(
    `http://127.0.0.1:${nodes[0].port}/api/chat/sessions?as=u_zt`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ spaceKind: 'none', title: `P6 distributed ${token}` }),
    },
  )
  sessionId = created.body.data?.session.id ?? ''
  if (created.status !== 200 || !sessionId) throw new Error(`节点 A 创建会话失败：${created.status}`)

  const readOnB = await json<{ ok: boolean; data?: { session: { id: string } } }>(
    `http://127.0.0.1:${nodes[1].port}/api/chat/sessions/${sessionId}/messages?as=u_zt`,
  )
  if (readOnB.status !== 200 || readOnB.body.data?.session.id !== sessionId) {
    throw new Error(`节点 B 读不到 PG 中的会话：${readOnB.status}`)
  }
  console.log(`会话 ${sessionId} 已写入 PG，节点 B 可读`)

  jobId = `job_p6d_${token}`
  const now = Date.now()
  await pgClient.query(
    `INSERT INTO "${schema}"."async_jobs"
       (id, company_id, kind, title, status, payload_json, attempts, max_attempts, next_retry_at, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'queued',$5,$6,$7,$8,$9,$10)`,
    [jobId, 'c1', 'p6.distributed', 'P6 分布式队列持久性', '{}', 0, 1, now + 3_600_000, now, now],
  )
  console.log(`已向 PG 写入队列作业 ${jobId}`)

  const cookieB = await login(nodes[1])
  const jobsBefore = await json<{ ok: boolean; data?: { jobs: Array<{ id: string }> } }>(
    `http://127.0.0.1:${nodes[1].adminPort}/api/console/jobs`,
    { headers: { cookie: cookieB, 'x-eab-console': '1' } },
  )
  if (jobsBefore.status !== 200 || !jobsBefore.body.data?.jobs.some((item) => item.id === jobId)) {
    throw new Error('节点 B 通过控制台读不到 PG 队列作业')
  }
  console.log('节点 B 通过控制台读到 PG 队列作业')

  // 在 A 创建后再开 B 的 SSE，确保不会漏掉事件。
  const sseAfterCreate = expectSessionEventViaRedis(nodes[1], sessionId, 5000).then(
    () => true,
    () => false,
  )
  await sleep(1000)
  // 会话创建事件已经过去，补一次标记已读，节点 A 会广播 action=read。
  const markRead = await json(
    `http://127.0.0.1:${nodes[0].port}/api/chat/sessions/${sessionId}/read?as=u_zt`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
  )
  if (markRead.status !== 200) throw new Error(`节点 A 标记已读失败：${markRead.status}`)
  if (!(await sseAfterCreate)) throw new Error('节点 B 的 SSE 没有收到节点 A 经 Redis 广播的会话事件')
  console.log('节点 A 的会话事件经 Redis 广播到节点 B 的 SSE')

  // 先确认 A 的 SSE 真正常驻，再杀掉 A，模拟浏览器断线后的换节点重连。
  await expectSseReady(nodes[0])
  await killNode(a, 'A')
  await sleep(1000)

  const reconnectSse = expectSessionEventViaRedis(nodes[1], sessionId, 10_000).then(
    () => true,
    () => false,
  )
  await sleep(1000)
  const markReadOnB = await json(
    `http://127.0.0.1:${nodes[1].port}/api/chat/sessions/${sessionId}/read?as=u_zt`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
  )
  if (markReadOnB.status !== 200) throw new Error(`节点 B 标记已读失败：${markReadOnB.status}`)
  if (!(await reconnectSse)) throw new Error('节点 A 被杀后，新 SSE 在节点 B 重连没有收到事件')
  console.log('杀掉节点 A 后，新 SSE 在节点 B 重连并收到会话事件')

  const sessionAfterKill = await json<{ ok: boolean; data?: { session: { id: string } } }>(
    `http://127.0.0.1:${nodes[1].port}/api/chat/sessions/${sessionId}/messages?as=u_zt`,
  )
  if (sessionAfterKill.status !== 200 || sessionAfterKill.body.data?.session.id !== sessionId) {
    throw new Error('节点 A 被杀后，节点 B 读不到 PG 会话')
  }
  const jobsAfterKill = await json<{ ok: boolean; data?: { jobs: Array<{ id: string }> } }>(
    `http://127.0.0.1:${nodes[1].adminPort}/api/console/jobs`,
    { headers: { cookie: cookieB, 'x-eab-console': '1' } },
  )
  if (!jobsAfterKill.body.data?.jobs.some((item) => item.id === jobId)) {
    throw new Error('节点 A 被杀后，PG 队列作业丢失')
  }
  console.log('杀掉节点 A 后，节点 B 仍能读到 PG 会话与队列作业')

  const restartedA = startNode(nodes[0])
  await waitHealth(nodes[0])
  const readOnRestarted = await json<{ ok: boolean; data?: { session: { id: string } } }>(
    `http://127.0.0.1:${nodes[0].port}/api/chat/sessions/${sessionId}/messages?as=u_zt`,
  )
  if (readOnRestarted.status !== 200 || readOnRestarted.body.data?.session.id !== sessionId) {
    throw new Error('节点 A 重启后读不到原会话')
  }
  const cookieA = await login(nodes[0])
  const jobsOnRestarted = await json<{ ok: boolean; data?: { jobs: Array<{ id: string }> } }>(
    `http://127.0.0.1:${nodes[0].adminPort}/api/console/jobs`,
    { headers: { cookie: cookieA, 'x-eab-console': '1' } },
  )
  if (!jobsOnRestarted.body.data?.jobs.some((item) => item.id === jobId)) {
    throw new Error('节点 A 重启后读不到队列作业')
  }
  console.log('节点 A 重启后沿用显式口令，并能读到原会话与队列作业')
  await killNode(restartedA, 'A-restarted')
  await killNode(b, 'B')
  console.log('P6 共享后端双节点冒烟通过')
} catch (error) {
  failure = error
  console.error('P6 共享后端双节点冒烟失败：', error)
} finally {
  await cleanup()
  await pgClient?.end().catch(() => undefined)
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
