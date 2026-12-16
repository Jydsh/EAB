/**
 * 项目文件操作的统一入口。
 *
 * 新项目绑定桌面设备，所有文件操作经 desktopBridge 派给客户端电脑执行；
 * 未绑定设备的历史项目继续使用服务端本机目录，保持兼容。
 */
import { createHash } from 'node:crypto'
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative } from 'node:path'
import { EC, EabError } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import type { LocalProject } from '../local-project.js'
import {
  isSensitiveLocalPath,
  listLocalProjectEntries,
  localProjectRelPath,
  resolveLocalProjectPath,
} from '../local-project.js'
import { readTextFileRange, searchWorkspaceText, type TextRangeResult, type TextSearchResult } from '../workspace/workspace-text.js'
import { applyWorkspaceTextEdits, buildWorkspaceEditDiff, type WorkspaceEditDiff, type WorkspaceTextEdit } from '../routes/workspace.js'
import type { DesktopFileOp } from '../desktop/desktop-bridge.js'

/**
 * 台账要的「改前 / 改后」指纹：sha256 十六进制。
 *
 * 只在服务端亲自读写到内容的路径上算（本机目录项目、云空间文件）；
 * 走桌面桥写盘的项目拿不到原文，留空表示未知，不拿 size 之类的近似值冒充。
 */
export function contentDigest(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
}

function bridge(deps: ServerDeps) {
  if (!deps.desktopBridge) {
    throw new EabError(EC.CONFLICT, '服务端未启用桌面文件桥')
  }
  return deps.desktopBridge
}

function bridgeFailure(message: string): never {
  throw new EabError(EC.CONFLICT, message, {
    hint: '请保持安装 EAB 桌面端的电脑开机并打开应用；项目的本地路径只存在于那台电脑。',
  })
}

function assertBridgeProject(project: LocalProject, companyId: string, userId: string): string {
  if (!project.deviceId) bridgeFailure('当前项目没有绑定桌面设备')
  if (!companyId || !userId) bridgeFailure('当前账号状态无效')
  return project.deviceId
}

/** 创建项目时在客户端校验目录；返回值是该电脑上的真实路径。 */
export async function describeDesktopRoot(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  rootPath: string,
): Promise<{ rootPath: string; rootRealPath: string; name: string }> {
  const data = await bridge(deps).call<{ rootPath: string; rootRealPath: string; name: string }>(
    companyId,
    userId,
    deviceId,
    'describeRoot',
    '',
    { path: rootPath },
    20_000,
  )
  if (!data?.rootRealPath) throw new EabError(EC.VALIDATION, '桌面端没有返回有效项目目录')
  return data
}

export async function listProjectEntries(
  deps: ServerDeps,
  project: LocalProject,
  companyId: string,
  userId: string,
  rawPath: unknown,
  options: { depth?: number; limit?: number } = {},
): Promise<{ path: string; entries: unknown[]; truncated: boolean; total: number }> {
  if (!project.deviceId) return listLocalProjectEntries(project, rawPath, options)
  return bridge(deps).call(
    companyId,
    userId,
    assertBridgeProject(project, companyId, userId),
    'list',
    project.id,
    {
      path: String(rawPath ?? ''),
      depth: options.depth,
      limit: options.limit,
      allowSensitive: project.allowSensitive,
    },
    20_000,
  )
}

export async function readProjectText(
  deps: ServerDeps,
  project: LocalProject,
  companyId: string,
  userId: string,
  rawPath: unknown,
  options: { offset?: number; limit?: number; preferLocalDisk?: boolean } = {},
): Promise<TextRangeResult & { path: string }> {
  if (project.deviceId && !options.preferLocalDisk) {
    const data = await bridge(deps).call<TextRangeResult & { path: string }>(
      companyId,
      userId,
      assertBridgeProject(project, companyId, userId),
      'read',
      project.id,
      {
        path: String(rawPath ?? ''),
        offset: options.offset,
        limit: options.limit,
        allowSensitive: project.allowSensitive,
      },
      30_000,
    )
    if (!data?.path) throw new EabError(EC.INTERNAL, '桌面端读取结果缺少路径')
    return data
  }
  const target = resolveLocalProjectPath(project, rawPath)
  if (!existsSync(target)) throw new EabError(EC.NOT_FOUND, `项目文件不存在：${String(rawPath ?? '')}`)
  if (!statSync(target).isFile()) throw new EabError(EC.VALIDATION, 'project.read 只能读取文件')
  const range = readTextFileRange(target, options)
  return { ...range, path: localProjectRelPath(project, target) }
}

