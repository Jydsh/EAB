-- Manual PG override from packages/storage/migrations-pg-overrides/0036_model_roles_explicit.sql
-- Keep this file in sync with the SQLite migration; review before applying.

-- Manual PG override for 0036_model_roles_explicit.sql
-- SQLite json_group_array 改为 PG json_agg(... ORDER BY ...)::text。

UPDATE models
SET roles = (
  SELECT json_agg(code ORDER BY code)::text
  FROM roles
  WHERE roles.company_id = models.company_id
    AND roles.deleted_at IS NULL
)
WHERE models.deleted_at IS NULL
  AND (models.roles IS NULL OR models.roles = '' OR models.roles = '[]')
  AND EXISTS (
    SELECT 1
    FROM roles
    WHERE roles.company_id = models.company_id
      AND roles.deleted_at IS NULL
  );
