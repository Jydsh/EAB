# EAB P1：RuntimeProfile 与能力矩阵（2026-12-02）

## 1. 本阶段目标

把“有没有连某个后端”升级为“某个业务能力当前由谁提供、是否健康”，同时保证默认 `local` 完全走现有路径，不改变单机可用功能。

本阶段只做只读汇总与探针，不把会话锁、文件存储、数据库主库真正切到新 provider。业务接入从 P2/P3/P4 开始。

## 2. 运行时形态

新增 `EAB_RUNTIME_PROFILE`：

| 值 | 语义 | 当前是否可用 |
| --- | --- | --- |
| `local` | SQLite 主库 + 本地磁盘 + 进程内协调，默认 | 可用 |
| `hybrid` | SQLite 主库 + Redis/对象存储等外部增强，单 API | 可用 |
| `distributed` | PostgreSQL 主库 + Redis + 统一存储池 + 多 API | P4 前拒绝启动 |

`distributed` 被拒绝的原因：当前 PostgreSQL 仍是审计/会话列表镜像，SQLite 才是权威主库；如果允许启动，会出现“看起来切了 PG、实际仍单机写 SQLite”的假分布式。

## 3. 能力矩阵

新增 `packages/server/src/backends/capabilities.ts`：

- `CapabilityId`：`relational`、`coordination`、`cache`、`storage-pool`、`queue`、`console-session`、`audit`、`event-bus`
- `CapabilityState`：`ready`、`degraded`、`failed`、`disabled`、`blocked`
- `CapabilityStatus`：能力、provider、状态、是否 strict、当前 profile、说明
- `capabilitiesReady()`：`failed` / `blocked` 不健康；strict 模式下 `degraded` 也不健康

当前 provider 口径：

| 能力 | local | hybrid | distributed |
| --- | --- | --- | --- |
| 事务主数据 | SQLite | SQLite | blocked（P4 未完成） |
| 会话锁/租约 | 进程内 | Redis 可用时 redis，否则 memory/degraded | blocked（P2 未完成） |
| 缓存 | 内存 | Redis 可用时 redis | Redis 未就绪则 blocked |
| 统一存储池 | 本地目录 | 本地目录或 S3（仅附件） | blocked（P3 未完成） |
| 共享队列 | SQLite 任务表 | SQLite 任务表 | blocked（P5 未完成） |
| 控制台会话 | 进程内 | 进程内 | blocked（P6 未完成） |
| 审计账本 | SQLite 链 | SQLite 链 + PG 镜像 | blocked（P4 未完成） |
| 跨实例事件 | 进程内 | Redis Pub/Sub 或进程内 | blocked（P2 未完成） |

## 4. 对外可见结果

- `/api/console/backends` 增加 `capabilities` 和 `config.runtimeProfile`
- `/readyz` 返回 `profile`、`capabilities`；有 `failed`/`blocked`（strict 下含 `degraded`）时返回 503
- `/metrics` 增加：
  - `eab_runtime_profile_info{profile="..."} 1`
  - `eab_capability_state{capability="...",provider="...",state="..."} 1`
- 启动日志增加一行能力矩阵摘要

默认 `local` 下所有能力为 ready，`/readyz` 仍 200，原有健康检查调用方不受影响。

## 5. 验证

- `pnpm typecheck`：通过
- `pnpm exec vitest run packages/server/test/config-runtime-profile.test.ts packages/server/test/capabilities.test.ts packages/server/test/system-capabilities-route.test.ts --minWorkers=1 --maxWorkers=1`：3 个文件、12 条用例通过
- 未跑完整 1811 条用例；P1 只改配置解析、只读能力汇总和探针输出，默认路径未改

## 6. 本阶段未做

- 未改会话锁、桌面桥、SSE 在线状态（P2）
- 未改工作区文件存储（P3）
- 未改 PostgreSQL 主库/迁移（P4）
- 未改 worker 独立、多 API 节点、OnlyOffice HA（P5–P7）
