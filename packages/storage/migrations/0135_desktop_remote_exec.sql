-- 0135_desktop_remote_exec.sql
-- 桌面端的「允许远程执行」总开关：按设备、按员工记录，由桌面客户端自己打开。
-- 只有这张表里 enabled = 1 的设备，才允许 IM 渠道把回合放到它上面执行；
-- 绑定关系（channel_desktop_bindings）本身不构成授权。

CREATE TABLE IF NOT EXISTS desktop_remote_exec (
  company_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (company_id, user_id, device_id)
);
