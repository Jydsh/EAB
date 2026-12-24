-- Generated from packages/storage/migrations/0155_mcp_owner.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0155_mcp_owner.sql
-- 目的：MCP Server 支持员工个人自助接入。owner_user_id 为 NULL 表示公司级登记（全员可见）；
--       非空表示该员工个人接入，仅本人目录与工具目录可见。
--
-- 设计边界：
-- 1. 个人 MCP 的凭证仍走既有 secret_ref 托管，本表不落明文；
-- 2. 公司级与个人级同名允许并存；唯一性按「公司 + 归属 + 名称」去重；
-- 3. 个人接入只作用于本人，不进入公司目录，也不被其它员工复用；
-- 4. 历史行 owner_user_id 为 NULL，保持公司级语义不变。
ALTER TABLE mcp_servers ADD COLUMN owner_user_id TEXT;

DROP INDEX IF EXISTS uq_mcp_servers_name;
CREATE UNIQUE INDEX uq_mcp_servers_name
  ON mcp_servers (company_id, COALESCE(owner_user_id, ''), name);
