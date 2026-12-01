-- 0116_desktop_release_page_access.sql
-- 桌面分发属于“功能管理”域。新增页面若只注册、不授予已有管理员，
-- 上线后会在导航里消失。这里把已具备技能管理可见权限的成员和角色回填为
-- “桌面分发”可见；平台管理员本身走全量页面，不受影响。

INSERT OR IGNORE INTO console_page_permissions
  (company_id, user_id, page, can_view, can_create, can_edit, can_delete, can_manage, updated_by, updated_at)
SELECT company_id,
       user_id,
       'desktopReleases',
       1,
       0,
       0,
       0,
       0,
       'migration-0116',
       CAST(strftime('%s', 'now') AS INTEGER) * 1000
  FROM console_page_permissions
 WHERE page = 'skills'
   AND can_view = 1;

INSERT OR IGNORE INTO console_role_page_permissions
  (company_id, role_id, page, can_view, can_create, can_edit, can_delete, can_manage, updated_by, updated_at)
SELECT company_id,
       role_id,
       'desktopReleases',
       1,
       0,
       0,
       0,
       0,
       'migration-0116',
       CAST(strftime('%s', 'now') AS INTEGER) * 1000
  FROM console_role_page_permissions
 WHERE page = 'skills'
   AND can_view = 1;
