-- Generated from packages/storage/migrations/0113_runtime_cost.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- R3-1：成本账本与模型单价。
-- 口径：
-- 1. 单价统一存「微元 / 百万 token」，避免浮点误差；1 元 = 1,000,000 微元。
-- 2. usage_records 是一次回合的账本行，按 run / turn 可追溯到模型、会话和用户；
--    金额由调用方按真实 usage 累计后写入，不在数据库里猜价格。
-- 3. usage_daily 继续做月度/日度聚合的唯一来源，只增加 cost_micros。
-- 4. usage_quotas 增加月度成本与日成本上限；日成本只对 company scope 生效。
-- 5. agent_runs 增加 spent_cost_micros，回合结束与子任务成本回填同一口径。

ALTER TABLE models ADD COLUMN input_price_micros_per_million BIGINT NOT NULL DEFAULT 0;
ALTER TABLE models ADD COLUMN output_price_micros_per_million BIGINT NOT NULL DEFAULT 0;

ALTER TABLE usage_daily ADD COLUMN cost_micros BIGINT NOT NULL DEFAULT 0;
ALTER TABLE usage_quotas ADD COLUMN monthly_cost_micros BIGINT;
ALTER TABLE usage_quotas ADD COLUMN daily_cost_micros BIGINT;

ALTER TABLE agent_runs ADD COLUMN spent_cost_micros BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS usage_records (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL,
  user_id           TEXT,
  dept_id           TEXT,
  session_id        TEXT,
  turn_id           TEXT,
  run_id            TEXT,
  parent_run_id     TEXT,
  agent_id          TEXT,
  model_id          TEXT,
  model_name        TEXT,
  provider          TEXT,
  input_tokens      BIGINT NOT NULL DEFAULT 0,
  output_tokens     BIGINT NOT NULL DEFAULT 0,
  cached_tokens     BIGINT NOT NULL DEFAULT 0,
  cost_micros       BIGINT NOT NULL DEFAULT 0,
  price_version     TEXT,
  source            TEXT NOT NULL DEFAULT 'chat',
  created_at        BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_records_company_created
  ON usage_records (company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_records_run
  ON usage_records (run_id);
CREATE INDEX IF NOT EXISTS idx_usage_records_session
  ON usage_records (session_id, created_at);
