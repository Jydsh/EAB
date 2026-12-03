-- Manual PG override from packages/storage/migrations-pg-overrides/0122_chat_message_mirror.sql
-- Keep this file in sync with the SQLite migration; review before applying.

-- 0122_chat_message_mirror.sql — PostgreSQL manual override (recorded no-op).
--
-- SQLite eab_pg_outbox 与 3 个 chat_messages 同步触发器不迁 PG。
-- 消息镜像由应用层 DualChatStore / ChatTxOutbox 负责，PG 侧不需要反向队列表。
-- 这里保留为记录型 no-op，使 PG 版本表与 SQLite 迁移序列保持一致。
SELECT 1;
