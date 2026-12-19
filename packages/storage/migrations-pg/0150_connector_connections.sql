-- Generated from packages/storage/migrations/0150_connector_connections.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0150_connector_connections.sql
-- 目的：个人级连接器连接记录。员工在前端自助授权绑定外部账号（oauth 类型），
--       一条记录表示某公司内某员工绑定了某提供方的一个外部账号。
--
-- 设计边界：
-- 1. 公司级 + 员工个人隔离；同一员工在同一提供方下绑定同一远端账号只允许一条；
-- 2. access_token / refresh_token 只存引用（secret_ref / refresh_ref），明文保存在
--    secrets.json，不落这张表；数据库与接口不回显明文；
-- 3. config 不进本批：作用域数组存 scopes_json；过期时间 expires_at 为毫秒时间戳；
-- 4. status：active 已连接 / expired 授权过期 / revoked 已解绑；
-- 5. 本批只建表与仓储读取写入；OAuth 授权码跳转、回调换 token、自动刷新调度后续批次落地。
CREATE TABLE IF NOT EXISTS connector_connections (
  id                    TEXT PRIMARY KEY,
  company_id            TEXT NOT NULL,
  user_id               TEXT NOT NULL,
  provider              TEXT NOT NULL,
  connector_id          TEXT NOT NULL DEFAULT '',
  external_account_id   TEXT NOT NULL,
  external_account_name TEXT NOT NULL DEFAULT '',
  secret_ref            TEXT NOT NULL DEFAULT '',
  refresh_ref           TEXT NOT NULL DEFAULT '',
  scopes_json           TEXT NOT NULL DEFAULT '[]',
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','revoked')),
  expires_at            BIGINT,
  connected_at          BIGINT NOT NULL,
  refreshed_at          BIGINT NOT NULL,
  updated_at            BIGINT NOT NULL,
  last_error            TEXT NOT NULL DEFAULT ''
);

-- 同一员工在同一提供方下，同一远端账号唯一。
CREATE UNIQUE INDEX IF NOT EXISTS uq_connector_connection_account
  ON connector_connections (company_id, user_id, provider, external_account_id);

-- 按员工列出连接记录（目录聚合与员工自助页都按此读取）。
CREATE INDEX IF NOT EXISTS idx_connector_connection_user
  ON connector_connections (company_id, user_id, status);
