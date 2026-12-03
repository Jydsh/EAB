import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { migratePostgres } from '../src/pg-migrate.js'

const url = process.env.EAB_TEST_POSTGRES_URL
const maybe = url ? describe : describe.skip

interface Client {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>
  release(): void
}

interface Pool {
  connect(): Promise<Client>
  end(): Promise<void>
}

const dir = fileURLToPath(new URL('../migrations-pg', import.meta.url))
const overrideDir = fileURLToPath(new URL('../migrations-pg-overrides', import.meta.url))

maybe('P4d-3 全量核心迁移（真实 PG）', () => {
  let pool: Pool
  let client: Client
  const schema = `eab_p4d3_${randomUUID().replace(/-/g, '').slice(0, 12)}`

  beforeAll(async () => {
    const moduleName = 'pg'
    const pg = (await import(/* @vite-ignore */ moduleName)) as {
      Pool: new (options: Record<string, unknown>) => Pool
    }
    pool = new pg.Pool({ connectionString: url, max: 3 })
    client = await pool.connect()
    await client.query(`CREATE SCHEMA "${schema}"`)
  })

  afterAll(async () => {
    try {
      await client?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    } finally {
      client?.release()
      await pool?.end()
    }
  })

  it('独立 schema 回放 0001-0125，新表、BIGINT、种子与手工改写生效', async () => {
    const files = [
      '0001_init.sql',
      '0002_kb.sql',
      '0003_org_sync.sql',
      '0004_channel_bind.sql',
      '0005_plugin.sql',
      '0006_models.sql',
      '0007_plugin_lifecycle.sql',
      '0008_channel_webhook.sql',
      '0009_auth.sql',
      '0010_chat.sql',
      '0011_platform.sql',
      '0012_workspace.sql',
      '0013_workspace_member_share.sql',
      '0014_channel_events.sql',
      '0015_permission_overrides.sql',
      '0016_kb_external_and_content.sql',
      '0017_plugin_company_install.sql',
      '0018_auth_login_states.sql',
      '0019_plugin_user_installs.sql',
      '0020_bridge_dingtalk_channel_identities.sql',
      '0021_dept_admin_kb_scopes.sql',
      '0022_company_sub_admin_role.sql',
      '0023_dingtalk_robot_onboard.sql',
      '0024_channel_chat_sync.sql',
      '0025_usage_quotas.sql',
      '0026_workspace_quota_policies.sql',
      '0027_local_space.sql',
      '0028_local_space_scope_name.sql',
      '0029_user_password_set_at.sql',
      '0030_model_routes_and_kb_vectors.sql',
      '0031_schedules.sql',
      '0032_schedule_events.sql',
      '0033_chat_open_conversation.sql',
      '0034_robot_user_file_sends.sql',
      '0035_model_token_limits.sql',
      '0036_model_roles_explicit.sql',
      '0037_tool_operations.sql',
      '0038_approvals_pending_unique.sql',
      '0039_agent_runs.sql',
      '0040_channel_onboarding.sql',
      '0041_chat_session_model.sql',
      '0042_user_chat_send_mode.sql',
      '0043_plugin_model_settings.sql',
      '0044_chat_session_reasoning_effort.sql',
      '0045_chat_session_unread.sql',
      '0046_chat_session_mirror.sql',
      '0047_database_connections.sql',
      '0048_tool_role_access.sql',
      '0049_async_jobs.sql',
      '0050_agent_run_suspend.sql',
      '0051_skills.sql',
      '0052_skill_role_scopes.sql',
      '0053_skill_company_policy.sql',
      '0054_skill_audit_degraded.sql',
      '0055_skill_personal_install_policy.sql',
      '0056_workspace_versions.sql',
      '0057_channel_turns.sql',
      '0058_workspace_gui_fallbacks.sql',
      '0059_workspace_office_refresh_guards.sql',
      '0060_agent_team.sql',
      '0061_permission_approvals.sql',
      '0062_dingtalk_clarify_cards.sql',
      '0063_permission_scope_grants.sql',
      '0064_plugin_model_limits.sql',
      '0065_plugin_model_compression.sql',
      '0066_agent_team_lifecycle.sql',
      '0067_console_member_access.sql',
      '0068_kb_pipeline.sql',
      '0069_chat_memory_fts.sql',
      '0070_console_page_actions.sql',
      '0071_chat_session_summary.sql',
      '0072_kb_test_retention.sql',
      '0073_console_role_page_access.sql',
      '0074_kb_assets.sql',
      '0075_chat_session_references.sql',
      '0076_kb_pipeline_estimate.sql',
      '0077_model_speed_index.sql',
      '0078_console_system_update_section.sql',
      '0079_console_member_section.sql',
      '0080_console_page_visibility_only.sql',
      '0081_approval_workflows.sql',
      '0082_permission_approval_group.sql',
      '0083_permission_approval_progress.sql',
      '0084_agent_protocol.sql',
      '0085_mcp.sql',
      '0086_a2a.sql',
      '0087_a2a_inbound.sql',
      '0088_user_voice_profiles.sql',
      '0089_user_voice_presets.sql',
      '0090_voice_preset_anchors.sql',
      '0091_voice_profile_anchors.sql',
      '0092_voice_speech_mode.sql',
      '0093_agent_plan.sql',
      '0094_agent_task_reviews.sql',
      '0095_agent_run_formation.sql',
      '0096_memory_os.sql',
      '0097_task_graphs.sql',
      '0098_runtime_coordination.sql',
      '0099_model_task_verifications.sql',
      '0100_task_graph_leases.sql',
      '0101_tool_approval_used.sql',
      '0102_memory_layers.sql',
      '0103_memory_maintenance.sql',
      '0104_memory_extraction_runs.sql',
      '0105_memory_benchmark_runs.sql',
      '0106_project_workspace.sql',
      '0107_chat_terminal_approval.sql',
      '0108_agent_plan_phase.sql',
      '0109_login_identities.sql',
      '0110_chat_message_feedback.sql',
      '0111_runtime_ledger.sql',
      '0112_runtime_resume.sql',
      '0113_runtime_cost.sql',
      '0114_runtime_trace.sql',
      '0115_desktop_releases.sql',
      '0116_desktop_release_page_access.sql',
      '0117_work_tasks.sql',
      '0118_project_work_tasks.sql',
      '0119_backfill_work_task_project.sql',
      '0120_chat_session_pin.sql',
      '0121_chat_session_runtime.sql',
      '0122_chat_message_mirror.sql',
      '0123_chat_write_intents.sql',
      '0124_reconcile_project_task_sessions.sql',
      '0125_async_job_retry.sql',
    ]

    const result = await migratePostgres(pool as never, { dir, schema, now: 1_000 })
    expect(result.applied).toEqual(files)
    expect(result.skipped).toEqual([])
    expect(result.pending).toEqual([])
    expect(result.orphaned).toEqual([])

    const versionCount = await client.query(`SELECT count(*)::int AS n FROM "${schema}"._migrations`)
    expect(versionCount.rows[0]?.n).toBe(125)

    const tableCount = await client.query(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1`,
      [schema],
    )
    expect(tableCount.rows[0]?.n).toBe(125)

    const expectedTables = [
      'a2a_inbound',
      'a2a_inbound_tasks',
      'a2a_peers',
      'a2a_tasks',
      'agent_artifacts',
      'agent_cards',
      'agent_events',
      'agent_plan_steps',
      'agent_plans',
      'agent_runs',
      'agent_steps',
      'agent_task_reviews',
      'agent_tasks',
      'agent_team_messages',
      'agent_workers',
      'approval_workflow_versions',
      'approval_workflows',
      'async_jobs',
      'audit_logs',
      'auth_login_states',
      'channel_events',
      'channel_identities',
      'channel_turns',
      'chat_message_feedback',
      'chat_message_reports',
      'chat_messages',
      'chat_session_summaries',
      'chat_sessions',
      'chat_write_intents',
      'companies',
      'console_member_sessions',
      'console_page_permissions',
      'console_role_page_permissions',
      'database_connections',
      'desktop_releases',
      'dingtalk_clarify_cards',
      'dingtalk_onboard_attempts',
      'kb_chunk_embeddings',
      'kb_doc_assets',
      'kb_index_jobs',
      'kb_ingest_jobs',
      'kb_test_cases',
      'kb_test_runs',
      'mcp_servers',
      'mcp_tools',
      'memories',
      'memory_benchmark_runs',
      'memory_extraction_runs',
      'memory_maintenance_runs',
      'model_routes',
      'permission_approval_policies',
      'permission_approval_steps',
      'permission_approval_urges',
      'permission_overrides',
      'permission_request_decisions',
      'permission_requests',
      'permission_role_grants',
      'permission_scope_grants',
      'plugin_company_installs',
      'plugin_events',
      'plugin_model_settings',
      'plugin_user_installs',
      'robot_user_file_sends',
      'runtime_coordination',
      'runtime_spans',
      'runtime_traces',
      'schedule_events',
      'schedule_runs',
      'skill_audit_degraded',
      'skill_company_installs',
      'skill_company_policy',
      'skill_events',
      'skill_installs',
      'skill_user_installs',
      'task_graph_runs',
      'task_graph_steps',
      'task_graph_versions',
      'task_graphs',
      'tool_operations',
      'tool_role_bindings',
      'tool_role_settings',
      'usage_quotas',
      'usage_records',
      'user_local_spaces',
      'user_schedules',
      'user_voice_presets',
      'user_voice_profiles',
      'users',
      'work_task_artifacts',
      'work_task_events',
      'work_task_permissions',
      'work_task_runs',
      'work_tasks',
      'workspace_file_versions',
      'workspace_gui_fallbacks',
      'workspace_office_refresh_guards',
      'workspace_quota_policies',
      'workspace_shares',
    ]
    const existingTables = await client.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1
         AND table_name = ANY($2::text[])
       ORDER BY table_name`,
      [schema, expectedTables],
    )
    expect(existingTables.rows.map((row) => row.table_name)).toEqual(expectedTables)

    const createdAt = await client.query(
      `SELECT data_type FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'users' AND column_name = 'created_at'`,
      [schema],
    )
    expect(createdAt.rows[0]?.data_type).toBe('bigint')

    await client.query(
      `INSERT INTO "${schema}".plugin_events (plugin_id, event, at)
       VALUES ('p1', 'install', 1), ('p1', 'enable', 2)`,
    )
    const eventIds = await client.query(
      `SELECT id::text AS id, event FROM "${schema}".plugin_events ORDER BY id`,
    )
    expect(eventIds.rows).toEqual([
      { id: '1', event: 'install' },
      { id: '2', event: 'enable' },
    ])

    await client.query(
      `INSERT INTO "${schema}".audit_logs
         (id, seq, company_id, action, result, prev_hash, hash, created_at)
       VALUES ('a1', 1, 'c1', 'test', 'ok', 'p', 'h', 1)`,
    )
    await expect(
      client.query(`UPDATE "${schema}".audit_logs SET result = 'bad' WHERE id = 'a1'`),
    ).rejects.toThrow(/append-only/)
    await expect(
      client.query(`DELETE FROM "${schema}".audit_logs WHERE id = 'a1'`),
    ).rejects.toThrow(/append-only/)
    const auditCount = await client.query(`SELECT count(*)::int AS n FROM "${schema}".audit_logs`)
    expect(auditCount.rows[0]?.n).toBe(1)

    // 0013 / 0017 的种子语句：执行两次仍只有一行。
    await client.query(`SET search_path TO "${schema}", public`)
    await client.query(
      `INSERT INTO "${schema}".companies (id, name, slug, created_at) VALUES ('c1', 'C1', 'c1', 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".departments (id, company_id, name, path, created_at)
       VALUES ('d1', 'c1', 'D1', '/d1', 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".users (id, company_id, dept_id, dept_path, name, created_at, updated_at)
       VALUES ('u1', 'c1', 'd1', '/d1', 'U1', 1, 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".user_identities (id, user_id, provider, external_user_id, bound_at)
       VALUES ('ui1', 'u1', 'dingtalk', 'ext-1', 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".roles (id, company_id, code, name, created_at)
       VALUES ('r_member', 'c1', 'member', 'Member', 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".plugin_installs (plugin_id, version, source, installed_at, updated_at)
       VALUES ('p1', '1.0.0', 'local', 1, 1)`,
    )
    const sql0013 = readFileSync(join(dir, '0013_workspace_member_share.sql'), 'utf8')
    const sql0017 = readFileSync(join(dir, '0017_plugin_company_install.sql'), 'utf8')
    await client.query(sql0013)
    await client.query(sql0013)
    await client.query(sql0017)
    await client.query(sql0017)

    const roleScopes = await client.query(`SELECT role_id, scope FROM "${schema}".role_scopes ORDER BY role_id, scope`)
    expect(roleScopes.rows).toEqual([{ role_id: 'r_member', scope: 'workspace:share' }])
    const companyInstalls = await client.query(
      `SELECT company_id, plugin_id FROM "${schema}".plugin_company_installs ORDER BY company_id, plugin_id`,
    )
    expect(companyInstalls.rows).toEqual([{ company_id: 'c1', plugin_id: 'p1' }])

    // 0020 手工覆盖：randomblob/hex -> md5 前 16 位，strftime -> epoch 毫秒。
    const sql0020 = readFileSync(join(dir, '0020_bridge_dingtalk_channel_identities.sql'), 'utf8')
    await client.query(sql0020)
    await client.query(sql0020)

    const identities = await client.query(
      `SELECT id, length(id)::int AS len, user_id, created_at::text AS created_at
       FROM "${schema}".channel_identities ORDER BY id`,
    )
    expect(identities.rows).toHaveLength(1)
    expect(identities.rows[0]?.user_id).toBe('u1')
    expect(identities.rows[0]?.len).toBe(22)
    expect(String(identities.rows[0]?.id)).toMatch(/^ci_dt_[0-9a-f]{16}$/)
    expect(Number(identities.rows[0]?.created_at)).toBeGreaterThan(0)
    const channelCreatedAt = await client.query(
      `SELECT data_type FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'channel_identities' AND column_name = 'created_at'`,
      [schema],
    )
    expect(channelCreatedAt.rows[0]?.data_type).toBe('bigint')

    // 0030 手工覆盖：vector 从 BLOB 改为 BYTEA；max_context 保持 BIGINT。
    const vectorType = await client.query(
      `SELECT data_type FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'kb_chunk_embeddings' AND column_name = 'vector'`,
      [schema],
    )
    expect(vectorType.rows[0]?.data_type).toBe('bytea')
    const maxContextType = await client.query(
      `SELECT data_type FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'models' AND column_name = 'max_context'`,
      [schema],
    )
    expect(maxContextType.rows[0]?.data_type).toBe('bigint')

    // 0022 手工覆盖：strftime 改为 epoch 毫秒，company_admin 权限复制到子管理员且不重复。
    await client.query(
      `INSERT INTO "${schema}".roles
         (id, company_id, code, name, data_scope, builtin, created_at)
       VALUES ('r_ca', 'c1', 'company_admin', 'Company Admin', 'company', 1, 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".role_scopes (role_id, scope)
       VALUES ('r_ca', 'chat:use'), ('r_ca', 'model:use')`,
    )
    const sql0022 = readFileSync(join(dir, '0022_company_sub_admin_role.sql'), 'utf8')
    await client.query(sql0022)
    await client.query(sql0022)

    const subRole = await client.query(
      `SELECT id, data_scope, created_at::text AS created_at
       FROM "${schema}".roles WHERE code = 'company_sub_admin'`,
    )
    expect(subRole.rows).toHaveLength(1)
    expect(subRole.rows[0]?.id).toBe('r_sub_c1')
    expect(subRole.rows[0]?.data_scope).toBe('company')
    expect(Number(subRole.rows[0]?.created_at)).toBeGreaterThan(0)
    const subScopes = await client.query(
      `SELECT scope FROM "${schema}".role_scopes
       WHERE role_id = 'r_sub_c1' ORDER BY scope`,
    )
    expect(subScopes.rows).toEqual([{ scope: 'chat:use' }, { scope: 'model:use' }])

    // 0021 种子：给现存 dept_admin 补 KB 权限，执行两次不重复。
    await client.query(
      `INSERT INTO "${schema}".roles
         (id, company_id, code, name, data_scope, builtin, created_at)
       VALUES ('r_dept', 'c1', 'dept_admin', 'Dept Admin', 'dept', 1, 1)`,
    )
    const sql0021 = readFileSync(join(dir, '0021_dept_admin_kb_scopes.sql'), 'utf8')
    await client.query(sql0021)
    await client.query(sql0021)
    const deptScopes = await client.query(
      `SELECT scope FROM "${schema}".role_scopes
       WHERE role_id = 'r_dept' ORDER BY scope`,
    )
    expect(deptScopes.rows).toEqual([{ scope: 'kb:admin' }, { scope: 'kb:delete' }])

    // 0027 种子：只执行权限补种部分（DDL 已在迁移时执行），验证 local-space 权限复制幂等。
    await client.query(
      `INSERT INTO "${schema}".roles
         (id, company_id, code, name, data_scope, builtin, created_at)
       VALUES ('r_super', 'c1', 'super_admin', 'Super Admin', 'company', 1, 1)`,
    )
    await client.query(`INSERT INTO "${schema}".role_scopes (role_id, scope) VALUES ('r_member', 'workspace:read')`)
    const sql0027 = readFileSync(join(dir, '0027_local_space.sql'), 'utf8')
    const seed0027 = sql0027.slice(sql0027.indexOf('-- 给已有角色补本地空间权限'))
    await client.query(seed0027)
    await client.query(seed0027)
    const localSpaceScopes = await client.query(
      `SELECT role_id, scope FROM "${schema}".role_scopes
       WHERE role_id IN ('r_member', 'r_super') AND scope LIKE 'local-space:%'
       ORDER BY role_id, scope`,
    )
    expect(localSpaceScopes.rows).toEqual([
      { role_id: 'r_member', scope: 'local-space:read' },
      { role_id: 'r_super', scope: 'local-space:read' },
      { role_id: 'r_super', scope: 'local-space:write' },
    ])

    // 0031 种子：只执行权限补种部分，执行两次不重复。
    const sql0031 = readFileSync(join(dir, '0031_schedules.sql'), 'utf8')
    const seed0031 = sql0031.slice(sql0031.indexOf('-- 现有公司的内置角色'))
    await client.query(seed0031)
    await client.query(seed0031)
    const scheduleScopes = await client.query(
      `SELECT role_id, scope FROM "${schema}".role_scopes
       WHERE role_id IN ('r_member', 'r_super') AND scope LIKE 'schedule:%'
       ORDER BY role_id, scope`,
    )
    expect(scheduleScopes.rows).toEqual([
      { role_id: 'r_member', scope: 'schedule:read' },
      { role_id: 'r_member', scope: 'schedule:write' },
      { role_id: 'r_super', scope: 'schedule:read' },
      { role_id: 'r_super', scope: 'schedule:write' },
    ])

    // 0036 手工覆盖：json_group_array -> json_agg，空 roles 回填，非空 roles 不动。
    await client.query(
      `INSERT INTO "${schema}".model_providers
         (id, company_id, kind, name, created_at, updated_at)
       VALUES ('p1', 'c1', 'openai', 'P1', 1, 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".models
         (id, company_id, provider_id, name, model_key, roles, created_at, updated_at)
       VALUES ('m1', 'c1', 'p1', 'M1', 'm1', '[]', 1, 1),
              ('m2', 'c1', 'p1', 'M2', 'm2', '["x"]', 1, 1)`,
    )
    const sql0036 = readFileSync(join(dir, '0036_model_roles_explicit.sql'), 'utf8')
    await client.query(sql0036)
    await client.query(sql0036)
    const modelRoles = await client.query(
      `SELECT id, roles::text AS roles FROM "${schema}".models ORDER BY id`,
    )
    expect(
      modelRoles.rows.map((row) => ({ id: row.id, roles: JSON.parse(String(row.roles)) })),
    ).toEqual([
      {
        id: 'm1',
        roles: ['company_admin', 'company_sub_admin', 'dept_admin', 'member', 'super_admin'],
      },
      { id: 'm2', roles: ['x'] },
    ])

    // 0035/0033/0040 新列类型与 0038 唯一索引。
    const columnType = async (table: string, column: string) => {
      const result = await client.query(
        `SELECT data_type FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
        [schema, table, column],
      )
      return result.rows[0]?.data_type
    }
    expect(await columnType('user_schedules', 'next_run_at')).toBe('bigint')
    expect(await columnType('agent_runs', 'started_at')).toBe('bigint')
    expect(await columnType('models', 'max_output_tokens')).toBe('bigint')
    expect(await columnType('models', 'context_compression')).toBe('bigint')
    expect(await columnType('chat_sessions', 'open_conversation_id')).toBe('text')
    expect(await columnType('channel_configs', 'bot_id')).toBe('text')
    expect(await columnType('channel_bind_sessions', 'meta_json')).toBe('text')
    const approvalsIndex = await client.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = $1 AND indexname = 'uq_approvals_pending_resource'`,
      [schema],
    )
    expect(approvalsIndex.rows).toEqual([{ indexname: 'uq_approvals_pending_resource' }])

    // 0046 手工覆盖：PG 侧不迁 eab_pg_outbox/触发器，只保留 last_assistant_at 与回填。
    const outboxTable = await client.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'eab_pg_outbox'`,
      [schema],
    )
    expect(outboxTable.rows).toEqual([])
    expect(await columnType('chat_sessions', 'last_assistant_at')).toBe('bigint')
    expect(await columnType('chat_sessions', 'last_read_at')).toBe('bigint')
    expect(await columnType('plugin_model_settings', 'updated_at')).toBe('bigint')
    expect(await columnType('async_jobs', 'created_at')).toBe('bigint')
    expect(await columnType('agent_runs', 'updated_at')).toBe('bigint')
    expect(await columnType('agent_runs', 'pending_job_id')).toBe('text')
    expect(await columnType('agent_runs', 'resume_state_json')).toBe('text')
    const dbIndex = await client.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = $1 AND indexname = 'uq_database_connections_name'`,
      [schema],
    )
    expect(dbIndex.rows).toEqual([{ indexname: 'uq_database_connections_name' }])

    await client.query(
      `INSERT INTO "${schema}".chat_sessions (id, company_id, user_id, title, created_at, updated_at)
       VALUES ('s_mirror', 'c1', 'u1', 'Mirror', 1, 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".chat_messages
         (id, company_id, session_id, user_id, role, text, created_at)
       VALUES ('m_user', 'c1', 's_mirror', 'u1', 'user', 'u', 100),
              ('m_asst_1', 'c1', 's_mirror', 'u1', 'assistant', 'a1', 150),
              ('m_asst_2', 'c1', 's_mirror', 'u1', 'assistant', 'a2', 200)`,
    )
    const sql0046 = readFileSync(join(dir, '0046_chat_session_mirror.sql'), 'utf8')
    await client.query(sql0046.slice(sql0046.indexOf('UPDATE chat_sessions')))
    const lastAssistantAt = await client.query(
      `SELECT last_assistant_at::text AS last_assistant_at
       FROM "${schema}".chat_sessions WHERE id = 's_mirror'`,
    )
    expect(lastAssistantAt.rows).toEqual([{ last_assistant_at: '200' }])

    // 0051 / 0054 identity 主键。
    await client.query(
      `INSERT INTO "${schema}".skill_events (skill_id, event, at)
       VALUES ('s1', 'install', 1), ('s1', 'enable', 2)`,
    )
    const skillEventIds = await client.query(
      `SELECT id::text AS id FROM "${schema}".skill_events ORDER BY id`,
    )
    expect(skillEventIds.rows).toEqual([{ id: '1' }, { id: '2' }])
    await client.query(
      `INSERT INTO "${schema}".skill_audit_degraded (skill_id, event, message, at)
       VALUES ('s1', 'install', 'x', 1), ('s1', 'enable', 'y', 2)`,
    )
    const degradedIds = await client.query(
      `SELECT id::text AS id FROM "${schema}".skill_audit_degraded ORDER BY id`,
    )
    expect(degradedIds.rows).toEqual([{ id: '1' }, { id: '2' }])

    // 0052 技能权限补种：执行两次不增量，角色按 code 拿到对应 scope 数。
    const sql0052 = readFileSync(join(dir, '0052_skill_role_scopes.sql'), 'utf8')
    await client.query(sql0052)
    await client.query(sql0052)
    const skillScopes = await client.query(
      `SELECT role_id, count(*)::int AS n FROM "${schema}".role_scopes
       WHERE scope LIKE 'skill:%' GROUP BY role_id ORDER BY role_id`,
    )
    expect(skillScopes.rows).toEqual([
      { role_id: 'r_ca', n: 6 },
      { role_id: 'r_dept', n: 2 },
      { role_id: 'r_member', n: 2 },
      { role_id: 'r_sub_c1', n: 5 },
      { role_id: 'r_super', n: 6 },
    ])

    // 0051/0053/0055/0056/0057/0060 类型与唯一索引。
    expect(await columnType('skill_installs', 'installed_at')).toBe('bigint')
    expect(await columnType('skill_company_policy', 'updated_at')).toBe('bigint')
    expect(await columnType('skill_company_policy', 'require_personal_install_approval')).toBe('bigint')
    expect(await columnType('workspace_file_versions', 'version')).toBe('bigint')
    expect(await columnType('workspace_file_versions', 'size')).toBe('bigint')
    expect(await columnType('channel_turns', 'attempts')).toBe('bigint')
    expect(await columnType('agent_workers', 'idx')).toBe('bigint')
    const newIndexes = await client.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = $1 AND indexname = ANY($2::text[])
       ORDER BY indexname`,
      [schema, ['uq_workspace_file_versions_version', 'uq_channel_turns_provider_event']],
    )
    expect(newIndexes.rows).toEqual([
      { indexname: 'uq_channel_turns_provider_event' },
      { indexname: 'uq_workspace_file_versions_version' },
    ])

    // 0061 审批策略种子：建可申请角色与 scope 后执行两次不增量；0061 里的 random/时间函数已手工改写。
    await client.query(
      `INSERT INTO "${schema}".roles (id, company_id, code, name, data_scope, builtin, created_at)
       VALUES ('r_kb', 'c1', 'kb_admin', 'KB Admin', 'company', 1, 1),
              ('r_audit', 'c1', 'auditor', 'Auditor', 'company', 1, 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".role_scopes (role_id, scope)
       VALUES ('r_kb', 'kb:admin'), ('r_audit', 'audit:read')`,
    )
    const sql0061 = readFileSync(join(dir, '0061_permission_approvals.sql'), 'utf8')
    const seed0061 = sql0061.slice(sql0061.indexOf('INSERT INTO permission_approval_policies'))
    await client.query(seed0061)
    await client.query(seed0061)
    const policies = await client.query(
      `SELECT id, target_key, max_levels::text AS max_levels, created_at::text AS created_at
       FROM "${schema}".permission_approval_policies ORDER BY target_key`,
    )
    expect(policies.rows.map((row) => row.target_key)).toEqual(['audit:read', 'kb:admin'])
    expect(policies.rows.every((row) => /^pap_[0-9a-f]{16}$/.test(String(row.id)))).toBe(true)
    expect(policies.rows.map((row) => row.max_levels)).toEqual(['3', '3'])
    expect(policies.rows.every((row) => /^\d{13}$/.test(String(row.created_at)))).toBe(true)

    // 0068 向量表已重建为 (chunk_id, model_id)，vector 为 bytea；0069 不迁 SQLite FTS5 虚表。
    const embeddingPk = await client.query(
      `SELECT a.attname
       FROM pg_index i
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
       WHERE i.indrelid = format('%I.%I', $1::text, 'kb_chunk_embeddings')::regclass
         AND i.indisprimary
       ORDER BY array_position(i.indkey, a.attnum)`,
      [schema],
    )
    expect(embeddingPk.rows.map((row) => row.attname)).toEqual(['chunk_id', 'model_id'])
    expect(await columnType('kb_chunk_embeddings', 'vector')).toBe('bytea')
    expect(await columnType('kb_chunk_embeddings', 'dim')).toBe('bigint')
    expect(await columnType('kb_test_runs', 'hit_count')).toBe('bigint')
    expect(await columnType('kb_ingest_jobs', 'attempts')).toBe('bigint')
    const v2Table = await client.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'kb_chunk_embeddings_v2'`,
      [schema],
    )
    const sqliteFtsTable = await client.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'chat_messages_fts'`,
      [schema],
    )
    expect(v2Table.rows).toEqual([])
    expect(sqliteFtsTable.rows).toEqual([])

    // 0061-0067/0070 类型与唯一索引。
    expect(await columnType('roles', 'requestable')).toBe('bigint')
    expect(await columnType('permission_requests', 'current_step')).toBe('bigint')
    expect(await columnType('permission_requests', 'request_type')).toBe('text')
    expect(await columnType('dingtalk_clarify_cards', 'updated_at')).toBe('bigint')
    expect(await columnType('plugin_model_settings', 'max_context')).toBe('bigint')
    expect(await columnType('plugin_model_settings', 'max_output_tokens')).toBe('bigint')
    expect(await columnType('plugin_model_settings', 'context_compression')).toBe('bigint')
    expect(await columnType('agent_workers', 'last_task_at')).toBe('bigint')
    expect(await columnType('agent_workers', 'depth')).toBe('bigint')
    expect(await columnType('agent_workers', 'pinned')).toBe('bigint')
    expect(await columnType('agent_workers', 'retired_at')).toBe('bigint')
    expect(await columnType('console_member_sessions', 'created_at')).toBe('bigint')
    expect(await columnType('console_page_permissions', 'can_create')).toBe('bigint')
    expect(await columnType('console_page_permissions', 'can_edit')).toBe('bigint')
    expect(await columnType('console_page_permissions', 'can_delete')).toBe('bigint')
    const permissionIndexes = await client.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = $1 AND indexname = ANY($2::text[])
       ORDER BY indexname`,
      [schema, ['uq_permission_policy_target', 'uq_permission_scope_grant_request_scope']],
    )
    expect(permissionIndexes.rows).toEqual([
      { indexname: 'uq_permission_policy_target' },
      { indexname: 'uq_permission_scope_grant_request_scope' },
    ])

    // 0070 回填：can_manage=1 的旧行应把新增三项动作全部打开。
    await client.query(
      `INSERT INTO "${schema}".console_page_permissions
         (company_id, user_id, page, can_view, can_manage, updated_at)
       VALUES ('c1', 'u1', 'chat', 1, 1, 1)`,
    )
    const sql0070 = readFileSync(join(dir, '0070_console_page_actions.sql'), 'utf8')
    await client.query(sql0070.slice(sql0070.indexOf('UPDATE console_page_permissions')))
    const consoleRow = await client.query(
      `SELECT can_view::text AS can_view, can_manage::text AS can_manage,
              can_create::text AS can_create, can_edit::text AS can_edit, can_delete::text AS can_delete
       FROM "${schema}".console_page_permissions
       WHERE company_id = 'c1' AND user_id = 'u1' AND page = 'chat'`,
    )
    expect(consoleRow.rows).toEqual([
      { can_view: '1', can_manage: '1', can_create: '1', can_edit: '1', can_delete: '1' },
    ])

    // 0071-0077 新表/新列类型与索引。
    expect(await columnType('chat_session_summaries', 'through_created_at')).toBe('bigint')
    expect(await columnType('chat_session_summaries', 'source_message_count')).toBe('bigint')
    expect(await columnType('chat_session_summaries', 'updated_at')).toBe('bigint')
    expect(await columnType('kb_collections', 'test_retention_days')).toBe('bigint')
    expect(await columnType('console_role_page_permissions', 'can_view')).toBe('bigint')
    expect(await columnType('kb_doc_assets', 'size_bytes')).toBe('bigint')
    expect(await columnType('kb_doc_assets', 'width')).toBe('bigint')
    expect(await columnType('kb_doc_assets', 'height')).toBe('bigint')
    expect(await columnType('kb_doc_assets', 'page_no')).toBe('bigint')
    expect(await columnType('kb_doc_assets', 'ordinal')).toBe('bigint')
    expect(await columnType('kb_docs', 'pipeline_stage_started_at')).toBe('bigint')
    expect(await columnType('kb_docs', 'pipeline_progress')).toBe('real')
    expect(await columnType('kb_docs', 'pipeline_timings_json')).toBe('text')
    expect(await columnType('chat_sessions', 'references_json')).toBe('text')
    const speedIndex = await client.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = $1 AND indexname = 'idx_chat_messages_company_role_model_created'`,
      [schema],
    )
    expect(speedIndex.rows).toEqual([{ indexname: 'idx_chat_messages_company_role_model_created' }])

    // 0078 手工覆盖：system:data 回填 system:update，角色/成员各一行且可重复执行。
    await client.query(
      `INSERT INTO "${schema}".console_role_page_permissions
         (company_id, role_id, page, can_view, can_manage, updated_by, updated_at)
       VALUES ('c1', 'r_kb', 'system:data', 1, 1, 'seed', 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".console_page_permissions
         (company_id, user_id, page, can_view, updated_by, updated_at)
       VALUES ('c1', 'u1', 'system:data', 1, 'seed', 1)`,
    )
    const sql0078 = readFileSync(join(dir, '0078_console_system_update_section.sql'), 'utf8')
    await client.query(sql0078)
    await client.query(sql0078)
    const systemUpdateRole = await client.query(
      `SELECT can_view::text AS can_view, can_manage::text AS can_manage,
              can_create::text AS can_create, can_edit::text AS can_edit, can_delete::text AS can_delete
       FROM "${schema}".console_role_page_permissions
       WHERE company_id = 'c1' AND role_id = 'r_kb' AND page = 'system:update'`,
    )
    expect(systemUpdateRole.rows).toEqual([
      { can_view: '1', can_manage: '0', can_create: '0', can_edit: '0', can_delete: '0' },
    ])
    expect(
      (
        await client.query(
          `SELECT count(*)::int AS n FROM "${schema}".console_page_permissions
           WHERE company_id = 'c1' AND user_id = 'u1' AND page = 'system:update'`,
        )
      ).rows[0]?.n,
    ).toBe(1)

    // 0079 手工覆盖：org 写权限回填 org:members，执行两次不增量。
    await client.query(
      `INSERT INTO "${schema}".console_role_page_permissions
         (company_id, role_id, page, can_view, can_create, can_edit, can_manage, updated_by, updated_at)
       VALUES ('c1', 'r_kb', 'org', 1, 1, 1, 1, 'seed', 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".console_page_permissions
         (company_id, user_id, page, can_view, can_create, can_edit, can_manage, updated_by, updated_at)
       VALUES ('c1', 'u1', 'org', 0, 1, 1, 1, 'seed', 1)`,
    )
    const sql0079 = readFileSync(join(dir, '0079_console_member_section.sql'), 'utf8')
    await client.query(sql0079)
    await client.query(sql0079)
    const orgMembersUser = await client.query(
      `SELECT can_view::text AS can_view, can_create::text AS can_create,
              can_edit::text AS can_edit, can_manage::text AS can_manage
       FROM "${schema}".console_page_permissions
       WHERE company_id = 'c1' AND user_id = 'u1' AND page = 'org:members'`,
    )
    expect(orgMembersUser.rows).toEqual([
      { can_view: '1', can_create: '1', can_edit: '1', can_manage: '1' },
    ])

    // 0080：子页面可见收敛到父页面；已有父页面 can_view=0 时提升为 1，重复执行幂等。
    await client.query(
      `INSERT INTO "${schema}".console_page_permissions
         (company_id, user_id, page, can_view, updated_by, updated_at)
       VALUES ('c1', 'u1', 'channels:data', 1, 'seed', 1),
              ('c1', 'u1', 'models:list', 1, 'seed', 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".console_role_page_permissions
         (company_id, role_id, page, can_view, updated_by, updated_at)
       VALUES ('c1', 'r_kb', 'channels:data', 1, 'seed', 1)`,
    )
    const sql0080 = readFileSync(join(dir, '0080_console_page_visibility_only.sql'), 'utf8')
    await client.query(sql0080)
    await client.query(sql0080)
    const parentUser = await client.query(
      `SELECT page, can_view::text AS can_view FROM "${schema}".console_page_permissions
       WHERE company_id = 'c1' AND user_id = 'u1' AND page = ANY('{org,channels,models}'::text[])
       ORDER BY page`,
    )
    expect(parentUser.rows).toEqual([
      { page: 'channels', can_view: '1' },
      { page: 'models', can_view: '1' },
      { page: 'org', can_view: '1' },
    ])
    const parentRole = await client.query(
      `SELECT page, can_view::text AS can_view FROM "${schema}".console_role_page_permissions
       WHERE company_id = 'c1' AND role_id = 'r_kb' AND page = ANY('{org,channels,models}'::text[])
       ORDER BY page`,
    )
    expect(parentRole.rows).toEqual([
      { page: 'channels', can_view: '1' },
      { page: 'org', can_view: '1' },
    ])

    // 0081-0090 新表、列类型与索引。
    expect(await columnType('approval_workflows', 'current_version')).toBe('bigint')
    expect(await columnType('approval_workflows', 'updated_at')).toBe('bigint')
    expect(await columnType('permission_approval_urges', 'step_no')).toBe('bigint')
    expect(await columnType('permission_approval_urges', 'created_at')).toBe('bigint')
    expect(await columnType('permission_approval_steps', 'node_id')).toBe('text')
    expect(await columnType('agent_tasks', 'deadline_at')).toBe('bigint')
    expect(await columnType('agent_tasks', 'used_tokens')).toBe('bigint')
    expect(await columnType('agent_cards', 'enabled')).toBe('bigint')
    expect(await columnType('agent_artifacts', 'size')).toBe('bigint')
    expect(await columnType('mcp_servers', 'failure_count')).toBe('bigint')
    expect(await columnType('mcp_servers', 'cooldown_until')).toBe('bigint')
    expect(await columnType('a2a_tasks', 'created_at')).toBe('bigint')
    expect(await columnType('a2a_peers', 'failure_count')).toBe('bigint')
    expect(await columnType('a2a_inbound_tasks', 'prompt_tokens')).toBe('bigint')
    expect(await columnType('user_voice_profiles', 'updated_at')).toBe('bigint')
    expect(await columnType('user_voice_presets', 'anchor_updated_at')).toBe('bigint')
    const batch9Indexes = await client.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = $1 AND indexname = ANY($2::text[])
       ORDER BY indexname`,
      [
        schema,
        ['uq_approval_workflow_name', 'uq_approval_workflow_version', 'uq_permission_step_request_approver'],
      ],
    )
    expect(batch9Indexes.rows).toEqual([
      { indexname: 'uq_approval_workflow_name' },
      { indexname: 'uq_approval_workflow_version' },
      { indexname: 'uq_permission_step_request_approver' },
    ])
    expect(
      (
        await client.query(
          `SELECT indexname FROM pg_indexes
           WHERE schemaname = $1 AND indexname = 'uq_permission_step_request_no'`,
          [schema],
        )
      ).rows,
    ).toEqual([])

    // 0081 同名流程只允许一条未删除行；软删后同名可再建；版本号唯一。
    await client.query(
      `INSERT INTO "${schema}".approval_workflows (id, company_id, name, created_at, updated_at)
       VALUES ('w1', 'c1', '默认审批', 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".approval_workflows (id, company_id, name, created_at, updated_at)
         VALUES ('w2', 'c1', '默认审批', 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })
    await client.query(
      `INSERT INTO "${schema}".approval_workflows (id, company_id, name, deleted_at, created_at, updated_at)
       VALUES ('w3', 'c1', '默认审批', 2, 1, 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".approval_workflow_versions
         (id, workflow_id, company_id, version, flow_json, created_at, updated_at)
       VALUES ('wv1', 'w1', 'c1', 1, '{}', 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".approval_workflow_versions
           (id, workflow_id, company_id, version, flow_json, created_at, updated_at)
         VALUES ('wv2', 'w1', 'c1', 1, '{}', 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })

    // 0084/0085/0086/0087 新表的公司内唯一键。
    await client.query(
      `INSERT INTO "${schema}".agent_cards (id, company_id, agent_key, kind, name, created_at, updated_at)
       VALUES ('ac1', 'c1', 'researcher', 'builtin', 'Researcher', 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".agent_cards (id, company_id, agent_key, kind, name, created_at, updated_at)
         VALUES ('ac2', 'c1', 'researcher', 'runtime', 'Dup', 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })
    await client.query(
      `INSERT INTO "${schema}".mcp_servers (id, company_id, name, created_by, created_at, updated_at)
       VALUES ('ms1', 'c1', 'files', 'c1', 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".mcp_servers (id, company_id, name, created_by, created_at, updated_at)
         VALUES ('ms2', 'c1', 'files', 'c1', 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })
    await client.query(
      `INSERT INTO "${schema}".a2a_peers (id, company_id, name, endpoint, created_by, created_at, updated_at)
       VALUES ('ap1', 'c1', 'peer-a', 'https://peer.invalid', 'c1', 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".a2a_peers (id, company_id, name, endpoint, created_by, created_at, updated_at)
         VALUES ('ap2', 'c1', 'peer-a', 'https://peer2.invalid', 'c1', 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })
    await client.query(
      `INSERT INTO "${schema}".a2a_inbound (id, company_id, created_at, updated_at)
       VALUES ('ai1', 'c1', 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".a2a_inbound (id, company_id, created_at, updated_at)
         VALUES ('ai2', 'c1', 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })

    // 0089 手工覆盖：旧描述折叠成一条 vp_ + 24 位十六进制方案，双次执行不增量。
    await client.query(
      `INSERT INTO "${schema}".user_voice_profiles (company_id, user_id, instructions, updated_at)
       VALUES ('c1', 'u1', '  我的旧描述  ', 100)`,
    )
    const sql0089 = readFileSync(join(dir, '0089_user_voice_presets.sql'), 'utf8')
    const seed0089 = sql0089.slice(sql0089.indexOf('INSERT INTO user_voice_presets'))
    await client.query(seed0089)
    await client.query(seed0089)
    const presets = await client.query(
      `SELECT id, name, instructions, created_at::text AS created_at, updated_at::text AS updated_at
       FROM "${schema}".user_voice_presets WHERE company_id = 'c1' AND user_id = 'u1'`,
    )
    expect(presets.rows).toHaveLength(1)
    expect(presets.rows[0]).toMatchObject({
      name: '我的声音',
      instructions: '我的旧描述',
      created_at: '100',
      updated_at: '100',
    })
    expect(String(presets.rows[0]?.id)).toMatch(/^vp_[0-9a-f]{24}$/)
    const voiceProfile = await client.query(
      `SELECT active_voice_id, instructions, updated_at::text AS updated_at
       FROM "${schema}".user_voice_profiles WHERE company_id = 'c1' AND user_id = 'u1'`,
    )
    expect(voiceProfile.rows[0]).toMatchObject({
      active_voice_id: presets.rows[0]?.id,
      instructions: '',
      updated_at: '100',
    })

    // 0091-0100 新表/新列类型与索引；0096 embedding 为 bytea。
    expect(await columnType('user_voice_profiles', 'anchor_updated_at')).toBe('bigint')
    expect(await columnType('user_voice_profiles', 'speech_mode')).toBe('text')
    expect(await columnType('agent_plans', 'version')).toBe('bigint')
    expect(await columnType('agent_plans', 'created_at')).toBe('bigint')
    expect(await columnType('agent_plan_steps', 'seq')).toBe('bigint')
    expect(await columnType('agent_task_reviews', 'duration_ms')).toBe('bigint')
    expect(await columnType('agent_task_reviews', 'created_at')).toBe('bigint')
    expect(await columnType('agent_runs', 'formation_json')).toBe('text')
    expect(await columnType('memories', 'embedding')).toBe('bytea')
    expect(await columnType('task_graphs', 'current_version')).toBe('bigint')
    expect(await columnType('task_graph_runs', 'started_at')).toBe('bigint')
    expect(await columnType('task_graph_steps', 'duration_ms')).toBe('bigint')
    expect(await columnType('runtime_coordination', 'expires_at')).toBe('bigint')
    expect(await columnType('model_task_verifications', 'verified_at')).toBe('bigint')
    expect(await columnType('task_graph_runs', 'lease_until')).toBe('bigint')
    expect(await columnType('task_graph_runs', 'cancel_requested_at')).toBe('bigint')
    expect(
      (
        await client.query(
          `SELECT indexname FROM pg_indexes
           WHERE schemaname = $1 AND indexname = 'idx_memories_type'`,
          [schema],
        )
      ).rows,
    ).toEqual([{ indexname: 'idx_memories_type' }])

    await client.query(
      `INSERT INTO "${schema}".memories (id, company_id, scope_type, scope_id, content, created_at)
       VALUES ('m1', 'c1', 'user', 'u1', '记忆内容', 1)`,
    )
    await client.query(
      `UPDATE "${schema}".memories
       SET embedding = decode('0000803f', 'hex'), embedding_model = 'embed-1'
       WHERE id = 'm1'`,
    )
    const memory = await client.query(
      `SELECT octet_length(embedding)::int AS bytes, embedding_model FROM "${schema}".memories WHERE id = 'm1'`,
    )
    expect(memory.rows).toEqual([{ bytes: 4, embedding_model: 'embed-1' }])

    // 0093：plan_key + version 唯一，plan 内 seq 唯一。
    await client.query(
      `INSERT INTO "${schema}".agent_plans
         (id, plan_key, company_id, user_id, title, status, version, created_at, updated_at)
       VALUES ('p1', 'plan-a', 'c1', 'u1', '计划', 'running', 1, 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".agent_plans
           (id, plan_key, company_id, user_id, title, status, version, created_at, updated_at)
         VALUES ('p2', 'plan-a', 'c1', 'u1', '重复', 'running', 1, 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })
    await client.query(
      `INSERT INTO "${schema}".agent_plan_steps (id, plan_id, seq, title, status, updated_at)
       VALUES ('ps1', 'p1', 1, '第一步', 'pending', 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".agent_plan_steps (id, plan_id, seq, title, status, updated_at)
         VALUES ('ps2', 'p1', 1, '重复步', 'pending', 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })

    // 0094：verdict CHECK 与有效行。
    await client.query(
      `INSERT INTO "${schema}".agent_task_reviews
         (id, company_id, user_id, team_id, task_id, worker_key, reviewer_run_id, verdict, reason, created_at)
       VALUES ('r1', 'c1', 'u1', 'team1', 'task1', 'worker1', 'reviewer1', 'approve', '通过', 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".agent_task_reviews
           (id, company_id, user_id, team_id, task_id, worker_key, reviewer_run_id, verdict, reason, created_at)
         VALUES ('r2', 'c1', 'u1', 'team1', 'task1', 'worker1', 'reviewer1', 'ok', '非法', 1)`,
      ),
    ).rejects.toMatchObject({ code: '23514' })

    // 0097：图版本唯一、运行 trace 唯一、步骤 seq 唯一。
    await client.query(
      `INSERT INTO "${schema}".task_graphs (id, company_id, name, status, current_version, created_at, updated_at)
       VALUES ('g1', 'c1', '图', 'draft', 0, 1, 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".task_graph_versions
         (id, graph_id, company_id, version, definition_json, created_at, updated_at)
       VALUES ('gv1', 'g1', 'c1', 1, '{}', 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".task_graph_versions
           (id, graph_id, company_id, version, definition_json, created_at, updated_at)
         VALUES ('gv2', 'g1', 'c1', 1, '{}', 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })
    await client.query(
      `INSERT INTO "${schema}".task_graph_runs
         (id, trace_id, company_id, graph_id, graph_version, version_id, user_id, status, input_json, started_at, created_at, updated_at)
       VALUES ('gr1', 'trace-1', 'c1', 'g1', 1, 'gv1', 'u1', 'running', '{}', 1, 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".task_graph_runs
           (id, trace_id, company_id, graph_id, graph_version, version_id, user_id, status, input_json, started_at, created_at, updated_at)
         VALUES ('gr2', 'trace-1', 'c1', 'g1', 1, 'gv1', 'u1', 'running', '{}', 1, 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })
    await client.query(
      `INSERT INTO "${schema}".task_graph_steps
         (id, run_id, seq, node_id, node_kind, title, status, started_at, duration_ms)
       VALUES ('gs1', 'gr1', 1, 'n1', 'tool', '节点', 'running', 1, 0)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".task_graph_steps
           (id, run_id, seq, node_id, node_kind, title, status, started_at, duration_ms)
         VALUES ('gs2', 'gr1', 1, 'n2', 'tool', '重复节点', 'running', 1, 0)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })

    // 0098 PK 唯一；0099 公司 + 模型 + 任务类型唯一。
    await client.query(
      `INSERT INTO "${schema}".runtime_coordination (key, value_json, expires_at, updated_at)
       VALUES ('lock:1', '{}', 100, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".runtime_coordination (key, value_json, expires_at, updated_at)
         VALUES ('lock:1', '{}', 100, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })
    await client.query(
      `INSERT INTO "${schema}".model_task_verifications
         (id, company_id, model_id, task_kind, status, verified_at, created_at, updated_at)
       VALUES ('mv1', 'c1', 'model-1', 'data', 'passed', 1, 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".model_task_verifications
           (id, company_id, model_id, task_kind, status, verified_at, created_at, updated_at)
         VALUES ('mv2', 'c1', 'model-1', 'data', 'passed', 1, 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })

    // 0100：租约列可空，取消标记可在运行中写入。
    await client.query(
      `UPDATE "${schema}".task_graph_runs
       SET lease_owner = 'i1', lease_until = 50, cancel_requested_at = 40
       WHERE id = 'gr1'`,
    )
    const lease = await client.query(
      `SELECT lease_owner, lease_until::text AS lease_until, cancel_requested_at::text AS cancel_requested_at
       FROM "${schema}".task_graph_runs WHERE id = 'gr1'`,
    )
    expect(lease.rows).toEqual([
      { lease_owner: 'i1', lease_until: '50', cancel_requested_at: '40' },
    ])

    // 0101-0124：记忆层、运行账本、桌面发布、工作任务、项目回填与写意图。
    expect(await columnType('approvals', 'used_at')).toBe('bigint')
    expect(await columnType('memories', 'confidence')).toBe('real')
    expect(await columnType('memories', 'valid_from')).toBe('bigint')
    expect(await columnType('memories', 'importance')).toBe('real')
    expect(await columnType('memories', 'last_recalled_at')).toBe('bigint')
    expect(await columnType('memories', 'recall_count')).toBe('bigint')
    expect(await columnType('memory_extraction_runs', 'auto_confirm')).toBe('bigint')
    expect(await columnType('memory_benchmark_runs', 'hit_rate')).toBe('real')
    expect(await columnType('memory_benchmark_runs', 'total_cases')).toBe('bigint')
    expect(await columnType('user_local_spaces', 'device_id')).toBe('text')
    expect(await columnType('users', 'login_contact_bound_at')).toBe('bigint')
    expect(await columnType('chat_message_feedback', 'created_at')).toBe('bigint')
    expect(await columnType('agent_steps', 'committed_at')).toBe('bigint')
    expect(await columnType('tool_operations', 'needs_reconcile')).toBe('bigint')
    expect(await columnType('agent_runs', 'checkpoint_seq')).toBe('bigint')
    expect(await columnType('agent_runs', 'resume_attempts')).toBe('bigint')
    expect(await columnType('models', 'input_price_micros_per_million')).toBe('bigint')
    expect(await columnType('usage_daily', 'cost_micros')).toBe('bigint')
    expect(await columnType('runtime_traces', 'started_at')).toBe('bigint')
    expect(await columnType('runtime_spans', 'duration_ms')).toBe('bigint')
    expect(await columnType('desktop_releases', 'size')).toBe('bigint')
    expect(await columnType('work_tasks', 'event_seq')).toBe('bigint')
    expect(await columnType('work_task_runs', 'attempt')).toBe('bigint')
    expect(await columnType('work_task_artifacts', 'size_bytes')).toBe('bigint')
    expect(await columnType('work_task_permissions', 'expires_at')).toBe('bigint')
    expect(await columnType('agent_plans', 'task_id')).toBe('text')
    expect(await columnType('agent_plan_steps', 'acceptance')).toBe('text')
    expect(await columnType('chat_sessions', 'active_task_id')).toBe('text')
    expect(await columnType('chat_sessions', 'pinned_at')).toBe('bigint')
    expect(await columnType('chat_sessions', 'environment')).toBe('text')
    expect(await columnType('chat_write_intents', 'seq')).toBe('bigint')

    expect(
      (
        await client.query(
          `SELECT indexname FROM pg_indexes
           WHERE schemaname = $1 AND indexname = ANY($2::text[])
           ORDER BY indexname`,
          [
            schema,
            [
              'idx_agent_runs_resumable',
              'idx_agent_steps_effect',
              'idx_chat_sessions_pinned',
              'idx_chat_sessions_runtime',
              'idx_chat_write_intents_due',
              'idx_memories_fact_key',
              'idx_memories_validity',
              'idx_tool_operations_reconcile',
              'uq_work_task_events_seq',
              'uq_user_local_spaces_device_root',
              'uq_users_login_email',
              'uq_users_login_phone',
              'uq_users_national_id_hash',
              'ux_desktop_releases_slot',
            ],
          ],
        )
      ).rows,
    ).toHaveLength(14)
    expect(
      (
        await client.query(
          `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname = 'uq_user_local_spaces_root'`,
          [schema],
        )
      ).rows,
    ).toEqual([])
    expect(
      (
        await client.query(
          `SELECT table_name FROM information_schema.tables
           WHERE table_schema = $1 AND table_name = 'eab_pg_outbox'`,
          [schema],
        )
      ).rows,
    ).toEqual([])
    expect(
      (
        await client.query(
          `SELECT trigger_name FROM information_schema.triggers
           WHERE event_object_schema = $1 AND event_object_table = 'chat_messages'`,
          [schema],
        )
      ).rows,
    ).toEqual([])

    await client.query(
      `INSERT INTO "${schema}".users (id, company_id, dept_id, dept_path, name, created_at, updated_at)
       VALUES ('u2', 'c1', 'd1', '/d1', 'U2', 1, 1),
              ('u3', 'c1', 'd1', '/d1', 'U3', 1, 1)`,
    )

    // 0102/0103：记忆结构化列、维护/抽取/基准表。
    await client.query(
      `UPDATE "${schema}".memories
       SET subject='用户', predicate='偏好', object_text='深色主题', fact_key='ui.theme',
           confidence=0.9, importance=0.7, salience=0.5, sensitivity='normal',
           extraction_source='chat', valid_from=1, valid_to=2, last_access_at=3, event_at=4
       WHERE id='m1'`,
    )
    const memoryLayer = await client.query(
      `SELECT subject, fact_key, confidence::text AS confidence, valid_from::text AS valid_from,
              valid_to::text AS valid_to, last_access_at::text AS last_access_at
       FROM "${schema}".memories WHERE id='m1'`,
    )
    expect(memoryLayer.rows).toEqual([
      { subject: '用户', fact_key: 'ui.theme', confidence: '0.9', valid_from: '1', valid_to: '2', last_access_at: '3' },
    ])
    await client.query(
      `INSERT INTO "${schema}".memory_maintenance_runs (id, company_id, kind, started_at)
       VALUES ('mm1', 'c1', 'archive', 10)`,
    )
    await client.query(
      `INSERT INTO "${schema}".memory_extraction_runs (id, company_id, user_id, mode, created_at)
       VALUES ('me1', 'c1', 'u1', 'auto', 10)`,
    )
    await client.query(
      `INSERT INTO "${schema}".memory_benchmark_runs
         (id, company_id, user_id, dataset_version, total_cases, passed, expected_extract, extracted_hits,
          missed, expected_ignore, unexpected, sensitive_cases, sensitive_leaks, hit_rate, miss_rate,
          miswrite_rate, pass_rate, retention_rounds, retention_hit, retention_rank, duration_ms, created_at)
       VALUES ('mb1', 'c1', 'u1', 'v1', 10, 8, 6, 5, 1, 4, 0, 2, 0, 0.83, 0.17, 0.0, 0.8, 2, 1, 1, 20, 10)`,
    )

    // 0106：设备 + 路径唯一索引替换。
    await client.query(
      `INSERT INTO "${schema}".user_local_spaces
         (id, company_id, user_id, name, root_path, root_realpath, device_id, created_at, updated_at)
       VALUES ('p1', 'c1', 'u1', '项目一', 'D:/p1', 'd:/p1', 'dev1', 1, 1),
              ('p2', 'c1', 'u1', '项目二', 'D:/p2', 'd:/p2', 'dev2', 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".user_local_spaces
           (id, company_id, user_id, name, root_path, root_realpath, device_id, created_at, updated_at)
         VALUES ('p3', 'c1', 'u1', '重复项目', 'D:/p1', 'd:/p1', 'dev1', 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })

    // 0109：登录身份唯一索引只约束非空值。
    await client.query(`UPDATE "${schema}".users SET login_phone='13800000000' WHERE id='u2'`)
    await expect(
      client.query(`UPDATE "${schema}".users SET login_phone='13800000000' WHERE id='u3'`),
    ).rejects.toMatchObject({ code: '23505' })
    await client.query(`UPDATE "${schema}".users SET login_phone='', login_email='' WHERE id='u3'`)
    await client.query(`UPDATE "${schema}".users SET login_phone='' WHERE id='u2'`)

    // 0110：评价/举报表的 CHECK 与消息 + 用户唯一。
    await client.query(
      `INSERT INTO "${schema}".chat_message_feedback
         (id, company_id, message_id, user_id, rating, created_at, updated_at)
       VALUES ('f1', 'c1', 'm_user', 'u1', 'up', 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".chat_message_feedback
           (id, company_id, message_id, user_id, rating, created_at, updated_at)
         VALUES ('f2', 'c1', 'm_user', 'u1', 'down', 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })
    await expect(
      client.query(
        `INSERT INTO "${schema}".chat_message_feedback
           (id, company_id, message_id, user_id, rating, created_at, updated_at)
         VALUES ('f3', 'c1', 'm_user', 'u2', 'bad', 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23514' })
    await client.query(
      `INSERT INTO "${schema}".chat_message_reports
         (id, company_id, message_id, user_id, reason, created_at, updated_at)
       VALUES ('rep1', 'c1', 'm_user', 'u1', '不当内容', 1, 1)`,
    )

    // 0113/0114：用量账本、trace 与 span。
    await client.query(
      `INSERT INTO "${schema}".usage_records
         (id, company_id, user_id, model_id, input_tokens, output_tokens, cost_micros, created_at)
       VALUES ('ur1', 'c1', 'u1', 'model-1', 10, 20, 30, 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".runtime_traces (id, company_id, root_run_id, started_at, duration_ms)
       VALUES ('rt1', 'c1', 'run-1', 1, 20)`,
    )
    await client.query(
      `INSERT INTO "${schema}".runtime_spans (id, trace_id, kind, name, started_at, duration_ms)
       VALUES ('rs1', 'rt1', 'model', '模型调用', 1, 10)`,
    )

    // 0115：桌面版本槽位唯一。
    await client.query(
      `INSERT INTO "${schema}".desktop_releases
         (id, platform, arch, version, channel, file_name, stored_path, content_type, size, sha256, created_at, updated_at)
       VALUES ('dr1', 'win', 'x64', '1.0.0', 'stable', 'a.exe', 'uploads/a.exe', 'application/octet-stream', 10, 'abc', 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".desktop_releases
           (id, platform, arch, version, channel, file_name, stored_path, content_type, size, sha256, created_at, updated_at)
         VALUES ('dr2', 'win', 'x64', '1.0.0', 'stable', 'b.exe', 'uploads/b.exe', 'application/octet-stream', 10, 'def', 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })

    // 0116 手工覆盖：skills 可见权限双次回填 desktopReleases，不增量。
    await client.query(
      `INSERT INTO "${schema}".console_page_permissions
         (company_id, user_id, page, can_view, updated_by, updated_at)
       VALUES ('c1', 'u1', 'skills', 1, 'seed', 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".console_role_page_permissions
         (company_id, role_id, page, can_view, updated_by, updated_at)
       VALUES ('c1', 'r_kb', 'skills', 1, 'seed', 1)`,
    )
    const sql0116 = readFileSync(join(overrideDir, '0116_desktop_release_page_access.sql'), 'utf8')
    const seed0116 = sql0116.slice(sql0116.indexOf('INSERT INTO console_page_permissions'))
    await client.query(seed0116)
    await client.query(seed0116)
    const releaseAccess = await client.query(
      `SELECT
         (SELECT count(*)::int FROM "${schema}".console_page_permissions
          WHERE company_id='c1' AND user_id='u1' AND page='desktopReleases') AS user_rows,
         (SELECT count(*)::int FROM "${schema}".console_role_page_permissions
          WHERE company_id='c1' AND role_id='r_kb' AND page='desktopReleases') AS role_rows`,
    )
    expect(releaseAccess.rows[0]).toEqual({ user_rows: 1, role_rows: 1 })

    // 0117/0118：工作任务表、同会话多任务与 active_task_id 回填。
    await client.query(
      `INSERT INTO "${schema}".chat_sessions (id, company_id, user_id, title, created_at, updated_at, project_mode)
       VALUES ('s9', 'c1', 'u1', '任务会话', 1, 1, 'task')`,
    )
    await client.query(
      `INSERT INTO "${schema}".work_tasks (id, company_id, user_id, session_id, title, created_at, updated_at)
       VALUES ('t1', 'c1', 'u1', 's9', '任务一', 1, 10),
              ('t2', 'c1', 'u1', 's9', '任务二', 1, 20)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".work_tasks
           (id, company_id, user_id, session_id, title, status, created_at, updated_at)
         VALUES ('tbad', 'c1', 'u1', 's9', '非法任务', 'bad', 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23514' })
    await client.query(
      `INSERT INTO "${schema}".work_task_runs (id, task_id, attempt, started_at, created_at, updated_at)
       VALUES ('wr1', 't1', 1, 1, 1, 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".work_task_runs (id, task_id, attempt, started_at, created_at, updated_at)
         VALUES ('wr2', 't1', 1, 1, 1, 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })
    await client.query(
      `INSERT INTO "${schema}".work_task_events (id, task_id, seq, type, created_at)
       VALUES ('we1', 't1', 1, 'created', 1)`,
    )
    await expect(
      client.query(
        `INSERT INTO "${schema}".work_task_events (id, task_id, seq, type, created_at)
         VALUES ('we2', 't1', 1, 'created', 1)`,
      ),
    ).rejects.toMatchObject({ code: '23505' })
    await client.query(
      `INSERT INTO "${schema}".work_task_artifacts (id, task_id, name, created_at, updated_at)
       VALUES ('wa1', 't1', '报告.pdf', 1, 1)`,
    )
    await client.query(
      `INSERT INTO "${schema}".work_task_permissions (id, task_id, scope, created_at)
       VALUES ('wp1', 't1', 'terminal', 1)`,
    )
    const sql0118 = readFileSync(join(dir, '0118_project_work_tasks.sql'), 'utf8')
    await client.query(sql0118.slice(sql0118.indexOf('UPDATE chat_sessions')))
    expect(
      (
        await client.query(`SELECT active_task_id FROM "${schema}".chat_sessions WHERE id='s9'`)
      ).rows[0],
    ).toEqual({ active_task_id: 't2' })

    // 0119：本地任务会话补 project_id。
    await client.query(`UPDATE "${schema}".chat_sessions SET space_kind='local', space_id='p1' WHERE id='s9'`)
    await client.query(readFileSync(join(dir, '0119_backfill_work_task_project.sql'), 'utf8'))
    expect(
      (
        await client.query(
          `SELECT id, project_id FROM "${schema}".work_tasks WHERE session_id='s9' ORDER BY id`,
        )
      ).rows,
    ).toEqual([
      { id: 't1', project_id: 'p1' },
      { id: 't2', project_id: 'p1' },
    ])

    // 0120：置顶列；0121：本地任务会话回填执行位置。
    await client.query(`UPDATE "${schema}".chat_sessions SET pinned_at=100 WHERE id='s_mirror'`)
    const sql0121 = readFileSync(join(dir, '0121_chat_session_runtime.sql'), 'utf8')
    await client.query(sql0121.slice(sql0121.indexOf('UPDATE chat_sessions')))
    expect(
      (
        await client.query(
          `SELECT id, environment, device_id FROM "${schema}".chat_sessions WHERE id='s9'`,
        )
      ).rows,
    ).toEqual([{ id: 's9', environment: 'local', device_id: 'dev1' }])

    // 0123：写意图 identity 连续分配。
    const intent1 = await client.query(
      `INSERT INTO "${schema}".chat_write_intents (company_id, kind, payload_json, created_at)
       VALUES ('c1', 'task.create', '{}', 1) RETURNING seq::text AS seq`,
    )
    const intent2 = await client.query(
      `INSERT INTO "${schema}".chat_write_intents (company_id, kind, payload_json, created_at)
       VALUES ('c1', 'task.update', '{}', 2) RETURNING seq::text AS seq`,
    )
    expect(intent1.rows[0]).toEqual({ seq: '1' })
    expect(intent2.rows[0]).toEqual({ seq: '2' })

    // 0124：单项目任务会话对齐项目；多项目保持原空间。
    await client.query(
      `INSERT INTO "${schema}".chat_sessions
         (id, company_id, user_id, title, created_at, updated_at, project_mode, space_kind, environment)
       VALUES ('s10', 'c1', 'u1', '单项目', 1, 1, 'task', 'cloud', 'cloud'),
              ('s11', 'c1', 'u1', '多项目', 1, 1, 'task', 'cloud', 'cloud')`,
    )
    await client.query(
      `INSERT INTO "${schema}".work_tasks
         (id, company_id, user_id, session_id, project_id, title, created_at, updated_at)
       VALUES ('t3', 'c1', 'u1', 's10', 'p1', '单项目任务一', 1, 1),
              ('t4', 'c1', 'u1', 's10', 'p1', '单项目任务二', 1, 1),
              ('t5', 'c1', 'u1', 's11', 'p1', '多项目任务一', 1, 1),
              ('t6', 'c1', 'u1', 's11', 'p2', '多项目任务二', 1, 1)`,
    )
    await client.query(readFileSync(join(dir, '0124_reconcile_project_task_sessions.sql'), 'utf8'))
    expect(
      (
        await client.query(
          `SELECT id, space_kind, space_id, environment, device_id
           FROM "${schema}".chat_sessions WHERE id IN ('s10','s11') ORDER BY id`,
        )
      ).rows,
    ).toEqual([
      { id: 's10', space_kind: 'local', space_id: 'p1', environment: 'local', device_id: 'dev1' },
      { id: 's11', space_kind: 'cloud', space_id: null, environment: 'cloud', device_id: null },
    ])
  })

  it('重复执行全部跳过', async () => {
    const result = await migratePostgres(pool as never, { dir, schema })
    expect(result.applied).toEqual([])
    expect(result.skipped).toHaveLength(125)
    expect(result.pending).toEqual([])
  })
})
