/**
 * 运行时能力注册表（P1 骨架）。
 *
 * 目的：把“有没有某个后端连接”提升为“某个业务能力由谁提供、当前是否健康”。
 * 这一版只做只读汇总，不改变 local 默认路径；P2/P3 再把业务逐步接到这些能力上。
 */
import type { RuntimeProfile, ServerConfig } from '../config.js'
import type { BackendState, BackendStatus } from './types.js'

export type CapabilityId =
  | 'relational'
  | 'coordination'
  | 'cache'
  | 'storage-pool'
  | 'queue'
  | 'console-session'
  | 'audit'
  | 'event-bus'

/** blocked 表示当前 profile 需要该能力，但代码还没实现对应 provider。 */
export type CapabilityState = BackendState | 'blocked'

export interface CapabilityStatus {
  readonly id: CapabilityId
  readonly label: string
  readonly provider: string
  readonly state: CapabilityState
  readonly strict: boolean
  readonly profile: RuntimeProfile
  readonly detail: string
}

function findStatus(statuses: readonly BackendStatus[], id: string): BackendStatus | undefined {
  return statuses.find((status) => status.id === id)
}

function externalState(
  status: BackendStatus | undefined,
  strict: boolean,
): CapabilityState {
  if (!status) return 'ready'
  if (status.state === 'failed') return strict ? 'failed' : 'degraded'
  return status.state
}

function redisProvider(status: BackendStatus | undefined): string {
  return status?.state === 'ready' ? 'redis' : 'memory'
}

function buildRelational(config: ServerConfig): CapabilityStatus {
  if (config.runtimeProfile === 'distributed') {
    return {
      id: 'relational',
      label: '事务主数据',
      provider: 'postgres',
      state: 'blocked',
      strict: config.backendsStrict,
      profile: config.runtimeProfile,
      detail: 'P4g 尚未收口：计划/Trace/语音/工作任务/队列已接 PG，权限审批与用户角色主数据仍走 SQLite',
    }
  }
  return {
    id: 'relational',
    label: '事务主数据',
    provider: 'sqlite',
    state: 'ready',
    strict: config.backendsStrict,
    profile: config.runtimeProfile,
    detail: 'SQLite 单写主库；local/hybrid 默认路径',
  }
}

function buildQueue(config: ServerConfig): CapabilityStatus {
  if (config.runtimeProfile === 'distributed') {
    const shared = config.relationalStore === 'postgres'
    return {
      id: 'queue',
      label: '共享任务队列',
      provider: shared ? 'postgres' : 'sqlite',
      state: shared ? 'ready' : 'blocked',
      strict: config.backendsStrict,
      profile: config.runtimeProfile,
      detail: shared
        ? 'async_jobs 已跨实例共享；租约抢占、重试/dead-letter 与 worker 单活已完成'
        : 'distributed 需要 EAB_RELATIONAL_STORE=postgres；当前仍是 SQLite 队列',
    }
  }
  return {
    id: 'queue',
    label: '共享任务队列',
    provider: 'sqlite',
    state: 'ready',
    strict: config.backendsStrict,
    profile: config.runtimeProfile,
    detail: 'SQLite 队列 + 进程内轮询；distributed 时切共享 async_jobs',
  }
}

function buildConsoleSession(config: ServerConfig): CapabilityStatus {
  if (config.runtimeProfile === 'distributed') {
    return {
      id: 'console-session',
      label: '控制台会话',
      provider: 'signed-cookie',
      state: 'ready',
      strict: config.backendsStrict,
      profile: config.runtimeProfile,
      detail: config.adminPassword
        ? 'HMAC 签名 Cookie，跨节点无状态验签；已显式配置 EAB_ADMIN_PASSWORD'
        : 'HMAC 签名 Cookie，跨节点无状态验签；API 节点需共享 EAB_HOME 的 admin-credentials.txt，或显式设置 EAB_ADMIN_PASSWORD',
    }
  }
  return {
    id: 'console-session',
    label: '控制台会话',
    provider: 'signed-cookie',
    state: 'ready',
    strict: config.backendsStrict,
    profile: config.runtimeProfile,
    detail: 'HMAC 签名 Cookie，无状态验签；单机默认',
  }
}

/**
 * 根据当前 profile 与后端连接状态生成能力矩阵。
 * 只做展示/探针，不触发连接，也不改变业务路径。
 */
