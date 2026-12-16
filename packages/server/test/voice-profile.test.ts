import { afterEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { SqliteRelationalStore } from '../src/backends/relational-store.js'
import {
  DEFAULT_VOICE,
  DEFAULT_VOICE_INSTRUCTIONS,
  MAX_VOICE_INSTRUCTIONS,
  createVoicePreset,
  deleteVoicePreset,
  listVoicePresets,
  resolveVoiceProfile,
  saveVoiceProfile,
  updateVoicePreset,
  voiceProfileView,
  voiceSeedOf,
} from '../src/voice/voice-profile.js'

const dbs: Db[] = []
afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
})

function testStore(): SqliteRelationalStore {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  dbs.push(db)
  const now = Date.now()
  db.prepare(
    `INSERT INTO companies (id, name, slug, status, created_at)
     VALUES ('c1', '测试公司', 'test', 'active', ?)`,
  ).run(now)
  db.prepare(
    `INSERT INTO departments (id, company_id, parent_id, name, path, depth, created_at)
     VALUES ('d1', 'c1', NULL, '测试部门', '/c1/d1', 1, ?)`,
  ).run(now)
  for (const [id, name] of [
    ['u1', '员工一'],
    ['u2', '员工二'],
  ] as const) {
    db.prepare(
      `INSERT INTO users (id, company_id, dept_id, dept_path, name, status, missing_runs, chat_send_mode, created_at, updated_at)
       VALUES (?, 'c1', 'd1', '/c1/d1', ?, 'active', 0, 'queue', ?, ?)`,
    ).run(id, name, now, now)
  }
  return new SqliteRelationalStore(db)
}

describe('voice profile', () => {
  it('没有个人记录时使用唯一的内置系统默认，并开启语音回复', async () => {
    const store = testStore()
    const profile = await resolveVoiceProfile(store, 'c1', 'u1')
    expect(profile).toMatchObject({ voice: DEFAULT_VOICE, activeVoiceId: 'default', instructions: DEFAULT_VOICE_INSTRUCTIONS, enabled: true })
    expect(voiceProfileView(profile)).toMatchObject({
      enabled: true,
      activeVoiceId: 'default',
      instructions: DEFAULT_VOICE_INSTRUCTIONS,
      voices: [{ id: 'default', name: '系统默认', builtin: true, active: true }],
    })
  })

  it('可保存多段声音方案，并立即使用新保存的一段', async () => {
    const store = testStore()
    const first = await createVoicePreset(store, 'c1', 'u1', {
      name: '稳重技术同事',
      instructions: '低沉、沉稳的男声，语速稍慢',
    })
    expect(first.activeVoiceId).not.toBe('default')
    expect(first.instructions).toBe('低沉、沉稳的男声，语速稍慢')
    expect(await listVoicePresets(store, 'c1', 'u1')).toHaveLength(1)

    const second = await createVoicePreset(store, 'c1', 'u1', {
      name: '轻快同事',
      instructions: '年轻、轻快的女声，语速自然',
    })
    expect(second.activeVoiceId).not.toBe(first.activeVoiceId)
    expect(await listVoicePresets(store, 'c1', 'u1')).toHaveLength(2)
    expect(await resolveVoiceProfile(store, 'c1', 'u2')).toMatchObject({ activeVoiceId: 'default', instructions: DEFAULT_VOICE_INSTRUCTIONS })
  })

  it('切换默认、修改描述和删除当前方案都能保持一致', async () => {
    const store = testStore()
    const created = await createVoicePreset(store, 'c1', 'u1', {
      name: '我的声音',
      instructions: '温和、清晰的声音',
    })
    const switched = await saveVoiceProfile(store, 'c1', 'u1', { activeVoiceId: 'default', enabled: false })
    expect(switched).toMatchObject({ activeVoiceId: 'default', instructions: DEFAULT_VOICE_INSTRUCTIONS, enabled: false })

    const updated = await updateVoicePreset(store, 'c1', 'u1', created.activeVoiceId, {
      name: '更新后的声音',
      instructions: '更低沉、更慢的声音',
    })
    expect(updated.activeVoiceId).toBe('default')

    await saveVoiceProfile(store, 'c1', 'u1', { activeVoiceId: created.activeVoiceId })
    const removed = await deleteVoicePreset(store, 'c1', 'u1', created.activeVoiceId)
    expect(removed).toMatchObject({ activeVoiceId: 'default', instructions: DEFAULT_VOICE_INSTRUCTIONS })
    expect(await listVoicePresets(store, 'c1', 'u1')).toEqual([])
  })

  it('拒绝不存在的声音方案、空描述和非法默认值', async () => {
    const store = testStore()
    await expect(saveVoiceProfile(store, 'c1', 'u1', { activeVoiceId: 'vp_missing' })).rejects.toThrow(/声音方案/)
    await expect(createVoicePreset(store, 'c1', 'u1', { name: '空', instructions: '   ' })).rejects.toThrow(/声音描述/)
    await expect(
      updateVoicePreset(store, 'c1', 'u1', 'vp_missing', { instructions: '声音' }),
    ).rejects.toThrow(/声音方案/)
  })

  it('描述和名称按上限截断，同名会自动区分', async () => {
    const store = testStore()
    const first = await createVoicePreset(store, 'c1', 'u1', {
      name: '声音'.repeat(30),
      instructions: '声'.repeat(MAX_VOICE_INSTRUCTIONS + 40),
    })
    expect(first.instructions).toHaveLength(MAX_VOICE_INSTRUCTIONS)
    const preset = (await listVoicePresets(store, 'c1', 'u1'))[0]!
    expect(preset.name).toHaveLength(40)
    const second = await createVoicePreset(store, 'c1', 'u1', {
      name: preset.name,
      instructions: '另一段声音',
    })
    expect(second.activeVoiceId).not.toBe(first.activeVoiceId)
    const names = (await listVoicePresets(store, 'c1', 'u1')).map((item) => item.name)
    expect(names).toHaveLength(2)
    expect(names).toContain(`${preset.name.slice(0, 38)} 2`)
  })

  it('播报时机可切换并持久化，未知值被拒绝', async () => {
    const store = testStore()
    expect((await resolveVoiceProfile(store, 'c1', 'u1')).speechMode).toBe('stream')
    const saved = await saveVoiceProfile(store, 'c1', 'u1', { speechMode: 'whole' })
    expect(saved.speechMode).toBe('whole')
    expect((await resolveVoiceProfile(store, 'c1', 'u1')).speechMode).toBe('whole')
    expect((await saveVoiceProfile(store, 'c1', 'u1', { speechMode: 'stream' })).speechMode).toBe('stream')
    await expect(
      saveVoiceProfile(store, 'c1', 'u1', { speechMode: 'later' as 'stream' }),
    ).rejects.toThrow(/speechMode/)
  })

  it('员工种子稳定且不同员工不同', () => {
    expect(voiceSeedOf('c1', 'u1')).toBe(voiceSeedOf('c1', 'u1'))
    expect(voiceSeedOf('c1', 'u1')).not.toBe(voiceSeedOf('c1', 'u2'))
    expect(voiceSeedOf('c1', 'u1')).not.toBe(voiceSeedOf('c2', 'u1'))
  })
})
