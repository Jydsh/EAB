# EAB P3b：S3/MinIO StoragePool（2026-12-02）

## 1. 本阶段目标

在 P3a 的 `StoragePool` 上补 S3/MinIO provider，让同一份对象键可以在本地盘和对象存储之间切换；默认 `local` 行为不变。

本阶段交付：

- `S3StoragePool`：SigV4、Path-Style、Range、流式读取、list、copy、presign、multipart；
- 运行时按 `EAB_S3_*` 旧配置自动选择 S3 provider；
- S3 契约测试；
- 能力矩阵与后端状态同步更新。

工作区业务真正切到 `StoragePool` 仍在 P3c。

## 2. 实现位置

新增 `packages/server/src/backends/s3-storage-pool.ts`。

主要行为：

- 真实对象键为 `<prefix>/<相对 key>`；相对 key 继续走 `normalizeRelativePath`。
- SigV4 与现有对话附件适配器同一套凭据；新增可选 `EAB_S3_PUBLIC_ENDPOINT`，只给 presign 生成外部地址，服务端请求仍走 `EAB_S3_ENDPOINT`。
- Path-Style 与虚拟主机都支持；`x-amz-copy-source` 按 S3 规范使用 `/bucket/key`。
- 小于 8MB 一次 `PUT`；大于等于 8MB 走 `CreateMultipartUpload`、`UploadPart`、`CompleteMultipartUpload`，失败时 `AbortMultipartUpload`。
- `get` 支持 Range；`getStream` 把 fetch body 转成 Node `Readable`，不先整包进内存。
- `list` 用 ListObjectsV2：递归列全部对象；非递归带 `delimiter=/`，只返回当前层文件，并补一次 HEAD 兼容“前缀正好是文件”的情况。
- `presign` 生成带 `X-Amz-*` 查询参数的临时 URL；PUT 可以回传 `content-type` 头，方便 OnlyOffice 保存回调。
- `stat` 用 HEAD，返回 size、Last-Modified、ETag、Content-Type；没有内容级 SHA-256 字段。

## 3. 运行时装配

`initBackends()`：

```ts
storagePool:
  createS3StoragePool(config.objectStorage) ??
  new LocalStoragePool({ root: () => workspaceRootFor(...) })
```

- 没有 `EAB_S3_*` 时仍是 `LocalStoragePool`，行为和 P3a 完全一致。
- 有对象存储配置时，`storage-pool` 状态显示 `S3/MinIO`，`id` 仍为 `storage-pool`，能力矩阵 provider 为 `s3`。
- 热重载复用当前 `storagePool`，不因 Redis/PG 切换重建 S3 客户端。
- 工作区业务仍直连 `fs`，P3c 再逐条切到 provider。

## 4. 验证

- `pnpm typecheck`：通过。
- `pnpm exec vitest run packages/server/test/s3-storage-pool.test.ts --minWorkers=1 --maxWorkers=1`：6 条契约用例通过（新增 `EAB_S3_PUBLIC_ENDPOINT` 签名地址）。
- 定向回归：
  `pnpm exec vitest run packages/server/test/s3-storage-pool.test.ts packages/server/test/storage-pool.test.ts packages/server/test/system-capabilities-route.test.ts packages/server/test/backends.test.ts packages/server/test/capabilities.test.ts packages/server/test/object-storage.test.ts --minWorkers=1 --maxWorkers=1`
  6 个文件、38 条用例通过。
- 契约覆盖：
  - Path-Style PUT/GET/HEAD/Range/Stream/Copy/Delete；
  - `x-amz-copy-source` 复制与缺失源；
  - 递归/非递归 list、前缀过滤、游标分页、前缀正好是文件；
  - presign 生成签名 URL 并由 mock S3 实际读取；
  - 9MB 对象 multipart 上传与回读；
  - 路径穿越、覆盖冲突、缺失对象；
  - SigV4 授权头。
- 全量 `pnpm test`：295 个测试文件、1840 条用例通过，耗时 611 秒。

## 5. 本阶段未做

- 没有本地 NVMe 读缓存；跨节点写入后的缓存失效需要版本或 ETag sidecar，留到 P3c/P3d，避免先引入脏读。
- 没有内容级 SHA-256 对账；对象信息只回 ETag。迁移对账继续用 P3a 的 `checksumOf` 或后续 sidecar。
- 没有 `/readyz` 桶可读写探针和容量查询；当前 `status()` 只表示 provider 已装配，不代表 bucket 可达。
- 没有断点续传、分片并发、失败重试和带宽限速；multipart 是串行分片。
- `Readable` 上传会先聚合成 `Buffer` 再分片；P3c 如果有大流式上传，需要改成直接分片。
- 工作区、版本、回收站、插件包、OnlyOffice 仍直连 `fs`；P3c 才切。
- 没有启动真实 MinIO 做跨机器验收；当前用同进程 mock S3 验证协议行为。