export async function searchProjectText(
  deps: ServerDeps,
  project: LocalProject,
  companyId: string,
  userId: string,
  rawPath: unknown,
  options: {
    query: string
    maxResults?: number
    regex?: boolean
    caseSensitive?: boolean
    skipPath?: (relPath: string) => boolean
  },
): Promise<TextSearchResult & { project: string }> {
  if (project.deviceId) {
    const data = await bridge(deps).call<TextSearchResult>(
      companyId,
      userId,
      assertBridgeProject(project, companyId, userId),
      'search',
      project.id,
      {
        path: String(rawPath ?? ''),
        query: options.query,
        maxResults: options.maxResults,
        regex: options.regex,
        caseSensitive: options.caseSensitive,
        allowSensitive: project.allowSensitive,
      },
      60_000,
    )
    return { ...data, project: project.name } as TextSearchResult & { project: string }
  }
  const target = resolveLocalProjectPath(project, rawPath ?? '')
  if (!existsSync(target)) throw new EabError(EC.NOT_FOUND, `项目路径不存在：${String(rawPath ?? '')}`)
  const search = searchWorkspaceText(project.rootRealPath, target, {
    ...options,
    skipPath: options.skipPath ?? ((relPath) => isSensitiveLocalPath(relPath)),
  })
  return { ...search, project: project.name } as TextSearchResult & { project: string }
}

export async function writeProjectText(
  deps: ServerDeps,
  project: LocalProject,
  companyId: string,
  userId: string,
  rawPath: string,
  text: string,
  options: { opId?: string } = {},
): Promise<{ path: string; size: number; created: boolean; overwritten: boolean; beforeHash?: string; afterHash?: string; undoId?: string }> {
  assertWritableTextFile(rawPath, text)
  if (project.deviceId) {
    return bridge(deps).call(
      companyId,
      userId,
      assertBridgeProject(project, companyId, userId),
      'write',
      project.id,
      {
        path: rawPath,
        text,
        mode: project.mode,
        allowSensitive: project.allowSensitive,
        opId: options.opId,
      },
      30_000,
    )
  }
  if (project.mode === 'read_only') throw new EabError(EC.FORBIDDEN, '当前项目是只读模式')
  const target = resolveLocalProjectPath(project, rawPath)
  if (existsSync(target) && !statSync(target).isFile()) {
    throw new EabError(EC.VALIDATION, '目标路径已经是目录')
  }
  const existed = existsSync(target)
  // 改前指纹要在写之前取：覆盖写会把原文冲掉，事后补不出来。
  const beforeHash = existed ? contentDigest(readFileSync(target)) : ''
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text, 'utf8')
  return {
    path: localProjectRelPath(project, target),
    size: Buffer.byteLength(text, 'utf8'),
    created: !existed,
    overwritten: existed,
    beforeHash,
    afterHash: contentDigest(Buffer.from(text, 'utf8')),
  }
}

export async function editProjectText(
  deps: ServerDeps,
  project: LocalProject,
  companyId: string,
  userId: string,
  rawPath: string,
  edits: readonly WorkspaceTextEdit[],
  options: { opId?: string } = {},
): Promise<{
  path: string
  size: number
  changes: number
  matchedEdits: number
  edited: true
  diff: WorkspaceEditDiff
  /** 改前 / 改后 sha256；桌面桥写盘的项目拿不到原文，字段缺省。 */
  beforeHash?: string
  afterHash?: string
  /** 每处改动的起始行（1 基）；桌面端算得出就带上，算不出为空。 */
  regions?: Array<{ index: number; line: number }>
  undoId?: string
}> {
  if (project.deviceId) {
    const data = await bridge(deps).call<{
      path: string
      size: number
      changes: number
      matchedEdits: number
      edited: true
      regions?: Array<{ index: number; line: number }>
      undoId?: string
    }>(
      companyId,
      userId,
      assertBridgeProject(project, companyId, userId),
      'edit',
      project.id,
      {
        path: rawPath,
        edits,
        mode: project.mode,
        allowSensitive: project.allowSensitive,
        opId: options.opId,
      },
      30_000,
    )
    return { ...data, diff: buildWorkspaceEditDiff(edits) }
  }
  if (project.mode === 'read_only') throw new EabError(EC.FORBIDDEN, '当前项目是只读模式')
  const target = resolveLocalProjectPath(project, rawPath)
  if (!existsSync(target)) throw new EabError(EC.NOT_FOUND, '要修改的文件不存在', { hint: '新文件请先用 project.write 创建' })
  if (!statSync(target).isFile()) throw new EabError(EC.VALIDATION, 'project.edit 只能修改文件')
  const source = readFileSync(target, 'utf8')
  if (Buffer.byteLength(source, 'utf8') > 5 * 1024 * 1024) {
    throw new EabError(EC.VALIDATION, '文件超过 5 MB，暂不支持局部编辑')
  }
  // 服务端自己写盘时同样算一遍起始行，口径与桌面端一致：替换前的偏移换行数 + 1。
  const regions = edits.map((edit, index) => {
    const at = source.indexOf(String(edit.find ?? ''))
    return { index, line: at < 0 ? 0 : source.slice(0, at).split('\n').length }
  })
  const applied = applyWorkspaceTextEdits(source, edits)
  writeFileSync(target, applied.text, 'utf8')
  return {
    path: localProjectRelPath(project, target),
    size: Buffer.byteLength(applied.text, 'utf8'),
    ...applied,
    edited: true,
    regions,
    diff: buildWorkspaceEditDiff(edits),
    beforeHash: contentDigest(source),
    afterHash: contentDigest(applied.text),
  }
}