export function buildCapabilityStatuses(
  profile: RuntimeProfile,
  statuses: readonly BackendStatus[],
  config: ServerConfig,
): CapabilityStatus[] {
  const strict = config.backendsStrict
  const redis = findStatus(statuses, 'redis')
  const pubsub = findStatus(statuses, 'redis-pubsub')
  const postgresAudit = findStatus(statuses, 'postgres-audit')
  const redisState = externalState(redis, strict)

  const audit: CapabilityStatus = {
    id: 'audit',
    label: '审计账本',
    provider: postgresAudit?.state === 'ready' ? 'postgres' : 'sqlite',
    state: profile === 'distributed' ? 'blocked' : 'ready',
    strict,
    profile,
    detail:
      profile === 'distributed'
        ? 'P4 尚未完成：审计链仍以 SQLite 为权威，PostgreSQL 只是镜像'
        : postgresAudit?.state === 'ready'
          ? 'PostgreSQL 审计镜像可用；SQLite 仍是权威链'
          : 'SQLite append-only 哈希链；PG 镜像未接入或未追平',
  }

  const coordination: CapabilityStatus =
    profile === 'distributed'
      ? {
          id: 'coordination',
          label: '会话锁/租约',
          provider: redis?.state === 'ready' ? 'redis' : 'memory',
          state: redis?.state === 'ready' ? 'ready' : 'blocked',
          strict,
          profile,
          detail:
            redis?.state === 'ready'
              ? 'Redis 会话锁/桌面桥/SSE 在线计数可用；distributed 剩余 P4 主数据'
              : 'distributed 需要 Redis 共享租约；当前 Redis 未就绪',
        }
      : {
          id: 'coordination',
          label: '会话锁/租约',
          provider: redisProvider(redis),
          state: redisState,
          strict,
          profile,
          detail:
            redisState === 'ready'
              ? redis?.state === 'ready'
                ? 'Redis 租约可用（会话锁/桌面桥/SSE）'
                : '进程内/SQLite 租约；单机默认'
              : `Redis 不可用，按 profile ${strict ? '严格失败' : '降级'}：${redis?.detail ?? '未接入'}`,
        }

  const cache: CapabilityStatus =
    profile === 'distributed' && redis?.state !== 'ready'
      ? {
          id: 'cache',
          label: '缓存',
          provider: 'memory',
          state: 'blocked',
          strict,
          profile,
          detail: 'distributed 需要 Redis 共享缓存；当前 Redis 未就绪',
        }
      : {
          id: 'cache',
          label: '缓存',
          provider: redisProvider(redis),
          state: redisState,
          strict,
          profile,
          detail: redis?.state === 'ready' ? 'Redis + 内存混合缓存' : '内存缓存；单机默认',
        }

  const storagePool: CapabilityStatus = {
    id: 'storage-pool',
    label: '统一存储池',
    provider: config.objectStorage ? 's3' : 'local',
    state: profile === 'distributed' ? 'blocked' : 'ready',
    strict,
    profile,
    detail:
      profile === 'distributed'
        ? 'P4 尚未完成：工作区元数据与跨节点配额仍需 PostgreSQL 统一'
        : config.objectStorage
          ? '已配置 S3/MinIO；对话附件与工作区文件走对象存储，本地目录作为读写缓存（P3c）'
          : '本地 LocalStoragePool 已接入运行时；无对象存储时工作区仍用本地目录',
  }

  const eventBus: CapabilityStatus = {
    id: 'event-bus',
    label: '跨实例事件',
    provider: pubsub ? 'redis' : 'in-process',
    state:
      profile === 'distributed'
        ? pubsub?.state === 'ready'
          ? 'ready'
          : 'blocked'
        : pubsub
          ? externalState(pubsub, strict)
          : 'ready',
    strict,
    profile,
    detail:
      profile === 'distributed'
        ? pubsub?.state === 'ready'
          ? 'SSE 事件、在线计数与队列唤醒经 Redis Pub/Sub 跨实例广播'
          : 'distributed 需要 Redis Pub/Sub；当前 SSE 只在单进程内广播'
        : pubsub
          ? pubsub.detail
          : '进程内广播；多实例部署前需接 Redis Pub/Sub',
  }

  return [
    buildRelational(config),
    coordination,
    cache,
    storagePool,
    buildQueue(config),
    buildConsoleSession(config),
    audit,
    eventBus,
  ]
}

/** strict 模式下，degraded 也算不健康；local/hybrid 非 strict 只拦 failed/blocked。 */
export function capabilitiesReady(statuses: readonly CapabilityStatus[]): boolean {
  return !statuses.some(
    (status) =>
      status.state === 'failed' ||
      status.state === 'blocked' ||
      (status.strict && status.state === 'degraded'),
  )
}

export function capabilitySummary(statuses: readonly CapabilityStatus[]): string {
  return statuses
    .map((status) => `${status.id}=${status.provider}:${status.state}`)
    .join('，')
}
