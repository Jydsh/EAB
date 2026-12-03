-- Manual PG override from packages/storage/migrations-pg-overrides/0020_bridge_dingtalk_channel_identities.sql
-- Keep this file in sync with the SQLite migration; review before applying.

-- Manual PG override for 0020_bridge_dingtalk_channel_identities.sql
-- SQLite 的 lower(hex(randomblob(8))) 生成 16 位十六进制 ID；
-- PG 没有 randomblob/hex，这里用 md5(random + clock + user id) 取前 16 位。
-- SQLite 的 CAST(strftime('%s','now') AS INTEGER) * 1000 改为 epoch 秒取整后乘 1000。

INSERT INTO channel_identities (id, company_id, provider, external_id, user_id, created_at)
SELECT
  'ci_dt_' || substr(md5(random()::text || clock_timestamp()::text || u.id), 1, 16),
  u.company_id,
  ui.provider,
  ui.external_user_id,
  ui.user_id,
  (floor(EXTRACT(EPOCH FROM now())) * 1000)::bigint
FROM user_identities ui
JOIN users u ON u.id = ui.user_id
WHERE ui.provider = 'dingtalk'
  AND ui.external_user_id IS NOT NULL
  AND ui.external_user_id <> ''
  AND u.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1
      FROM channel_identities ci
     WHERE ci.provider = ui.provider
       AND ci.external_id = ui.external_user_id
       AND ci.revoked_at IS NULL
  );
