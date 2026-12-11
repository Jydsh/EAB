-- 0134_channel_desktop_binding.sql
-- IM 渠道的桌面执行绑定：员工在某个渠道（钉钉/飞书/企微/QQ）下绑一台自己的桌面设备。
-- 这张表只负责「从哪台电脑跑」的查找依据；真正执行前仍要判设备在线，
-- 写/删类动作还要二次确认（见 P1-2 安全模型），绑定本身不等于授权。

CREATE TABLE IF NOT EXISTS channel_desktop_bindings (
  company_id TEXT NOT NULL,
  provider   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (company_id, provider, user_id)
);

CREATE INDEX IF NOT EXISTS idx_channel_desktop_bindings_device
  ON channel_desktop_bindings (company_id, device_id);
