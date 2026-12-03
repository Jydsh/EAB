/**
 * 员工个人语音配置。
 *
 * 产品口径（2026-11-23，第二版）：
 * - 内置音色只保留一个系统默认，不再暴露 S0–S9 让员工挑选；
 * - 员工可以保存多段“专属声音描述”，并选择其中一段作为默认回复音色；
 * - seed 由公司 + 员工稳定派生，不落库；Breeze-TTS-2 的 Voice Design 每次都会重新设计
 *   说话人，因此跨请求一致性由 voice-anchor 的参考音频克隆保证，单次合成不再承担该职责；
 * - 网页和钉钉共用同一份配置，不做渠道分叉；
 * - 不采集本人录音，也不做声纹克隆。
 *
 * 数据访问统一走 `RelationalStore`，SQLite 与 PostgreSQL 共用同一套 SQL。
 */
import { createHash, randomUUID } from 'node:crypto'
import { EC, EabError } from '@eab/domain'
import type { RelationalStore } from './backends/relational-store.js'

export const DEFAULT_VOICE = 'S0'
export const DEFAULT_VOICE_ID = 'default'
export const DEFAULT_VOICE_NAME = '系统默认'
/** 内置音色的固定描述：所有默认播报都用这一句，不允许被清空或逐次变化。 */
export const DEFAULT_VOICE_INSTRUCTIONS = '清晰、自然、亲切的中文女声，语速平稳，适合办公助手。'
export const DEFAULT_VOICE_ENABLED = true
/** 播报时机：stream=边生成边按句播；whole=整段回答写完再播。 */
export type VoiceSpeechMode = 'stream' | 'whole'
export const DEFAULT_VOICE_SPEECH_MODE: VoiceSpeechMode = 'stream'
export const MAX_VOICE_NAME = 40
export const MAX_VOICE_INSTRUCTIONS = 200

export interface VoiceProfile {
  readonly voice: string
  readonly activeVoiceId: string
  readonly instructions: string
  readonly enabled: boolean
  readonly speechMode: VoiceSpeechMode
  /** 只参与 TTS 请求，不落库，也不返回给前端。 */
  readonly seed: number
}

export interface VoiceProfilePatch {
  readonly enabled?: boolean
  readonly activeVoiceId?: string
  readonly speechMode?: VoiceSpeechMode
}

export interface VoicePreset {
  readonly id: string
  readonly name: string
  readonly instructions: string
  readonly createdAt: number
  readonly updatedAt: number
}

export interface VoicePresetInput {
  readonly name?: string
  readonly instructions?: string
}

interface VoiceProfileRow {
  active_voice_id?: string | null
  enabled?: number | boolean | null
  speech_mode?: string | null
}

interface VoicePresetRow {
  id: string
  name: string
  instructions: string
  created_at: number | string
  updated_at: number | string
}

/** 播报时机只认两个值；库里出现脏数据时回退到边生成边播。 */
function normalizeSpeechMode(value: unknown): VoiceSpeechMode {
  return String(value ?? '').trim() === 'whole' ? 'whole' : 'stream'
}

function cleanInstructions(value: unknown): string {
  return String(value ?? '').replace(/\u0000/g, '').trim().slice(0, MAX_VOICE_INSTRUCTIONS)
}

function requireInstructions(value: unknown): string {
  const instructions = cleanInstructions(value)
  if (!instructions) throw new EabError(EC.VALIDATION, '请填写声音描述')
  return instructions
}

function cleanName(value: unknown): string {
  return String(value ?? '').replace(/\u0000/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_VOICE_NAME)
}

/** 每个员工一个稳定种子；换公司、换账号都会得到不同音色。 */
export function voiceSeedOf(companyId: string, userId: string): number {
  const digest = createHash('sha256').update(`${companyId}:${userId}`).digest()
  const seed = digest.readUInt32BE(0) & 0x7fffffff
  return seed || 1
}

