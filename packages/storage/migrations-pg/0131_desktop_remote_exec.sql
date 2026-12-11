-- 0135_desktop_remote_exec.sql (PG)
-- 与 SQLite 0135 对齐：桌面端「允许远程执行」按设备开关。

CREATE TABLE IF NOT EXISTS desktop_remote_exec (
  company_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  enabled    SMALLINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (company_id, user_id, device_id)
);
