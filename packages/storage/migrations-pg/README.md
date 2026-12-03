# PostgreSQL 迁移目录

这里是 **PG 方言迁移** 的落点，不能直接放 `packages/storage/migrations` 的 SQLite 文件。

P4d 已完成迁移方言审计（`pg-migration-audit`）、种子语句改写（`pg-seed-compat`）、自增主键改写（`pg-primary-key-compat`）、触发器处置、FTS5 替代与 PG 迁移执行器。当前已生成并回放 `0001_init.sql`–`0124_reconcile_project_task_sessions.sql`，共 124 个文件、125 张表。

生成方式：

```powershell
pnpm db:pg-batch -- --from 0041 --to 0050
pnpm db:pg-batch -- --from 0041 --to 0050 --write
```

默认只预览；有 blocking 项整批拒写，有 review 项需人工确认后加 `--allow-review`。复杂 SQL（如 0020 的 `randomblob/hex` 与 `strftime`、0022 的 `strftime`、0030 的 `BLOB→BYTEA`、0036 的 `json_group_array→json_agg`、0046 的 SQLite outbox/触发器、0061 的随机策略 ID 与时间函数、0068 的 `BLOB→BYTEA`、0069 的 SQLite FTS5 虚表/同步触发器、0078/0079 的 `INSERT OR IGNORE` 显式冲突目标、0089 的 `randomblob/hex` 旧描述迁移、0096 的 `embedding BLOB→BYTEA`、0116 的 `INSERT OR IGNORE` 页面权限回填、0122 的 outbox/消息同步触发器）放到 `packages/storage/migrations-pg-overrides/` 同名文件，CLI 会优先使用并校验；目录内文件由脚本生成，不要手改。

执行器：

```powershell
pnpm db:pg-migrate -- --pg postgres://... --schema eab_p4d_verify --dry-run
pnpm db:pg-migrate -- --pg postgres://... --schema eab_p4d_verify --limit 5
pnpm db:pg-migrate -- --pg postgres://... --schema eab_p4d_verify
```

执行器约定：

- 每个 `.sql` 文件一个事务，失败回滚；
- `_migrations` 记录 `name / checksum / applied_at / duration_ms`；
- 已执行文件内容变更会因 checksum 不一致被拒绝；
- 同一 schema 用 PostgreSQL advisory lock 防止并发执行；
- `--schema` 会在独立 schema 中回放，并在连接归还池前重置 `search_path`；
- 文件内不要自带 `BEGIN / COMMIT`，也不要用 `CREATE INDEX CONCURRENTLY` 等不能进事务的语句。

后续批量生成时按批次放入本目录，文件名保持 `NNNN_*.sql` 排序。
