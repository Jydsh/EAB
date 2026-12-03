-- Generated from packages/storage/migrations/0114_runtime_trace.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- R3-2：运行时 Trace 与 span 树。
-- 口径：
-- 1. 一个根回合对应一条 runtime_traces；trace_id 默认等于根 run_id，子 Agent 继承同一个 trace_id。
-- 2. runtime_spans 只存结构、耗时、状态和错误分类，不复制正文/参数/结果；明细仍指向 agent_steps / tool_operations。
-- 3. parent_span_id 组成树：turn -> model / tool / plugin / agent -> 更深层模型或工具。
-- 4. status 取值 running / ok / error / cancelled；error_class 沿用 R1 错误分类。

CREATE TABLE IF NOT EXISTS runtime_traces (
  id              TEXT PRIMARY KEY,
  company_id      TEXT NOT NULL,
  root_run_id     TEXT NOT NULL,
  session_id      TEXT,
  user_id         TEXT,
  source          TEXT NOT NULL DEFAULT 'chat',
  status          TEXT NOT NULL DEFAULT 'running',
  started_at      BIGINT NOT NULL,
  ended_at        BIGINT,
  duration_ms     BIGINT,
  model_calls     BIGINT NOT NULL DEFAULT 0,
  tool_calls      BIGINT NOT NULL DEFAULT 0,
  plugin_calls    BIGINT NOT NULL DEFAULT 0,
  subagents       BIGINT NOT NULL DEFAULT 0,
  input_tokens    BIGINT NOT NULL DEFAULT 0,
  output_tokens   BIGINT NOT NULL DEFAULT 0,
  cost_micros     BIGINT NOT NULL DEFAULT 0,
  error_class     TEXT,
  attrs_json      TEXT
);

CREATE TABLE IF NOT EXISTS runtime_spans (
  id              TEXT PRIMARY KEY,
  trace_id        TEXT NOT NULL,
  parent_span_id  TEXT,
  run_id          TEXT,
  kind            TEXT NOT NULL,
  name            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'running',
  started_at      BIGINT NOT NULL,
  ended_at        BIGINT,
  duration_ms     BIGINT,
  ttft_ms         BIGINT,
  error_class     TEXT,
  model_id        TEXT,
  tool_id         TEXT,
  effect_scope    TEXT,
  attrs_json      TEXT
);

CREATE INDEX IF NOT EXISTS idx_runtime_traces_company_started
  ON runtime_traces (company_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runtime_spans_trace_started
  ON runtime_spans (trace_id, started_at);
CREATE INDEX IF NOT EXISTS idx_runtime_spans_run
  ON runtime_spans (run_id);
CREATE INDEX IF NOT EXISTS idx_runtime_spans_kind_started
  ON runtime_spans (kind, started_at DESC);