function rowToPreset(row: VoicePresetRow): VoicePreset {
  return {
    id: row.id,
    name: row.name,
    instructions: row.instructions,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export async function listVoicePresets(
  store: RelationalStore,
  companyId: string,
  userId: string,
): Promise<VoicePreset[]> {
  const rows = await store.query<VoicePresetRow>(
    `SELECT id, name, instructions, created_at, updated_at
       FROM user_voice_presets
      WHERE company_id = ? AND user_id = ?
      ORDER BY updated_at DESC, created_at DESC`,
    [companyId, userId],
  )
  return rows.map(rowToPreset)
}

async function getVoicePreset(
  store: RelationalStore,
  companyId: string,
  userId: string,
  id: string,
): Promise<VoicePreset | null> {
  if (!id || id === DEFAULT_VOICE_ID) return null
  const rows = await store.query<VoicePresetRow>(
    `SELECT id, name, instructions, created_at, updated_at
       FROM user_voice_presets
      WHERE company_id = ? AND user_id = ? AND id = ?
      LIMIT 1`,
    [companyId, userId, id],
  )
  return rows[0] ? rowToPreset(rows[0]) : null
}

async function uniqueName(
  store: RelationalStore,
  companyId: string,
  userId: string,
  requested: string,
  excludeId?: string,
): Promise<string> {
  const base = requested || '我的声音'
  for (let index = 1; index <= 50; index += 1) {
    const suffix = index === 1 ? '' : ` ${index}`
    const candidate = `${base.slice(0, MAX_VOICE_NAME - suffix.length)}${suffix}`
    const exists = await store.query<{ n: number }>(
      `SELECT 1 AS n FROM user_voice_presets
        WHERE company_id = ? AND user_id = ? AND lower(name) = lower(?)
          AND id <> ?
        LIMIT 1`,
      [companyId, userId, candidate, excludeId ?? ''],
    )
    if (exists.length === 0) return candidate
  }
  return `${base.slice(0, MAX_VOICE_NAME - 5)} ${randomUUID().slice(0, 4)}`
}

/** 只读当前员工配置；没有记录时返回系统默认，不自动插行。 */
export async function resolveVoiceProfile(
  store: RelationalStore,
  companyId: string,
  userId: string,
): Promise<VoiceProfile> {
  const rows = await store.query<VoiceProfileRow>(
    `SELECT active_voice_id, enabled, speech_mode
       FROM user_voice_profiles
      WHERE company_id = ? AND user_id = ?
      LIMIT 1`,
    [companyId, userId],
  )
  const row = rows[0]
  const activeVoiceId = String(row?.active_voice_id || DEFAULT_VOICE_ID)
  const preset = await getVoicePreset(store, companyId, userId, activeVoiceId)
  return {
    voice: DEFAULT_VOICE,
    activeVoiceId: preset ? activeVoiceId : DEFAULT_VOICE_ID,
    instructions: preset ? preset.instructions : DEFAULT_VOICE_INSTRUCTIONS,
    enabled: row?.enabled == null ? DEFAULT_VOICE_ENABLED : row.enabled === true || Number(row.enabled) !== 0,
    speechMode: normalizeSpeechMode(row?.speech_mode),
    seed: voiceSeedOf(companyId, userId),
  }
}

async function writeProfile(
  store: RelationalStore,
  companyId: string,
  userId: string,
  input: { activeVoiceId: string; enabled: boolean },
): Promise<void> {
  await store.execute(
    `INSERT INTO user_voice_profiles (company_id, user_id, voice, instructions, enabled, active_voice_id, updated_at)
     VALUES (?, ?, ?, '', ?, ?, ?)
     ON CONFLICT(company_id, user_id) DO UPDATE SET
       voice = excluded.voice,
       instructions = '',
       enabled = excluded.enabled,
       active_voice_id = excluded.active_voice_id,
       updated_at = excluded.updated_at`,
    [
      companyId,
      userId,
      DEFAULT_VOICE,
      input.enabled ? 1 : 0,
      input.activeVoiceId,
      Date.now(),
    ],
  )
}

/**
 * 部分更新个人配置。未传字段沿用当前值。
 * activeVoiceId 只能是系统默认或当前员工已保存的声音方案。
 */
export async function saveVoiceProfile(
  store: RelationalStore,
  companyId: string,
  userId: string,
  patch: VoiceProfilePatch,
): Promise<VoiceProfile> {
  return store.transaction(async (tx) => {
    const current = await resolveVoiceProfile(tx, companyId, userId)
    const activeVoiceId = patch.activeVoiceId === undefined ? current.activeVoiceId : String(patch.activeVoiceId).trim()
    if (
      activeVoiceId !== DEFAULT_VOICE_ID &&
      !(await getVoicePreset(tx, companyId, userId, activeVoiceId))
    ) {
      throw new EabError(EC.VALIDATION, '没有找到这个声音方案', { details: { activeVoiceId } })
    }
    const enabled = patch.enabled === undefined ? current.enabled : patch.enabled === true
    const speechMode =
      patch.speechMode === undefined ? current.speechMode : normalizeSpeechMode(patch.speechMode)
    if (patch.speechMode !== undefined && speechMode !== patch.speechMode) {
      throw new EabError(EC.VALIDATION, 'speechMode 只能是 stream 或 whole', {
        details: { speechMode: patch.speechMode },
      })
    }
    await writeProfile(tx, companyId, userId, { activeVoiceId, enabled })
    if (speechMode !== current.speechMode || patch.speechMode !== undefined) {
      await tx.execute(
        `UPDATE user_voice_profiles SET speech_mode = ? WHERE company_id = ? AND user_id = ?`,
        [speechMode, companyId, userId],
      )
    }
    return resolveVoiceProfile(tx, companyId, userId)
  })
}

export async function createVoicePreset(
  store: RelationalStore,
  companyId: string,
  userId: string,
  input: VoicePresetInput,
): Promise<VoiceProfile> {
  const now = Date.now()
  const instructions = requireInstructions(input.instructions)
  return store.transaction(async (tx) => {
    const name = await uniqueName(tx, companyId, userId, cleanName(input.name))
    const id = `vp_${randomUUID()}`
    await tx.execute(
      `INSERT INTO user_voice_presets (id, company_id, user_id, name, instructions, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, companyId, userId, name, instructions, now, now],
    )
    const current = await resolveVoiceProfile(tx, companyId, userId)
    await writeProfile(tx, companyId, userId, { activeVoiceId: id, enabled: current.enabled })
    return resolveVoiceProfile(tx, companyId, userId)
  })
}

export async function updateVoicePreset(
  store: RelationalStore,
  companyId: string,
  userId: string,
  id: string,
  input: VoicePresetInput,
): Promise<VoiceProfile> {
  return store.transaction(async (tx) => {
    const current = await getVoicePreset(tx, companyId, userId, id)
    if (!current) throw new EabError(EC.NOT_FOUND, '没有找到这个声音方案')
    const now = Date.now()
    const name =
      input.name === undefined
        ? current.name
        : await uniqueName(tx, companyId, userId, cleanName(input.name), id)
    const instructions =
      input.instructions === undefined ? current.instructions : requireInstructions(input.instructions)
    await tx.execute(
      `UPDATE user_voice_presets
          SET name = ?, instructions = ?, updated_at = ?
        WHERE company_id = ? AND user_id = ? AND id = ?`,
      [name, instructions, now, companyId, userId, id],
    )
    return resolveVoiceProfile(tx, companyId, userId)
  })
}

export async function deleteVoicePreset(
  store: RelationalStore,
  companyId: string,
  userId: string,
  id: string,
): Promise<VoiceProfile> {
  return store.transaction(async (tx) => {
    const existing = await getVoicePreset(tx, companyId, userId, id)
    if (!existing) throw new EabError(EC.NOT_FOUND, '没有找到这个声音方案')
    const current = await resolveVoiceProfile(tx, companyId, userId)
    await tx.execute(
      `DELETE FROM user_voice_presets WHERE company_id = ? AND user_id = ? AND id = ?`,
      [companyId, userId, id],
    )
    if (current.activeVoiceId === id) {
      await writeProfile(tx, companyId, userId, { activeVoiceId: DEFAULT_VOICE_ID, enabled: current.enabled })
    }
    return resolveVoiceProfile(tx, companyId, userId)
  })
}

export interface VoiceView {
  id: string
  name: string
  instructions: string
  builtin: boolean
  active: boolean
}

/** 默认配置对外只给前端需要的字段，seed 不外泄。 */
export function voiceProfileView(profile: VoiceProfile, presets: VoicePreset[] = []): {
  enabled: boolean
  activeVoiceId: string
  instructions: string
  speechMode: VoiceSpeechMode
  voices: VoiceView[]
} {
  const voices: VoiceView[] = [
    {
      id: DEFAULT_VOICE_ID,
      name: DEFAULT_VOICE_NAME,
      instructions: DEFAULT_VOICE_INSTRUCTIONS,
      builtin: true,
      active: profile.activeVoiceId === DEFAULT_VOICE_ID,
    },
    ...presets.map((preset) => ({
      id: preset.id,
      name: preset.name,
      instructions: preset.instructions,
      builtin: false,
      active: profile.activeVoiceId === preset.id,
    })),
  ]
  return {
    enabled: profile.enabled,
    activeVoiceId: profile.activeVoiceId,
    instructions: profile.instructions,
    speechMode: profile.speechMode,
    voices,
  }
}
