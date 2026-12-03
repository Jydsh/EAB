# EAB 多服务器演进与后端能力方案（设计稿 v2）

> 状态：设计稿，未实现代码。  
> 日期：2026-12-02。  
> 修订：v2 补充“多台存储服务器组成统一容量池”、个人/部门/公司云空间配额、日志存储与容量扩展路径，并重排实施阶段。  
> 定位：在不改变单机默认行为的前提下，把 EAB 从“单机 SQLite + 本地磁盘 + 进程内状态”逐步演进到“多服务器可横向扩展”。  
> 关联文档：`EAB企业智能体基座-总体架构方案.md` 第 1 章 ADR、第 13 章部署运维、第 20 章路线。

---

## 1. 目标与非目标

### 1.1 目标

1. 单机部署保持零运维：默认仍然 SQLite + 本地磁盘 + 进程内协调，不强制 Redis/PostgreSQL。
2. 企业规模上来后，可以通过配置切换为 PostgreSQL 主库 + Redis 协调 + 多节点存储池 + 多 API 节点。
3. 能力按场景选择后端，不搞“一刀切全站换库”。
4. 接入外部组件后，关键能力真正全站生效，而不是只升级某一条链路。
5. **个人云空间、部门云空间、公司云空间不再绑死在一台应用服务器的某一块磁盘，而是使用统一逻辑存储池，可跨多台存储服务器扩容。**
6. **运行日志、审计日志、归档日志分开存放，不占用个人云空间配额，也不与应用文件抢同一块盘。**
7. 外部组件故障时行为可预期：该降级的降级，该报错的报错，不静默丢数据。
8. 每一步都可回滚，单机功能不能被多机改造破坏。

### 1.2 非目标

- 不做微服务拆分，不引入服务网格。
- 不要求必须上 Kubernetes；Docker Compose / 多主机 Compose 也可。
- 不做多公司 SaaS 化。
- 不做 SQLite 多主读写。
- 不做运行时热切主库。
- 不在第一阶段做 PG 自动主备切换、Redis Cluster、跨机房容灾。
- 不把桌面端“本地项目文件夹”迁到服务器；本地项目仍然在员工电脑上，由桌面桥访问。

---

## 2. 现状判断

当前 EAB 的实际形态是：

- **权威库**：SQLite 单文件，WAL 模式。
- **PostgreSQL**：审计镜像 + 会话列表镜像，不是主库。
- **Redis**：频控、去重、部分 leader 租约，覆盖部分协调能力。
- **会话锁**：`routes/chat.ts` 的 `activeTurns` 进程内 Map。
- **桌面桥**：`desktop-bridge.ts` 的 `devices/pending/inflight` 进程内。
- **SSE 在线状态**：`chat-events.ts` 的 `onlineCounts` 进程内。
- **个人云空间文件**：真身落在 `<workspacesDir>/<companyId>/<scopeType>-<scopeId>/<相对路径>`；默认 `workspacesDir` 跟随数据库目录，即 EAB 部署服务器本地磁盘。
- **元数据**：`workspace_files`（`rel_path` / `storage_path`）、`workspace_shares`、`storage_quotas`。
- **版本与回收**：`_versions/`、`_recycle/` 也在本地 `workspacesDir` 下。
- **对象存储**：`EAB_S3` 目前只镜像“对话附件”，**不覆盖整个个人/部门/公司云空间**。
- **运行日志**：`.eab-dev/service.log` 本地文件，插件日志无统一时间戳，没有集中采集和轮转。
- **控制台会话**：无状态 HMAC 签名 Cookie，8 小时有效；签名密钥由管理员口令派生，服务端不存会话表。
- **worker**：有角色区分，异步作业队列已改走统一关系仓储，PG 模式下 `async_jobs` 可跨实例共享租约；job worker 单活、重试与 dead-letter 已完成，其余后台单活和作业级超时还没落地。
- **OnlyOffice**：可配置外部 DocumentServer，但没有独立资源隔离和集群方案。

结论：**当前是“单机可用、单机多容器可跑”，不是“多服务器可扩”；个人云空间也仍是单机本地盘模型。**

---

## 3. 设计原则

### 3.1 默认 local，不改变单机路径

新增 `RuntimeProfile`：

| Profile | 权威库 | 协调层 | 文件 | 适用 |
|---|---|---|---|---|
| `local` | SQLite | 进程内 | 本地磁盘 | 单机、小团队、零运维 |
| `hybrid` | SQLite | Redis 可选 | 本地 + 对象存储/共享文件系统 | 单机增强、单 API、可选 worker |
| `distributed` | PostgreSQL | Redis | 统一存储池 | 多 API、跨机、正式企业部署 |

默认 `local`，行为与当前完全一致。只有显式配置 `distributed` 才要求 PG 主库、Redis 和统一存储池。

### 3.2 先共享，再复制

多 API 节点的前提不是“多开容器”，而是先具备：

1. 共享权威库；
2. 共享协调状态；
3. 共享存储池；
4. 共享会话/在线状态；
5. 单活 worker。

这五项没有，不加第二台 API。

### 3.3 存储池是“一个逻辑命名空间”，不是多个路径

EAB 不能配置 `workspacesDir=A,B,C` 然后自己轮询写。正确形态是：

- 下层用分布式对象存储或分布式文件系统，把多台服务器的磁盘组成一个命名空间；
- EAB 只看到一个 bucket 或一个挂载点；
- 容量扩展发生在存储层，EAB 的路径、配额、权限逻辑不变。

“多台 NFS/SMB 共享盘”只是多个独立目录，不是容量池；只能按用户/部门分片，不能算统一池。

### 3.4 权威账本只有一个

同一张业务表不能同时双写 SQLite 和 PostgreSQL。允许的是：

- 一个权威库；
- 通过 outbox/CDC 生成派生投影；
- 投影可重建、可对账、可延迟。

### 3.5 配额是逻辑配额，不是某台服务器的剩余空间

- 个人/部门/公司配额继续存 `storage_quotas`；
- 已用量按 `workspace_files.size` 汇总；
- 存储池 bucket 设公司级硬上限，防底层被写爆；
- 定时对账：DB 记账 vs 存储池实际对象大小；
- 不能因为某台存储节点盘满，就让某个用户“超额”或“不可用”。

### 3.6 日志与用户文件分离

- 运行日志：本机 JSON 行 + 集中采集（Loki/ELK），不写个人云空间 bucket。
- 审计日志：数据库 append-only 哈希链，distributed 下进 PostgreSQL。
- 归档日志：压缩后进独立日志 bucket，设生命周期，不占个人/部门/公司云空间配额。
- 不允许把实时日志直接写进 `workspace` 前缀。

### 3.7 不静默降级

- `local` / `hybrid`：外部组件可选，失败可按策略降级。
- `distributed`：PG、Redis、存储池是必需组件，缺失直接启动失败或 `/readyz` 不通过。
- 写路径失败必须报错或进 outbox，不能假装成功。

### 3.8 锁必须带 fencing token

会话锁、worker leader、迁移锁都不能只靠“超时抢占”。租约要返回版本号/令牌，写路径校验令牌，防止旧持有者复活后继续写。

---

## 4. 目标架构

### 4.1 分层

```
接入层    nginx / LB / TLS
应用层    EAB api × N（无状态） + worker（单活）
协调层    Redis：租约、频控、在线状态、Pub/Sub、队列（可选）
数据层    PostgreSQL 主库（distributed）/ SQLite（local、hybrid）
存储层    统一存储池：MinIO 分布式 / CephFS / JuiceFS
           ├─ workspace：个人/部门/公司云空间
           ├─ versions：历史版本
           ├─ recycle：回收站
           ├─ plugins：插件包
           └─ chat-attachments：对话附件
日志层    Loki/ELK：运行日志；对象存储：归档日志
文档层    OnlyOffice DocumentServer（独立资源）
设备层    device-gateway：桌面桥长连接与任务路由
AI 层     模型网关 / GPU 节点（后续）
```

### 4.2 关键数据流

**文件写入：**

```
EAB api
  → StoragePool.put(key, stream)
  → 统一存储池（MinIO/CephFS/JuiceFS）
  → workspace_files 元数据 + storage_quotas 记账
  → 本地 NVMe 只做热缓存
```

**文件读取：**

```
EAB api
  → 本地缓存命中 → 返回
  → 未命中 → StoragePool.get(key) → 回填缓存 → 返回
```

**OnlyOffice：**

```
OnlyOffice → EAB 签名 URL / 内部下载接口 → StoragePool.get(key)
OnlyOffice 保存 → EAB 回调 → StoragePool.put(key) + 版本快照
```

**日志：**

```
EAB api/worker → 本机 JSON 行 → Vector/Fluent Bit → Loki/ELK
                                                    └→ 归档 bucket（生命周期）
```

### 4.3 能力矩阵

