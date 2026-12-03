# EAB P3c：工作区接入 StoragePool（本地缓存 + 对象镜像）

日期：2026-12-02
状态：核心完成，OnlyOffice 取文件已接预签名 URL；待真实 MinIO 验收

## 1. 为什么保留本地目录

`packages/server/src/routes/workspace.ts` 同时承担 HTTP 路由和 Agent 工具共用的同步业务函数：

- `renameUserWorkspaceFile`
- `deleteUserWorkspaceFile`
- `snapshotWorkspaceVersion`
- `editUserWorkspaceFile`
- `saveUserWorkspaceFile`
- `saveOfficeFileContent`
- `readWorkspaceFileVersion`

这些函数被网页路由和 `routes/tools.ts` 的文档工具共同调用。直接把 fs 改成 async 会波及 30+ 个调用点，并且 Office 回调、版本快照、Agent 文档编辑共享同一事务边界。

P3c 采用“本地工作副本 + StoragePool 持久镜像”：

- 本地目录仍是同步工作副本，现有行为和 Agent 工具路径不变；
- 对象键统一为 `workspace/<company>/<scope>-<id>/<相对路径>`；
- 每次写入后镜像到 `StoragePool`，本地缺失时回源；
- 每 15 秒双向对账，处理另一 API 节点的写入；
- P4 统一元数据后再把业务函数整体异步化。

## 2. 新增模块

`packages/server/src/backends/workspace-storage-cache.ts`

- `workspaceObjectKey` / `workspaceRelativePathOfKey`：对象键与工作区相对路径一一映射。
- `WorkspaceStorageCache`：
  - `keyOfPath` / `pathOfKey`：根目录内校验，拒绝 `..`、绝对路径逃逸。
  - `pushPath` / `pushSoon`：本地文件写对象存储，失败不阻断同步业务。
  - `movePath` / `movePrefixPath`：文件/文件夹改名，复制后删除旧键。
  - `deletePath` / `deletePrefixPath`：文件/目录对象删除。
  - `ensurePath` / `pullPath`：本地缺失时从对象存储回填，回填后保留对象 mtime，避免对账误判。
  - `syncOnce`：双向对账；远端更新回填，本地更新推送。
  - `migrateFromLocal`：存量迁移，上传后重新下载并按 SHA-256 对账。
- `workspaceStorageCacheOf(pool, root)`：只有 S3 provider 才启用；本地 provider 返回 null，纯本地部署零额外开销。

## 3. 工作区接入点

`packages/server/src/routes/workspace.ts`

- 上传：本地写完后 `await pushPath`；`EAB_S3_REQUIRED=1` 时失败回滚本地文件并拒绝推进元数据。
- 文本保存 / Agent 编辑 / 渠道文件：`pushSoon`，不阻塞主业务。
- OnlyOffice 保存：改为 async，`await pushPath` 后再更新元数据。
- 重命名 / 删除 / 文件夹改名：本地 rename 后同步对象 `movePath` / `movePrefixPath`。
- 文件夹删除：逐个文件移动回收站后同步对象移动。
- 版本快照：创建时镜像；超过 20 个清理时删除对象。
- 复制文件：`POST /api/workspace/files/:id/copy` 复制到当前用户个人云空间指定目录，自动避开同名；权限允许本人或已共享文件，按磁盘真实大小计入个人/公司配额，并 `await pushPath` 镜像对象。
- 下载 / 预览 / OnlyOffice 内容读取：本地缺失时 `ensurePath` 回源。
- OnlyOffice 取文件：S3 部署下 `officeContentUrlAsync` 先让缓存层确认对象已发布，再用 `StoragePool.presign` 生成 12 小时 GET 地址；签名失败或对象缺失时退回原短期令牌内容路由。
- 版本下载 / 恢复：先按版本元数据回源，再走原有同步读取。
- `readUserWorkspaceFileAsync`：给内容路由和钉钉发送用；原同步函数保留给 Agent 工具。
- 路由注册时启动一次对账 + 15 秒定时双向同步，`onClose` 清理定时器并等待在途镜像。

## 4. 迁移工具

`scripts/workspace-storage-migrate.ts`

```powershell
pnpm storage:migrate
pnpm storage:migrate -- --company c1 --no-verify --concurrency 4
```

- 默认迁移整个 `workspacesDir`；
- 默认校验：上传后重新下载对象，比对 SHA-256；
- 只复制，不删除本地文件；
- 失败或 checksum 不一致时进程退出码为 1。

