-- 0069_chat_memory_fts.sql — PostgreSQL manual override (recorded no-op).
--
-- SQLite FTS5 external-content table + 3 sync triggers are not portable and are
-- intentionally not migrated. PostgreSQL chat search uses pg_trgm + GIN on
-- eab_chat_messages, created and maintained by packages/server/src/backends/postgres-chat-fts.ts.
-- The migration stays as a recorded no-op so the PG version table remains linear.
SELECT 1;
