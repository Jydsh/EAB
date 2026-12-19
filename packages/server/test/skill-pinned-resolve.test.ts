import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase, type Db } from '@eab/storage'
import {
  installSkillPackage,
  resolvePinnedSkills,
  setPersonalSkillEnabled,
  setSkillRoot,
} from '../src/skill/skills.js'

const BASE_MANIFEST = {
  name: '测试技能',
  version: '1.0.0',
  description: '测试用个人技能',
  author: 'EAB',
  level: 'L0',
  scopes: [] as string[],
  triggers: ['测试'],
  tools: [] as string[],
}

function makePackage(root: string, id: string, options?: { level?: string; tools?: string[] }): string {
  const dir = join(root, 'packages', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'skill.json'),
    JSON.stringify({ ...BASE_MANIFEST, id, level: options?.level ?? 'L0', tools: options?.tools ?? [] }, null, 2),
  )
  writeFileSync(join(dir, 'SKILL.md'), `# ${id}\n\n按说明执行。`)
  return dir
}

describe('resolvePinnedSkills 对话框显式选用技能', () => {
  let db: Db
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'eab-pinned-skill-'))
    setSkillRoot(join(root, 'skills'))
    db = openDatabase({ path: ':memory:' })
    migrate(db)
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    db.close()
  })

  it('规整入参：去重、去空白、滤空，并截断到前 10 个', () => {
    const raw = [' alpha ', 'alpha', '', '   ', null, undefined, 'beta']
    for (let i = 0; i < 8; i += 1) raw.push(`skill-${i}`)
    const result = resolvePinnedSkills(db, { subject: { companyId: 'c1', userId: 'u1' } }, raw)
    expect(result.requestedSkillIds).toHaveLength(10)
    expect(result.requestedSkillIds.every((id) => id.trim() && !id.includes(' '))).toBe(true)
    expect(result.requestedSkillIds.slice(0, 2)).toEqual(['alpha', 'beta'])
    expect(result.pinnedSkills).toEqual([])
    expect(result.pinnedSkillIds).toEqual([])
    expect(result.pinnedSkillTools).toEqual([])
  })

  it('只保留本人可用、扫描通过且启用的技能；越权/不存在项降级忽略', () => {
    installSkillPackage(db, makePackage(root, 'mine-on', { level: 'L2', tools: ['office.find'] }), {
      companyId: 'c1',
      installedBy: 'u1',
      scope: 'user',
      userId: 'u1',
    })
    // 属于另一员工的个人技能，u1 不可见
    installSkillPackage(db, makePackage(root, 'other-personal'), {
      companyId: 'c1',
      installedBy: 'u2',
      scope: 'user',
      userId: 'u2',
    })
    installSkillPackage(db, makePackage(root, 'mine-off'), {
      companyId: 'c1',
      installedBy: 'u1',
      scope: 'user',
      userId: 'u1',
    })
    setPersonalSkillEnabled(db, {
      companyId: 'c1',
      userId: 'u1',
      skillId: 'mine-off',
      enabled: false,
      actorId: 'u1',
    })

    const result = resolvePinnedSkills(
      db,
      { subject: { companyId: 'c1', userId: 'u1' } },
      ['mine-on', 'other-personal', 'mine-off', 'does-not-exist'],
    )

    expect(result.pinnedSkillIds).toEqual(['mine-on'])
    expect(result.pinnedSkills).toHaveLength(1)
    expect(result.pinnedSkillTools).toEqual(['office.find'])
  })

  it('非数组入参降级为空集合，不抛错', () => {
    const actor = { subject: { companyId: 'c1', userId: 'u1' } }
    for (const bad of [undefined, null, 'string', 42, { id: 'mine-on' }]) {
      const result = resolvePinnedSkills(db, actor, bad)
      expect(result.requestedSkillIds).toEqual([])
      expect(result.pinnedSkills).toEqual([])
      expect(result.pinnedSkillIds).toEqual([])
      expect(result.pinnedSkillTools).toEqual([])
    }
  })
})
