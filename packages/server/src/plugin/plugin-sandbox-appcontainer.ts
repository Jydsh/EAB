/**
 * Windows AppContainer 文件/网络强制边界。
 *
 * 仅作为显式诊断开关保留，不再按 capabilities 自动启用。插件工具、技能和插件
 * 功能默认在普通 worker 中执行，继承服务账号的文件、网络和子进程权限；沙箱只
 * 用于桌面端对本机项目的整理/命令执行（project.exec 的 Docker / bwrap）。
 *
 * 这里不做任何按插件名放行的分支，允许范围完全来自 PluginSandboxPolicy；只有
 * 运维显式设置 EAB_PLUGIN_TOOL_OS_SANDBOX=appcontainer/job 时才进入 OS 边界。
 *
 * 设计取舍：
 * - AppContainer profile 按实例名哈希复用，不按 worker 创建；同一实例的多个 worker
 *   共享同一个受限 SID，避免每次启动生成新 SID、在目录上不断堆积 ACE。
 * - 只给目标根授权，不再给祖先目录逐级授权。Windows 令牌通常保留
 *   SeChangeNotifyPrivilege，Node 用 `--preserve-symlinks` 跳过 realpath，实际打开
 *   文件时按目标根 ACL 判断，不需要污染 `.eab-dev` 这类大目录的继承链。
 * - 数据库是宿主注入的状态通道，单独按文件授权；插件业务文件仍只允许
 *   plugin / data / temp 三个声明根。
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PluginSandboxPolicy } from './plugin-sandbox-policy.js'
import { pluginNetworkInternetAllowed, pluginNetworkPrivateAllowed } from './plugin-capabilities.js'
import type { PluginToolSandboxSpec } from './plugin-sandbox.js'
import { pluginSandboxCapacity } from './plugin-sandbox-capacity.js'
import { windowsPowerShellPath } from './plugin-sandbox-job.js'

export type PluginSandboxOsMode = 'windows-appcontainer' | 'windows-job' | 'process'

const RUNNER_BUNDLE = fileURLToPath(new URL('../../dist/plugin-sandbox-runner.mjs', import.meta.url))

export function pluginSandboxRunnerBundlePath(): string | null {
  return existsSync(RUNNER_BUNDLE) ? RUNNER_BUNDLE : null
}

/** 只有 runner 已预打包且显式启用时才进入 AppContainer；默认始终普通 worker。 */
export function pluginSandboxAppContainerAvailable(): boolean {
  if (process.platform !== 'win32') return false
  const mode = String(process.env.EAB_PLUGIN_TOOL_OS_SANDBOX ?? '').toLowerCase()
  if (mode !== 'appcontainer') return false
  if (!windowsPowerShellPath()) return false
  return pluginSandboxRunnerBundlePath() !== null
}

/**
 * 插件工具默认不进 OS 沙箱。
 *
 * capabilities 仍然保留，用于控制台展示和访问审计；它不再决定执行权限。
 * `EAB_PLUGIN_TOOL_OS_SANDBOX=appcontainer|job` 只作为隔离诊断开关，
 * 不是常规运行路径，也不能用来阻止 Agent 调用工具/技能/插件。
 */
export function pluginSandboxOsModeFor(policy: PluginSandboxPolicy | null): PluginSandboxOsMode {
  if (process.platform !== 'win32') return 'process'
  const mode = String(process.env.EAB_PLUGIN_TOOL_OS_SANDBOX ?? '').toLowerCase()
  if (mode === 'appcontainer') {
    return policy && pluginSandboxAppContainerAvailable() ? 'windows-appcontainer' : 'process'
  }
  if (mode === 'job') {
    return pluginSandboxPolicyForLegacyOs() ? 'windows-job' : 'process'
  }
  return 'process'
}

/** 兼容旧调用：没有策略时只在 Windows 有 PowerShell 才进 Job。 */
function pluginSandboxPolicyForLegacyOs(): boolean {
  return windowsPowerShellPath() !== null
}

export interface WindowsAppContainerRun {
  readonly wrapperPath: string
  readonly profileName: string
  readonly env: Record<string, string>
}

function uniquePaths(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const path = resolve(value)
    const key = path.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(path)
    }
  }
  return out
}

function profileNameFor(instanceKey: string): string {
  return `eab-p-${createHash('sha256').update(instanceKey).digest('hex').slice(0, 24)}`
}

/** 供宿主在卸载/启动清扫时反查实例对应的 AppContainer profile。 */
export function appContainerProfileName(instanceKey: string): string {
  return profileNameFor(instanceKey)
}

const STAGING_ROOT = join(tmpdir(), 'eab-plugin-sandbox', 'staging')
const STAGING_VERSION_TTL_MS = 24 * 60 * 60 * 1000

/**
 * staging 根跟随服务数据库所在目录，而不是全机共享的 %TEMP%。
 *
 * 全机共享目录会让另一个 EAB 进程（包括测试进程）的清扫误删当前服务的活跃
 * staging；跟随数据库目录后，每个服务/测试工作目录只清扫自己的沙箱副本。
 * 数据库是 `:memory:` 或未配置时退回调用方给的数据根，再退回旧的 %TEMP%。
 */