| 能力 | local | hybrid | distributed |
|---|---|---|---|
| 事务主数据 | SQLite | SQLite | PostgreSQL |
| 会话锁/租约 | SQLite 表 / 进程内 | Redis 优先，SQLite 兜底 | Redis |
| 频控/去重 | SQLite / 进程内 | Redis | Redis |
| SSE 在线状态/广播 | 进程内 | Redis Pub/Sub | Redis Pub/Sub |
| 桌面设备注册/任务 | 进程内 | Redis + device-gateway 可选 | Redis + device-gateway |
| 审计 | SQLite | SQLite + PG 镜像 | PostgreSQL |
| 会话列表/搜索投影 | SQLite | SQLite + PG 投影 | PostgreSQL |
| 全文搜索 | FTS5 | FTS5 / PG 投影 | PG tsvector / pg_trgm |
| 向量 | sqlite-vec | sqlite-vec / pgvector | pgvector / Qdrant |
| 个人云空间文件 | 本地磁盘 | 本地 + 存储池 | 统一存储池 |
| 文件版本/回收站 | 本地磁盘 | 本地 + 存储池 | 统一存储池 |
| 插件包 | 本地磁盘 | 本地 + 存储池 | 统一存储池 |
| 对话附件 | 本地 + 可选 S3 | 本地 + S3 | 统一存储池 |
| 运行日志 | 本地文件 | 本机 + 集中采集 | 集中采集 |
| 归档日志 | 本地归档 | 本地/对象存储 | 对象存储 |
| 队列 | SQLite 表 | SQLite 表 / Redis | PG SKIP LOCKED / Redis Stream |
| 控制台会话 | 签名 Cookie | 签名 Cookie | 签名 Cookie（共享管理员口令） |
| 配置/密钥 | 环境变量 | 环境变量 | 环境变量/密钥管理 |

---

## 5. 关键抽象

### 5.1 RuntimeProfile

新增配置：

```text
EAB_RUNTIME_PROFILE=local|hybrid|distributed
EAB_BACKENDS_STRICT=0|1
EAB_STORAGE_DRIVER=local|s3|posix
EAB_STORAGE_ENDPOINT=
EAB_STORAGE_BUCKET=
EAB_STORAGE_ACCESS_KEY=
EAB_STORAGE_SECRET_KEY=
EAB_STORAGE_PREFIX=eab
EAB_STORAGE_CACHE_DIR=
```

`distributed` 下启动自检必须检查：

- PG 可连接、迁移已到最新、迁移锁可用；
- Redis 可连接、租约/PubSub 可用；
- 存储池可读写、bucket/挂载点存在、容量可查；
- 当前节点角色合法；
- 没有残留的旧主库连接；
- 日志采集端可连接（或明确允许本地缓冲）。

### 5.2 CapabilityRegistry

把现有 `BackendRuntime` 扩展为能力注册表，不再只判断“有没有 PG/Redis”。

建议接口：

```text
RelationalStore     事务、查询、迁移、审计链
CoordinationStore   租约、计数、Pub/Sub、leader
CacheStore          get/set/delete/incr/expire
StoragePool         put/get/delete/stat/copy/list/presign
QuotaStore          个人/部门/公司配额与用量
LogSink             运行日志、归档日志
QueueStore          enqueue/lease/ack/nack/dead-letter
SessionStore        控制台/设备/短会话
SearchStore         全文检索
VectorStore         向量检索
```

每个能力返回 `provider`、`healthy`、`strict`、`degradedReason`，供 `/readyz` 和 `/metrics` 使用。

### 5.3 CoordinationStore

最小方法：

```text
acquireLease(key, owner, ttlMs) -> { acquired, token, expiresAt }
renewLease(key, token, ttlMs)
releaseLease(key, token)
getLease(key)
publish(channel, payload)
subscribe(channel, handler)
incr(key, ttlMs)
```

Provider：

- `MemoryCoordination`：local 默认；
- `SqliteCoordination`：单机持久租约兜底；
- `RedisCoordination`：hybrid/distributed。

接入点：

1. `routes/chat.ts` 会话串行锁；
2. `desktop-bridge.ts` 设备注册、pending、inflight、超时清理；
3. `chat-events.ts` SSE 在线计数与跨实例广播；
4. 频控/去重；
5. worker leader / 迁移锁；
6. 控制台会话。

### 5.4 RelationalStore

这是最大改造，不能只把 `Db` 换成 PG 连接。

- 现有 `Db` 是同步 `DatabaseSync`，路由直接 `db.prepare`；
- 需要异步接口 `query/execute/transaction`；
- 需要方言适配：`?`/`$n`、`INSERT OR IGNORE`、`rowid`、`json_extract`、FTS5、`PRAGMA`、`VACUUM INTO`；
- 需要迁移锁，避免多 API 同时跑迁移；
- 审计链不能用 `BIGSERIAL` 当 `seq`，要用 `audit_chain_head` 单行 + 行锁/advisory lock，避免回滚空洞导致链校验断裂。

分批迁移顺序：

1. 审计、会话列表投影；
2. `chat_sessions` / `chat_messages`；
3. 任务、计划、审批；
4. 插件、配额、组织；
5. 剩余业务表。

### 5.5 StoragePool（统一存储池）

这是本次补充的核心抽象。EAB 上层只依赖 `StoragePool`，不直接依赖 `fs` 或某个 S3 SDK。

建议接口：

```text
put(key, stream, { contentType, size, checksum }) -> { etag, size }
get(key) -> ReadableStream
stat(key) -> { size, etag, lastModified, contentType }
delete(key)
copy(fromKey, toKey)
list(prefix, { cursor, limit })
presignGet(key, ttl)
presignPut(key, ttl)
capabilities() -> { atomicRename, append, randomWrite, posix }
```

Provider：

| Provider | 说明 | 适用 |
|---|---|---|
| `LocalStoragePool` | 现有本地 `workspacesDir`，保持默认 | local |
| `S3StoragePool` | MinIO/S3 兼容，对象键寻址 | hybrid/distributed |
| `PosixStoragePool` | CephFS/JuiceFS/GlusterFS 挂载点，保留路径语义 | 想少改代码、有人运维 |

**重要：** `StoragePool` 不是“多个路径的集合”，而是一个逻辑命名空间。多台存储服务器在它下面组成一个 bucket 或一个挂载点。

### 5.6 QuotaStore

- 个人、部门、公司三级配额继续用 `storage_quotas`；
- 用量来自 `workspace_files.size` 汇总，不靠 `stat` 逐文件扫描；
- 上传前预检查，写入后确认，失败回滚配额；
- 定时对账：DB 用量 vs 存储池对象大小；
- 公司级 bucket 设硬上限，个人/部门配额是软/硬限制由控制台配置；
- 删除走软删，配额立即释放，物理对象异步 GC。

### 5.7 LogSink

- `LocalLogSink`：本地 JSON 行 + 轮转，保持单机默认；
- `CollectorLogSink`：Vector/Fluent Bit → Loki/ELK；
- 归档：压缩后写 `logs/` bucket，按日期分区，设生命周期；
- 日志字段：`ts, level, nodeId, traceId, turnId, userId(哈希), companyId, module, msg, err.code, durationMs`；
- 插件日志必须带时间戳和插件 ID；
- 日志不进入 `workspace` 前缀，不占个人云空间配额。

### 5.8 QueueStore 与 worker 单活

- `local`：SQLite 任务表 + 进程内轮询；
- `distributed`：PG `SKIP LOCKED` 或 Redis Stream；
- 任务字段：`id, type, payload, status, attempts, locked_by, locked_at, heartbeat_at, deadline_at, error`；
- worker 用 leader 租约选主，只有 leader 消费；
- 超时任务进 dead-letter，不能无限重试。

### 5.9 Device Gateway

桌面桥不要继续绑在某个 API 进程上。建议独立 `device-gateway`：

- 设备通过 WebSocket/长轮询连接 gateway；
- API 把任务写入 `device_jobs`（PG/Redis）；
- gateway 按 `deviceId` 消费并下发；
- 结果回写任务状态；
- 超时任务标记 `expired`，不再下发；
- 设备重连不重复执行已完成/已过期任务。

过渡方案：单 API 时继续进程内；多 API 时先做 Redis 注册表 + sticky，再拆 gateway。

### 5.10 SSE

- 每用户/每会话一个 Redis channel；
- 任意 API 节点都能接收并推给本节点连接；
- 在线计数用 Redis Set + TTL，不用进程内 Map；
- 保留每连接背压和全局连接上限；
- 断线重连按 `Last-Event-ID` 续传；
- 不把 sticky 当正确性方案，只作为减少跨节点转发的优化。

---

## 6. 多存储服务器容量池设计

### 6.1 问题定义

当前个人云空间文件真身在 EAB 应用服务器的 `workspacesDir`，应用服务器磁盘是容量上限。目标是：

- 多台存储服务器的磁盘组成一个逻辑池；
- 个人/部门/公司云空间都从同一个池分配；
- 应用服务器不存权威文件，只做缓存；
- 容量不足时加存储节点/磁盘，不迁移 EAB 应用；
- 配额仍然按人/部门/公司记账，不按单台服务器记账；
- 日志单独存放，不和用户文件混。

### 6.2 三种可选路径

