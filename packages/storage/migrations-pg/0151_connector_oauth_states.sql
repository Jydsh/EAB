-- Generated from packages/storage/migrations/0151_connector_oauth_states.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0151_connector_oauth_states.sql
-- 目的：个人 OAuth 授权码流程的短期 state 会话。员工在前端点「授权」后，服务端签发
--       一条短期 state，回调时凭 state 还原公司、员工、提供方与申请作用域，校验通过后
--       再用 code 换令牌并落个人连接记录。
--
-- 设计边界：
-- 1. state 是一次性会话：消费后写 consumed_at，重复回调不得再用；过期即作废；
-- 2. 公司 + 员工隔离：consumeState 必须同时匹配 company_id 与 user_id，跨员工不可用；
-- 3. 本表不存令牌：access/refresh token 仍落 connector_connections 的 secrets 引用；
-- 4. state 随机生成（不可预测），不携带可解码的身份信息；
-- 5. 自动刷新调度、授权续期不在本批。
CREATE TABLE IF NOT EXISTS connector_oauth_states (
  id            TEXT PRIMARY KEY,
  state         TEXT NOT NULL UNIQUE,
  company_id    TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  provider      TEXT NOT NULL,
  connector_id  TEXT NOT NULL DEFAULT '',
  scopes_json   TEXT NOT NULL DEFAULT '[]',
  expires_at    BIGINT NOT NULL,
  consumed_at   BIGINT,
  created_at    BIGINT NOT NULL
);

-- 按公司 + 员工 + 提供方回收/查询未消费会话。
CREATE INDEX IF NOT EXISTS idx_connector_oauth_state_owner
  ON connector_oauth_states (company_id, user_id, provider);
