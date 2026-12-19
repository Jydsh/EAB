-- Generated from packages/storage/migrations/0153_connector_connections_failure_count.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0153_connector_connections_failure_count.sql
-- 目的：为个人 OAuth 连接记录补连续失败计数，支撑刷新长期失败的阈值判定与主动解绑。
--
-- 设计边界：
-- 1. failure_count 记录连续刷新失败次数；续期成功即清零，一旦成功重新从 0 累计；
-- 2. 达到连续失败上限后由刷新调度主动解绑（清令牌引用、置 revoked、记审计）；
-- 3. 兼容历史记录：新增列带默认值 0，旧记录不视为连续失败；
-- 4. 告警渠道、通知模板不在本批。
ALTER TABLE connector_connections ADD COLUMN failure_count BIGINT NOT NULL DEFAULT 0;
