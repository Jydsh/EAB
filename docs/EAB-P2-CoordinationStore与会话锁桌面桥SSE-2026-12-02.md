# EAB P2：CoordinationStore 与会话锁/桌面桥/SSE（2026-12-02）

## 1. 本阶段目标

把原本只存在单个 API 进程里的协调状态，改成可跨实例共享的租约/计数/队列；默认 `local` 不启用共享层时，仍走原来的进程内实现。

P2 没有新建一个独立的 `CoordinationStore` 类，而是在现有 `CacheBackend` 协作层上补齐统一入口：

- `acquireCoordinationLock()`：共享时写 Redis 锁并返回 `token` 与 `touch()`；单机时走内存锁。
- `runAsLeader()` / `acquireLeaderHold()`：迁移锁、worker leader 继续复用同一套租约。
- `adjustSharedCounter()` / `readSharedCounter()` / `refreshSharedCounter()`：SSE 在线人数等短周期共享计数。
- `coordinationShared()`：只有 cache 状态 ready 且 provider 不是 `memory` 时才视为共享层。

Memory/SQLite/Redis 三种 provider 仍由现有 `MemoryCache`、`SqliteCoordinationCache`、Redis/HybridCache 承担，没有复制第二套锁实现。

## 2. 会话回合锁

`packages/server/src/routes/chat.ts`：

- 新增 `sharedTurnLeases: Map<sessionId, { token, lease }>`。
- 共享层下 `acquireTurn()` 调 `acquireCoordinationLock('chat-turn:<sessionId>', { ttlMs: 120000, waitMs: 120000 })`，返回自己的 token。
- `releaseTurn()` 只释放 `sharedTurnLeases` 中仍属于当前回合的 token；旧回合晚到的释放不会删掉新回合的锁。
- `touchTurn()` 调 `lease.touch()`；分布式租约自带 30 秒续租定时器，不需要业务层每次手动续。
- `local` 仍使用原来的 `activeTurns` Map，保留 2 分钟 stale 接管和 waiter 队列。

边界：fencing token 目前只在锁值里比对，没有写进业务表；回合异常退出依赖 120 秒 TTL 释放，不是数据库级 fencing。

## 3. SSE 在线状态

`packages/server/src/chat-events.ts`：

- 新增共享计数键 `counter:presence:<companyId>:<userId>`，TTL 90 秒。
- `registerChatPresence()`：本机计数 +1，异步共享计数 +1；返回释放函数。
- 释放：本机计数 -1，异步共享计数 -1。
- `isChatUserOnlineAsync()`：优先读共享计数；共享键不存在或读取失败时回落本机计数。
- `touchChatPresence()`：SSE 心跳续期共享计数；本机已无在线连接时不再续期，避免释放后又被心跳写回。
- `routes/chat.ts` SSE 心跳每 15 秒调用一次 `touchChatPresence`；3 个异步调用点已从同步 `isChatUserOnline` 改为 `await isChatUserOnlineAsync`。

边界：`syncTeamProgressMessage` 仍是同步函数，内部仍用本机在线判断；跨实例后台事件可能不发布，留到 P5/P6 的事件总线一起处理。

## 4. 桌面文件桥

`packages/server/src/desktop-bridge.ts` 增加共享键：

| 键 | 内容 | TTL |
| --- | --- | --- |
| `desktop:device:<company>:<user>:<device>` | 设备注册信息与最后心跳 | 45 秒 |
| `desktop:devices:<company>:<user>` | 设备 key 列表 | 300 秒 |
| `desktop:job:<id>` | 单个任务 | 300 秒 |
| `desktop:queue:<company>:<user>:<device>` | 待领取任务 id 数组 | 300 秒 |
| `desktop:result:<id>` | 任务结果 | 300 秒 |

行为变化：

- `call()` 改为 async。设备不在本机时读共享设备记录并水合到本机，再把任务写入共享队列。
- 发起实例每 100ms 轮询共享结果；`takeJob()` 在共享模式下每 250ms 轮询共享队列。
- 共享队列用 `acquireCoordinationLock('desktop-queue:<key>')` 包住数组读写，避免两个实例同时取到同一任务。
- 任务新增 `expiresAt`；本地超时从 `pending` 移除，`takeJob` 跳过已过期任务。修复了原来只删 `inflight`、超时任务仍留在 `pending` 被重领的问题。
- `complete()` 改为 async：先写共享结果，再完成本地 Promise；路由层 result 接口已 `await`。
- `listOnlineDevices()` 改为 async：合并本机设备与共享设备列表，按心跳时间倒序去重。

