-- Generated from packages/storage/migrations/0015_permission_overrides.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0015_permission_overrides.sql
-- 目的：PERM-05 显式 allow / deny 覆盖（临时授权 / 例外），带过期时间
CREATE TABLE IF NOT EXISTS permission_overrides (
  id           TEXT PRIMARY KEY,
  company_id   TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  scope        TEXT NOT NULL,
  effect       TEXT NOT NULL CHECK (effect IN ('allow', 'deny')),
  reason       TEXT,
  expires_at   BIGINT,
  created_by   TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  revoked_at   BIGINT
);
CREATE INDEX IF NOT EXISTS idx_permission_overrides_user
  ON permission_overrides (company_id, user_id, scope);