| 路径 | 能否真正合并多台服务器 | EAB 代码改动 | 运维复杂度 | 推荐度 |
|---|---|---|---|---|
| MinIO 分布式 / S3 兼容 | 能，一个 bucket 跨节点 | 中高：工作区接 `StoragePool` | 中 | **首选** |
| CephFS / JuiceFS / GlusterFS | 能，一个 POSIX 挂载点 | 低：`workspacesDir` 指向挂载点 | 高 | 想保留 POSIX 时选 |
| 多台 NFS/SMB 共享盘 | 不能真正合并，只能分片 | 中：自己做路径映射 | 中 | 不推荐 |
| Windows DFS-N | 只是统一命名空间，不是容量池 | 低 | 中 | 不推荐扩容 |
| SAN/LVM/iSCSI 跨机 | 不是共享文件系统 | 高 | 高 | 不适用 |

### 6.3 首选：MinIO 分布式

**拓扑：**

```
3 台存储服务器，每台 4–8 块数据盘
  → MinIO 分布式集群（erasure coding / 副本）
  → bucket: eab-company-<companyId>
  → prefix: workspace/、versions/、recycle/、plugins/、chat-attachments/
```

**EAB 侧：**

- `EAB_STORAGE_DRIVER=s3`
- `EAB_STORAGE_ENDPOINT=http://minio.internal:9000`
- `EAB_STORAGE_BUCKET=eab-company-c1`
- 应用机本地 NVMe 只做缓存，缓存目录可随时清空；
- 元数据仍写 `workspace_files`，对象键由 `companyId + scope + relPath` 生成；
- OnlyOffice 取文件用 EAB 生成的短期预签名 GET URL；保存回调由 EAB 接收后写入对象存储，不向 DocumentServer 暴露长期 MinIO 凭据。

**扩容：**

- 加存储节点/加盘，MinIO 集群重新平衡；
- EAB 不改 `workspace` 路径和 quota 逻辑；
- 新对象自动落到新节点，旧对象按策略迁移。

**故障：**

- 单节点故障，erasure coding/副本保证读；
- 低于最小可用节点数时，存储池进入只读/不可用；
- `distributed` 严格模式下 `/readyz` 失败，不假装可写。

### 6.4 备选：CephFS / JuiceFS / GlusterFS

**适合：** 不想改工作区 `fs` 代码，或需要 POSIX 的 `rename`、`append`、文件锁、OnlyOffice 直接挂载。

**形态：**

```
每台 EAB 应用机 mount /eab-company
EAB_STORAGE_DRIVER=posix
EAB_WORKSPACES_DIR=/eab-company
```

**注意：**

- 多 API 节点必须挂同一个文件系统；
- SQLite 仍然不能放上去；
- 小文件性能、元数据性能、锁语义要压测；
- CephFS 运维重，GlusterFS 小文件弱，JuiceFS 适合对象存储后端 + POSIX 网关；
- 配额可用文件系统 project quota 做硬限制，但个人/部门配额仍以 EAB `storage_quotas` 为准。

### 6.5 不推荐：多台 NFS/SMB 直接拼

多台 NFS/SMB 不能自动形成一个命名空间。只能：

- 按部门/用户把不同目录映射到不同服务器；
- 在 EAB 里维护“哪个 scope 落哪个 mount”的映射；
- 每个 mount 单独配额；
- 用户跨部门共享、OnlyOffice 回调、跨节点读取都会变复杂。

这不符合“一个公司存储池”的目标，只适合临时扩容或历史系统兼容。

### 6.6 配额与容量口径

| 层级 | 存在哪里 | 作用 |
|---|---|---|
| 个人配额 | `storage_quotas` | 限制个人云空间 |
| 部门配额 | `storage_quotas` | 限制部门共享空间 |
| 公司配额 | `storage_quotas` + bucket 硬上限 | 限制整个公司 |
| 物理容量 | 存储池 | 多节点总容量，按 EC/副本计算可用量 |
| 已用量 | `workspace_files.size` 汇总 | 业务口径，跨节点一致 |

**对账任务：**

1. 按 company/scope 汇总 `workspace_files.size`；
2. 列存储池对象 `prefix/workspace/...` 实际大小；
3. 比对差异：漏记、孤儿、软删未 GC、重复对象；
4. 输出报告，不自动删；确认后由 GC 任务处理；
5. 配额以 DB 为准，bucket 硬上限作为最后一道闸。

### 6.7 日志存储

| 日志类型 | 存放 | 说明 |
|---|---|---|
| 运行日志 | 本机 JSON 行 → Loki/ELK | 实时查询，按节点/模块/traceId |
| 插件日志 | 同上，带 pluginId | 必须有时间戳，不能无头 |
| 审计日志 | PostgreSQL / SQLite | append-only 哈希链，不进对象存储 |
| 归档日志 | 对象存储 `logs/` bucket | 压缩、按日期分区、生命周期 |
| 崩溃/转储 | 本地 + 归档 bucket | 单独 prefix，不进 workspace |

**原则：**

- 日志 bucket 与 workspace bucket 分开；至少 prefix 分开；
- 日志不参与个人/部门/公司云空间配额；
- 实时日志不直接写对象存储，先本地缓冲再采集；
- 日志保留策略：热 7–30 天，归档 90–365 天，按合规调整。

### 6.8 存储池切换与迁移

**本地 → MinIO：**

1. 建 bucket/prefix，配置只读校验；
2. 双读：本地存在优先，缺失回源对象存储；
3. 新写入双写？**不允许长期双写**；迁移期可“本地写 + 异步镜像”，以 DB 为权威；
4. 批量迁移：按 `workspace_files` 清单复制，checksum 校验；
5. 切换读：对象存储优先，本地缓存回填；
6. 停止本地写，保留本地只读快照 7–30 天；
7. 清理本地文件，释放应用服务器磁盘。

**本地 → CephFS/JuiceFS：**

1. 挂载点到每台应用机；
2. `workspacesDir` 指向挂载点；
3. 迁移文件 + 校验；
4. 切换配置，重启；
5. 保留旧目录只读回滚。

**回滚：**

- 迁移期间保留旧文件与 DB 快照；
- 对象存储切换失败可切回本地；
- 不回滚已成功写入的新对象，只停止新写入并保留孤儿，后续 GC。

---

## 7. 分阶段计划

> 原则：每一步都能单独上线、单独回滚；不把“多服务器”作为一个大版本一次性切换。

### P0 设计定稿与基线（1–2 天）

**目标**：把方案变成可执行清单，不改业务代码。

- 冻结 `RuntimeProfile`、能力矩阵、`StoragePool` 接口契约；
- 盘点 834 处 `db.prepare/exec/withTransaction`（其中 `withTransaction` 54 处）、121 个迁移、16 个命中 SQLite 方言的迁移；
- 盘点工作区文件 IO：`routes/workspace.ts`、`workspace-recycle.ts`、`agent-artifacts.ts`、`project-files.ts`、`onlyoffice.ts`；
- 盘点日志写入点：`service.log`、插件日志、审计日志；
- 建立性能基线：单机 50 并发对话、50 并发工具、文件保存 P95、1GB 文件上传/下载；
- 明确回滚方案。

**出口**：设计评审通过；基线数据落文档。

### P1 CapabilityRegistry + Profile（3–5 天）

**状态：已完成（2026-12-02）**。已落地 `RuntimeProfile`、能力矩阵、`/readyz`、`/metrics` 与控制台后端状态；`distributed` 在 P4 前显式拒绝启动。

- 新增 `RuntimeProfile` 配置与启动自检；
- `BackendRuntime` 扩展为能力注册表；
- `local` 默认完全走现有路径；
- `/readyz` 输出各能力 provider/healthy；
- `/metrics` 增加 profile、provider、degraded 计数；
- 单测覆盖 local/hybrid/distributed 配置矩阵。

**出口**：`local` 行为不变；配置错误启动失败并给修复建议。

### P2 CoordinationStore（1–2 周）

**状态：核心完成（2026-12-02）**。会话回合锁、桌面文件桥、SSE 在线计数已接共享租约/计数；频控、去重、迁移锁、worker leader 复用既有协调层。剩余：桌面桥同步查询接口、`resolveOnlineDevice`、跨实例后台事件发布，以及把共享队列换成 Redis List/Stream 或 PG 队列。

- 实现 Memory/SQLite/Redis 三个 provider；
- 会话锁改为租约 + 心跳 + fencing token；
- 桌面桥 pending/inflight 改共享状态，超时从 pending 移除；
- SSE 在线计数/广播接 Redis；
- 频控/去重统一走 CoordinationStore；
- 迁移锁、worker leader 接同一套租约。

**出口**：
- local 下仍单进程通过全部测试；
- Redis 断开时按 profile 降级或 readiness 失败；
- 超时任务重连不重复执行；
- 同一会话不会两个回合交错写。

### P3 统一存储池与云空间外置（3–5 周）

这是“多存储服务器”的核心阶段，拆成五个小步，每步可独立验收。

#### P3a StoragePool 抽象 + LocalProvider

**状态：已完成（2026-12-02）**。已落地 `StoragePool` 接口、`LocalStoragePool`、运行时装配与契约测试；工作区业务仍直连 `fs`，P3c 再逐条切换。

