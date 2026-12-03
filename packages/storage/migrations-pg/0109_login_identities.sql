-- Generated from packages/storage/migrations/0109_login_identities.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 用户自助绑定的登录账号：与组织同步的 email/mobile 分开，避免同步覆盖本人设置。
-- 身份证号只存 HMAC 摘要与后 4 位，不落明文；登录时按摘要匹配。
ALTER TABLE users ADD COLUMN login_phone TEXT;
ALTER TABLE users ADD COLUMN login_email TEXT;
ALTER TABLE users ADD COLUMN national_id_hash TEXT;
ALTER TABLE users ADD COLUMN national_id_last4 TEXT;
ALTER TABLE users ADD COLUMN login_contact_bound_at BIGINT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_login_phone
  ON users (company_id, login_phone)
  WHERE login_phone IS NOT NULL AND login_phone <> '';

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_login_email
  ON users (company_id, login_email)
  WHERE login_email IS NOT NULL AND login_email <> '';

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_national_id_hash
  ON users (company_id, national_id_hash)
  WHERE national_id_hash IS NOT NULL AND national_id_hash <> '';