/** 统计一棵树的文件数与总字节；只用于删除目录时回报「里面有多少东西」，不参与裁剪判断。 */
function measureLocalTree(rootPath: string): { files: number; bytes: number } {
  let files = 0
  let bytes = 0
  let guard = 0
  const stack = [rootPath]
  while (stack.length && guard < 20_000) {
    guard += 1
    const dir = stack.pop() as string
    let items: Array<{ name: string; isDirectory: () => boolean }> = []
    try {
      items = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const item of items) {
      const full = join(dir, item.name)
      if (item.isDirectory()) {
        stack.push(full)
        continue
      }
      files += 1
      try {
        bytes += statSync(full).size
      } catch {
        // 统计不到大小不影响删除。
      }
    }
  }
  return { files, bytes }
}

export async function deleteProjectEntry(
  deps: ServerDeps,
  project: LocalProject,
  companyId: string,
  userId: string,
  rawPath: unknown,
  options: { opId?: string } = {},
): Promise<{
  path: string
  deleted: true
  type: 'file' | 'dir'
  files: number
  size: number
  undoId?: string
}> {
  const value = String(rawPath ?? '').trim()
  if (!value) throw new EabError(EC.VALIDATION, 'path 不能为空')
  if (project.deviceId) {
    return bridge(deps).call<{
      path: string
      deleted: true
      type: 'file' | 'dir'
      files: number
      size: number
      undoId?: string
    }>(
      companyId,
      userId,
      assertBridgeProject(project, companyId, userId),
      'delete',
      project.id,
      {
        path: value,
        mode: project.mode,
        allowSensitive: project.allowSensitive,
        opId: options.opId,
      },
      30_000,
    )
  }
  if (project.mode === 'read_only') throw new EabError(EC.FORBIDDEN, '当前项目是只读模式')
  const target = resolveLocalProjectPath(project, value)
  if (!existsSync(target)) throw new EabError(EC.NOT_FOUND, `项目文件不存在：${value}`)
  const info = statSync(target)
  if (info.isDirectory()) {
    // 服务端本机项目（未绑设备）没有桌面端的变更集，删了撤不回，所以这里直接递归删，
    // 由调用方按 undoId 缺失去决定界面上要不要说「可撤回」。
    if (target === project.rootRealPath) throw new EabError(EC.VALIDATION, '项目根目录不能删除')
    const measured = measureLocalTree(target)
    rmSync(target, { recursive: true, force: true })
    return {
      path: localProjectRelPath(project, target),
      deleted: true,
      type: 'dir',
      files: measured.files,
      size: measured.bytes,
      undoId: undefined,
    }
  }
  unlinkSync(target)
  return { path: localProjectRelPath(project, target), deleted: true, type: 'file', files: 0, size: info.size }
}

/**
 * 项目内新建目录。绑定设备时由桌面端在那台电脑上建，路径不离开客户端。
 *
 * 已经存在的同名目录按「本来就在」返回，不报错：界面连点两次不该看到红色失败。
 */
export async function makeProjectDir(
  deps: ServerDeps,
  project: LocalProject,
  companyId: string,
  userId: string,
  rawPath: unknown,
  options: { opId?: string } = {},
): Promise<{ path: string; name: string; type: 'dir'; created: boolean; existed: boolean; undoId?: string }> {
  const value = String(rawPath ?? '').trim()
  if (!value) throw new EabError(EC.VALIDATION, 'path 不能为空')
  if (project.mode === 'read_only') throw new EabError(EC.FORBIDDEN, '当前项目是只读模式')
  if (project.deviceId) {
    return bridge(deps).call(
      companyId,
      userId,
      assertBridgeProject(project, companyId, userId),
      'mkdir',
      project.id,
      {
        path: value,
        mode: project.mode,
        allowSensitive: project.allowSensitive,
        opId: options.opId,
      },
      20_000,
    )
  }
  const target = resolveLocalProjectPath(project, value)
  if (existsSync(target)) {
    if (!statSync(target).isDirectory()) throw new EabError(EC.CONFLICT, `同一层已经有同名文件：${value}`)
    return { path: localProjectRelPath(project, target), name: basename(target), type: 'dir', created: false, existed: true }
  }
  mkdirSync(target, { recursive: true })
  return { path: localProjectRelPath(project, target), name: basename(target), type: 'dir', created: true, existed: false }
}

