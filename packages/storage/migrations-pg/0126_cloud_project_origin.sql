-- 0126_cloud_project_origin.sql
-- 目的：项目自带“文件放在哪”，不再默认都在某台电脑上。
--   origin='local'：项目根是某台桌面电脑上的真实目录，device_id 必有值。
--   origin='cloud'：项目根是这名员工的个人云空间里的 projects/<slug>/，device_id 为空。
-- 边界：历史行一律视为 local，行为不变。

ALTER TABLE user_local_spaces ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'local';

UPDATE user_local_spaces SET origin = 'local' WHERE origin IS NULL OR origin = '';

CREATE INDEX IF NOT EXISTS idx_user_local_spaces_origin
  ON user_local_spaces (company_id, user_id, origin, deleted_at);