边界：`isOnline()`、`status()` 仍是同步本机实现，跨实例状态查询可能只看到本机注册；`resolveOnlineDevice()` 仍同步，工具路由的默认设备选择可能只看到本机设备。桌面桥的 `call()` 已能通过共享设备记录补齐，所以跨实例执行本身可用。

## 5. 频控、去重、迁移锁与 leader

这些能力此前已经走 `activeCache()` / `acquireCoordinationLock()` / `runAsLeader()` / `acquireLeaderHold()`，本轮没有重复实现：

- 频控与去重：共享时 Redis 计数，单机时内存计数。
- 迁移锁：多实例启动时只允许一个实例跑迁移。
- worker leader：长连接租约 + 续租 + 旧实例退出后接管。

P2 只保证会话锁、桌面桥、SSE 在线计数接入同一套共享层；没有改变频控/去重的键格式。

## 6. 能力矩阵口径

`packages/server/src/backends/capabilities.ts` 的说明文字已从“P2 尚未完成”改为当前状态：

- `coordination`：会话锁/桌面桥/SSE 已接共享租约；`distributed` 仍被 P4 主数据阻塞。
- `event-bus`：SSE 在线计数已接共享层；广播仍依赖 Redis Pub/Sub，`distributed` 待 P4/P6。

## 7. 验证

- `pnpm typecheck`：通过。
- 全量测试：`pnpm test` 293 个测试文件、1828 条用例通过，耗时 634 秒。
- P2 新增/相关测试：
  `pnpm exec vitest run packages/server/test/chat-turn-lock.test.ts packages/server/test/chat-turn-lock-shared.test.ts packages/server/test/chat-presence-shared.test.ts packages/server/test/desktop-bridge-shared.test.ts packages/server/test/desktop-bridge-timeout.test.ts packages/server/test/desktop-bridge-tabs.test.ts --minWorkers=1 --maxWorkers=1`
  6 个文件、8 条用例通过。
- 收口后复跑：
  `pnpm exec vitest run packages/server/test/chat-turn-lock.test.ts packages/server/test/chat-turn-lock-shared.test.ts packages/server/test/chat-presence-shared.test.ts packages/server/test/desktop-bridge-shared.test.ts packages/server/test/desktop-bridge-timeout.test.ts packages/server/test/desktop-bridge-tabs.test.ts packages/server/test/capabilities.test.ts --minWorkers=1 --maxWorkers=1`
  7 个文件、14 条用例通过；覆盖共享设备列表、能力矩阵说明和共享计数续期改动。
- 既有协调/SSE/桌面路由回归：
  `pnpm exec vitest run packages/server/test/coordination.test.ts packages/server/test/chat-capacity.test.ts packages/server/test/stream-leader.test.ts packages/server/test/chat-events.test.ts packages/server/test/chat-events-bridge.test.ts packages/server/test/chat-session-events.test.ts packages/server/test/chat-session-runtime-route.test.ts --minWorkers=1 --maxWorkers=1`
  7 个文件、53 条用例通过。
- 验证覆盖：
  - 共享会话锁写入 `lock:chat-turn:<id>`，后一轮排队，旧 token 释放不删除新租约。
  - 共享在线计数可跨 Hub 读回；释放后归零；心跳不会把已释放的计数写回。
  - 桌面桥 Hub A 发起、Hub B 领取、Hub B 回传、Hub A 取回结果。
  - 跨实例在线设备列表能看到另一 Hub 注册的设备。
  - 任务超时后从 pending 移除，后续轮询不会重领。

## 8. 本阶段未做

- 共享队列是“锁 + 数组”，不是 Redis List/Stream 或 PG `SKIP LOCKED`；多主机依赖 Redis，SQLite 只适合同机共享库。
- 桌面桥 `isOnline()`、`status()`、`resolveOnlineDevice()` 仍是同步本机实现。
- `syncTeamProgressMessage` 仍用本机在线判断。
- 会话锁 fencing token 没有写入业务表；异常退出靠 120 秒 TTL 兜底。
- 没有启动真实服务做 8787 页面/SSE/桌面端联调；跨实例测试是同进程两个 Hub + 共享缓存替身，不是两个真实进程或两台主机。
- 未跑全量测试前的结论不能当作“全部回归通过”；全量结果以本轮实际执行输出为准。
