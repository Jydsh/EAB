import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase } from '@eab/storage'
import { SC } from '@eab/domain'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import type { ActiveSpace } from '../src/space.js'
import { executeTool } from '../src/routes/tools.js'

type ActorArg = Parameters<typeof executeTool>[1]
type SpaceArg = Parameters<typeof executeTool>[4]

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-fs-batch-'))
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  const config = { dbPath: join(dir, 'eab.db'), dataDir: dir } as ServerConfig
  const calls: Array<{ op: string; args: Record<string, unknown> }> = []
  const desktopBridge = {
    async resolveOnlineDeviceAsync() {
      return 'dev-1'
    },
    async call(
      _companyId: string,
      _userId: string,
      _deviceId: string,
      op: string,
      _projectId: string,
      args: Record<string, unknown>,
    ) {
      calls.push({ op, args })
      if (op === 'fsPlan') {
        const ops = (args.ops as unknown[]) ?? []
        return {
          items: ops.map((_, index) => ({ index, op: 'move', ok: true, from: 'x', to: 'y', action: '移到 y' })),
          total: ops.length,
          ready: ops.length,
          conflicts: 0,
          preview: true,
          wrote: false,
        }
      }
      if (op === 'fsBatch') {
        return {
          applied: [{ index: 0, op: 'move' }],
          total: 1,
          undoId: args.opId,
          undoable: true,
          wrote: true,
        }
      }
      if (op === 'undo') {
        return {
          opId: args.opId,
          restored: [{ kind: 'write', path: 'D:\\proj\\a.txt' }],
          failed: [],
          alreadyUndone: false,
          undoable: true,
        }
      }
      throw new Error(`未预期的桌面操作：${op}`)
    },
  }
  const deps = {
    db,
    config,
    companyId: 'c1',
    migrations: [],
    consoleToken: '',
    desktopBridge,
  } as unknown as ServerDeps
  const actor = {
    subject: {
      companyId: 'c1',
      userId: 'u1',
      status: 'active',
      deptId: 'd1',
      deptPath: '/d1',
      deptChain: [],
      roles: [],
      scopes: new Set([SC.AGENT_TOOL_INVOKE, SC.WORKSPACE_READ, SC.WORKSPACE_WRITE]),
    },
    person: { id: 'u1', name: '测试员工', title: null, deptId: 'd1', deptPath: '/d1', deptName: '部门', companyId: 'c1', companyName: '公司' },
  }
  const space = { kind: 'cloud', id: 'p1', name: '云项目' } as unknown as ActiveSpace
  return { deps, actor, space, calls, dir }
}

const ops = [
  { op: 'move', from: 'D:\\proj\\a.txt', to: 'D:\\proj\\归档\\a.txt' },
  { op: 'trash', path: 'D:\\proj\\tmp.log' },
]