export function appContainerStagingRootForDb(
  dbPath?: string | null,
  fallbackDataRoot?: string | null,
): string {
  const db = String(dbPath || '').trim()
  const base = db && db !== ':memory:'
    ? dirname(resolve(db))
    : String(fallbackDataRoot || '').trim()
      ? resolve(String(fallbackDataRoot))
      : null
  return base ? join(base, 'sandbox-staging') : STAGING_ROOT
}

function appContainerStagingProfileRoot(profileName: string, stagingRoot?: string): string {
  return join(stagingRoot ?? STAGING_ROOT, profileName)
}

function appContainerTempRoot(policy: PluginSandboxPolicy): string {
  return resolve(policy.roots.temp)
}

const nodeRuntimeCache = new Map<string, { executable: string; root: string }>()

/**
 * AppContainer 启动的是 `node.exe`，但系统级 Node 通常装在 Program Files，
 * 普通用户没有该文件的 WRITE_DAC，wrapper 无法给 AppContainer SID 追加 `(RX)`，
 * `icacls` 会直接“拒绝访问”。把 node.exe 复制到用户可写的 staging 根，再对副本授权。
 *
 * 副本按 Node 版本/大小/mtime 命名并复用，避免每次启动都复制 90MB+ 的可执行文件。
 */
