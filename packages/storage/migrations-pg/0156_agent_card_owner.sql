-- Generated from packages/storage/migrations/0156_agent_card_owner.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0156_agent_card_owner.sql
-- 目的：专家模板卡支持员工个人自助采用。owner_user_id 为 NULL 表示公司级（全员可见）；
--       非空表示该员工个人模板，仅本人目录与工具目录可见。
--
-- 设计边界：
-- 1. 公司级与个人级同名模板允许并存；唯一性按「公司 + 归属 + agent_key」去重；
-- 2. 个人模板只作用于本人，不进入公司目录，也不被其它员工复用；
-- 3. 历史行 owner_user_id 为 NULL，保持公司级语义不变；
-- 4. 内联 UNIQUE(company_id, agent_key) 放宽为表达式唯一索引，以容纳归属维度。
ALTER TABLE agent_cards ADD COLUMN owner_user_id TEXT;

ALTER TABLE agent_cards DROP CONSTRAINT agent_cards_company_id_agent_key_key;

CREATE UNIQUE INDEX uq_agent_cards_owner
  ON agent_cards (company_id, COALESCE(owner_user_id, ''), agent_key);

CREATE INDEX IF NOT EXISTS idx_agent_cards_company
  ON agent_cards (company_id, enabled, updated_at DESC);
