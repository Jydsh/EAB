-- Manual PG override from packages/storage/migrations-pg-overrides/0116_desktop_release_page_access.sql
-- Keep this file in sync with the SQLite migration; review before applying.

-- 0116_desktop_release_page_access.sql（PostgreSQL 手工覆盖）
-- INSERT OR IGNORE 改为显式冲突目标；时间函数改为 PG 表达式。

INSERT INTO console_page_permissions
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
       (EXTRACT(EPOCH FROM now()) * 1000)::bigint
  FROM console_page_permissions
 WHERE page = 'skills'
   AND can_view = 1
ON CONFLICT (company_id, user_id, page) DO NOTHING;

INSERT INTO console_role_page_permissions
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
       (EXTRACT(EPOCH FROM now()) * 1000)::bigint
  FROM console_role_page_permissions
 WHERE page = 'skills'
   AND can_view = 1
ON CONFLICT (company_id, role_id, page) DO NOTHING;