/**
 * 项目内改名：只换最后一段名字，不移动位置；默认不覆盖同名条目。
 * 绑定设备时由桌面端执行，Windows 上被 Office 占用会明确报「被占用」。
 */
export async function renameProjectEntry(
  deps: ServerDeps,
  project: LocalProject,
  companyId: string,
  userId: string,
  rawPath: unknown,
  newName: unknown,
  options: { opId?: string } = {},
): Promise<{ from: string; to: string; name: string; type: 'file' | 'dir'; renamed: boolean; undoId?: string }> {
  const value = String(rawPath ?? '').trim()
  const name = String(newName ?? '').trim()
  if (!value) throw new EabError(EC.VALIDATION, 'path 不能为空')
  if (!name) throw new EabError(EC.VALIDATION, '新名字不能为空')
  if (name.length > 255) throw new EabError(EC.VALIDATION, '名字过长')
  if (name === '.' || name === '..') throw new EabError(EC.VALIDATION, '这个名字不能用')
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name)) {
    throw new EabError(EC.VALIDATION, '名字里不能带 \\ / : * ? " < > | 这些字符')
  }
  if (project.mode === 'read_only') throw new EabError(EC.FORBIDDEN, '当前项目是只读模式')
  if (project.deviceId) {
    return bridge(deps).call(
      companyId,
      userId,
      assertBridgeProject(project, companyId, userId),
      'rename',
      project.id,
      {
        path: value,
        name,
        mode: project.mode,
        allowSensitive: project.allowSensitive,
        opId: options.opId,
      },
      20_000,
    )
  }
  const source = resolveLocalProjectPath(project, value)
  if (!existsSync(source)) throw new EabError(EC.NOT_FOUND, `项目文件不存在：${value}`)
  const target = join(dirname(source), name)
  if (target === source) {
    const info = statSync(source)
    return {
      from: localProjectRelPath(project, source),
      to: localProjectRelPath(project, target),
      name,
      type: info.isDirectory() ? 'dir' : 'file',
      renamed: false,
    }
  }
  if (existsSync(target)) throw new EabError(EC.CONFLICT, `同一层已经有「${name}」了`, { hint: '改名默认不覆盖，换个名字再试。' })
  const info = statSync(source)
  renameSync(source, target)
  return {
    from: localProjectRelPath(project, source),
    to: localProjectRelPath(project, target),
    name,
    type: info.isDirectory() ? 'dir' : 'file',
    renamed: true,
  }
}

function pathInsideDir(dir: string, target: string): boolean {
  const rel = relative(dir, target)
  return rel === '' || (!rel.startsWith('..') && !rel.includes(':'))
}

/**
 * 项目内移动：名字不变，把条目搬到项目里另一个目录（空串代表项目根）。
 *
 * 绑定设备时由桌面端执行：同盘 rename 进变更集可撤回一次，跨盘退化成复制后删原件、
 * 这次不给撤回。不允许把文件夹搬进它自己或它的子目录，默认不覆盖同名条目。
 */
