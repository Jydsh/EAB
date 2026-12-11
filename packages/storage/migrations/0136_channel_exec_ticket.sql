-- 0136_channel_exec_ticket.sql
-- IM 渠道回合的短时执行票据：一个回合一张，5 分钟过期，回合结束即废。
-- 票据只说明「这一圈允许在这台电脑上跑」，不携带任何工具权限；
-- 真正的高后果动作仍要过确认门禁。

CREATE TABLE IF NOT EXISTS channel_exec_tickets (
  id            TEXT PRIMARY KEY,
  company_id    TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  device_id     TEXT NOT NULL,
  provider      TEXT NOT NULL,
  turn_id       TEXT NOT NULL,
  issued_at     INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  consumed_at   INTEGER,
  consumed_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_channel_exec_tickets_turn
  ON channel_exec_tickets (company_id, turn_id);