function appContainerNodeRuntime(spec: PluginToolSandboxSpec): { executable: string; root: string } {
  const stagingRoot = appContainerStagingRootForDb(spec.dbPath, spec.dataRoot)
  const source = process.execPath
  const stat = statSync(source)
  const hash = createHash('sha256')
    .update(`${process.version}:${stat.size}:${stat.mtimeMs}`)
    .digest('hex')
    .slice(0, 12)
  const root = join(stagingRoot, '_runtime')
  const executable = join(root, `node-${hash}.exe`)
  const cached = nodeRuntimeCache.get(executable)
  if (cached) return cached

  mkdirSync(root, { recursive: true })
  if (!existsSync(executable)) {
    const temp = `${executable}.${process.pid}.${Date.now()}.tmp`
    try {
      cpSync(source, temp)
      renameSync(temp, executable)
    } catch (error) {
      rmSync(temp, { force: true })
      // 另一个 worker 刚好完成复制时 rename 会失败；目标已存在就继续复用。
      if (!existsSync(executable)) {
        throw new Error(`插件沙箱无法准备 node.exe 副本：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  const result = { executable, root }
  nodeRuntimeCache.set(executable, result)
  return result
}

/**
 * 生成 AppContainer 启动参数。调用方在 createWorker 里只负责把 env 传给 wrapper；
 * ACL 授权、profile 创建、Job 限额和管道转发都在 wrapper 内完成。
 */
export function windowsAppContainerRun(
  spec: PluginToolSandboxSpec,
  policy: PluginSandboxPolicy,
  childProcessAllowed: boolean,
): WindowsAppContainerRun {
  const runner = pluginSandboxRunnerBundlePath()
  if (!runner) throw new Error('plugin sandbox runner bundle missing')
  const temp = appContainerTempRoot(policy)
  mkdirSync(temp, { recursive: true })
  const pluginRoot = policy.roots.plugin
  // 数据库默认是宿主状态通道；启用 dbProxy 后 worker 不再拿 db 文件，
  // 连 SQLite sidecar 也不需要授权，文件边界只剩清单声明的根。
  const databaseFiles = spec.dbProxy
    ? []
    : [spec.dbPath, `${spec.dbPath}-wal`, `${spec.dbPath}-shm`]
      .filter((path) => path && path !== ':memory:')
      .filter((path) => existsSync(path))
  const nodeRuntime = appContainerNodeRuntime(spec)
  const readFiles = [runner, nodeRuntime.executable, ...databaseFiles]
  const readRoots = uniquePaths([...policy.readRoots, nodeRuntime.root, ...readFiles])
  const writeRoots = uniquePaths([...policy.writeRoots, temp, ...databaseFiles])
  const profileName = profileNameFor(spec.instanceKey)
  return {
    wrapperPath: windowsAppContainerWrapperPath(),
    profileName,
    env: {
      EAB_APPCONTAINER: '1',
      EAB_JOB_CHILD_EXE: nodeRuntime.executable,
      EAB_APPCONTAINER_PROFILE: profileName,
      EAB_APPCONTAINER_NETWORK: pluginNetworkInternetAllowed(policy.network) ? '1' : '0',
      EAB_APPCONTAINER_PRIVATE_NETWORK: pluginNetworkPrivateAllowed(policy.network) ? '1' : '0',
      EAB_APPCONTAINER_READ: readRoots.join('|'),
      EAB_APPCONTAINER_WRITE: writeRoots.join('|'),
      EAB_APPCONTAINER_TEMP: temp,
      EAB_APPCONTAINER_CWD: pluginRoot,
      EAB_APPCONTAINER_SKIP_GRANT: pluginRoot,
      EAB_PLUGIN_SANDBOX_PLUGIN_ROOT: pluginRoot,
      EAB_APPCONTAINER_PROCESS_LIMIT: String(
        childProcessAllowed ? pluginSandboxCapacityProcessLimit() : 1,
      ),
    },
  }
}

function pluginSandboxCapacityProcessLimit(): number {
  return pluginSandboxCapacity().processLimit
}

const profileSidCache = new Map<string, string>()
/** 只记录插件自己的 data/temp 根；runner、exe、数据库文件属于宿主，不能撤 ACE。 */
const aclRootsByInstance = new Map<string, readonly string[]>()

function rememberAppContainerAclRoots(instanceKey: string, roots: readonly string[]): void {
  const unique = uniquePaths(roots.filter((path) => Boolean(path && path.trim())))
  if (unique.length > 0) aclRootsByInstance.set(instanceKey, unique)
}

/**
 * 取 AppContainer profile 的 SID。先让 wrapper 只建 profile 并打印 SID，
 * 这样大插件可以先在空目录上挂继承 ACE，再把文件复制进去。
 */
function appContainerProfileSid(profileName: string, wrapperPath: string): string {
  const cached = profileSidCache.get(profileName)
  if (cached) return cached
  const result = spawnSync(windowsPowerShellPath()!, [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    wrapperPath,
  ], {
    env: {
      ...process.env,
      EAB_APPCONTAINER_PROFILE: profileName,
      EAB_APPCONTAINER_PRINT_SID: '1',
    },
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  })
  const sid = String(result.stdout || '').match(/S-1-15-2-\d+-\d+-\d+-\d+-\d+-\d+-\d+/)?.[0]
  if (!sid) {
    throw new Error(`AppContainer profile 没有返回 SID：${String(result.stderr || '').slice(-500)}`)
  }
  profileSidCache.set(profileName, sid)
  return sid
}

/** 只派生 SID，不创建 profile；用于 profile 已删除但目录 ACE 仍需回收的场景。 */
function deriveAppContainerProfileSid(profileName: string): string {
  const cached = profileSidCache.get(profileName)
  if (cached) return cached
  const powershell = windowsPowerShellPath()
  if (!powershell) throw new Error('Windows PowerShell 不可用，无法派生 AppContainer SID')
  const result = spawnSync(powershell, [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    windowsAppContainerWrapperPath(),
  ], {
    env: {
      ...process.env,
      EAB_APPCONTAINER_PROFILE: profileName,
      EAB_APPCONTAINER_DERIVE_SID: '1',
    },
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  })
  const sid = String(result.stdout || '').match(/S-1-15-2-\d+-\d+-\d+-\d+-\d+-\d+-\d+/)?.[0]
  if (!sid) {
    throw new Error(`AppContainer profile 没有派生 SID：${String(result.stderr || '').slice(-500)}`)
  }
  profileSidCache.set(profileName, sid)
  return sid
}

/** 空目录上挂继承 ACE；之后复制进去的每个文件都会继承这个只读 ACE。 */
function grantEmptyDirectory(path: string, sid: string): void {
  const result = spawnSync('icacls.exe', [path, '/grant', `*${sid}:(OI)(CI)(RX)`, '/Q'], {
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  })
  if (result.status !== 0) {
    throw new Error(`icacls 预授权失败：${path} ${String(result.stdout || result.stderr).slice(-500)}`)
  }
}

function stagedPluginRoot(
  source: string,
  profileName: string,
  checksum: string,
  stagingRoot?: string,
): string {
  const key = checksum || createHash('sha256').update(source).digest('hex').slice(0, 16)
  return join(appContainerStagingProfileRoot(profileName, stagingRoot), key.slice(0, 24), 'plugin')
}

/** 删除同一 profile 下超过保留期的旧 checksum 目录，避免升级后无限堆积 staging。 */
function pruneOldStagingVersions(
  profileName: string,
  keepDir: string,
  stagingRoot?: string,
): void {
  const root = appContainerStagingProfileRoot(profileName, stagingRoot)
  if (!existsSync(root)) return
  const now = Date.now()
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const path = join(root, entry.name)
    try {
      if (resolve(path) === resolve(keepDir)) continue
      if (now - statSync(path).mtimeMs < STAGING_VERSION_TTL_MS) continue
      rmSync(path, { recursive: true, force: true })
    } catch {
      // 旧版本可能仍被正在退出的 worker 占用；下一轮启动清扫再处理。
    }
  }
}

/** Windows 原生多线程复制；不可用时退回 Node cpSync，保持非 Windows 测试可用。 */
export function copyPluginTree(source: string, target: string): void {
  const robocopy =
    process.platform === 'win32'
      ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'robocopy.exe')
      : null
  if (robocopy && existsSync(robocopy)) {
    const result = spawnSync(
      robocopy,
      [
        source,
        target,
        '/E',
        '/COPY:DAT',
        '/DCOPY:T',
        '/R:0',
        '/W:0',
        '/MT:16',
        '/NFL',
        '/NDL',
        '/NJH',
        '/NJS',
        '/NP',
      ],
      { encoding: 'utf8', timeout: 180_000, windowsHide: true },
    )
    // robocopy 0-7 是成功/有文件变化；8 以上才是失败。
    if (result.status !== null && result.status < 8) return
    throw new Error(
      `robocopy 复制插件包失败（exit=${result.status}）：${String(result.stderr || result.stdout || result.error || '').slice(-500)}`,
    )
  }
  for (const entry of readdirSync(source)) {
    cpSync(join(source, entry), join(target, entry), {
      recursive: true,
      force: true,
      dereference: true,
    })
  }
}

/**
 * 把插件包复制到沙箱自己的只读根再启动 AppContainer。
 *
 * 原因：直接对 `.eab-dev/plugins/<id>` 加 `(OI)(CI)` 会触发 Windows 向已有
 * 上千/上万个子项传播 ACE，`icacls` 在大目录上会长时间卡住，而且会污染用户目录。
 * 先在空的 staging 根上挂继承 ACE，再复制文件，复制出来的每个文件天然继承只读权限。
 */
export function prepareWindowsAppContainerSpec(
  spec: PluginToolSandboxSpec,
  policy: PluginSandboxPolicy,
): { spec: PluginToolSandboxSpec; policy: PluginSandboxPolicy } {
  const source = resolve(String(spec.record.dir || policy.roots.plugin))
  const profileName = profileNameFor(spec.instanceKey)
  const wrapperPath = windowsAppContainerWrapperPath()
  const stagingRoot = appContainerStagingRootForDb(spec.dbPath, spec.dataRoot)
  rememberAppContainerAclRoots(spec.instanceKey, [policy.roots.data, policy.roots.temp])
  const staged = stagedPluginRoot(
    source,
    profileName,
    String(spec.record.checksum || ''),
    stagingRoot,
  )
  const marker = join(staged, '.eab-staged')
  if (!existsSync(marker)) {
    mkdirSync(staged, { recursive: true })
    rmSync(marker, { force: true })
    const sid = appContainerProfileSid(profileName, wrapperPath)
    grantEmptyDirectory(staged, sid)
    copyPluginTree(source, staged)
    writeFileSync(marker, new Date().toISOString(), 'utf8')
    pruneOldStagingVersions(profileName, dirname(staged), stagingRoot)
  }
  const nextPolicy: PluginSandboxPolicy = {
    ...policy,
    roots: { ...policy.roots, plugin: staged },
    readRoots: policy.readRoots.map((path) => (resolve(path) === source ? staged : path)),
  }
  return {
    spec: {
      ...spec,
      record: { ...spec.record, dir: staged },
      policy: nextPolicy,
    },
    policy: nextPolicy,
  }
}

/** 删除 AppContainer profile；profile 已不存在时 wrapper 视为成功。 */
function deleteWindowsAppContainerProfile(profileName: string): void {
  if (process.platform !== 'win32') return
  const powershell = windowsPowerShellPath()
  if (!powershell) throw new Error('Windows PowerShell 不可用，无法删除 AppContainer profile')
  const result = spawnSync(
    powershell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', windowsAppContainerWrapperPath()],
    {
      env: {
        ...process.env,
        EAB_APPCONTAINER_PROFILE: profileName,
        EAB_APPCONTAINER_DELETE_PROFILE: '1',
      },
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    },
  )
  profileSidCache.delete(profileName)
  if (result.status !== 0) {
    throw new Error(
      `删除 AppContainer profile 失败：${profileName} ${String(result.stderr || result.stdout || result.error || '').slice(-500)}`,
    )
  }
}

/** 从插件 data/temp 根上移除 profile SID；ACE 是根上的继承项，不需要逐文件 /T。 */
function removeAppContainerAcl(
  roots: readonly string[],
  sid: string,
): { cleaned: number; errors: string[] } {
  let cleaned = 0
  const errors: string[] = []
  for (const path of uniquePaths(roots)) {
    if (!existsSync(path)) continue
    const result = spawnSync('icacls.exe', [path, '/remove', `*${sid}`, '/Q'], {
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    })
    if (result.status === 0) {
      cleaned += 1
      continue
    }
    errors.push(`${path}: ${String(result.stdout || result.stderr || result.error || '').slice(-300)}`)
  }
  return { cleaned, errors }
}

export interface AppContainerCleanupResult {
  readonly profileName: string
  readonly stagingRemoved: boolean
  readonly profileDeleted: boolean
  readonly aclRootsCleaned: number
  readonly aclErrors: readonly string[]
  readonly error: string | null
}

/** 实例不再启用时清掉 staging、profile 和插件 data/temp 上的 SID ACE；调用前必须确认该实例没有运行中的 worker。 */
export function cleanupWindowsAppContainerState(
  instanceKey: string,
  options: {
    stagingRoot?: string
    deleteProfile?: boolean
    aclRoots?: readonly string[]
  } = {},
): AppContainerCleanupResult {
  const profileName = profileNameFor(instanceKey)
  const stagingRoot = join(options.stagingRoot ?? STAGING_ROOT, profileName)
  const aclRoots = options.aclRoots ?? aclRootsByInstance.get(instanceKey) ?? []
  let stagingRemoved = false
  let profileDeleted = false
  let aclRootsCleaned = 0
  let aclErrors: string[] = []
  let error: string | null = null
  if (aclRoots.length > 0) {
    try {
      const outcome = removeAppContainerAcl(aclRoots, deriveAppContainerProfileSid(profileName))
      aclRootsCleaned = outcome.cleaned
      aclErrors = outcome.errors
      if (aclErrors.length > 0) error = `回收 AppContainer ACE 部分失败：${aclErrors.join('；')}`
    } catch (cause) {
      error = `回收 AppContainer ACE 失败：${(cause as Error).message}`
    }
  }
  if (existsSync(stagingRoot)) {
    try {
      rmSync(stagingRoot, { recursive: true, force: true })
      stagingRemoved = true
    } catch (cause) {
      const message = `删除 staging 失败：${(cause as Error).message}`
      error = error ? `${error}；${message}` : message
    }
  }
  if (options.deleteProfile !== false) {
    try {
      deleteWindowsAppContainerProfile(profileName)
      profileDeleted = true
    } catch (cause) {
      error = error ? `${error}；${(cause as Error).message}` : (cause as Error).message
    }
  }
  aclRootsByInstance.delete(instanceKey)
  return { profileName, stagingRemoved, profileDeleted, aclRootsCleaned, aclErrors, error }
}

export interface AppContainerSweepResult {
  readonly removed: readonly string[]
  readonly failed: readonly string[]
}

/**
 * 启动/重新加载后清扫不再活跃的 profile 和 staging。
 *
 * 只按 profile 目录名判断；活跃实例的目录一律保留。服务启动时没有 worker，
 * 因此可以安全调用；运行期调用前应先确认没有正在退出的 worker。
 */
export function sweepWindowsAppContainerStaging(
  activeInstanceKeys: ReadonlySet<string>,
  options: { stagingRoot?: string; deleteProfiles?: boolean } = {},
): AppContainerSweepResult {
  const activeProfiles = new Set([...activeInstanceKeys].map(profileNameFor))
  const root = options.stagingRoot ?? STAGING_ROOT
  if (!existsSync(root)) return { removed: [], failed: [] }
  const removed: string[] = []
  const failed: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || activeProfiles.has(entry.name)) continue
    const path = join(root, entry.name)
    try {
      rmSync(path, { recursive: true, force: true })
      removed.push(entry.name)
    } catch (cause) {
      failed.push(`${entry.name}: ${(cause as Error).message}`)
      continue
    }
    if (options.deleteProfiles !== false) {
      try {
        deleteWindowsAppContainerProfile(entry.name)
      } catch (cause) {
        failed.push(`${entry.name}: ${(cause as Error).message}`)
      }
    }
  }
  return { removed, failed }
}

const APP_CONTAINER_CS = String.raw`
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Tasks;

public static class EabAppContainer {
  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_ATTRIBUTES {
    public uint nLength;
    public IntPtr lpSecurityDescriptor;
    public bool bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct SID_AND_ATTRIBUTES {
    public IntPtr Sid;
    public uint Attributes;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_CAPABILITIES {
    public IntPtr AppContainerSid;
    public IntPtr Capabilities;
    public uint CapabilityCount;
    public uint Reserved;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct STARTUPINFO {
    public uint cb;
    public IntPtr lpReserved;
    public IntPtr lpDesktop;
    public IntPtr lpTitle;
    public uint dwX;
    public uint dwY;
    public uint dwXSize;
    public uint dwYSize;
    public uint dwXCountChars;
    public uint dwYCountChars;
    public uint dwFillAttribute;
    public uint dwFlags;
    public ushort wShowWindow;
    public ushort cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public uint dwProcessId;
    public uint dwThreadId;
  }

  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern int CreateAppContainerProfile(string pszAppContainerName, string pszDisplayName, string pszDescription, IntPtr pCapabilities, uint dwCapabilityCount, out IntPtr ppSidAppContainerSid);

  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern int DeriveAppContainerSidFromAppContainerName(string pszAppContainerName, out IntPtr ppSidAppContainerSid);

  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern int DeleteAppContainerProfile(string pszAppContainerName);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool ConvertSidToStringSid(IntPtr sid, out string stringSid);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool ConvertStringSidToSid(string stringSid, out IntPtr sid);

  [DllImport("advapi32.dll")]
  static extern IntPtr FreeSid(IntPtr sid);

  [DllImport("kernel32.dll")]
  static extern IntPtr LocalFree(IntPtr handle);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, uint nSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr GetStdHandle(int nStdHandle);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool ReadFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToRead, out uint lpNumberOfBytesRead, IntPtr lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool WriteFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite, out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref uint lpSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr attribute, ref SECURITY_CAPABILITIES lpValue, uint cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

  [DllImport("kernel32.dll")]
  static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcess(string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  const uint HANDLE_FLAG_INHERIT = 0x1;
  const uint STARTF_USESTDHANDLES = 0x100;
  const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
  const uint CREATE_NO_WINDOW = 0x08000000;
  const uint INFINITE = 0xFFFFFFFF;
  const uint JOB_FLAGS = 0x100 | 0x200 | 0x4 | 0x8 | 0x2000;
  const int JOB_EXTENDED_LIMIT = 9;
  const int STD_INPUT_HANDLE = -10;
  const int STD_OUTPUT_HANDLE = -11;
  const int STD_ERROR_HANDLE = -12;
  static readonly IntPtr PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = (IntPtr)0x00020009;
  static IntPtr profileSid = IntPtr.Zero;

  public static string EnsureProfile(string name) {
    IntPtr sid = IntPtr.Zero;
    int hr = CreateAppContainerProfile(name, name, "EAB plugin sandbox", IntPtr.Zero, 0, out sid);
    if (hr != 0 || sid == IntPtr.Zero) {
      int derived = DeriveAppContainerSidFromAppContainerName(name, out sid);
      if (derived != 0 || sid == IntPtr.Zero) throw new Exception("CreateAppContainerProfile failed: 0x" + hr.ToString("X8"));
    }
    profileSid = sid;
    string text;
    if (!ConvertSidToStringSid(sid, out text)) throw new Exception("ConvertSidToStringSid failed");
    return text;
  }

  public static string DeriveProfileSid(string name) {
    IntPtr sid = IntPtr.Zero;
    int hr = DeriveAppContainerSidFromAppContainerName(name, out sid);
    if (hr != 0 || sid == IntPtr.Zero) throw new Exception("DeriveAppContainerSidFromAppContainerName failed: 0x" + hr.ToString("X8"));
    string text;
    if (!ConvertSidToStringSid(sid, out text)) throw new Exception("ConvertSidToStringSid failed");
    return text;
  }

  public static void DeleteProfile(string name) {
    int hr = DeleteAppContainerProfile(name);
    if (hr == 0) return;
    // ERROR_NOT_FOUND：profile 已经不存在，卸载清理按成功处理。
    if (hr == unchecked((int)0x80070490)) return;
    throw new Exception("DeleteAppContainerProfile failed: 0x" + hr.ToString("X8"));
  }

  static bool SetLimits(IntPtr job, ulong memoryBytes, ulong cpuSeconds, uint processLimit) {
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_FLAGS;
    info.BasicLimitInformation.PerJobUserTimeLimit = (long)(cpuSeconds * 10000000UL);
    info.BasicLimitInformation.ActiveProcessLimit = processLimit;
    info.ProcessMemoryLimit = (UIntPtr)memoryBytes;
    info.JobMemoryLimit = (UIntPtr)memoryBytes;
    uint size = (uint)Marshal.SizeOf(info);
    return SetInformationJobObject(job, JOB_EXTENDED_LIMIT, ref info, size);
  }

  static Task PumpAsync(IntPtr input, IntPtr output, bool closeInput, bool closeOutput) {
    return Task.Run(() => {
      var buffer = new byte[8192];
      try {
        while (true) {
          uint read = 0;
          if (!ReadFile(input, buffer, (uint)buffer.Length, out read, IntPtr.Zero) || read == 0) break;
          uint written = 0;
          if (!WriteFile(output, buffer, read, out written, IntPtr.Zero)) break;
        }
      } finally {
        if (closeInput) CloseHandle(input);
        if (closeOutput) CloseHandle(output);
      }
    });
  }

  public static int Run(string exe, string commandLine, string cwd, bool internet, bool privateNetwork, uint memoryMb, uint cpuSeconds, uint processLimit) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Exception("CreateJobObject failed");
    if (!SetLimits(job, (ulong)memoryMb * 1024UL * 1024UL, cpuSeconds, processLimit)) throw new Exception("SetInformationJobObject failed");

    IntPtr stdinRead = IntPtr.Zero, stdinWrite = IntPtr.Zero;
    IntPtr stdoutRead = IntPtr.Zero, stdoutWrite = IntPtr.Zero;
    IntPtr stderrRead = IntPtr.Zero, stderrWrite = IntPtr.Zero;
    IntPtr capMem = IntPtr.Zero;
    IntPtr[] capSids = new IntPtr[2];
    IntPtr attrList = IntPtr.Zero;
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
    Task stdinTask = null, stdoutTask = null, stderrTask = null;
    try {
      var sa = new SECURITY_ATTRIBUTES();
      sa.nLength = (uint)Marshal.SizeOf(sa);
      sa.bInheritHandle = true;
      if (!CreatePipe(out stdinRead, out stdinWrite, ref sa, 0)) throw new Exception("CreatePipe stdin failed");
      if (!CreatePipe(out stdoutRead, out stdoutWrite, ref sa, 0)) throw new Exception("CreatePipe stdout failed");
      if (!CreatePipe(out stderrRead, out stderrWrite, ref sa, 0)) throw new Exception("CreatePipe stderr failed");
      SetHandleInformation(stdinWrite, HANDLE_FLAG_INHERIT, 0);
      SetHandleInformation(stdoutRead, HANDLE_FLAG_INHERIT, 0);
      SetHandleInformation(stderrRead, HANDLE_FLAG_INHERIT, 0);

      var caps = new SECURITY_CAPABILITIES();
      caps.AppContainerSid = profileSid;
      int capCount = 0;
      if (internet) {
        if (!ConvertStringSidToSid("S-1-15-3-1", out capSids[capCount])) throw new Exception("ConvertStringSidToSid internetClient failed");
        capCount++;
      }
      if (privateNetwork) {
        if (!ConvertStringSidToSid("S-1-15-3-3", out capSids[capCount])) throw new Exception("ConvertStringSidToSid privateNetworkClientServer failed");
        capCount++;
      }
      if (capCount > 0) {
        int capSize = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
        capMem = Marshal.AllocHGlobal(capSize * capCount);
        for (int i = 0; i < capCount; i++) {
          var cap = new SID_AND_ATTRIBUTES();
          cap.Sid = capSids[i];
          cap.Attributes = 4;
          Marshal.StructureToPtr(cap, new IntPtr(capMem.ToInt64() + i * capSize), false);
        }
        caps.Capabilities = capMem;
        caps.CapabilityCount = (uint)capCount;
      }

      uint attrSize = 0;
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
      if (attrSize == 0) throw new Exception("InitializeProcThreadAttributeList size failed");
      attrList = Marshal.AllocHGlobal((int)attrSize);
      if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize)) throw new Exception("InitializeProcThreadAttributeList failed");
      if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, ref caps, (uint)Marshal.SizeOf(caps), IntPtr.Zero, IntPtr.Zero)) throw new Exception("UpdateProcThreadAttribute failed");

      var si = new STARTUPINFOEX();
      si.StartupInfo.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFOEX));
      si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
      si.StartupInfo.hStdInput = stdinRead;
      si.StartupInfo.hStdOutput = stdoutWrite;
      si.StartupInfo.hStdError = stderrWrite;
      si.lpAttributeList = attrList;

      uint flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;
      if (!CreateProcess(exe, commandLine, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, cwd, ref si, out pi)) {
        throw new Exception("CreateProcess failed: " + Marshal.GetLastWin32Error());
      }
      if (!AssignProcessToJobObject(job, pi.hProcess)) {
        TerminateProcess(pi.hProcess, 1);
        throw new Exception("AssignProcessToJobObject failed");
      }
      CloseHandle(pi.hThread);
      CloseHandle(stdinRead);
      CloseHandle(stdoutWrite);
      CloseHandle(stderrWrite);
      stdinRead = stdoutWrite = stderrWrite = IntPtr.Zero;

      stdinTask = PumpAsync(GetStdHandle(STD_INPUT_HANDLE), stdinWrite, false, true);
      stdoutTask = PumpAsync(stdoutRead, GetStdHandle(STD_OUTPUT_HANDLE), true, false);
      stderrTask = PumpAsync(stderrRead, GetStdHandle(STD_ERROR_HANDLE), true, false);
      stdinWrite = IntPtr.Zero;
      stdoutRead = IntPtr.Zero;
      stderrRead = IntPtr.Zero;

      WaitForSingleObject(pi.hProcess, INFINITE);
      uint code = 0;
      GetExitCodeProcess(pi.hProcess, out code);
      stdoutTask.Wait();
      stderrTask.Wait();
      return (int)code;
    } finally {
      if (stdinRead != IntPtr.Zero) CloseHandle(stdinRead);
      if (stdinWrite != IntPtr.Zero) CloseHandle(stdinWrite);
      if (stdoutRead != IntPtr.Zero) CloseHandle(stdoutRead);
      if (stdoutWrite != IntPtr.Zero) CloseHandle(stdoutWrite);
      if (stderrRead != IntPtr.Zero) CloseHandle(stderrRead);
      if (stderrWrite != IntPtr.Zero) CloseHandle(stderrWrite);
      if (attrList != IntPtr.Zero) DeleteProcThreadAttributeList(attrList);
      if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
      if (capMem != IntPtr.Zero) Marshal.FreeHGlobal(capMem);
      for (int i = 0; i < capSids.Length; i++) {
        if (capSids[i] != IntPtr.Zero) LocalFree(capSids[i]);
      }
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      if (job != IntPtr.Zero) CloseHandle(job);
    }
  }
}
`

const APP_CONTAINER_ESM_HOOKS = String.raw`
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const pluginRoot = process.env.EAB_PLUGIN_SANDBOX_PLUGIN_ROOT || ''

export async function resolve(specifier, context, nextResolve) {
  // 内置模块交给 Node；文件路径直接短接，避免 Node 在 AppContainer 里对盘符根做
  // realpath/lstat——那是 AppContainer 令牌没有读属性的位置。
  if (specifier.startsWith('node:')) return nextResolve(specifier, context)
  if (specifier.startsWith('file:')) return { url: specifier, shortCircuit: true }
  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')) {
    return { url: new URL(specifier, context.parentURL).href, shortCircuit: true }
  }
  // 裸包名只在插件自己的 node_modules 里解析，不向盘符根回溯。
  if (pluginRoot) {
    try {
      const require = createRequire(context.parentURL)
      const resolved = require.resolve(specifier, { paths: [pluginRoot] })
      return { url: pathToFileURL(resolved).href, shortCircuit: true }
    } catch {
      // 落到默认解析，让 Node 给出真实的“找不到包”错误。
    }
  }
  return nextResolve(specifier, context)
}
`

/** AppContainer 下 Node 的动态 import 会 realpath 到盘符根；用内存 loader 短接文件解析。 */
export function appContainerEsmLoaderUrl(): string {
  const hooksUrl = 'data:text/javascript,' + encodeURIComponent(APP_CONTAINER_ESM_HOOKS)
  const register = `import { register } from 'node:module'; register(${JSON.stringify(hooksUrl)})`
  return 'data:text/javascript,' + encodeURIComponent(register)
}

const APP_CONTAINER_WRAPPER = String.raw`$ErrorActionPreference = 'Stop'
$src = @'
${APP_CONTAINER_CS}
'@
Add-Type -TypeDefinition $src -Language CSharp

$memoryMb = [int]($env:EAB_JOB_MEMORY_MB -as [int])
if ($memoryMb -le 0) { $memoryMb = 768 }
$cpuSeconds = [int]($env:EAB_JOB_CPU_SECONDS -as [int])
if ($cpuSeconds -le 0) { $cpuSeconds = 300 }
$processLimit = [int]($env:EAB_APPCONTAINER_PROCESS_LIMIT -as [int])
if ($processLimit -le 0) { $processLimit = 16 }

$profile = $env:EAB_APPCONTAINER_PROFILE
if (-not $profile) { throw 'EAB_APPCONTAINER_PROFILE missing' }
if ($env:EAB_APPCONTAINER_DERIVE_SID -eq '1') {
  Write-Output ([EabAppContainer]::DeriveProfileSid($profile))
  exit 0
}
if ($env:EAB_APPCONTAINER_DELETE_PROFILE -eq '1') {
  [EabAppContainer]::DeleteProfile($profile)
  exit 0
}
$sid = [EabAppContainer]::EnsureProfile($profile)
if ($env:EAB_APPCONTAINER_PRINT_SID -eq '1') { Write-Output $sid; exit 0 }

$exe = $env:EAB_JOB_CHILD_EXE
if (-not $exe) { throw 'EAB_JOB_CHILD_EXE missing' }
$childArgs = @($env:EAB_JOB_CHILD_ARGS -split ([char]31))
$cmd = 'node ' + (($childArgs | ForEach-Object { '"' + ([string]$_).Replace('"', '\"') + '"' }) -join ' ')

$icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
function Grant($path, $rights, [bool]$directory) {
  $path = ([string]$path).Trim()
  if (-not $path) { return }
  if (-not (Test-Path -LiteralPath $path)) { return }
  if ($env:EAB_APPCONTAINER_SKIP_GRANT -and $path.StartsWith($env:EAB_APPCONTAINER_SKIP_GRANT, [System.StringComparison]::OrdinalIgnoreCase)) { return }
  if ($path -match '^[A-Za-z]:\\?$' -or $path -eq '\') { return }
  if ($directory) { $rights = '(OI)(CI)' + $rights }
  $arg = '*' + $sid + ':' + $rights
  & $icacls $path /grant $arg /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed: $path $arg" }
}

foreach ($path in @($env:EAB_APPCONTAINER_READ -split '\|')) {
  if (-not $path) { continue }
  Grant $path '(RX)' ([bool](Test-Path -LiteralPath $path -PathType Container))
}
foreach ($path in @($env:EAB_APPCONTAINER_WRITE -split '\|')) {
  if (-not $path) { continue }
  Grant $path '(M)' ([bool](Test-Path -LiteralPath $path -PathType Container))
}

$env:TEMP = $env:EAB_APPCONTAINER_TEMP
$env:TMP = $env:EAB_APPCONTAINER_TEMP
$env:HOME = $env:EAB_APPCONTAINER_TEMP
$env:USERPROFILE = $env:EAB_APPCONTAINER_TEMP
$network = $env:EAB_APPCONTAINER_NETWORK -eq '1'
$privateNetwork = $env:EAB_APPCONTAINER_PRIVATE_NETWORK -eq '1'
$cwd = $env:EAB_APPCONTAINER_CWD
if (-not $cwd -or -not (Test-Path -LiteralPath $cwd -PathType Container)) { $cwd = $env:EAB_APPCONTAINER_TEMP }
$code = [EabAppContainer]::Run($exe, $cmd, $cwd, $network, $privateNetwork, [uint32]$memoryMb, [uint32]$cpuSeconds, [uint32]$processLimit)
exit $code
`

let cachedPath: string | null = null

export function windowsAppContainerWrapperPath(): string {
  if (cachedPath) return cachedPath
  const digest = createHash('sha256').update(APP_CONTAINER_WRAPPER).digest('hex').slice(0, 12)
  const dir = join(tmpdir(), 'eab-plugin-sandbox')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `windows-appcontainer-${digest}.ps1`)
  // 每次写入，避免旧进程缓存了旧版本脚本；文件很小，成本可忽略。
  writeFileSync(path, APP_CONTAINER_WRAPPER, 'utf8')
  cachedPath = path
  return path
}

/** 测试/诊断用：列出当前实例会授权的最小根集合。 */
export function appContainerRootSet(policy: PluginSandboxPolicy): {
  read: string[]
  write: string[]
  temp: string
} {
  return {
    read: uniquePaths(policy.readRoots),
    write: uniquePaths(policy.writeRoots),
    temp: appContainerTempRoot(policy),
  }
}