describe('fs.batch 两段式与 fs.undo', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('plan 只预演并返回 planId，apply 才落盘', async () => {
    const { deps, actor, space, calls } = setup()
    const planned = (await executeTool(
      deps,
      actor as unknown as ActorArg,
      'fs.batch',
      { action: 'plan', ops },
      space as unknown as SpaceArg,
      {},
    )) as { planId: string; conflicts: number; wrote: boolean }
    expect(planned.planId).toMatch(/^bp_/)
    expect(planned.conflicts).toBe(0)
    expect(planned.wrote).toBe(false)
    expect(calls.map((item) => item.op)).toEqual(['fsPlan'])

    const applied = (await executeTool(
      deps,
      actor as unknown as ActorArg,
      'fs.batch',
      { action: 'apply', planId: planned.planId },
      space as unknown as SpaceArg,
      {},
    )) as { wrote: boolean; undoId?: string; total: number }
    expect(applied.wrote).toBe(true)
    expect(applied.total).toBe(1)
    expect(applied.undoId).toMatch(/^op_/)
    const batchCall = calls.find((item) => item.op === 'fsBatch')
    expect(batchCall?.args.ops).toEqual(ops)

    // 令牌一次性：同一 planId 再 apply 会失败
    await expect(
      executeTool(deps, actor as unknown as ActorArg, 'fs.batch', { action: 'apply', planId: planned.planId }, space as unknown as SpaceArg, {}),
    ).rejects.toThrow(/预演清单不存在/)
  })

  it('未知 planId 与缺 planId 都拦下', async () => {
    const { deps, actor, space } = setup()
    await expect(
      executeTool(deps, actor as unknown as ActorArg, 'fs.batch', { action: 'apply', planId: 'bp_nope' }, space as unknown as SpaceArg, {}),
    ).rejects.toThrow(/预演清单不存在/)
    await expect(
      executeTool(deps, actor as unknown as ActorArg, 'fs.batch', { action: 'apply' }, space as unknown as SpaceArg, {}),
    ).rejects.toThrow(/需要 planId/)
  })

  it('预演清单 10 分钟后失效', async () => {
    const { deps, actor, space } = setup()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-07T10:00:00+08:00'))
    const planned = (await executeTool(
      deps,
      actor as unknown as ActorArg,
      'fs.batch',
      { action: 'plan', ops },
      space as unknown as SpaceArg,
      {},
    )) as { planId: string }
    vi.setSystemTime(new Date('2026-12-07T10:11:00+08:00'))
    await expect(
      executeTool(deps, actor as unknown as ActorArg, 'fs.batch', { action: 'apply', planId: planned.planId }, space as unknown as SpaceArg, {}),
    ).rejects.toThrow(/已过期/)
  })

  it('rollback 用 undoId 撤回整批', async () => {
    const { deps, actor, space, calls } = setup()
    const result = (await executeTool(
      deps,
      actor as unknown as ActorArg,
      'fs.batch',
      { action: 'rollback', undoId: 'op_abc' },
      space as unknown as SpaceArg,
      {},
    )) as { restored: unknown[]; wrote: boolean; summary: string }
    expect(result.wrote).toBe(true)
    expect(result.restored).toHaveLength(1)
    expect(result.summary).toContain('回滚')
    expect(calls.at(-1)).toEqual({ op: 'undo', args: { opId: 'op_abc' } })
  })

  it('清单不合法时直接拒绝且不碰桌面', async () => {
    const { deps, actor, space, calls } = setup()
    await expect(
      executeTool(deps, actor as unknown as ActorArg, 'fs.batch', { action: 'plan', ops: [] }, space as unknown as SpaceArg, {}),
    ).rejects.toThrow(/不能为空/)
    await expect(
      executeTool(
        deps,
        actor as unknown as ActorArg,
        'fs.batch',
        { action: 'plan', ops: [{ op: 'copy', from: 'a', to: 'b' }] },
        space as unknown as SpaceArg,
        {},
      ),
    ).rejects.toThrow(/不支持/)
    await expect(
      executeTool(deps, actor as unknown as ActorArg, 'fs.batch', { action: 'move', ops }, space as unknown as SpaceArg, {}),
    ).rejects.toThrow(/action 只能是/)
    expect(calls).toHaveLength(0)
  })

  it('fs.undo 返回恢复明细与摘要', async () => {
    const { deps, actor, space } = setup()
    const result = (await executeTool(
      deps,
      actor as unknown as ActorArg,
      'fs.undo',
      { opId: 'op_undo_1' },
      space as unknown as SpaceArg,
      {},
    )) as { restored: unknown[]; summary: string; wrote: boolean }
    expect(result.restored).toHaveLength(1)
    expect(result.summary).toContain('已恢复 1 项')
    await expect(
      executeTool(deps, actor as unknown as ActorArg, 'fs.undo', {}, space as unknown as SpaceArg, {}),
    ).rejects.toThrow(/需要 opId/)
  })

  it('没有在线电脑时如实拒绝', async () => {
    const { deps, actor, space } = setup()
    const offline = {
      ...deps,
      desktopBridge: { ...(deps as never as { desktopBridge: object }).desktopBridge, resolveOnlineDeviceAsync: async () => null },
    } as unknown as ServerDeps
    await expect(
      executeTool(offline, actor as unknown as ActorArg, 'fs.batch', { action: 'plan', ops }, space as unknown as SpaceArg, {}),
    ).rejects.toThrow(/本机文件服务未连接/)
  })
})
