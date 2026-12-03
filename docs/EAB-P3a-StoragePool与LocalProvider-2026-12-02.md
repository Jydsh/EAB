# EAB P3a：StoragePool 抽象与 LocalProvider（2026-12-02）

## 1. 本阶段目标

把“工作区文件只能直接读写本地磁盘”的前提，先抽象成可替换的对象存储接口；默认仍用本地磁盘，现有业务路径不改。

P3a 只交付：

- `StoragePool` 接口；
- `LocalStoragePool` 实现，包装现有 `workspacesDir`；
- 运行时装配与控制台状态；
- 契约测试。

工作区上传、版本、回收站、OnlyOffice、插件包等业务真正改走接口，留在 P3c 逐条切换。

## 2. StoragePool 接口

新增 `packages/server/src/backends/storage-pool.ts`。

核心方法：

| 方法 | 语义 |
| --- | --- |
| `put(key, body, options)` | 写入对象；`body` 支持 `Buffer` 或 `Readable`；默认覆盖 |
| `get(key, options)` | 读取完整对象或字节范围，返回 `Buffer` |
| `getStream(key, options)` | 流式读取，返回 `Readable` 与本次长度 |
| `stat(key)` | 返回 key、大小、修改时间、etag；不存在返回 `null` |
| `delete(key)` | 删除文件；不存在返回 `false` |
| `copy(source, target, options)` | 复制对象；默认覆盖 |
| `list(prefix, options)` | 按前缀列出对象，支持递归、limit、cursor |
| `presign(key, options)` | 本地返回 `null`；S3 在 P3b 返回签名 URL |

对象信息：

```ts
interface StorageObjectInfo {
  key: string
  size: number
  lastModified: number
  etag: string
  contentType?: string
}
```

## 3. LocalStoragePool 行为

- 键统一用相对对象键、正斜杠，复用 `normalizeRelativePath` 与 `isWithinRoot`。
- `root` 支持传函数而不是固定字符串；控制台切换存储位置后，provider 自动指向新目录。
- `put` 先写同目录临时文件，成功后 `rename`，失败删除临时文件，避免半文件。
- `get` 支持字节范围；`getStream` 用 `createReadStream` 的 start/end，不把大文件整体读进内存。
- `list` 默认递归，跳过符号链接和 `.eab-tmp-*`；按 key 排序，支持游标分页。
- `presign` 返回 `null`，`supportsPresign = false`。
- `etag` 是 `local-<size>-<mtime>`，只用于本地变化判断，不是内容哈希；迁移对账使用 `checksumOf()` 单独计算。

## 4. 运行时装配

`BackendRuntime` 新增：

- `readonly storagePool: StoragePool`
- `initBackends()` 创建 `LocalStoragePool`，root 用 `workspaceRootFor(config.dbPath, config.workspacesDir)` 的 getter
- 后端状态列表新增 `storage-pool` 行，控制台“数据与运维”能看到本地对象存储
- `reloadBackends()` 复用同一个 storagePool，不因 Redis/PG 热切换重建
- 能力矩阵说明改为“本地 LocalStoragePool 已接入运行时；工作区业务仍直连 fs（P3c 切换）”

`LocalStoragePool.status()` 返回 `ready`，能力包含 `put/get/stat/delete/copy/list/stream`。

## 5. 验证

- `pnpm typecheck`：通过。
- `pnpm exec vitest run packages/server/test/storage-pool.test.ts --minWorkers=1 --maxWorkers=1`：7 条用例通过。
- 既有后端/能力回归：
  `pnpm exec vitest run packages/server/test/system-capabilities-route.test.ts packages/server/test/backends.test.ts packages/server/test/capabilities.test.ts --minWorkers=1 --maxWorkers=1`
  3 个文件、24 条用例通过。
- `pnpm test`：294 个测试文件、1835 条用例通过，耗时 611 秒。
- 接口契约覆盖：
  - Buffer 与流式写入；
  - 完整读取、范围读取、流式范围读取；
  - 复制、删除、缺失对象；
  - 前缀列表、递归/非递归、游标分页；
  - 绝对路径、`..` 穿越、覆盖冲突；
  - 本地不支持 presign、状态能力；
  - 写临时文件后改名，目录只留最终文件。

## 6. 本阶段未做

- 工作区业务仍直接使用 `fs`，没有改上传/下载/版本/回收站/OnlyOffice/插件包。
- 只有本地 provider；S3/MinIO 在 P3b。
- 本地 provider 不保存 contentType、自定义 metadata 或真实内容 checksum；`etag` 是 size+mtime。
- `list` 返回文件对象，不返回目录条目；P3c 需要目录视图时由工作区自己从 key 还原。
- 没有做符号链接链路的完整防逃逸（当前跳过 symlink 条目，词法路径已守）；对象存储迁移前需要再核对。
- 没有配额、容量池、孤儿对象对账；这些在 P3d。
- 没有启动真实服务做页面验收。
