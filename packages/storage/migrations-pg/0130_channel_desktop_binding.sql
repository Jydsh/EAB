-- 0130_channel_desktop_binding.sql
-- 与 SQLite 0134 对齐：IM 渠道的桌面执行绑定（员工 + 渠道 → 自己的桌面设备）。

CREATE TABLE IF NOT EXISTS channel_desktop_bindings (
  company_id TEXT NOT NULL,
  provider   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (company_id, provider, user_id)
);

CREATE INDEX IF NOT EXISTS idx_channel_desktop_bindings_device
  ON channel_desktop_bindings (company_id, device_id);
