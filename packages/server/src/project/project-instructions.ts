/**
 * 本地项目的项目级指令文件（对标 Codex 的 `AGENTS.md`）。
 *
 * 规矩写在仓库里比写在项目设置里更耐用：换人、换机器、版本回滚都跟着仓库走。
 * 读取顺序 `EAB.md` → `.eab/instructions.md`，只取第一个存在的；内容截到 8000 字，
 * 和项目档案里手写的要求合并注入系统提示，两者都在时各自带小标题。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { EC, EabError } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import type { LocalProject } from '../local-project.js'
import type { ActiveSpace } from '../space.js'
import { readProjectText } from './project-files.js'

/** 项目根下的指令文件名，按优先级排列。 */
export const PROJECT_INSTRUCTIONS_FILES = ['EAB.md', '.eab/instructions.md'] as const
/** 注入上限：再长就不是“规矩”而是文档了，读进来只会挤占上下文。 */
export const PROJECT_INSTRUCTIONS_MAX_CHARS = 8000
/** 单文件读取上限；超过就当没有，避免有人把整本手册塞进来。 */
const MAX_FILE_BYTES = 128 * 1024

type LocalSpace = Extract<ActiveSpace, { kind: 'local' }>

function localProjectOf(space: LocalSpace): LocalProject {
  return {
    id: space.id,
    name: space.name,
    origin: 'local',
    rootPath: space.root,
    rootRealPath: space.root,
    mode: space.mode,
    allowSensitive: space.allowSensitive,
    deviceId: space.deviceId,
    instructions: space.instructions,
    cloudRefs: space.cloudRefs,
    createdAt: 0,
    updatedAt: 0,
    lastUsedAt: null,
  }
}

interface InstructionFile {
  file: string
  text: string
}

/**
 * 找一个项目里的指令文件。
 *
 * 项目绑了电脑时走文件桥（服务端看不到那台机器的磁盘）；没绑就看服务端本机目录。
 * 读不到一律当“没有”，不因为一个说明文件把整轮对话打断——它只是锦上添花。
 */
async function readInstructionFile(
  deps: ServerDeps,
  space: LocalSpace,
  owner: { companyId: string; userId: string },
): Promise<InstructionFile | null> {
  const project = localProjectOf(space)
  for (const file of PROJECT_INSTRUCTIONS_FILES) {
    try {
      if (space.deviceId) {
        const range = await readProjectText(deps, project, owner.companyId, owner.userId, file, { limit: 400 })
        const text = String(range.text ?? '').trim()
        if (text) return { file, text: text.slice(0, PROJECT_INSTRUCTIONS_MAX_CHARS) }
        continue
      }
      const target = join(space.root, file)
      if (!existsSync(target)) continue
      const info = statSync(target)
      if (!info.isFile() || info.size > MAX_FILE_BYTES) continue
      const text = readFileSync(target, 'utf8').trim()
      if (text) return { file, text: text.slice(0, PROJECT_INSTRUCTIONS_MAX_CHARS) }
    } catch (error) {
      // 设备离线、文件被锁、权限不足：都按“这轮没有项目指令文件”处理。
      if (error instanceof EabError && error.code === EC.VALIDATION) continue
      continue
    }
  }
  return null
}

/**
 * 把项目档案里的说明和项目根的指令文件合成为本轮的项目指令。
 *
 * 顺序有讲究：档案里写的是“这个项目是谁、做到什么程度”，文件里写的是“怎么干活”，
 * 后者更接近操作规程，放后面模型更容易照着执行。
 */
export async function localProjectInstructions(
  deps: ServerDeps,
  space: LocalSpace,
  owner: { companyId: string; userId: string },
): Promise<string> {
  const fromProfile = String(space.instructions ?? '').trim()
  const fromFile = await readInstructionFile(deps, space, owner)
  if (!fromFile) return fromProfile
  if (!fromProfile) return fromFile.text
  return `[项目档案]\n${fromProfile}\n\n[项目根 ${fromFile.file}]\n${fromFile.text}`
}