export async function moveProjectEntry(
  deps: ServerDeps,
  project: LocalProject,
  companyId: string,
  userId: string,
  rawPath: unknown,
  rawToDir: unknown,
  options: { opId?: string } = {},
): Promise<{
  from: string
  to: string
  name: string
  type: 'file' | 'dir'
  moved: boolean
  files: number
  size: number
  crossDisk?: boolean
  unchanged?: boolean
  undoId?: string
}> {
  const value = String(rawPath ?? '').trim()
  if (!value) throw new EabError(EC.VALIDATION, 'path 不能为空')
  if (project.mode === 'read_only') throw new EabError(EC.FORBIDDEN, '当前项目是只读模式')
  const toDir = String(rawToDir ?? '').trim()
  if (project.deviceId) {
    return bridge(deps).call(
      companyId,
      userId,
      assertBridgeProject(project, companyId, userId),
      'move',
      project.id,
      {
        path: value,
        to: toDir,
        mode: project.mode,
        allowSensitive: project.allowSensitive,
        opId: options.opId,
      },
      30_000,
    )
  }
  const source = resolveLocalProjectPath(project, value)
  if (!existsSync(source)) throw new EabError(EC.NOT_FOUND, `项目文件不存在：${value}`)
  const destDir = resolveLocalProjectPath(project, toDir)
  if (!existsSync(destDir)) throw new EabError(EC.NOT_FOUND, `目标文件夹不存在：${toDir || '项目根目录'}`)
  if (!statSync(destDir).isDirectory()) throw new EabError(EC.VALIDATION, `目标不是文件夹：${toDir}`)
  const info = statSync(source)
  if (destDir === source || pathInsideDir(source, destDir)) {
    throw new EabError(EC.VALIDATION, '不能把文件夹移动到它自己或它的子文件夹里')
  }
  const name = basename(source)
  const target = join(destDir, name)
  const type: 'file' | 'dir' = info.isDirectory() ? 'dir' : 'file'
  if (target === source || dirname(source) === destDir) {
    return {
      from: localProjectRelPath(project, source),
      to: localProjectRelPath(project, source),
      name,
      type,
      moved: false,
      unchanged: true,
      files: 0,
      size: info.size,
    }
  }
  if (existsSync(target)) {
    throw new EabError(EC.CONFLICT, `目标文件夹里已经有「${name}」了`, { hint: '移动默认不覆盖，先改名或换个目标文件夹。' })
  }
  if (isSensitiveLocalPath(localProjectRelPath(project, target))) {
    throw new EabError(EC.FORBIDDEN, `敏感文件默认不可访问：${name}`)
  }
  let crossDisk = false
  try {
    renameSync(source, target)
  } catch (error) {
    if (String((error as NodeJS.ErrnoException)?.code ?? '') !== 'EXDEV') throw error
    crossDisk = true
    if (type === 'dir') cpSync(source, target, { recursive: true, errorOnExist: true, force: false })
    else cpSync(source, target)
    rmSync(source, { recursive: true, force: true })
  }
  const measured = type === 'dir' ? measureLocalTree(target) : { files: 0, bytes: info.size }
  return {
    from: localProjectRelPath(project, source),
    to: localProjectRelPath(project, target),
    name,
    type,
    moved: true,
    files: measured.files,
    size: measured.bytes,
    ...(crossDisk ? { crossDisk: true } : {}),
  }
}

/** 二进制文档：Office 内核要的是完整字节，不能按 utf8 读。 */
export interface ProjectBinary {
  path: string
  name: string
  size: number
  updatedAt: number
  buffer: Buffer
}

const MAX_BINARY_BYTES = 50 * 1024 * 1024

/**
 * 读项目内的二进制文件。
 *
 * 绑定设备时经桌面桥（`readBinary`）读那台电脑上的真实字节；未绑定设备的
 * 历史项目直接读服务端本机目录，保持与 `readProjectText` 一致的双路径。
 */
export async function readProjectBinary(
  deps: ServerDeps,
  project: LocalProject,
  companyId: string,
  userId: string,
  rawPath: string,
  options: { preferLocalDisk?: boolean } = {},
): Promise<ProjectBinary> {
  if (project.deviceId && !options.preferLocalDisk) {
    const data = await bridge(deps).call<{
      path: string
      name: string
      size: number
      updatedAt: number
      base64: string
    }>(
      companyId,
      userId,
      assertBridgeProject(project, companyId, userId),
      'readBinary',
      project.id,
      { path: rawPath, allowSensitive: project.allowSensitive },
      60_000,
    )
    if (!data?.path) throw new EabError(EC.INTERNAL, '桌面端二进制读取结果缺少路径')
    return { ...data, buffer: Buffer.from(data.base64 ?? '', 'base64') }
  }
  const target = resolveLocalProjectPath(project, rawPath)
  if (!existsSync(target)) throw new EabError(EC.NOT_FOUND, `项目文件不存在：${rawPath}`)
  const info = statSync(target)
  if (!info.isFile()) throw new EabError(EC.VALIDATION, '只能读取文件')
  if (info.size > MAX_BINARY_BYTES) throw new EabError(EC.VALIDATION, '文件超过 50 MB，请改用下载或分段工具')
  return {
    path: localProjectRelPath(project, target),
    name: basename(target),
    size: info.size,
    updatedAt: info.mtimeMs,
    buffer: readFileSync(target),
  }
}

