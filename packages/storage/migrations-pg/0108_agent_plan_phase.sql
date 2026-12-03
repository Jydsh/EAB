-- Generated from packages/storage/migrations/0108_agent_plan_phase.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0108_agent_plan_phase.sql
-- 目的：让计划步骤能表达“需求 → 设计 → 开发 → 测试 → 验收”的阶段归属，
-- 前端据此画任务阶段轨道；空字符串表示该步骤不属于固定阶段，保留兼容。
ALTER TABLE agent_plan_steps ADD COLUMN phase TEXT NOT NULL DEFAULT '';
