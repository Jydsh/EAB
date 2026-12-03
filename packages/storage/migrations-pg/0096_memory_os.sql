-- Manual PG override from packages/storage/migrations-pg-overrides/0096_memory_os.sql
-- Keep this file in sync with the SQLite migration; review before applying.

-- 0096_memory_os.sql（PostgreSQL 手工覆盖）
-- SQLite 的 embedding BLOB 改为 BYTEA；float32 字节串长度语义不变。

ALTER TABLE memories ADD COLUMN memory_type TEXT NOT NULL DEFAULT 'fact';
ALTER TABLE memories ADD COLUMN conflict_with TEXT;
ALTER TABLE memories ADD COLUMN embedding BYTEA;
ALTER TABLE memories ADD COLUMN embedding_model TEXT;
CREATE INDEX IF NOT EXISTS idx_memories_type ON memories (company_id, scope_type, scope_id, memory_type, deleted_at);