/** 写回项目内的二进制文件；先落临时文件再原子改名，避免半个文档。 */
export async function writeProjectBinary(
  deps: ServerDeps,
  project: LocalProject,
  companyId: string,
  userId: string,
  rawPath: string,
  buffer: Buffer,
  options: { opId?: string } = {},
): Promise<{ path: string; name: string; size: number; created: boolean; overwritten: boolean; updatedAt: number; undoId?: string }> {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new EabError(EC.VALIDATION, '写回内容为空，拒绝覆盖原文件')
  }
  if (buffer.length > MAX_BINARY_BYTES) throw new EabError(EC.VALIDATION, '文件超过 50 MB，暂不支持直接写回')
  if (project.mode === 'read_only') throw new EabError(EC.FORBIDDEN, '当前项目是只读模式')
  if (project.deviceId) {
  return bridge(deps).call(
      companyId,
      userId,
      assertBridgeProject(project, companyId, userId),
      'writeBinary',
      project.id,
      {
        path: rawPath,
        base64: buffer.toString('base64'),
        mode: project.mode,
        allowSensitive: project.allowSensitive,
        opId: options.opId,
      },
      60_000,
    )
  }
  const target = resolveLocalProjectPath(project, rawPath)
  if (existsSync(target) && !statSync(target).isFile()) {
    throw new EabError(EC.VALIDATION, '目标路径已经是目录')
  }
  const existed = existsSync(target)
  mkdirSync(dirname(target), { recursive: true })
  const temp = `${target}.part-${process.pid}-${Date.now()}`
  try {
    writeFileSync(temp, buffer)
    renameSync(temp, target)
  } catch (error) {
    try {
      if (existsSync(temp)) unlinkSync(temp)
    } catch {
      // 临时文件残留不影响原文件。
    }
    const code = String((error as NodeJS.ErrnoException)?.code ?? '')
    if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
      throw new EabError(EC.CONFLICT, `文件正被其他程序占用，写回失败：${rawPath}`, {
        hint: '请先在 Word / Excel / WPS 里关闭这个文件再试。',
      })
    }
    throw new EabError(EC.INTERNAL, `写回失败：${error instanceof Error ? error.message : String(error)}`)
  }
  return {
    path: localProjectRelPath(project, target),
    name: basename(target),
    size: buffer.length,
    created: !existed,
    overwritten: existed,
    updatedAt: statSync(target).mtimeMs,
  }
}

/** 文件体检结果：大小、时间、是否被 Office 占着。 */
export interface EntryStat {
  path: string
  name: string
  type: 'file' | 'dir'
  size: number
  updatedAt: number
  createdAt: number
  /** 被其他程序占用（Word/Excel 开着）时为 true——这时候强写会失败。 */
  locked: boolean
  scope: 'project' | 'machine'
  relPath?: string
}

/**
 * 判断文件是否被占用：以读写方式抢一次句柄，抢不到才算被占。
 *
 * 只用于「先看一眼再动手」的体检，不参与任何写入决策；真正的写入仍然靠
 * `writeProjectBinary` / `writeMachineBinary` 自己的 EPERM/EBUSY 报错兜底。
 */
function isPathLocked(target: string): boolean {
  let fd: number | null = null
  try {
    fd = openSync(target, 'r+')
    return false
  } catch (error) {
    const code = String((error as NodeJS.ErrnoException)?.code ?? '')
    return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // 探测句柄关不掉不影响结论。
      }
    }
  }
}

/** 项目内文件/目录的体检；绑定设备时由桌面端算，路径不会离开那台电脑。 */
export async function statProjectEntry(
  deps: ServerDeps,
  project: LocalProject,
  companyId: string,
  userId: string,
  rawPath: unknown,
): Promise<EntryStat> {
  if (project.deviceId) {
    const data = await bridge(deps).call<Omit<EntryStat, 'scope'>>(
      companyId,
      userId,
      assertBridgeProject(project, companyId, userId),
      'stat',
      project.id,
      { path: String(rawPath ?? ''), allowSensitive: project.allowSensitive },
      20_000,
    )
    return { ...data, scope: 'project' }
  }
  if (isSensitiveLocalPath(String(rawPath ?? ''))) {
    throw new EabError(EC.FORBIDDEN, `敏感文件默认不可访问：${String(rawPath ?? '')}`)
  }
  const target = resolveLocalProjectPath(project, rawPath)
  if (!existsSync(target)) {
    throw new EabError(EC.NOT_FOUND, `项目文件不存在：${String(rawPath ?? '')}`)
  }
  const info = statSync(target)
  return {
    path: target,
    name: basename(target),
    type: info.isDirectory() ? 'dir' : 'file',
    size: info.size,
    updatedAt: info.mtimeMs,
    createdAt: info.birthtimeMs || info.mtimeMs,
    locked: info.isFile() ? isPathLocked(target) : false,
    scope: 'project',
    relPath: localProjectRelPath(project, target),
  }
}

/** 机器级（项目外）绝对路径的体检，必须经桌面端。 */
export async function statMachineEntry(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  absPath: string,
): Promise<EntryStat> {
  const device = assertMachineDevice(deviceId)
  const data = await bridge(deps).call<Omit<EntryStat, 'scope'>>(
    companyId,
    userId,
    device,
    'fsStat',
    '',
    { path: absPath },
    20_000,
  )
  return { ...data, scope: 'machine' }
}

export interface MachineDirEntry {
  name: string
  path: string
  type: 'dir' | 'file' | 'other'
  size: number
  updatedAt: number
}