- 新增 `StoragePool` 接口与 `LocalStoragePool`；
- `LocalStoragePool` 包装现有 `workspacesDir`，行为不变；
- 工作区读写、版本、回收站、插件包逐步改走接口；
- 保留 `fs` 作为本地实现，不直接删旧路径；
- 增加契约测试：put/get/stat/delete/copy/list/presign。

**出口**：local 模式全部测试通过，文件行为与现在一致。

#### P3b S3/MinIO Provider

**状态：核心完成（2026-12-02）**。已落地 SigV4、Path-Style、multipart、Range/Stream、list/copy/presign 与运行时接入；内容级 checksum 对账、本地 NVMe 读缓存、容量查询和 `/readyz` 桶可读写探针留到 P3c/P3d。

- 实现 `S3StoragePool`（SigV4、Path-Style、分片上传、checksum）；
- 对象键：`workspace/`、`versions/`、`recycle/`、`plugins/`、`chat-attachments/`；
- 本地 NVMe 缓存 + 回源；
- `EAB_S3_*` 旧配置兼容对话附件；
- `/readyz` 检查 bucket 可读写、容量可查。

**出口**：单 API 写下，另一台机器通过同一 bucket 读到；断点/失败可回源。

#### P3c 工作区全量接入

**状态：核心完成（2026-12-02）**。工作区对象键统一映射为 `workspace/<company>/<scope>-<id>/<相对路径>`；上传、文本/Office/Agent 保存、重命名、复制、删除/回收站、文件夹改名/删除、版本快照、下载与 OnlyOffice 内容读取已接入 `StoragePool`。OnlyOffice 取文件在 S3 部署下改走 12 小时预签名 GET URL（`EAB_S3_PUBLIC_ENDPOINT` 控制外部地址），签名失败退回 API 令牌路由；保存回调仍由 EAB 下载后写入 `StoragePool`，不向 OnlyOffice 暴露凭据。本地目录保留为读写缓存，缺失时按对象键回源；注册路由时对账一次、之后每 15 秒双向同步。迁移命令 `pnpm storage:migrate` 支持按公司/并发/校验参数执行，上传后重新下载比对 SHA-256。

复制入口已在网页右键菜单开放：`POST /api/workspace/files/:id/copy` 把本人或已共享文件复制到个人云空间当前目录，自动避开同名并计入配额。仍留到 P3c-2/P4：跨节点元数据/配额仍依赖本地 SQLite，需 P4 统一后才算“任意 API 节点元数据一致”。

- `workspace_files` 元数据与对象键映射；
- 上传、下载、重命名、复制、删除、回收站、版本快照全部走 `StoragePool`；
- OnlyOffice 取文件走预签名 URL；保存回调由 EAB 写入存储，不直连存储凭据；
- 批量迁移工具：本地 → 对象存储，checksum 对账；
- 保留本地只读快照 7–30 天。

**出口**：个人/部门/公司云空间跨节点读写成功；版本/回收站/配额一致；OnlyOffice 在任意 API 节点可保存。

#### P3d 配额对账与容量池

**状态：核心完成（2026-12-02）**。已落地只读对账报告、配额账本修复、控制台 GET/POST 接口、CLI、公司 bucket 硬上限配置和 6 小时定时对账；真实 MinIO 多节点扩容演练尚未执行。全量回归 298 个测试文件、1855 条用例通过。

- `workspace-storage-reconcile.ts` 扫描 `workspace_files`、`workspace_file_versions` 与存储池实际对象，输出活跃/软删/版本对象数、DB 与对象字节、缺失对象、大小不符、软删未 GC、孤儿对象、重复对象和每个 scope 的账本/DB/对象三方差异；
- 本地 provider 与 S3 provider 使用不同对象命名空间：S3 为 `workspace/<company>/...`，`LocalStoragePool` 为 `<company>/...`，避免本地部署把全部活跃文件误报为缺失；
- 公司配额行按全部活跃文件与对象聚合，不再只统计 `company` scope 自身；
- `repairWorkspaceQuotaLedger` 只把已存在的 `storage_quotas.used_bytes` 拉回 DB 实际值，不创建缺失账本、不删对象、不改上限；
- `GET/POST /api/console/workspace-storage/reconcile` 暴露报告与 repair，repair 写审计 `workspace.storage.reconcile.repair`；CLI 为 `pnpm storage:reconcile`，默认只读，`--repair` 才写账本；
- 公司 bucket 上限由 `EAB_WORKSPACE_COMPANY_QUOTA_BYTES` 配置，默认 20 GiB，上传/保存/复制在业务层按活跃用量预检查；定时对账由 `EAB_WORKSPACE_RECONCILE_INTERVAL_MS` 控制，默认 6 小时，0 关闭。

**边界**：孤儿/软删对象只报告不自动 GC；重复检测依赖 `size + etag`，本地 ETag 为 size+mtime，只能启发式；定时对账目前在每个 API 节点都会跑，待 P5 leader/worker 单活后收敛；bucket 硬上限尚未在对象存储层强制拒绝写入；扩容演练、新节点写入/旧对象读取验证留到有真实 MinIO 多节点环境。

**出口**：配额误差可解释；加节点后新对象可写，旧对象可读。

#### P3e 日志集中与归档

**状态：真实联调已跑通（2026-12-02）**。JSONL 轮转落盘、归档、保留清理、查询 CLI 与控制台 API、启动期 console 补写、退出同步落盘、独立 S3 日志桶、Loki+Vector 编排均已落地；Loki 3.7.11 + Vector 0.63.0 与真实 S3 端点（SeaweedFS）已在云主机验证，控制台「系统 → 运行日志」页面可筛选并展示。

- `log-sink.ts` 提供进程级共享 `RotatingFileLogSink`，chat 与 console 两个 Fastify 实例共用一个文件，避免双写；
- 日志默认写 `<dataDir>/logs/eab-YYYY-MM-DD.jsonl`，按 50MiB 分片，旧分片移入 `<dataDir>/logs/archive/<日期>/`，按 14 天保留清理；
- Fastify/pino 日志带 `instance`、`role`、`pid`、`hostname` 和 ISO 时间；实例标识取 `EAB_INSTANCE_ID`，缺省为 `hostname:pid`；
- 插件日志补 `ISO 时间 + [plugin:<id>] + level`；
- `GET /api/console/logs` 支持 `source=auto|local|loki`、`instance`、`trace`、`level`、`since`、`limit`，Loki 不可用时 auto 回退本地；
- `pnpm logs:query` 支持 `--instance`、`--trace`、`--level`、`--since`、`--limit`，默认按修改时间从旧到新读取当前与归档分片；
- `deploy/observability/` 提供 Loki 3.7 + Vector 0.63 的 compose 与 Loki 配置；`deploy/vector-eab.yaml` 把 `level` 映射为可读标签；
- `EAB_LOG_S3_BUCKET` + `EAB_LOG_S3_PREFIX` 复用现有 S3 凭证，把分片上传到独立桶的 `archive/<日期>/`；
- 日志目录独立于工作区对象桶，默认不进入 `storage_quotas`；Windows 启动时收紧 ACL，Linux 目录 0700/文件 0600。

**边界**：SIGKILL 无法捕获；传输默认内网 HTTP，生产需 TLS 或 mTLS；独立日志桶复用 `EAB_S3_*` 凭证，未拆独立凭证；生产用 Compose 还是二进制直跑待拍板。

**出口**：应用服务器日志不再无限增长；日志可跨节点查询；不占云空间配额。

### P4 RelationalStore + PG 主库（4–8 周，最大阶段）

分四小步，不要一次切：

**P4a 审计/会话列表**
**状态：主写已接通（2026-12-02）**。已落地 PostgreSQL 审计链主表、单行头、行锁追加、异步 `appendEntry`、历史回填与对账 CLI；4563 条历史审计已回填管理后台配置的远程 PG 18.7 并核对一致。`appendAudit` 保持同步签名，PG 可用时由存储层排队主写、异步投影 SQLite，100 个调用点无需改 async；`EAB_AUDIT_WRITE=auto` 为默认。
- PG 从镜像升级为可写主路径（`setAuditPrimary` + `PostgresAuditPrimary.appendEntry`）；
- 审计链单行头 + 行锁（已完成 `PostgresAuditPrimary`）；
- 投影对账任务（已完成 `pnpm audit:pg-reconcile`，远程 PG 17/18 验证）。

