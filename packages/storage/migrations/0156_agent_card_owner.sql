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

-- 重建表：去掉建表时的内联 UNIQUE，改按归属维度的表达式唯一索引。
CREATE TABLE agent_cards_v2 (
  id             TEXT PRIMARY KEY,
  company_id     TEXT NOT NULL,
  agent_key      TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('builtin', 'runtime', 'a2a')),
  name           TEXT NOT NULL,
  version        TEXT NOT NULL DEFAULT '1',
  description    TEXT NOT NULL DEFAULT '',
  skills_json    TEXT NOT NULL DEFAULT '[]',
  tools_json     TEXT NOT NULL DEFAULT '[]',
  limits_json    TEXT NOT NULL DEFAULT '{}',
  endpoint_json  TEXT NOT NULL DEFAULT '{}',
  health         TEXT NOT NULL DEFAULT 'healthy' CHECK (health IN ('healthy', 'degraded', 'offline', 'unknown')),
  enabled        INTEGER NOT NULL DEFAULT 1,
  owner_user_id  TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

INSERT INTO agent_cards_v2
  (id, company_id, agent_key, kind, name, version, description, skills_json,
   tools_json, limits_json, endpoint_json, health, enabled, owner_user_id, created_at, updated_at)
SELECT id, company_id, agent_key, kind, name, version, description, skills_json,
  tools_json, limits_json, endpoint_json, health, enabled, owner_user_id, created_at, updated_at
FROM agent_cards;

DROP TABLE agent_cards;
ALTER TABLE agent_cards_v2 RENAME TO agent_cards;

CREATE UNIQUE INDEX uq_agent_cards_owner
  ON agent_cards (company_id, COALESCE(owner_user_id, ''), agent_key);

CREATE INDEX IF NOT EXISTS idx_agent_cards_company
  ON agent_cards (company_id, enabled, updated_at DESC);