export interface MachineDirListing {
  path: string
  parent: string | null
  entries: MachineDirEntry[]
  total: number
  truncated: boolean
  hiddenSensitive: number
}

export interface MachineTextRead {
  path: string
  name: string
  size: number
  text: string
  encoding: string
  offsetBytes: number
  readBytes: number
  truncated: boolean
  nextOffsetBytes: number | null
}

/** 机器级（项目外）列目录：模型动手前先看清现场，比 fs.search 猜关键词可靠。 */
export async function listMachineDirEntries(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  absPath: string,
  options: { limit?: number } = {},
): Promise<MachineDirListing> {
  const device = assertMachineDevice(deviceId)
  const data = await bridge(deps).call<MachineDirListing>(
    companyId,
    userId,
    device,
    'fsList',
    '',
    { path: absPath, limit: options.limit },
    20_000,
  )
  if (!Array.isArray(data?.entries)) throw new EabError(EC.INTERNAL, '桌面端没有返回目录内容')
  return data
}

/** 机器级（项目外）读文本：按字节窗口读，适合日志、csv 这类先看头部再决定要不要全读的文件。 */
export async function readMachineTextFile(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  absPath: string,
  options: { offsetBytes?: number; maxBytes?: number } = {},
): Promise<MachineTextRead> {
  const device = assertMachineDevice(deviceId)
  const data = await bridge(deps).call<MachineTextRead>(
    companyId,
    userId,
    device,
    'fsReadText',
    '',
    { path: absPath, offsetBytes: options.offsetBytes, maxBytes: options.maxBytes },
    30_000,
  )
  if (typeof data?.text !== 'string') throw new EabError(EC.INTERNAL, '桌面端读取结果缺少正文')
  return data
}

/** 机器级：打包。输出路径必须在固定磁盘内，且不能放进被打包的目录。 */
export async function archiveMachinePathEntry(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  from: string,
  to: string,
  options: { overwrite?: boolean; opId?: string } = {},
): Promise<{ path: string; name: string; format: string; size: number; undoId?: string; undoable: boolean }> {
  const device = assertMachineDevice(deviceId)
  return bridge(deps).call(
    companyId,
    userId,
    device,
    'fsArchive',
    '',
    { from, to, overwrite: options.overwrite === true, opId: options.opId },
    180_000,
  )
}

/** 机器级：解压。条目路径逃逸由桌面端逐条校验，服务端不二次解释压缩包。 */
export async function unpackMachineArchive(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  from: string,
  to: string | undefined,
  options: { opId?: string } = {},
): Promise<{ path: string; archive: string; files: number; entries: number; undoId?: string; undoable: boolean }> {
  const device = assertMachineDevice(deviceId)
  return bridge(deps).call(
    companyId,
    userId,
    device,
    'fsUnpack',
    '',
    { from, to, opId: options.opId },
    180_000,
  )
}

/**
 * 机器级（项目外）绝对路径的读写。
 *
 * 路径边界由桌面端的 `assertMachinePath` 判定：只允许固定磁盘、排除系统目录。
 * 服务端永远不直接读本机绝对路径 —— 那会把网页用户的文件暴露给服务端进程。
 */export async function readMachineBinary(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  absPath: string,
): Promise<ProjectBinary> {
  const device = assertMachineDevice(deviceId)
  const data = await bridge(deps).call<{
    path: string
    name: string
    size: number
    updatedAt: number
    base64: string
  }>(companyId, userId, device, 'fsReadBinary', '', { path: absPath }, 60_000)
  return { ...data, buffer: Buffer.from(data.base64 ?? '', 'base64') }
}

export async function writeMachineBinary(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  absPath: string,
  buffer: Buffer,
  options: { opId?: string } = {},
): Promise<{ path: string; name: string; size: number; created: boolean; overwritten: boolean; updatedAt: number; undoId?: string }> {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new EabError(EC.VALIDATION, '写回内容为空，拒绝覆盖原文件')
  }
  if (buffer.length > MAX_BINARY_BYTES) throw new EabError(EC.VALIDATION, '文件超过 50 MB，暂不支持直接写回')
  const device = assertMachineDevice(deviceId)
  return bridge(deps).call(
    companyId,
    userId,
    device,
    'fsWriteBinary',
    '',
    { path: absPath, base64: buffer.toString('base64'), opId: options.opId },
    60_000,
  )
}

/** 改名/移动；默认不覆盖同名文件。 */
export async function renameMachineEntry(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  from: string,
  to: string,
  options: { overwrite?: boolean } = {},
): Promise<{ from: string; to: string; name: string; type: string; renamed: true }> {
  const device = assertMachineDevice(deviceId)
  return bridge(deps).call(
    companyId,
    userId,
    device,
    'fsRename',
    '',
    { from, to, overwrite: options.overwrite === true },
    60_000,
  )
}

