-- Generated from packages/storage/migrations/0154_connector_oauth_states_return_to.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0154_connector_oauth_states_return_to.sql
-- 目的：个人 OAuth 授权 state 记录发起端希望回调后回到的站内路径，支撑授权完成后
--       302 回跳各自前端页面并刷新连接器目录。
--
-- 设计边界：
-- 1. return_to 只存站内相对路径（如 /chat、/app.html），拒绝外链、协议相对路径与反斜杠；
-- 2. 仍随 state 一次性短期留存，消费后不再用于回跳；
-- 3. 兼容历史会话：新增列可空，旧 state 无 return_to 时回跳缺省 /chat；
-- 4. 本表仍不存访问/刷新令牌。
ALTER TABLE connector_oauth_states ADD COLUMN return_to TEXT;