**P4b 会话与消息**
**状态：P4b-1 正式表与统一仓储已完成；P4b-2a shadow 影子写已落地（2026-12-03）；P4b-2b 网页核心聊天写点已收口到统一仓储（2026-12-03）；P4b-2c 渠道、定时任务与会话管理写点已收口（2026-12-03）；P4b-3 核心读路径收口与正式表读源已落地（2026-12-03）；镜像 + 双读对账 + 消息历史灰度读已通（2026-12-02）**。`chat_sessions` 已有 outbox 镜像；`chat_messages` 通过 0122 迁移新增 outbox 触发器，正文、`meta_json`（含附件元数据、摘要）随消息写入同事务入队，`PostgresChatMirror` 批量 upsert 到 `eab_chat_messages_mirror`；`/api/chat/sessions/:id/messages` 在 `EAB_CHAT_READ=postgres|auto` 且 outbox 追平时读 PG，失败/滞后回退 SQLite。P4b-1 另建 `eab_chat_sessions` / `eab_chat_messages` 正式表，补齐 24/10 列、外键、部分唯一约束和 `last_assistant_at` 触发器；新增 `ChatStore` 契约与 SQLite/PostgreSQL 两套实现。P4b-2a 在 `EAB_CHAT_WRITE=shadow` 下复用同一 outbox，把会话/消息异步追平到正式表，SQLite 仍是同步写权威；`EAB_CHAT_WRITE` 默认 `sqlite`。P4b-2b 把网页主聊天路径的会话创建/改名、会话上下文、用户消息、助手消息、会话时间戳和引用快照收口到 `ChatStore`。P4b-2c 新增统一 `chatWriteStoreOf(deps)`，把钉钉/飞书、定时任务、网页会话管理（新建/已读/置顶/审批方式/模型/执行位置/重生成删除）与运行恢复提示写入改走仓储；团队进度同步、硬删除、任务联动、项目/保留清理等同步事务写点留到 P4c 任务域迁移一起处理。P4b-2c 已以 `EAB_CHAT_WRITE=shadow` 重启实测：`/api/console/backends` 显示 shadow 写入 544 条、pending/failed 均为 0，`pnpm chat:pg-reconcile -- --company c1` 返回 `ok=true`、`issues=[]`（会话 356、消息 187 两侧一致）。P4b-3 新增 `ChatStore.listSessions` 与 `ChatReadSource` 的会话详情、消息游标、消息分页读取；网页会话列表与 `/api/chat/sessions/:id/messages` 已改走统一读仓储，`EAB_CHAT_READ=postgres` 改读 PG 正式表并在未追平/失败时回退 SQLite；对账脚本同时检查 PG 镜像与正式表。P4b-3 实测正式表与 SQLite 会话 356、消息 187 完全一致，真实 PG 会话列表查询通过，全量测试 1882 条通过；`/api/console/backends` 显示 `postgres-chat-primary` 为 `ready` 且具备 `chat-primary-read`。P4c-1 已把任务联动、本地项目删除、保留清理、运行时中断提示、团队消息同步与会话删除路由里的剩余裸 SQL 收进 `SqliteChatStore.tx*` 同步事务方法，SQL 写入口统一到仓储边界；这些路径仍是 SQLite 同步事务，`EAB_CHAT_WRITE=postgres` 仍需后续事务异步化后再启用。
- `chat_sessions`、`chat_messages` 迁 PG（镜像、正式表、统一读写仓储与核心读源已落，PG 主写待切）；
- P4b-1 正式表补齐 SQLite 全字段、外键、部分唯一约束、`last_assistant_at` 触发器；`ChatStore` 提供 SQLite/PostgreSQL 两套实现；
- 消息正文、附件元数据、摘要（`meta_json` 原样镜像）；
- 双读校验 + 灰度切写（对账、读灰度、shadow 影子写、网页/渠道/定时任务/会话管理写点收口、核心读源切正式表已通；PG 主写待剩余同步事务写点收口）。

**P4c 任务/计划/审批/配额**
**状态：P4c-1 同步事务写入口收口、P4c-2a/b/c outbox 与双写、P4c-2d 严格失败语义与真实 PG 验收、P4c-2e 入口写闸已完成（2026-12-03）；默认仍保持 shadow，是否切默认待拍板。**
- P4c-1：`SqliteChatStore` 新增 `txUpdateSession`、`txCreateMessage`、`txUpdateMessage`、`txDeleteMessagesBySession`、`txSoftDeleteSessionsBySpace`、`txSetActiveTask`、`txDeleteSessionsAndMessagesBefore`；任务联动、项目删除、保留清理、运行时提示、团队消息同步、会话删除路由的裸 SQL 已全部移入仓储。
- P4c-2：新增 `0123_chat_write_intents` 事务内 outbox；`ChatTxOutbox` 在 SQLite 业务事务里写完整快照，`ChatIntentFlusher` 提交后按 `seq` 幂等追平 PG；失败指数退避。
- P4c-2b：任务/项目/保留清理/中断提示/团队进度/删除会话等同步写点全部支持注入 `chatTxStore`，路由传入 `deps.backends.chatTxStore`。
- P4c-2c：新增 `DualChatStore`，`EAB_CHAT_WRITE=postgres` 时异步写先写 SQLite、再 upsert PG，并保留补偿 intent；运行时启动 flusher，控制台新增 `chat-outbox` 指标（pending/failed/oldestAgeMs）。
- P4c-2d：`DualChatStore` 严格模式写前探测 PG，主库不可用时返回 `EAB_UPSTREAM` 且不落 SQLite；实际写失败仍保留本地副本与 intent，但请求明确失败；`ChatPrimaryHealth` 驱动 `postgres-chat-primary` 降级状态；PG 连接池补 `error` 监听，空闲连接断开不再崩进程。
- P4c-2e：新增 `chat-primary-guard` 与运行时 `chatPrimaryProbe`，会写会话/消息的 HTTP 入口在 SQLite 写前统一探测 PG；`postgres` 模式下 PG 不可达返回 502 且零本地写入。覆盖会话创建/已读/置顶/引用/标题/审批/执行位置/归属/模型/删除、发消息、删消息、任务创建/激活/删除/改名、删本地项目、保留清理；转写、语音、评价/举报、任务暂停/取消/恢复不走此闸。
- P4c-2e 边界：请求入口严格（PG 不可达即 502），后台 outbox 追平保持最终一致；1 秒探测缓存避免入口预检与实际写重复打 PG。
- 任务图、计划、审批、配额迁移；队列改 PG `SKIP LOCKED`。
- 剩余边界：`EAB_CHAT_WRITE=postgres` 在 PG 正式表未 ready 时启动失败；默认仍保持 `shadow`，未切 `postgres`。
- P4c-1 验证：`pnpm typecheck` 通过；全量 308 个文件通过、2 个文件跳过，1885 条通过、9 条跳过，637.23s。
- P4c-2 验证：`pnpm typecheck` 通过；P4c-2d 定向测试 34 条通过；全量 310 个文件通过、2 个文件跳过，1894 条通过、9 条跳过，640.97s。
- P4c-2d 真实 PG 验收：独立 8797 实例 + 数据库副本 + 可切断代理；停 PG 新建会话返回 502 且 SQLite 0 条、状态 `degraded`；恢复后 200；任务改名在 PG 停机时留 1 条 intent，杀进程重启后 10 秒内清零并追平 PG；删会话同步 PG 消息；对账 `ok=true`、`issues=[]`，会话 358、消息 187。
- P4c-2e 验证：`pnpm typecheck` 通过；定向测试 35 条通过；新增路由级用例覆盖发消息、创建任务、删本地项目、删会话在 PG 探测失败时返回 502 且 SQLite 零写入；全量 311 个文件通过、2 个跳过，1898 条通过、9 条跳过，685.77s。
- 服务已切到 P4c-2 代码（仍为 `EAB_CHAT_WRITE=shadow`），`chat_write_intents` 迁移已应用、pending=0；对账 `ok=true`、`issues=[]`，SQLite/镜像/正式表均会话 356、消息 191。

