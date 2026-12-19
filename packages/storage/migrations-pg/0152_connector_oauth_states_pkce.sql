-- Generated from packages/storage/migrations/0152_connector_oauth_states_pkce.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0152_connector_oauth_states_pkce.sql
-- 目的：为个人 OAuth 授权码流程补 PKCE（RFC 7636 S256）。签发 state 时一并生成
--       code_verifier 与对应的 S256 code_challenge，verifier 短期随 state 落本表；
--       回调换令牌时取回 verifier 随 code 提交，授权页地址携带 code_challenge。
--
-- 设计边界：
-- 1. verifier 是一次性短期会话凭据，随 state 消费后即作废，不长期留存；
-- 2. 本表仍不存访问/刷新令牌，令牌仍落 connector_connections 的 secrets 引用；
-- 3. 兼容旧会话：新增列可空，历史 state 不含 verifier 时换码流程不带 code_verifier；
-- 4. 组织域投影、长期失败阈值不在本批。
ALTER TABLE connector_oauth_states ADD COLUMN code_verifier TEXT;
