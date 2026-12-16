/**
 * 一轮对话里工具报的改前 / 改后指纹，必须落进任务台账，并且不能回传给模型。
 * 这里用假模型 + 假工具走真实的 runAgentTurn 主循环，只验证这条映射。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { migrate, openDatabase } from '@eab/storage'
import { SC } from '@eab/domain'

const state = vi.hoisted(() => ({
  modelCalls: 0,
  followUpMessages: [] as Array<{ role: string; content: string }>,
}))

const fakeTool = vi.hoisted(() => ({
  def: {
    id: 'workspace.write',
    name: '写云空间文件',
    description: '测试用写入',
    scope: 'tool.invoke',
    input: { path: { type: 'string' }, text: { type: 'string' } },
  },
  specs: [{
    type: 'function',
    function: {
      name: 'workspace_write',
      description: '写云空间文件',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, text: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
    },
  }],
}))

vi.mock('../src/routes/tools.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/routes/tools.js')>()
  return {
    ...actual,
    toolSpecsForActor: () => fakeTool.specs,
    toolSpecsForAgent: () => fakeTool.specs,
    resolveToolByFunctionName: (name: string) => (name === 'workspace_write' ? fakeTool.def : undefined),
    executeTool: async (_deps: unknown, _actor: unknown, id: string) => {
      if (id !== 'workspace.write') return { ok: false, error: 'unknown tool' }
      return {
        ok: true,
        fileId: 'wf_test',
        path: '指纹/甲.md',
        size: 3,
        created: true,
        undoId: 'op_hash_1',
        undoable: true,
        beforeHash: '',
        afterHash: 'h-after-1',
      }
    },
  }
})

vi.mock('../src/llm.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/llm.js')>()
  return {
    ...actual,
    callModelStream: vi.fn(async (
      _db: unknown,
      _path: unknown,
      _company: unknown,
      _model: unknown,
      messages: Array<{ role: string; content: string }>,
    ) => {
      state.modelCalls += 1
      if (state.modelCalls === 1) {
        return {
          text: '',
          reasoning: '',
          toolCalls: [{
            id: 'call-hash-1',
            type: 'function',
            function: { name: 'workspace_write', arguments: '{"path":"指纹/甲.md","text":"abc"}' },
          }],
          promptTokens: 1,
          completionTokens: 1,
        }
      }
      state.followUpMessages = messages
      return { text: '写好了。', reasoning: '', toolCalls: [], promptTokens: 2, completionTokens: 2 }
    }),
  }
})

const { runAgentTurn } = await import('../src/routes/chat.js')
const { ensureWorkTask } = await import('../src/work/work-tasks.js')
const { relationalStoreFor } = await import('../src/backends/relational-store.js')

function testEnv() {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  const actor = {
    subject: {
      companyId: 'c1',
      userId: 'u1',
      status: 'active',
      deptId: 'd1',
      deptPath: '/d1',
      deptChain: [],
      roles: [],
      scopes: new Set(Object.values(SC)),
    },
    person: {
      id: 'u1',
      name: '测试员工',
      title: null,
      deptId: 'd1',
      deptPath: '/d1',
      deptName: '测试部门',
      companyId: 'c1',
      companyName: '测试公司',
    },
  } as any
  const deps = {
    db,
    config: {
      dbPath: ':memory:',
      agentMaxParallel: 4,
      agentMaxDepth: 2,
      agentMaxRetries: 0,
      agentWaitTimeoutMs: 5000,
    },
    companyId: 'c1',
  } as any
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'test-company-hash', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/d1', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/d1', '测试员工', 'active', now, now)
  db.prepare('INSERT INTO chat_sessions (id, company_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('s1', 'c1', 'u1', '指纹台账测试', now, now)
  return { db, deps, actor }
}

beforeEach(() => {
  state.modelCalls = 0
  state.followUpMessages = []
})

describe('一轮对话里的改动指纹', () => {
  it('工具结果里的改前改后落进台账，且不回传给模型', async () => {
    const { db, deps, actor } = testEnv()
    const task = await ensureWorkTask(relationalStoreFor(db), {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '指纹台账',
      goal: '写一个文件',
      environment: 'local',
      permissionMode: 'smart',
    })
    const result = await runAgentTurn({
      deps,
      actor,
      modelId: 'model_test',
      messages: [{ role: 'user', content: '写 指纹/甲.md' }],
      maxTokens: 16,
      maxRounds: 2,
      sessionId: 's1',
      space: { kind: 'cloud' },
      workTaskId: task.id,
      emit: () => {},
    })

    expect(result?.text).toBe('写好了。')
    const row = db
      .prepare('SELECT kind, path, before_hash, after_hash, size_after FROM work_task_changes WHERE task_id = ?')
      .get(task.id) as { kind: string; path: string; before_hash: string; after_hash: string; size_after: number }
    expect(row.kind).toBe('create')
    expect(row.path).toBe('指纹/甲.md')
    expect(row.before_hash).toBe('')
    expect(row.after_hash).toBe('h-after-1')
    expect(row.size_after).toBe(3)

    const followUp = state.followUpMessages.map((message) => String(message.content ?? '')).join('\n')
    expect(followUp).not.toContain('h-after-1')
    expect(followUp).not.toContain('afterHash')
  })
})