**P4d 剩余表**
**状态：P4d-1 迁移方言审计、P4d-1a 种子数据改写、P4d-1b 自增主键改写、P4d-1c 触发器处置、P4d-1d FTS5 替代与运行时接入、P4d-2 PG 迁移执行器与版本表、P4d-3 至 P4d-7 全部 124 个核心迁移的 PG 兼容版本与独立 schema 回放已完成（2026-12-03）。**
- P4d-1 新增 `packages/storage/src/pg-migration-audit.ts`、`scripts/db-pg-audit.ts` 与 `pnpm db:pg-audit`，静态盘点 124 个迁移、648 条语句；阻塞项集中为 `INSERT OR IGNORE` 24、`CREATE TRIGGER` 12、`INSERT OR REPLACE` 8、`AUTOINCREMENT` 5、`RAISE(` 2、FTS5 虚拟表 1。
- P4d-1a 新增 `pg-seed-compat` 与 `pnpm db:pg-seed-preview`：13 个文件、26 条种子语句可自动改写，0 条未确认；`INSERT OR IGNORE` → `ON CONFLICT DO NOTHING`，`eab_pg_outbox` 的 `INSERT OR REPLACE` → `ON CONFLICT (entity, entity_id, op) DO UPDATE`。真实 PG 临时 schema 验证重复执行不报错。
- P4d-1b 新增 `pg-primary-key-compat` 与 `pnpm db:pg-primary-key-preview`：5 处 `INTEGER PRIMARY KEY AUTOINCREMENT` → `BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY`；真实 PG 验证连续插入得到 `seq=1,2`。
- P4d-1c 触发器处置：审计只追加 2 个已转 PG 函数 `eab_audit_primary_append_only()` + `BEFORE UPDATE/DELETE` 触发器；`last_assistant_at` 已由 `PostgresChatStore` 的 PG 函数承接；聊天 outbox 6 个不迁 PG，改由 `ChatTxOutbox` / `DualChatStore` 应用层负责；FTS 同步 3 个留 P4d-1d。真实 PG 验证 UPDATE/DELETE 被拒绝且行数不变。
- P4d-1d FTS5 替代：新增 `postgres-chat-fts`，用 `pg_trgm` + GIN 索引替代 FTS5 trigram，保留公司/用户隔离、会话范围、软删与进度过滤；GIN 自动维护，不再需要 3 个 FTS 触发器。`PostgresChatStore.init()` 已创建该索引。真实 PG 临时 schema 验证中文子串、跨会话、软删、进度、公司隔离和 `%` 转义均通过。`chat-memory` 新增 `searchChatMemoryForDeps`，网页、钉钉、飞书、定时任务四个调用点在 `EAB_CHAT_READ=postgres` 时走 PG，失败回退 SQLite。
- P4d-2 PG 迁移执行器：新增 `packages/storage/src/pg-migrate.ts` 与 `pnpm db:pg-migrate`；按文件事务回放，`_migrations` 记录 name/checksum/applied_at/duration_ms，已执行文件变更拒绝继续，同 schema advisory lock 防并发，支持独立 schema 与 dry-run，连接归还池前重置 `search_path`。单元测试 8 条、真实 PG 临时 schema 4 条通过；执行器不做 SQL 方言改写。
- P4d-3 核心表七批 PG 兼容迁移：新增 `pg-migration-compat` 与 `pnpm db:pg-batch`，按批次把 SQLite 迁移改写为 PG：种子语句、`AUTOINCREMENT`、全部 `INTEGER→BIGINT`（0001–0070 自动转换 240 处）、简单 `RAISE(ABORT)` 触发器→PG 函数+触发器（2 个）；`randomblob/hex`、SQLite JSON 等阻断，复杂 SQL 用 `packages/storage/migrations-pg-overrides/` 手工覆盖，不静默生成。已产出 `packages/storage/migrations-pg/0001–0070`，真实 PG 独立 schema 回放 70 个文件成功、版本表 70 行、重复执行全部跳过，85 张表、`users.created_at=bigint`、`plugin_events` identity 连续 1/2、`audit_logs` UPDATE/DELETE 被拒绝且行数保持 1；0013/0017 种子执行两次仍各 1 行，0021/0027/0031/0052 权限补种执行两次不增量，0052 共 21 条 `skill:*` scope；0051/0054 identity 连续 1/2；0056/0057 唯一索引存在；0061 审批策略种子执行两次仍 2 行并生成 `pap_` + 16 位 ID；0068 的 `kb_chunk_embeddings` 主键为 `(chunk_id, model_id)`、`vector` 为 `bytea`；0069 不迁 SQLite FTS5；0070 回填 `can_manage=1` 行三项动作全开；0020 手工覆盖生成 22 位 `ci_dt_` ID 且重复执行不增量；0022 手工覆盖用 epoch 毫秒创建 `company_sub_admin` 并复制权限，重复执行不增量；0030 的 `kb_chunk_embeddings.vector` 为 `bytea`、`models.max_context` 为 `bigint`；0036 手工覆盖用 `json_agg` 回填空 `models.roles`，非空数组保持原值；0046 只迁 `last_assistant_at` 与回填，`eab_pg_outbox` 和 4 个 SQLite 触发器不迁 PG；另修复 `rewriteIntegerToBigInt` 空字符串 `DEFAULT ''` 后的词法状态错误，重生成 0001–0070 并消除 `last_task_at` 等漏改。转换器单测 6 条、真实 PG 2 条通过，`packages/storage/test` 注入真实 PG 后 57 条通过，`pnpm typecheck` 通过。
- P4d-4 核心表第八批 PG 兼容迁移（0071–0080）：新增 `chat_session_summaries / console_role_page_permissions / kb_doc_assets` 3 张表，`kb_collections.test_retention_days`、`chat_sessions.references_json`、`kb_docs.pipeline_progress / pipeline_stage_started_at / pipeline_timings_json` 等新列，以及 `idx_chat_messages_company_role_model_created`；自动转换新增 18 处 `INTEGER→BIGINT`（累计 258）。0078/0079 新增手工覆盖，把 `INSERT OR IGNORE` 的冲突目标显式固定到角色表/成员表主键；0080 用 6 条 `ON CONFLICT DO UPDATE` 把 `org:* / channels:* / models:*` 子页可见状态收敛到父页。真实 PG 独立 schema 回放 80 个文件成功、版本表 80 行、重复执行全部跳过，共 88 张表；0071–0077 类型/索引、0078/0079 双次回填不增量、0080 父页 `can_view` 提升且重复执行幂等均已验证。
- P4d-5 核心表第九批 PG 兼容迁移（0081–0090）：新增 `approval_workflows / approval_workflow_versions / permission_approval_urges / agent_cards / agent_artifacts / mcp_servers / mcp_tools / a2a_peers / a2a_tasks / a2a_inbound / a2a_inbound_tasks / user_voice_profiles / user_voice_presets` 13 张表，`agent_tasks` 协议字段、`permission_approval_steps` 节点字段、`user_voice_presets` 锚点字段等新列；自动转换新增 48 处 `INTEGER→BIGINT`（累计 306），0089 新增手工覆盖把 `randomblob/hex` 改为 24 位十六进制 `vp_` ID。真实 PG 独立 schema 回放 90 个文件成功、版本表 90 行、重复执行全部跳过，共 101 张表；0081 软删条件唯一索引、0082 审批人唯一索引替换、0084–0088 公司级唯一键、0089 旧描述折叠且双次执行不增量均已验证。
- P4d-6 核心表第十批 PG 兼容迁移（0091–0100）：新增 `agent_plans / agent_plan_steps / agent_task_reviews / task_graphs / task_graph_versions / task_graph_runs / task_graph_steps / runtime_coordination / model_task_verifications` 9 张表，`user_voice_profiles` 声音锚点与 `speech_mode`、`agent_runs.formation_json`、`memories` 记忆类型/冲突/向量列、`task_graph_runs` 租约与取消列；自动转换新增 33 处 `INTEGER→BIGINT`（累计 339），0096 新增手工覆盖把 `embedding BLOB` 改为 `BYTEA`。真实 PG 独立 schema 回放 100 个文件成功、版本表 100 行、重复执行全部跳过，共 110 张表；计划/图版本/步骤/trace/公司级模型任务唯一键、`verdict` CHECK、`embedding` 4 字节往返、租约字段写入均已验证。
- P4d-7 核心表收尾（0101–0124）：新增 `memory_maintenance_runs / memory_extraction_runs / memory_benchmark_runs / chat_message_feedback / chat_message_reports / usage_records / runtime_traces / runtime_spans / desktop_releases / work_tasks / work_task_runs / work_task_events / work_task_artifacts / work_task_permissions / chat_write_intents` 15 张表，补齐记忆结构化/维护/评测、登录身份、运行时账本与成本、桌面发布、工作任务及计划绑定、会话置顶与执行位置、写意图追平队列；本批转换器统计 105 处 `INTEGER→BIGINT`，0116 页面权限回填与 0122 消息 outbox 改为手工覆盖。真实 PG 独立 schema 回放 124 个文件成功、版本表 124 行、重复执行全部跳过，共 125 张表；0116 双次回填不增量、0117–0119 任务/项目回填、0121 执行位置、0123 identity、0124 单项目对齐均验证。
- P4e-1 全表对账：新增 `packages/storage/src/pg-reconcile.ts`、`scripts/db-pg-reconcile.ts` 与 `pnpm db:pg-reconcile`。按列类型归一化 BIGINT/BOOLEAN/BYTEA/JSON，行级 SHA-256 与行顺序无关；支持按表、按公司、差异主键定位、只读追加表白名单。真实库首轮对账发现：`chat_messages` 195/195 一致；`chat_sessions` 356/356 行数一致但 14 条历史会话因 shadow 早期只写镜像而 `last_read_at / deleted_at / environment / device_id` 落后；`audit_logs` 4597/4599，600 条 `detail_json` 为 jsonb/TEXT 表示差异，归一化后只剩 2 条 PG 追加表独有的历史记录。
- P4e-2 正式表回填：新增 `scripts/chat-pg-formal-backfill.ts` 与 `pnpm chat:pg-backfill-formal`，单 PG 事务按 SQLite 快照全量 upsert 356 条会话、195 条消息，含已读、软删、执行位置等完整字段；回填后三表对账 `drifted=0`，会话与消息 checksum 完全一致，审计 2 条多出记录按 `pg-superset` 接受。
- P4f-1 首次部署自动建表：新增 `packages/server/src/backends/pg-bootstrap.ts`，服务启动连接 PG 后先判断目标 schema：空 schema 自动回放 124 个迁移（125 张表），已有 `_migrations` 只补 pending，已有业务表但没有 `_migrations` 时只告警、不自动改表；迁移器 advisory lock 保证多实例同时首次启动只有一个真正建表。迁移后自动把 `chat_sessions/chat_messages/audit_logs` 归一化为运行时 `eab_*` 表名，`detail_json` 转 `jsonb`，并删除聊天表的 company/user 外键和 `audit_logs_seq_key`。新增 `EAB_PG_AUTO_MIGRATE`（默认 1）与 `EAB_PG_SCHEMA`（默认 public）；独立 schema 通过连接池 `search_path` 隔离。
- P4f-2 生产库迁移到独立 schema：新增 `scripts/db-pg-promote.ts` 与 `pnpm db:pg-promote`；冻结写入后把 `public` 的 4 张运行时表复制到空 `eab` schema，`eab` 现有 129 张表（125 业务 + 4 运行时），会话 356、消息 195、审计 4634、链头 22；对账 `drifted=0`，审计 2 条 append-only 仍按 `pg-superset` 接受。服务已用 `EAB_PG_SCHEMA=eab` 重启，`public` 保留 7 张表作回滚。
- P4g-1 全量业务表 PG 快照装载：新增 `packages/storage/src/pg-snapshot.ts`、`scripts/db-pg-snapshot.ts`、`scripts/db-pg-normalize.ts` 与 `pnpm db:pg-snapshot / db:pg-normalize`。124 张 SQLite 业务表按共同列、PG 主键 upsert 到目标 schema，逐表校验行数与 checksum；临时 schema `eab_p4g_snapshot` 实测 124 表、22,472 行、0 漂移。修复 `kb_ingest_jobs.locked_at` 写入锁令牌导致 PG BIGINT 拒绝的问题，并把 11 个 `real` 列在自举/归一化时提升为 `double precision`，避免 SQLite double 与 PG float4 的精度漂移。
- P4g-2 业务仓储异步化：新增 `packages/server/src/backends/relational-store.ts` 统一 `RelationalStore` 契约（`query/execute/transaction`），SQLite 用 `BEGIN IMMEDIATE` + 互斥队列串行化，PG 用单连接事务并把 `?` 转 `$n`。计划域切片：`agent-plan.ts` 的计划读写、版本号分配与步骤状态更新全部改为异步事务，`plan.write` / `plan.step` / 会话计划接口改走 `relationalStoreFor(db)`；新增 `getAgentPlanById`、`ensureAgentPlanSnapshot`、`setAgentPlanStatus` 给工作任务事件快照使用，只补缺失行不覆盖真实计划。运行时 Trace 切片：`runtime-trace.ts` 的 trace/span 写入、收口、列表、详情和统计全部改为异步；`INSERT OR IGNORE` 换成跨库 `ON CONFLICT DO NOTHING`；PG `BIGINT` 字符串统一转 number。调用点 `routes/chat.ts`、`routes/tools.ts`、`plugin-tools.ts`、`routes/system.ts` 全部 `await`。语音配置切片：`voice-profile.ts` 的读取、创建、更新、删除和 `voice-anchor.ts` 的锚点读取/保存改走仓储，方案与默认音色写入放进事务；`routes/system.ts`、`routes/chat.ts`、`dingtalk-voice.ts` 全部 `await`。工作任务切片：`work-tasks.ts` 的任务/运行/事件/产物/权限/审批/计划快照全部改为异步仓储，删除任务与会话、任务收尾、计划同步各自使用明确事务边界；`work-task-runtime.ts` 暂停/取消改为 async，`routes/chat.ts`、`routes/work-tasks.ts` 全部 `await`，事件 SSE 也走仓储读取。新增 `EAB_RELATIONAL_STORE=sqlite|postgres`（默认 `sqlite`）、`EAB_RELATIONAL_STORE_ALLOW_PARTIAL` 半切保护（默认 `0`）与 `postgres-relational` 后端状态；PG 执行前用 `toPgRuntimeTableNames()` 把工作任务 SQL 的 `chat_sessions` / `chat_messages` 改写到运行时物理表 `eab_chat_sessions` / `eab_chat_messages`，与聊天仓储共用同一张表。验证：`pnpm typecheck` 通过；SQLite 仓储契约 3 条、计划 6 条、Trace 4 条、语音 7 条、工作任务 18 条、临时 PG schema 各 2 条、`eab` 真实 schema 计划/Trace/工作任务三类冒烟全通过；服务端全量 1719 条通过。
- 尚未完成：本机开发已切回 SQLite 读写，聊天/审计三表与 124 张业务表在 `eab` 的迁移只作发布前验证；业务表已可快照装载但尚未切运行时读写；`EAB_CHAT_WRITE=postgres` 正式切主写未执行。P4g-2 已完成计划域、运行时 Trace、语音配置与工作任务四个切片；工作任务已不再同步直连计划表，并与聊天仓储统一到 `eab_chat_sessions` / `eab_chat_messages`，任务当前指针与会话标题不再跨表。`EAB_RELATIONAL_STORE=postgres` 在聊天同为 PG 时可直接启动；聊天仍走 SQLite 时才由半切保护拦住，需显式 `EAB_RELATIONAL_STORE_ALLOW_PARTIAL=1` 做单域验证。下一步按权限审批、知识库、任务图、团队逐域推进，并把剩余只读路径切到仓储。详见 `docs/EAB-P4g-1-全量业务表PG快照装载-2026-12-03.md` 与 `docs/EAB-P4g-2-计划域异步仓储-2026-12-03.md`。
- 详见 `docs/EAB-P4d-1-迁移方言审计-2026-12-03.md`、`docs/EAB-P4e-全表对账与正式表回填-2026-12-03.md`。

