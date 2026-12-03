-- Manual PG override from packages/storage/migrations-pg-overrides/0061_permission_approvals.sql
-- Keep this file in sync with the SQLite migration; review before applying.

-- 0061_permission_approvals.sql — PostgreSQL manual override.
-- Dialect changes:
--   INTEGER -> BIGINT
--   randomblob/hex -> md5(random + clock_timestamp)
--   strftime('%s','now') -> EXTRACT(EPOCH FROM now())
--   INSERT OR IGNORE -> ON CONFLICT (company_id, target_type, target_key) DO NOTHING

ALTER TABLE roles ADD COLUMN requestable BIGINT NOT NULL DEFAULT 0;

UPDATE roles SET requestable = 1 WHERE code IN ('kb_admin', 'auditor');

CREATE TABLE IF NOT EXISTS permission_approval_policies (
  id                       TEXT PRIMARY KEY,
  company_id               TEXT NOT NULL REFERENCES companies(id),
  target_type              TEXT NOT NULL DEFAULT 'scope',
  target_key               TEXT NOT NULL,
  max_levels               BIGINT NOT NULL DEFAULT 3,
  include_company_admin    BIGINT NOT NULL DEFAULT 1,
  timeout_hours            BIGINT NOT NULL DEFAULT 72,
  approver_strategy        TEXT NOT NULL DEFAULT 'dept_chain',
  fixed_approvers_json     TEXT,
  created_by               TEXT,
  created_at               BIGINT NOT NULL,
  updated_at               BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_permission_policy_target
  ON permission_approval_policies (company_id, target_type, target_key);
CREATE INDEX IF NOT EXISTS idx_permission_policy_company
  ON permission_approval_policies (company_id, target_type);

CREATE TABLE IF NOT EXISTS permission_requests (
  id                     TEXT PRIMARY KEY,
  company_id             TEXT NOT NULL REFERENCES companies(id),
  requester_user_id      TEXT NOT NULL REFERENCES users(id),
  role_id                TEXT NOT NULL REFERENCES roles(id),
  role_code              TEXT NOT NULL,
  role_name              TEXT NOT NULL,
  scopes_json            TEXT NOT NULL DEFAULT '[]',
  reason                 TEXT NOT NULL DEFAULT '',
  status                 TEXT NOT NULL DEFAULT 'pending',
  current_step           BIGINT NOT NULL DEFAULT 1,
  total_steps            BIGINT NOT NULL DEFAULT 0,
  policy_id              TEXT REFERENCES permission_approval_policies(id),
  duration_hours         BIGINT NOT NULL DEFAULT 168,
  requested_expires_at   BIGINT NOT NULL,
  request_deadline       BIGINT NOT NULL,
  decided_at             BIGINT,
  granted_role_grant_id  TEXT,
  created_at             BIGINT NOT NULL,
  updated_at             BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_permission_requests_requester
  ON permission_requests (company_id, requester_user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_permission_requests_status
  ON permission_requests (company_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS permission_approval_steps (
  id                    TEXT PRIMARY KEY,
  request_id            TEXT NOT NULL REFERENCES permission_requests(id),
  company_id            TEXT NOT NULL REFERENCES companies(id),
  step_no               BIGINT NOT NULL,
  approver_user_id      TEXT NOT NULL REFERENCES users(id),
  approver_name         TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL DEFAULT 'pending',
  card_out_track_id     TEXT,
  card_status           TEXT NOT NULL DEFAULT 'none',
  card_error            TEXT NOT NULL DEFAULT '',
  decided_at            BIGINT,
  decided_by            TEXT,
  comment               TEXT NOT NULL DEFAULT '',
  created_at            BIGINT NOT NULL,
  updated_at            BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_permission_step_request_no
  ON permission_approval_steps (request_id, step_no);
CREATE INDEX IF NOT EXISTS idx_permission_steps_todo
  ON permission_approval_steps (company_id, approver_user_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_permission_steps_card
  ON permission_approval_steps (card_out_track_id);

CREATE TABLE IF NOT EXISTS permission_request_decisions (
  id                 TEXT PRIMARY KEY,
  request_id         TEXT NOT NULL REFERENCES permission_requests(id),
  step_id            TEXT REFERENCES permission_approval_steps(id),
  step_no            BIGINT NOT NULL DEFAULT 0,
  company_id         TEXT NOT NULL REFERENCES companies(id),
  approver_user_id   TEXT NOT NULL REFERENCES users(id),
  decision           TEXT NOT NULL,
  comment            TEXT NOT NULL DEFAULT '',
  event_key          TEXT NOT NULL,
  created_at         BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_permission_decision_event
  ON permission_request_decisions (event_key);
CREATE INDEX IF NOT EXISTS idx_permission_decisions_request
  ON permission_request_decisions (request_id, created_at);

CREATE TABLE IF NOT EXISTS permission_role_grants (
  id             TEXT PRIMARY KEY,
  request_id     TEXT NOT NULL REFERENCES permission_requests(id),
  company_id     TEXT NOT NULL REFERENCES companies(id),
  user_id        TEXT NOT NULL REFERENCES users(id),
  role_id        TEXT NOT NULL REFERENCES roles(id),
  role_code      TEXT NOT NULL,
  granted_by     TEXT,
  granted_at     BIGINT NOT NULL,
  expires_at     BIGINT,
  revoked_at     BIGINT,
  created_at     BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_permission_grant_request
  ON permission_role_grants (request_id);

INSERT INTO permission_approval_policies (
  id, company_id, target_type, target_key, max_levels, include_company_admin,
  timeout_hours, approver_strategy, fixed_approvers_json, created_by, created_at, updated_at
)
SELECT
  'pap_' || substr(md5(random()::text || clock_timestamp()::text || r.id), 1, 16),
  r.company_id,
  'scope',
  rs.scope,
  3,
  1,
  72,
  'dept_chain',
  NULL,
  'system-seed',
  (EXTRACT(EPOCH FROM now()) * 1000)::bigint,
  (EXTRACT(EPOCH FROM now()) * 1000)::bigint
FROM roles r
JOIN role_scopes rs ON rs.role_id = r.id
WHERE r.code IN ('kb_admin', 'auditor')
  AND r.deleted_at IS NULL
ON CONFLICT (company_id, target_type, target_key) DO NOTHING;
