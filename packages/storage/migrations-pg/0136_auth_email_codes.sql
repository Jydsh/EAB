-- Generated from packages/storage/migrations/0140_auth_email_codes.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 邮箱验证标记 + 邮件验证码表（绑定邮箱验证 / 忘记密码重置）。
-- 验证码只存哈希与盐，日志与回包都不出现明文验证码；同一 user_id + purpose 只保留最近一条有效码。
ALTER TABLE users ADD COLUMN email_verified_at BIGINT;

CREATE TABLE IF NOT EXISTS auth_email_codes (
  id           TEXT PRIMARY KEY,
  company_id   TEXT NOT NULL,
  user_id      TEXT NOT NULL REFERENCES users(id),
  email_norm   TEXT NOT NULL,
  purpose      TEXT NOT NULL,              -- verify_email | reset_password
  code_hash    TEXT NOT NULL,
  salt         TEXT NOT NULL,
  expires_at   BIGINT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  consumed_at  BIGINT,
  created_at   BIGINT NOT NULL,
  request_ip   TEXT,
  request_ua   TEXT
);

CREATE INDEX IF NOT EXISTS idx_auth_email_codes_user
  ON auth_email_codes (user_id, purpose, created_at DESC);