**出口**：
- SQLite/PG 两套 provider 跑同一套契约测试；
- 审计链 `verifyAuditChain` 通过；
- 行数/checksum 对账通过；
- 回滚演练成功；
- 单机 local 仍可用 SQLite。

### P5 Worker 独立与队列（1–2 周）

**状态：共享队列与 worker 单活完成（2026-12-03）**。`async_jobs` 已从同步 SQLite 改为统一关系仓储；关系仓储为 PG 时，提交、抢占、心跳、进度、完成、失败、取消与过期租约回收都落 PG，多个实例通过条件更新抢同一行，只允许一个 `changes=1`。worker 用 `acquireLeaderHold('jobs:worker')` 争长期领导权，共享部署下只有一个实例消费；失败按 `maxAttempts` 指数退避重试，次数用尽写 `dead_letter_at`，控制台展示队列深度、尝试次数、下次重试与 leader。临时 PG 契约、真实 `eab` schema 冒烟和 0125 迁移回放均通过。

- worker 与 api 分进程/分容器；
- leader 租约（job worker 完成；定时任务/渠道长连接仍按各自 key 收敛）；
- 共享任务队列（完成，含重试与 dead-letter）；
- 定时任务、渠道长连接、组织同步只跑一份；
- 任务超时、重试、dead-letter（队列内完成；作业级超时仍未做）；
- 控制台展示队列深度和 leader（接口与后台作业面板完成）。

**出口**：停掉 leader 后 30 秒内新 leader 接管；任务不重复执行。

### P6 多 API 节点 + LB（1–2 周）

**状态：双节点冒烟通过，正式 distributed 仍待 P4g 收口（2026-12-03）**。

已完成：

- api 无状态化：会话、消息、队列、审计的权威数据都在共享库；api 进程不保存唯一副本。
- 控制台会话共享：本来就是无状态 HMAC 签名 Cookie，签名密钥由管理员口令派生；本轮补上多进程首次启动的凭据竞争修复——`admin-credentials.txt` 用 `wx` 独占创建，只有一个节点能写，其余节点读胜者口令，不再各自生成后互相覆盖。显式 `EAB_ADMIN_PASSWORD` 仍优先且不落文件。
- 能力矩阵更新：`queue` 在 PG 关系仓储下为 distributed ready；`console-session` 为 signed-cookie ready；Redis 可用时 `coordination`、`event-bus` ready；`relational`、`storage-pool`、`audit` 仍因 P4g 未收口 blocked。
- SSE、在线计数、桌面桥设备列表：Redis Pub/Sub 与共享键已接入，单机无 Redis 时回退进程内/数据库协调。
- 迁移不再每个 API 启动都跑：新增 `shouldBootstrapPg`，只有单机或 `serverRole='all'` 才自动迁移；多实例 `api/worker` 跳过并提示先执行独立迁移 job（`pnpm db:pg-migrate`）。SQLite 账本已在写锁内重查，PG 迁移已有 advisory lock。
- 已验证：`pnpm smoke:p6-nodes` 用同一临时数据目录启动两个真实 api 进程，两个节点用同一自动生成口令登录成功；A 的控制台 Cookie 到 B 验签通过；A 创建的会话 B 可读；杀掉 A 后 B 仍能读会话和队列作业；A 重启后口令不变且能看到既有作业。控制台凭据 4 条、能力矩阵 7 条、迁移策略 3 条、控制台会话 3 条测试通过，`pnpm typecheck` 通过。

仍待完成：

