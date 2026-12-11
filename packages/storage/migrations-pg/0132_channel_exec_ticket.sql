-- 0136_channel_exec_ticket.sql (PG)
-- 与 SQLite 0136 对齐：IM 渠道回合短时执行票据。

CREATE TABLE IF NOT EXISTS channel_exec_tickets (
  id              TEXT PRIMARY KEY,
  company_id      TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  provider        TEXT NOT NULL,
  turn_id         TEXT NOT NULL,
  issued_at       BIGINT NOT NULL,
  expires_at      BIGINT NOT NULL,
  consumed_at     BIGINT,
  consumed_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_channel_exec_tickets_turn
  ON channel_exec_tickets (company_id, turn_id);
