-- Manual PG override from packages/storage/migrations-pg-overrides/0022_company_sub_admin_role.sql
-- Keep this file in sync with the SQLite migration; review before applying.

-- Manual PG override for 0022_company_sub_admin_role.sql
-- SQLite strftime('%s','now') 改为 epoch 秒取整后乘 1000。
-- 第二条 INSERT OR IGNORE 改为 PG 的 ON CONFLICT DO NOTHING。

INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at)
SELECT
  'r_sub_' || c.id,
  c.id,
  'company_sub_admin',
  '企业级子管理员',
  'company',
  1,
  (floor(EXTRACT(EPOCH FROM now())) * 1000)::bigint
FROM companies c
WHERE c.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM roles r
     WHERE r.company_id = c.id
       AND r.code = 'company_sub_admin'
       AND r.deleted_at IS NULL
  );

INSERT INTO role_scopes (role_id, scope)
SELECT sub.id, ca_scope.scope
FROM roles sub
JOIN roles ca ON ca.company_id = sub.company_id AND ca.code = 'company_admin' AND ca.deleted_at IS NULL
JOIN role_scopes ca_scope ON ca_scope.role_id = ca.id
WHERE sub.code = 'company_sub_admin'
  AND sub.deleted_at IS NULL
  AND ca_scope.scope IN (
    'chat:use',
    'chat:history:read',
    'chat:history:delete',
    'workspace:read',
    'workspace:write',
    'workspace:share',
    'agent:tool:list',
    'agent:tool:invoke',
    'kb:read',
    'memory:read',
    'memory:write',
    'approval:read',
    'model:use',
    'model:read',
    'model:manage',
    'org:member:read',
    'org:dept:read',
    'plugin:list',
    'plugin:install',
    'plugin:uninstall',
    'plugin:configure',
    'channel:send'
  )
ON CONFLICT DO NOTHING;
