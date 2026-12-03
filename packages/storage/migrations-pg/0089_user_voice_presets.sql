-- Manual PG override from packages/storage/migrations-pg-overrides/0089_user_voice_presets.sql
-- Keep this file in sync with the SQLite migration; review before applying.

-- 0089_user_voice_presets.sql（PostgreSQL 手工覆盖）
-- SQLite 的 randomblob(12) + hex 改为 md5(random + clock_timestamp) 的 24 位十六进制，
-- 保持 vp_ + 24 位十六进制 ID 的格式，不引入 pgcrypto 依赖。

ALTER TABLE user_voice_profiles
  ADD COLUMN active_voice_id TEXT NOT NULL DEFAULT 'default';

CREATE TABLE IF NOT EXISTS user_voice_presets (
  id           TEXT PRIMARY KEY,
  company_id   TEXT NOT NULL REFERENCES companies(id),
  user_id      TEXT NOT NULL REFERENCES users(id),
  name         TEXT NOT NULL,
  instructions TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_user_voice_presets_owner
  ON user_voice_presets (company_id, user_id, updated_at DESC);

INSERT INTO user_voice_presets (id, company_id, user_id, name, instructions, created_at, updated_at)
SELECT 'vp_' || substr(md5(random()::text || clock_timestamp()::text), 1, 24),
       company_id,
       user_id,
       '我的声音',
       trim(instructions),
       updated_at,
       updated_at
  FROM user_voice_profiles
 WHERE trim(instructions) <> ''
   AND active_voice_id = 'default';

UPDATE user_voice_profiles
   SET active_voice_id = (
         SELECT p.id
           FROM user_voice_presets p
          WHERE p.company_id = user_voice_profiles.company_id
            AND p.user_id = user_voice_profiles.user_id
          LIMIT 1
       ),
       instructions = ''
 WHERE active_voice_id = 'default'
   AND trim(instructions) <> '';