- **独立迁移 job 的部署编排**：多实例 api/worker 已禁止自动迁移；`docker-compose.yml` 已加 `migrate` profile，配好 `EAB_POSTGRES_URL` 后执行 `docker compose run --rm migrate`，再启动 api。真实 Docker 环境尚未跑过。
- **真实 distributed 双节点**：本轮冒烟是同一台机器共享 SQLite；PG + Redis 的跨机 SSE、在线人数、桌面桥设备列表、会话锁还需要一套真实双节点验收。
- **LB 主动健康检查与灰度**：`deploy/nginx.conf` 仍用 Docker DNS 轮换 + SSE 关闭缓冲，没有 upstream 主动探活、失败重试和灰度分流；节点故障窗口内客户端可能收到 502，需要重连补拉。
- **P4g 权限审批/用户角色主数据**未迁 PG，整体 `/readyz` 仍不能把 distributed 放行。

**出口**：

- 两个 API 节点同时服务：同机 SQLite 双节点已通过；跨机 PG/Redis 待验收。
- 杀死一个节点，会话可重连、任务不丢：同机双节点已验证会话与队列持久，客户端自动重连补拉待真实页面验收。
- 文件、会话、在线状态跨节点一致：会话/队列已验证；文件与在线状态依赖统一存储池和 Redis，待 distributed 验收。

### P7 OnlyOffice 独立与 HA（2–4 周，可选）

- OnlyOffice 独立节点/集群；
- JWT、回调走 LB；
- 资源限额、缓存、并发压测；
- PG 主备 + PITR；
- Redis Sentinel；
- MinIO 分布式扩容/副本；
- 备份/恢复演练。

**出口**：文档节点故障不影响对话；PG 故障可切备；RPO/RTO 达标。

---

## 8. 部署拓扑

### 8.1 单机

- EAB api + worker 容器；
- PG/Redis 容器（hybrid 可选）；
- OnlyOffice 容器；
- 本地卷或单机 MinIO。

### 8.2 两台

- 应用机：nginx + api + worker；
- 数据机：PG + Redis + MinIO 单节点；
- OnlyOffice 可同数据机，但限额。

### 8.3 三台

- 接入/应用机：nginx + api×2 + worker；
- 数据机：PG + Redis；
- 存储/文档机：MinIO 分布式 + OnlyOffice（资源隔离）。

### 8.4 多存储节点

- 3 台以上存储节点组成 MinIO 分布式集群；
- 每台多块数据盘，erasure coding；
- EAB 应用机只挂缓存，不挂数据盘；
- 日志节点独立：Loki/ELK + 本地 SSD，归档写对象存储；
- device-gateway 独立；
- 模型网关/GPU 节点独立。

---

## 9. PG 主库切换方案

不能运行时热切。按计划内迁移：

1. **冻结写入**：进入维护窗口，停止 API 写路径。
2. **全量快照**：SQLite `VACUUM INTO` + 文件清单。
3. **结构迁移**：PG schema 建好，迁移版本对齐。
4. **数据迁移**：按表批量导入，记录行数与 checksum。
5. **增量追平**：用 outbox/触发器捕获窗口内变更。
6. **校验**：行数、主键、审计链、抽样业务查询。
7. **切连接**：`EAB_RUNTIME_PROFILE=distributed`，启动自检。
8. **灰度读**：先读 PG，失败回 SQLite 只读快照。
9. **观察 24–72 小时**：错误率、P95、锁等待、审计链。
10. **保留回滚**：SQLite 快照不删，随时可切回。

**禁止**：
- 双写同一业务表；
- 自动把主库切回 SQLite；
- 用 `BIGSERIAL` 当审计 `seq`；
- 多 API 同时跑迁移。

---

## 10. 兼容与回归策略

1. `local` 是默认，所有现有测试必须原样通过。
2. `LocalStoragePool` 包装现有实现，不改路由 SQL。
3. `S3StoragePool`/`PosixStoragePool` 用同一套契约测试。
4. 投影双跑对账：SQLite 与 PG 行数/摘要/审计链。
5. 文件双跑对账：`workspace_files.size` vs 存储池对象大小。
6. 按能力灰度：先存储池，再审计，再会话，再任务，最后全量。
7. 迁移只加不删；旧列保留一个版本周期。
8. 写路径失败进 outbox 或报错，不静默成功。
9. 所有新能力有 `local` 回退路径。

**回归门槛**：
- `pnpm typecheck` 通过；
- 全量测试通过；
- local 单机冒烟通过；
- 双 API 冒烟通过；
- PG 切换演练通过；
- 文件双机读写通过；
- 存储池节点故障演练通过；
- 配额对账误差可解释。

---

## 11. 性能预期

| 场景 | 预期 |
|---|---|
| 单机小团队 | 基本持平，±5% 以内 |
| 单机几百人在线、少量并发对话 | 协调层和异步文件 IO 改善尾延迟；对话端到端受模型影响大 |
| 同机多 API | 正确性和尾延迟改善；吞吐取决于 PG/Redis/模型 |
| 跨机多 API | 可近似线性扩 API，直到 PG/Redis 成瓶颈 |
| 工作区大文件/多人保存 | 异步化 + 存储池明显改善应用服务器阻塞 |
| 多存储节点 | 容量和吞吐可横向扩；元数据/网络成为新瓶颈 |
| 审计/导出 | PG 明显改善 |
| 搜索/向量大规模 | pgvector/Qdrant 明显改善 |
| 几百人同时发消息 | 先被 `EAB_CHAT_MAX_CONCURRENT` 和模型配额卡住，PG/Redis 不增加模型吞吐 |
| 几百人同时在线编辑 | 瓶颈在 OnlyOffice CPU/RAM 和存储 IO，需独立资源 |

**必须压测后再承诺数字**，不能把架构收益当成模型吞吐收益。

---

## 12. 风险与不做什么

### 风险

| 风险 | 应对 |
|---|---|
| PG 改造量大，拖很久 | 分表分批，先审计/会话，不一次全切 |
| 双写导致数据分叉 | 禁止同表双写，只做 outbox 投影 |
| 锁失效导致并发写 | 租约 + 心跳 + fencing token |
| 多 worker 重复执行 | leader 选主 + 唯一任务租约 |
| 文件跨机 404 | 全量存储池 + 回源 |
| 多存储节点脑裂/容量误算 | EC/副本 + 容量监控 + 只读保护 |
| 配额与对象实际不一致 | 定时对账 + 孤儿 GC |
| 日志写爆磁盘 | 轮转 + 集中采集 + 归档生命周期 |
| OnlyOffice 抢资源 | 独立节点/限额 |
| 降级掩盖故障 | distributed 严格模式 + readiness |
| 改造破坏单机 | local 默认路径 + 全量回归 |

### 不做

- SQLite 放 NFS/SMB/CephFS 多机写；
- 多个 API 各自跑 worker；
- 用 sticky session 当一致性方案；
- 把 Redis 当主账本；
- 运行时热切主库；
- 外部故障后自动把主库切回 SQLite；
- 按单条 SQL 选库；
- 同一业务表双写 SQLite/PG；
- 把多个 `workspacesDir` 当容量池；
- 把实时日志写进个人云空间 bucket；
- 让 OnlyOffice/PG/EAB/日志抢同一块磁盘 IO。

---

## 13. 需要拍板

1. **生产默认 profile**：建议单机 `local`，多机 `distributed`，不要默认 `hybrid` 模糊边界。
2. **存储池选型**：如果接受改工作区读写层，选 MinIO 分布式；如果想少改代码，选 JuiceFS/CephFS；不建议多台 NFS/SMB 硬拼。
3. **存储冗余**：MinIO erasure coding 还是副本？按容量/恢复时间取舍。
4. **日志栈**：Loki 还是 ELK？建议 Loki 轻量起步，归档进对象存储。
5. **配额策略**：个人/部门/公司哪些硬限制、哪些软提醒。
6. **PG 主库优先级**：只加存储节点可暂缓；加第二个 API 节点必须先做。
7. **OnlyOffice 是否独立**：并发编辑超过 30–50 人建议独立。
8. **版本号**：本轮只出设计稿，不改版本号；进入实现前再按 `vYYYY.MM.DD` 规则确认。

---

## 14. 建议的执行顺序

按依赖关系，一步一步来：

1. **P0 基线**：盘清文件 IO、日志、DB 调用点，压测基线。
2. **P1 Profile/能力注册表**：先让系统知道自己是什么形态。
3. **P2 协调层**：会话锁、桌面桥、SSE 外置；单机也受益。
4. **P3a LocalStoragePool**：先包住现有文件路径，保证行为不变。
5. **P3b S3/MinIO Provider**：接一个存储池，先跑通单 API。
6. **P3c 工作区全量接入**：个人/部门/公司云空间跨节点读写。
7. **P3d 配额对账 + 扩容演练**：加节点不改 EAB。
8. **P3e 日志集中**：运行日志、插件日志、归档日志分离。
9. **P4 PG 主库**：分四批切，最大门槛。
10. **P5 worker 独立**：单活 + 共享队列。
11. **P6 多 API 节点**：LB、共享会话、SSE、设备网关。
12. **P7 OnlyOffice 独立 + HA**：资源隔离、主备、备份演练。

**最小可交付的多存储版本 = P0 + P1 + P3a + P3b + P3c + P3d。**  
**多 API 节点版本 = 上面的基础上再加 P2 + P4 + P5 + P6。**
