# EAB P4f-2 生产库迁移到独立 schema（2026-12-03）

## 目标

把当前 `public` 里的聊天、消息、审计主表迁到独立 schema `eab`，同时把 121 张业务表一次性建齐；`public` 保留作回滚，不删表。

## 迁移前状态

- `public` 只有 7 张运行时表：`eab_chat_sessions`、`eab_chat_messages`、`eab_audit_primary`、`eab_audit_chain_head`、`eab_audit_mirror`、`eab_chat_sessions_mirror`、`eab_chat_messages_mirror`。
- `public` 没有 `_migrations`，不能直接回放 124 个迁移：迁移里的 `ALTER TABLE ADD COLUMN` 不幂等。
- 数据：会话 356、消息 195、审计主表 c1 4599（总计 4634，含测试公司）、审计链头 22。
- `eab_pg_outbox=0`、`chat_write_intents=0`。

## 方案

1. 冻结写入：停止 8787/8788 服务，确认 outbox 为 0。
2. 目标 schema `eab` 为空：由 `bootstrapPgSchema` 自动回放 124 个迁移。
3. 运行时表名归一化：
   - `chat_sessions → eab_chat_sessions`
   - `chat_messages → eab_chat_messages`
   - `audit_logs → eab_audit_primary`
   - `audit_logs.detail_json` 从 `text` 转 `jsonb`
4. 约束归一化：
   - 删除聊天表的 `company_id`、`user_id` 外键，只保留 `session_id` 外键；与运行时 `eab_chat_sessions`/`eab_chat_messages` 语义一致，避免组织表为空时不能写会话。
   - 删除迁移自带的 `audit_logs_seq_key`（seq 全局唯一），保留运行时 `(company_id, seq)` 唯一。
5. 创建审计链头 `eab_audit_chain_head`，从 `public` 复制四张表：
   - `eab_chat_sessions`
   - `eab_chat_messages`
   - `eab_audit_primary`
   - `eab_audit_chain_head`
6. 切换运行时：`EAB_PG_SCHEMA=eab`，重启服务为 `shadow` 模式。
7. 校验：`db:pg-reconcile --schema eab --table chat_sessions,chat_messages,audit_logs`。

## 工具

新增 `scripts/db-pg-promote.ts` 与 `pnpm db:pg-promote`：

```powershell
# 预演，只读源库
pnpm db:pg-promote -- --from public --to eab --dry-run

# 执行
pnpm db:pg-promote -- --from public --to eab --execute
```

脚本只读 `public`，目标 schema 失败整体回滚，不删除源表；复制使用 `ON CONFLICT DO NOTHING`，可重复执行。

## 实际结果

- `eab` schema：124 个迁移 `skipped` 回放，129 张 base table（125 业务表 + 4 运行时表）。
- 复制：会话 356、消息 195、审计主表 4634、审计链头 22，`inserted=5207`。
- 审计链头 c1：`seq=4599`、`last_hash=54543b...e124c1`，与源一致。
- 对账：`ok=true`、`drifted=0`、`notMigrated=0`；会话与消息 checksum 两侧一致，审计为 `pg-superset`（PG 多 2 条 append-only 记录）。
- 迁移与复制完成后，本机开发服务已切回 SQLite 读写（PID `25204`），`eab` schema 保留作发布前验证数据，不作为本机开发主库。
- `public` 仍保留 7 张表，未改动，可回滚。

## 环境定位

- 本机开发：`EAB_CHAT_WRITE=sqlite`、`EAB_CHAT_READ=sqlite`、`EAB_AUDIT_WRITE=sqlite`、`EAB_AUDIT_READ=sqlite`，SQLite 是权威库；PG 仅保留镜像/正式表验证。
- 正式发布：在服务器环境设置 `EAB_PG_SCHEMA=eab`、`EAB_CHAT_WRITE=shadow` 或 `postgres`，再按表切换读写。
- `eab` schema 不删除；如果确认不再需要，可单独 `DROP SCHEMA eab CASCADE`，不影响 `public`。

## 后续

- 本机开发不切业务表读写，继续 SQLite；`eab` 中的 121 张业务表只作发布前验证。
- 正式发布时再按表逐批切换读写，每批都用 `db:pg-reconcile --schema eab` 对账。
- 多台 EAB 连同一个 `eab` schema 可共享三表；业务表多节点协调仍属 P5/P6。