## 5. 对象键与保留策略

| 本地路径 | 对象键 |
| --- | --- |
| `<workspacesDir>/<company>/<scope>-<id>/<rel>` | `workspace/<company>/<scope>-<id>/<rel>` |
| `<scope>/_versions/<fileId>/<version>` | `workspace/<company>/<scope>-<id>/_versions/<fileId>/<version>` |
| `<scope>/_recycle/<fileId>-<name>` | `workspace/<company>/<scope>-<id>/_recycle/<fileId>-<name>` |

版本保留沿用现有 `WORKSPACE_VERSION_RETENTION = 20`。本地只读快照的 7–30 天保留与清理仍留给 P3d 容量对账，避免在本阶段引入第二套清理任务。

## 6. OnlyOffice 预签名 URL

`GET /api/workspace/files/:id/office-config` 不再把 DocumentServer 的下载地址固定指向 API 节点：

1. `WorkspaceStorageCache.presignPath` 先 `stat` 对象；远端缺失或本地更新时先 `pushPath`，远端更新时直接用远端，避免旧本地副本覆盖另一节点的写入。
2. 调 `StoragePool.presign(key, { method: 'GET', expiresInSec: OFFICE_TOKEN_TTL_SEC })`，有效期与内容令牌一致，均为 12 小时。
3. 响应里 `contentUrlSource` 为 `presigned` 或 `api`，审计 detail 同步记录，便于排查 OnlyOffice 取文件失败。
4. OnlyOffice 保存回调仍走 EAB 的 `/callback` 路由：EAB 从 DocumentServer 下载编辑结果，再用 `saveOfficeFileContent` 写入本地并 `StoragePool.put`，不向 OnlyOffice 暴露 S3 凭据。

新增可选环境变量：

```powershell
# EAB 服务端访问对象存储的内部地址
EAB_S3_ENDPOINT=http://127.0.0.1:9000
# OnlyOffice / 浏览器访问对象存储的外部地址；presign 按这个地址签名
EAB_S3_PUBLIC_ENDPOINT=https://minio.example.com
```

`EAB_S3_PUBLIC_ENDPOINT` 未配置时沿用 `EAB_S3_ENDPOINT`。如果 OnlyOffice 在容器里而 MinIO 只监听宿主机 `127.0.0.1`，必须配置一个容器可达的地址，否则预签名 URL 会下载失败并退回 API 内容路由。EAB 也会在 `endpoint` 是 `localhost/127.0.0.1/::1/0.0.0.0` 且没有显式 `EAB_S3_PUBLIC_ENDPOINT` 时直接走 API 内容路由，避免生成容器不可达的签名地址。

## 7. 未完成边界

- 跨节点元数据、配额、版本记录仍在本节点 SQLite，P4 统一 PostgreSQL 后才算严格一致；P3c 保证对象内容可跨节点读写与最终对账。
- `migrateFromLocal` 当前整文件读入内存；超大工作区迁移应分批/流式，后续 P3d 补。
- 未接真实 MinIO 做双节点验收；当前用真实临时目录 + `LocalStoragePool` 验证键映射、回源、双向对账、前缀移动与 SHA-256 迁移；预签名用 mock S3 + `publicEndpoint` 验证。
- OnlyOffice 保存回调仍是 EAB 下载后写入对象存储，不是 DocumentServer 直接 PUT 到 S3。

## 8. 验证

- `pnpm typecheck`：通过。
- 新增 `packages/server/test/workspace-storage-cache.test.ts`：7 条通过（含 `presignPath` 发布与签名）。
- `packages/server/test/s3-storage-pool.test.ts`：6 条通过（含 `publicEndpoint` 签名地址）。
- `packages/server/test/backends-config.test.ts`：5 条通过（含 `EAB_S3_PUBLIC_ENDPOINT`）。
- 复制入口：`workspace-file-save.test.ts` 9 条、`workspace-attachment-route.test.ts` 5 条（含路由级复制与同名避让）通过。
- 工作区相关 13 个测试文件：70 条通过。
- 能力矩阵/后端 3 个测试文件：24 条通过。
- 全量 `pnpm test`：296 个测试文件、1852 条用例通过，耗时 649.92 秒（复制入口加入后；P3c 核心时 1846 条，预签名/配置 3 条，复制 3 条）。