/** 删除到 EAB 回收站（桌面端本地），不是永久删除。 */
export async function trashMachineEntry(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  absPath: string,
  options: { opId?: string } = {},
): Promise<{ path: string; trashed: true; size: number; trashPath: string; manifestPath: string; undoId?: string }> {
  const device = assertMachineDevice(deviceId)
  return bridge(deps).call(
    companyId,
    userId,
    device,
    'fsTrash',
    '',
    { path: absPath, opId: options.opId },
    60_000,
  )
}

/**
 * 撤回一次桌面端改动。
 *
 * 只认桌面端记下的变更编号：那里的备份文件才是真实内容，
 * 服务端没有任何可用来“假装恢复”的副本。
 */
export async function undoDesktopChange(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  opId: string,
): Promise<{
  opId: string
  restored: Array<{ kind: string; path: string; note?: string }>
  failed: Array<{ kind: string; path: string; reason: string }>
  alreadyUndone: boolean
  undoable?: boolean
}> {
  const device = assertMachineDevice(deviceId)
  const value = String(opId ?? '').trim()
  if (!value) throw new EabError(EC.VALIDATION, '撤回需要 opId（就是写入结果里的 undoId）')
  return bridge(deps).call(companyId, userId, device, 'undo', '', { opId: value }, 60_000)
}

/** 批量操作预演：只校验与列清单，不动磁盘。 */
export async function planMachineBatch(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  ops: unknown[],
  options: { overwrite?: boolean } = {},
): Promise<{
  items: Array<Record<string, unknown>>
  total: number
  ready: number
  conflicts: number
  preview: true
  wrote: false
}> {
  const device = assertMachineDevice(deviceId)
  return bridge(deps).call(
    companyId,
    userId,
    device,
    'fsPlan',
    '',
    { ops, overwrite: options.overwrite === true },
    120_000,
  )
}

/** 批量落盘：一条失败自动回滚整批，整批共用一个 undoId。 */
export async function applyMachineBatch(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  ops: unknown[],
  options: { overwrite?: boolean; opId?: string } = {},
): Promise<{
  applied: Array<Record<string, unknown>>
  total: number
  undoId?: string
  undoable: boolean
  wrote: true
}> {
  const device = assertMachineDevice(deviceId)
  return bridge(deps).call(
    companyId,
    userId,
    device,
    'fsBatch',
    '',
    { ops, overwrite: options.overwrite === true, opId: options.opId },
    300_000,
  )
}

function assertMachineDevice(deviceId: string): string {
  const value = String(deviceId ?? '').trim()
  if (!value) {
    throw new EabError(EC.CONFLICT, '当前对话没有绑定桌面电脑，读不了项目外的本机文件', {
      hint: '请在 EAB 桌面端打开这个对话，或把文件放进当前本地项目后再操作。',
    })
  }
  return value
}

export function assertWritableTextFile(rawPath: string, text: string): void {
  const value = String(rawPath ?? '').trim()
  if (!value) throw new EabError(EC.VALIDATION, 'path 不能为空')
  if (Buffer.byteLength(text, 'utf8') > 5 * 1024 * 1024) {
    throw new EabError(EC.VALIDATION, '单文件最大 5 MB，超过时请拆分')
  }
  const ext = extname(value).toLowerCase()
  if (['.doc', '.docx', '.docm', '.xls', '.xlsx', '.xlsm', '.ppt', '.pptx', '.pptm'].includes(ext)) {
    throw new EabError(EC.VALIDATION, `project.write 不支持直接生成二进制 ${ext} 文件`, {
      hint: '改已有文档用 office.read_outline / office.replace 传项目相对路径；新建文档请用文本格式，或用 office.insert 在模板副本上补内容。',
    })
  }
}

/**
 * 模式 B 路径引用派发：把会话临时引用根上的文件操作桥接到对应桌面端。
 * projectId 槽位复用为 conversationId；桌面端先查正式项目绑定，再查会话临时引用根。
 * 服务端不读原文，只校验归属会话/设备后透传，真正的路径边界在桌面端收口。
 */
export async function callLocalRefOp<T = unknown>(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  deviceId: string,
  conversationId: string,
  op: DesktopFileOp,
  args: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<T> {
  if (!companyId || !userId) bridgeFailure('当前账号状态无效')
  if (!String(deviceId || '').trim()) bridgeFailure('本地引用缺少归属设备')
  if (!String(conversationId || '').trim()) bridgeFailure('本地引用缺少会话标识')
  return bridge(deps).call<T>(companyId, userId, deviceId, op, conversationId, args, timeoutMs, 'file')
}
