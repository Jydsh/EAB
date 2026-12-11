/**
 * 桌面端本地项目文件服务。
 *
 * 这段代码运行在安装 EAB 桌面端的电脑上，是项目目录的唯一真实访问点。
 * 服务端只发相对路径任务，根目录由桌面端自己的绑定表解析，避免被服务端或网页
 * 诱导读取任意绝对路径。所有操作都会再做一次 realpath 边界校验和敏感文件拦截。
 */
import {
  accessSync,
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { readdir as readdirAsync, stat as statAsync } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  buildArchiveBuffer,
  extractArchive,
  readArchiveEntries,
  readArchiveFile,
} from './archive-codec.mjs'

const MAX_PATH_LENGTH = 500
const MAX_LIST_LIMIT = 1000
const MAX_BINARY_BYTES = 50 * 1024 * 1024
const MAX_WRITE_BYTES = 5 * 1024 * 1024
const MAX_EDIT_ITEMS = 50
const MAX_READ_LINES = 2000
const MAX_READ_BYTES = 50 * 1024
const MAX_READ_LINE_CHARS = 2000
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024
const MAX_SEARCH_FILES = 2000
const MAX_SEARCH_RESULTS = 100

const BLOCKED_ROOT_NAMES = new Set([
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\programdata',
  'c:\\recovery',
  'c:\\boot',
  'c:\\system volume information',
  'c:\\users',
  'c:\\',
])
const HEAVY_DIRS = new Set([
  '.git', '.svn', '.hg', 'node_modules', '.venv', 'venv', '__pycache__', '.next', '.nuxt',
  'dist', 'build', 'target', '.gradle', '.idea', '.vs', 'coverage', 'logs',
])
const SENSITIVE_NAMES = new Set([
  '.env', '.env.local', '.env.production', '.env.development', '.npmrc', '.pypirc', '.netrc',
  '.git-credentials', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'credentials.json',
])
const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore'])
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.log', '.xml', '.yaml', '.yml',
  '.ini', '.conf', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.scss', '.sass', '.less',
  '.html', '.htm', '.sql', '.py', '.sh', '.ps1', '.bat', '.go', '.rs', '.java', '.kt', '.kts',
  '.c', '.h', '.cpp', '.cc', '.cxx', '.hpp', '.cs', '.rb', '.php', '.swift', '.scala', '.dart',
  '.lua', '.r', '.pl', '.ex', '.exs', '.clj', '.fs', '.fsx', '.vue', '.svelte', '.astro',
  '.graphql', '.gql', '.proto', '.gradle', '.groovy', '.properties', '.toml', '.cmake', '.tex',
  '.bib', '.hcl', '.tf', '.tfvars', '.nix', '.zig', '.nim', '.sol', '.asm', '.s', '.m', '.mm',
])
const TEXT_FILE_NAMES = new Set([
  'dockerfile', 'makefile', 'cmakelists.txt', '.gitignore', '.dockerignore', '.editorconfig',
  'readme', 'license', '.prettierrc', '.eslintrc', '.babelrc', '.gitattributes',
])
const OFFICE_BINARY_EXTENSIONS = new Set([
  '.doc', '.docx', '.docm', '.xls', '.xlsx', '.xlsm', '.ppt', '.pptx', '.pptm',
])

export class LocalProjectFsError extends Error {
  constructor(status, message, hint = '') {
    super(message)
    this.name = 'LocalProjectFsError'
    this.status = status
    this.hint = hint
  }
}

function fail(status, message, hint = '') {
  throw new LocalProjectFsError(status, message, hint)
}

function normalizeRel(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
}

/** 归一化本地绝对路径：统一分隔符为 `/`、盘符小写，去掉结尾分隔符；空输入返回空串。 */
export function normalizeLocalPath(rawPath) {
  const trimmed = String(rawPath ?? '').trim()
  if (!trimmed) return ''
  const normalized = trimmed.replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  if (/^[a-zA-Z]:/.test(normalized)) {
    return normalized[0].toLowerCase() + normalized.slice(1)
  }
  return normalized
}

/** 一组本地绝对路径的最长公共祖先目录；空列表或跨盘符返回空串。 */
export function commonAncestorDir(paths) {
  const list = (Array.isArray(paths) ? paths : []).map(normalizeLocalPath).filter(Boolean)
  if (list.length === 0) return ''
  const split = (p) => p.split('/').filter(Boolean)
  let common = split(list[0])
  for (const next of list.slice(1)) {
    const parts = split(next)
    let length = 0
    const limit = Math.min(common.length, parts.length)
    while (length < limit && common[length] === parts[length]) length += 1
    common = common.slice(0, length)
    if (common.length === 0) break
  }
  if (common.length === 0) return ''
  return common.join('/')
}

function isSensitivePath(value) {
  const clean = normalizeRel(value).toLowerCase()
  const parts = clean.split('/').filter(Boolean)
  if (parts.some((part) => part === '.ssh' || part === '.aws')) return true
  const name = parts.at(-1) ?? ''
  if (SENSITIVE_NAMES.has(name)) return true
  if (name.startsWith('.env.')) return true
  if (name.startsWith('service-account') && name.endsWith('.json')) return true
  return SENSITIVE_EXTENSIONS.has(extname(name))
}

function isTextEditablePath(value) {
  const name = basename(String(value ?? '')).toLowerCase()
  return TEXT_FILE_NAMES.has(name) || name.startsWith('.env') || TEXT_EXTENSIONS.has(extname(name))
}

function pathInside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function safeRealpath(target) {
  try {
    return realpathSync(target)
  } catch {
    return null
  }
}

/** 注册/选择项目时校验根目录；盘符根与系统目录直接拒绝。 */
export function describeRoot(rawPath) {
  const trimmed = String(rawPath ?? '').trim()
  if (!trimmed) fail('validation', '请选择项目文件夹')
  if (trimmed.length > MAX_PATH_LENGTH) fail('validation', '项目路径过长')
  if (!isAbsolute(trimmed)) fail('validation', '项目路径必须是绝对路径')
  const rootPath = resolve(trimmed)
  let info
  try {
    info = statSync(rootPath)
  } catch {
    fail('not_found', `文件夹不存在或无法访问：${rootPath}`)
  }
  if (!info.isDirectory()) fail('validation', '项目路径必须是文件夹，不能是文件')
  const rootRealPath = realpathSync(rootPath)
  const normalized = rootRealPath.toLowerCase().replace(/[\\/]+$/, '')
  const driveRoot = /^[a-z]:$/i.test(normalized)
  if (driveRoot || BLOCKED_ROOT_NAMES.has(normalized)) {
    fail('validation', '不能把磁盘根目录或系统目录登记为项目；请选择具体的项目文件夹')
  }
  if (normalized === 'c:\\users') {
    fail('validation', '不能把整个用户目录登记为项目；请选择其中的具体项目文件夹')
  }
  try {
    accessSync(rootRealPath, constants.W_OK)
  } catch {
    fail('validation', '这个文件夹当前不可写，无法作为项目目录')
  }
  return { rootPath, rootRealPath, name: basename(rootRealPath) }
}

function resolveInRoot(rootRealPath, rawPath, allowSensitive) {
  const value = String(rawPath ?? '').trim() || '.'
  if (value.length > MAX_PATH_LENGTH) fail('validation', '路径过长')
  if (!allowSensitive && isSensitivePath(value)) fail('forbidden', `敏感文件默认不可访问：${value}`)
  const root = safeRealpath(rootRealPath) ?? rootRealPath
  let candidate
  if (value === '.' || value === './') {
    candidate = root
  } else if (isAbsolute(value)) {
    candidate = resolve(value)
    if (!pathInside(root, candidate)) fail('forbidden', '路径必须位于当前项目目录内')
  } else {
    candidate = resolve(root, normalizeRel(value))
  }
  if (!pathInside(root, candidate)) fail('forbidden', '路径必须位于当前项目目录内')
  if (existsSync(candidate)) {
    const real = safeRealpath(candidate)
    if (!real || !pathInside(root, real)) fail('forbidden', '路径必须位于当前项目目录内')
  } else {
    let parent = dirname(candidate)
    for (let index = 0; index < 32; index += 1) {
      if (existsSync(parent)) {
        const real = safeRealpath(parent)
        if (!real || !pathInside(root, real)) fail('forbidden', '路径必须位于当前项目目录内')
        break
      }
      const next = dirname(parent)
      if (next === parent) break
      parent = next
    }
  }
  return { target: candidate, root }
}

function toRel(root, target) {
  const rel = relative(root, target).replace(/\\/g, '/')
  return rel === '' ? '' : rel
}

export function listEntries(rootRealPath, rawPath, options = {}) {
  const allowSensitive = Boolean(options.allowSensitive)
  const { target, root } = resolveInRoot(rootRealPath, rawPath, allowSensitive)
  if (!existsSync(target)) fail('not_found', `项目路径不存在：${String(rawPath ?? '')}`)
  if (!statSync(target).isDirectory()) fail('validation', '只能列出文件夹')
  const depth = Math.min(3, Math.max(0, Math.trunc(Number(options.depth ?? 1))))
  const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(Number(options.limit ?? 300))))
  const entries = []
  let total = 0
  let truncated = false
  const walk = (dir, level) => {
    let list
    try {
      list = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    const sorted = [...list].sort((left, right) => {
      if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1
      return left.name.localeCompare(right.name, 'zh-CN')
    })
    for (const item of sorted) {
      if (entries.length >= limit) {
        truncated = true
        return
      }
      if (item.isSymbolicLink()) continue
      if (!allowSensitive && isSensitivePath(item.name)) continue
      const abs = join(dir, item.name)
      const rel = toRel(root, abs)
      const isDir = item.isDirectory()
      total += 1
      if (isDir) {
        entries.push({ name: item.name, path: rel, type: 'dir', size: 0, updatedAt: 0 })
        if (level < depth && !HEAVY_DIRS.has(item.name.toLowerCase())) walk(abs, level + 1)
      } else if (item.isFile()) {
        let size = 0
        let updatedAt = 0
        try {
          const info = statSync(abs)
          size = info.size
          updatedAt = info.mtimeMs
        } catch {
          // 单文件元信息失败不影响列表
        }
        entries.push({ name: item.name, path: rel, type: 'file', size, updatedAt })
      }
      if (truncated) return
    }
  }
  walk(target, 0)
  return { path: target === root ? '' : toRel(root, target), entries, truncated, total }
}

function countLines(text) {
  if (!text) return 0
  const lines = text.split(/\r\n|\r|\n/)
  if (text.endsWith('\n') || text.endsWith('\r')) lines.pop()
  return lines.length
}

export function readText(rootRealPath, rawPath, options = {}) {
  const allowSensitive = Boolean(options.allowSensitive)
  const { target, root } = resolveInRoot(rootRealPath, rawPath, allowSensitive)
  if (!existsSync(target)) fail('not_found', `项目文件不存在：${String(rawPath ?? '')}`)
  if (!statSync(target).isFile()) fail('validation', 'project.read 只能读取文件')
  const info = statSync(target)
  if (info.size > 50 * 1024 * 1024) fail('validation', '文件超过 50 MB，请改用下载或分段工具')
  const source = readFileSync(target, 'utf8')
  const totalLines = countLines(source)
  const offset = Math.max(1, Math.trunc(Number(options.offset ?? 1)))
  if (offset > Math.max(1, totalLines)) fail('validation', `offset 超过总行数 ${totalLines}`)
  const limit = Math.min(MAX_READ_LINES, Math.max(1, Math.trunc(Number(options.limit ?? MAX_READ_LINES))))
  const lines = source.split(/\r\n|\r|\n/)
  const endLine = Math.min(totalLines, offset + limit - 1)
  const picked = lines.slice(offset - 1, endLine)
  let text = ''
  let truncatedByBytes = false
  let longLines = 0
  for (const [index, line] of picked.entries()) {
    const clipped = line.length > MAX_READ_LINE_CHARS
    if (clipped) longLines += 1
    const current = clipped ? `${line.slice(0, MAX_READ_LINE_CHARS)}…` : line
    const next = `${current}${index < picked.length - 1 ? '\n' : ''}`
    if (Buffer.byteLength(text + next, 'utf8') > MAX_READ_BYTES) {
      truncatedByBytes = true
      break
    }
    text += next
  }
  const nextOffset = endLine >= totalLines ? null : endLine + 1
  return {
    path: toRel(root, target),
    size: info.size,
    text,
    startLine: offset,
    endLine: Math.min(totalLines, offset + Math.max(1, text.split('\n').length) - 1),
    totalLines,
    truncated: Boolean(nextOffset),
    truncatedByBytes,
    longLines,
    nextOffset,
    mode: 'lines',
  }
}

export function searchText(rootRealPath, rawPath, options = {}) {
  const allowSensitive = Boolean(options.allowSensitive)
  const query = String(options.query ?? '')
  if (!query) fail('validation', 'query 不能为空')
  const { target, root } = resolveInRoot(rootRealPath, rawPath, allowSensitive)
  if (!existsSync(target)) fail('not_found', `项目路径不存在：${String(rawPath ?? '')}`)
  const regex = Boolean(options.regex)
  const caseSensitive = Boolean(options.caseSensitive)
  const maxResults = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.trunc(Number(options.maxResults ?? 30))))
  let pattern
  if (regex) {
    try {
      pattern = new RegExp(query, caseSensitive ? '' : 'i')
    } catch (error) {
      fail('validation', `正则表达式无效：${String(error?.message || error)}`)
    }
  }
  const matches = []
  const nameMatches = []
  let filesScanned = 0
  let total = 0
  let truncated = false
  const deadline = Date.now() + 30_000
  const visit = (targetDir) => {
    if (matches.length >= maxResults || Date.now() > deadline) {
      truncated = true
      return
    }
    let list
    try {
      list = readdirSync(targetDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of list) {
      if (matches.length >= maxResults || filesScanned >= MAX_SEARCH_FILES || Date.now() > deadline) {
        truncated = true
        return
      }
      if (item.isSymbolicLink()) continue
      if (!allowSensitive && isSensitivePath(item.name)) continue
      const abs = join(targetDir, item.name)
      if (item.isDirectory()) {
        if (!HEAVY_DIRS.has(item.name.toLowerCase())) visit(abs)
        continue
      }
      if (!item.isFile()) continue
      const rel = toRel(root, abs)
      try {
        const haystack = caseSensitive ? item.name : item.name.toLowerCase()
        const needle = caseSensitive ? query : query.toLowerCase()
        if (regex ? pattern.test(item.name) : haystack.includes(needle)) {
          nameMatches.push({ path: rel, name: item.name })
          total += 1
        }
      } catch {
        lowered = ''
      }
      if (matches.length >= maxResults) {
        truncated = true
        return
      }
      let info
      try {
        info = statSync(abs)
      } catch {
        continue
      }
      if (info.size > MAX_SEARCH_FILE_BYTES) continue
      const ext = extname(item.name).toLowerCase()
      if (!TEXT_EXTENSIONS.has(ext) && !TEXT_FILE_NAMES.has(item.name.toLowerCase())) continue
      filesScanned += 1
      let content
      try {
        content = readFileSync(abs, 'utf8')
      } catch {
        continue
      }
      const lines = content.split(/\r\n|\r|\n/)
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]
        let hit = false
        let column = 0
        if (regex) {
          const result = pattern.exec(line)
          hit = Boolean(result)
          column = result ? (result.index ?? 0) + 1 : 0
        } else {
          const haystack = caseSensitive ? line : line.toLowerCase()
          const needle = caseSensitive ? query : query.toLowerCase()
          const at = haystack.indexOf(needle)
          hit = at >= 0
          column = at + 1
        }
        if (!hit) continue
        matches.push({ path: rel, line: index + 1, column, text: line.slice(0, 240) })
        total += 1
        if (matches.length >= maxResults) {
          truncated = true
          return
        }
      }
    }
  }
  visit(target)
  return {
    query,
    path: target === root ? '' : toRel(root, target),
    regex,
    caseSensitive,
    count: matches.length,
    total,
    filesScanned,
    truncated,
    timeLimitHit: Date.now() > deadline,
    matches,
    nameMatches,
  }
}

export function writeText(rootRealPath, rawPath, text, options = {}) {
  const allowSensitive = Boolean(options.allowSensitive)
  if (options.mode === 'read_only') fail('forbidden', '当前项目是只读模式')
  const value = String(rawPath ?? '').trim()
  if (!value) fail('validation', 'path 不能为空')
  const ext = extname(value).toLowerCase()
  if (OFFICE_BINARY_EXTENSIONS.has(ext)) {
    fail('validation', `project.write 不支持直接生成二进制 ${ext} 文件`, '请使用文本格式或在项目里运行生成脚本。')
  }
  const source = String(text ?? '')
  if (Buffer.byteLength(source, 'utf8') > MAX_WRITE_BYTES) fail('validation', '单文件最大 5 MB，超过时请拆分')
  const { target, root } = resolveInRoot(rootRealPath, value, allowSensitive)
  if (existsSync(target) && !statSync(target).isFile()) fail('validation', '目标路径已经是目录')
  const existed = existsSync(target)
  const changeSet = openChangeSet(options)
  recordBeforeWrite(changeSet, target, 'write')
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, source, 'utf8')
  return {
    path: toRel(root, target),
    size: Buffer.byteLength(source, 'utf8'),
    created: !existed,
    overwritten: existed,
    ...undoPayload(changeSet),
  }
}

/** 统计一棵树的文件数与总字节，给「删除文件夹」的确认文案和结果用；太深就停，不无限递归。 */
function measureTree(target) {
  let files = 0
  let bytes = 0
  let guard = 0
  const stack = [target]
  while (stack.length && guard < 20_000) {
    guard += 1
    const dir = stack.pop()
    let items = []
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
        // 统计不到大小不影响删除，字节数按已知部分累加。
      }
    }
  }
  return { files, bytes, truncated: guard >= 20_000 }
}

export function deleteText(rootRealPath, rawPath, options = {}) {
  const allowSensitive = Boolean(options.allowSensitive)
  if (options.mode === 'read_only') fail('forbidden', '当前项目是只读模式')
  const value = String(rawPath ?? '').trim()
  if (!value) fail('validation', 'path 不能为空')
  const { target, root } = resolveInRoot(rootRealPath, value, allowSensitive)
  if (!existsSync(target)) fail('not_found', `项目文件不存在：${value}`)
  const info = statSync(target)
  const changeSet = openChangeSet(options)
  if (info.isDirectory()) {
    if (target === root) fail('validation', '项目根目录不能删除')
    const measured = measureTree(target)
    // 目录不能像文件那样「复制一份再删」：整棵复制既慢又占双倍空间。
    // 同盘时直接把整棵树挪进本次变更集（rename 原子、零拷贝），撤回就是再挪回来；
    // 跨盘 rename 会 EXDEV，那时只能真删，并如实告诉调用方这次撤不回。
    let stored = ''
    if (changeSet) {
      const next = join(changeSet.dir, `${Date.now().toString(36)}-${basename(target)}`)
      try {
        renameSync(target, next)
        stored = next
      } catch (error) {
        const code = String(error?.code ?? '')
        if (code !== 'EXDEV') {
          const reason =
            code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
              ? '文件夹里有文件正被其他程序占用'
              : String(error?.message || error)
          fail('conflict', `删除文件夹失败：${reason}`, '请先关闭占用这些文件的程序再试。')
        }
      }
    }
    if (stored) recordChangeEntry(changeSet, { kind: 'trash', path: target, trashPath: stored })
    else rmSync(target, { recursive: true, force: true })
    return {
      path: toRel(root, target),
      deleted: true,
      type: 'dir',
      files: measured.files,
      size: measured.bytes,
      ...(stored ? undoPayload(changeSet) : {}),
    }
  }
  recordBeforeWrite(changeSet, target, 'write')
  unlinkSync(target)
  return {
    path: toRel(root, target),
    deleted: true,
    type: 'file',
    files: 0,
    size: info.size,
    ...undoPayload(changeSet),
  }
}

/**
 * 项目内建目录。
 *
 * 与 writeText 同一条边界：路径先经 resolveInRoot 落进项目根（`..` 逃逸一律拒），
 * 只读模式直接拒。已经存在的同名目录按「本来就在」返回，不报错——树里连点两次
 * 不该看到一次红色失败。
 */
export function makeProjectDir(rootRealPath, rawPath, options = {}) {
  const allowSensitive = Boolean(options.allowSensitive)
  if (options.mode === 'read_only') fail('forbidden', '当前项目是只读模式')
  const value = String(rawPath ?? '').trim()
  if (!value) fail('validation', 'path 不能为空')
  const { target, root } = resolveInRoot(rootRealPath, value, allowSensitive)
  if (target === root) fail('validation', '已经在项目根目录')
  if (existsSync(target)) {
    if (!statSync(target).isDirectory()) fail('conflict', `同一层已经有同名文件：${basename(target)}`)
    return { path: toRel(root, target), name: basename(target), type: 'dir', created: false, existed: true }
  }
  mkdirSync(target, { recursive: true })
  return { path: toRel(root, target), name: basename(target), type: 'dir', created: true, existed: false }
}

/**
 * 项目内改名：只换最后一段名字，不移动位置。
 *
 * 默认不覆盖同名条目（整理文件时最容易踩的坑），根目录本身不允许改名。
 * Windows 上被 Word/Excel 占着会 EPERM/EBUSY，统一报「被占用」而不是报内部错误。
 */
export function renameProjectEntry(rootRealPath, rawPath, newName, options = {}) {
  const allowSensitive = Boolean(options.allowSensitive)
  if (options.mode === 'read_only') fail('forbidden', '当前项目是只读模式')
  const value = String(rawPath ?? '').trim()
  if (!value) fail('validation', 'path 不能为空')
  const name = String(newName ?? '').trim()
  if (!name) fail('validation', '新名字不能为空')
  if (name.length > 255) fail('validation', '名字过长')
  if (name === '.' || name === '..') fail('validation', '这个名字不能用')
  // 名字是最后一段，不能带路径分隔符，也不接受 Windows 保留字符。
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name)) fail('validation', '名字里不能带 \\ / : * ? " < > | 这些字符')
  const { target: source, root } = resolveInRoot(rootRealPath, value, allowSensitive)
  if (!existsSync(source)) fail('not_found', `项目文件不存在：${value}`)
  if (source === root) fail('validation', '项目根目录不能改名')
  const target = join(dirname(source), name)
  if (isSensitivePath(toRel(root, target))) fail('forbidden', `敏感文件默认不可访问：${name}`)
  const info = statSync(source)
  const from = toRel(root, source)
  const to = toRel(root, target)
  if (target === source) {
    return { from, to, name, type: info.isDirectory() ? 'dir' : 'file', renamed: false, unchanged: true }
  }
  if (existsSync(target)) fail('conflict', `同一层已经有「${name}」了`, '改名默认不覆盖，换个名字再试')
  const changeSet = openChangeSet(options)
  try {
    renameSync(source, target)
  } catch (error) {
    const code = String(error?.code ?? '')
    if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
      fail('conflict', `文件正被其他程序占用，改名失败：${basename(source)}`, '请先关闭占用它的程序再试。')
    }
    if (code === 'EXDEV') fail('conflict', '跨磁盘改名请改用移动工具', 'rename 只在同一磁盘内生效。')
    fail('internal', `改名失败：${String(error?.message || error)}`)
  }
  recordChangeEntry(changeSet, { kind: 'move', from: source, to: target })
  return {
    from,
    to,
    name,
    type: info.isDirectory() ? 'dir' : 'file',
    renamed: true,
    ...undoPayload(changeSet),
  }
}

/**
 * 项目内移动：把条目搬到项目里另一个目录下，名字不变。
 *
 * 和 rename 共用一套边界：路径先落进项目根、只读项目直接拒、默认不覆盖。
 * 同盘时 rename 原子完成并把 `from → to` 记进变更集，撤回就是再挪回去；
 * 跨盘 rename 会 EXDEV，那时退化成「复制一份、删原件」，这次不留撤回记录，
 * 也不给 undoId——不能让用户以为跨盘搬动还能一键还原。
 */
export function moveProjectEntry(rootRealPath, rawPath, rawToDir, options = {}) {
  const allowSensitive = Boolean(options.allowSensitive)
  if (options.mode === 'read_only') fail('forbidden', '当前项目是只读模式')
  const value = String(rawPath ?? '').trim()
  if (!value) fail('validation', 'path 不能为空')
  const { target: source, root } = resolveInRoot(rootRealPath, value, allowSensitive)
  if (!existsSync(source)) fail('not_found', `项目文件不存在：${value}`)
  if (source === root) fail('validation', '项目根目录不能移动')
  const toDirValue = String(rawToDir ?? '').trim()
  const { target: destDir } = resolveInRoot(rootRealPath, toDirValue, allowSensitive)
  if (!existsSync(destDir)) fail('not_found', `目标文件夹不存在：${toDirValue || '项目根目录'}`)
  if (!statSync(destDir).isDirectory()) fail('validation', `目标不是文件夹：${toDirValue}`)
  // 把自己的父目录当目标就是原地不动，按「没变」返回，界面不必报红。
  const info = statSync(source)
  if (destDir === dirname(source)) {
    return {
      from: toRel(root, source),
      to: toRel(root, source),
      name: basename(source),
      type: info.isDirectory() ? 'dir' : 'file',
      moved: false,
      unchanged: true,
    }
  }
  if (destDir === source || pathInside(source, destDir)) {
    fail('validation', '不能把文件夹移动到它自己或它的子文件夹里')
  }
  const name = basename(source)
  const target = join(destDir, name)
  if (isSensitivePath(toRel(root, target))) fail('forbidden', `敏感文件默认不可访问：${name}`)
  if (existsSync(target)) fail('conflict', `目标文件夹里已经有「${name}」了`, '移动默认不覆盖，先改名或换个目标文件夹')
  const from = toRel(root, source)
  const to = toRel(root, target)
  const changeSet = openChangeSet(options)
  let sameDisk = true
  try {
    renameSync(source, target)
  } catch (error) {
    const code = String(error?.code ?? '')
    if (code === 'EXDEV') {
      sameDisk = false
      try {
        if (info.isDirectory()) cpSync(source, target, { recursive: true, errorOnExist: true, force: false })
        else copyFileSync(source, target)
        rmSync(source, { recursive: true, force: true })
      } catch (copyError) {
        // 复制到一半失败：清掉不完整的副本，原件没动过，不留下半棵树。
        try {
          rmSync(target, { recursive: true, force: true })
        } catch {
          /* 清不掉也只能如实报错，原件仍在 */
        }
        fail('internal', `跨磁盘移动失败：${String(copyError?.message || copyError)}`)
      }
    } else if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
      fail('conflict', `文件正被其他程序占用，移动失败：${name}`, '请先关闭占用它的程序再试。')
    } else {
      fail('internal', `移动失败：${String(error?.message || error)}`)
    }
  }
  if (sameDisk) recordChangeEntry(changeSet, { kind: 'move', from: source, to: target })
  const measured = info.isDirectory() ? measureTree(target) : { files: 0, bytes: info.size }
  return {
    from,
    to,
    name,
    type: info.isDirectory() ? 'dir' : 'file',
    moved: true,
    files: measured.files,
    size: measured.bytes,
    crossDisk: !sameDisk,
    ...(sameDisk ? undoPayload(changeSet) : {}),
  }
}

/**
 * 二进制文档读原字节。
 *
 * docx/xlsx/pptx/pdf 这类文件不能按文本读，服务端的 Office 内核要的是完整字节。
 * 这里只做边界与大小校验，不猜格式；解析与校验交给调用方。
 */
export function readBinary(rootRealPath, rawPath, options = {}) {
  const allowSensitive = Boolean(options.allowSensitive)
  const { target, root } = resolveInRoot(rootRealPath, rawPath, allowSensitive)
  if (!existsSync(target)) fail('not_found', `项目文件不存在：${String(rawPath ?? '')}`)
  const info = statSync(target)
  if (!info.isFile()) fail('validation', '只能读取文件')
  if (info.size > MAX_BINARY_BYTES) fail('validation', '文件超过 50 MB，请改用下载或分段工具')
  return {
    path: toRel(root, target),
    name: basename(target),
    size: info.size,
    updatedAt: info.mtimeMs,
    base64: readFileSync(target).toString('base64'),
  }
}

/**
 * 二进制文档写回。
 *
 * 先写 `<目标>.part-<pid>-<时间戳>` 再原子改名：中途失败不会留下半个文件。
 * Word/Excel/WPS 打开着的文件在 Windows 上改名会 EPERM/EBUSY，统一报“被占用”，
 * 提示用户关掉再试，而不是把文件写坏。
 */
export function writeBinary(rootRealPath, rawPath, base64, options = {}) {
  const allowSensitive = Boolean(options.allowSensitive)
  if (options.mode === 'read_only') fail('forbidden', '当前项目是只读模式')
  const value = String(rawPath ?? '').trim()
  if (!value) fail('validation', 'path 不能为空')
  const buffer = Buffer.from(String(base64 ?? ''), 'base64')
  if (buffer.length === 0) fail('validation', '文件内容为空，拒绝覆盖原文件')
  if (buffer.length > MAX_BINARY_BYTES) fail('validation', '文件超过 50 MB，暂不支持直接写回')
  const { target, root } = resolveInRoot(rootRealPath, value, allowSensitive)
  if (existsSync(target) && !statSync(target).isFile()) fail('validation', '目标路径已经是目录')
  const changeSet = openChangeSet(options)
  recordBeforeWrite(changeSet, target, 'write')
  return {
    ...writeBinaryAtomic(target, buffer, { root, relPath: toRel(root, target) }),
    ...undoPayload(changeSet),
  }
}

/** 原子写：临时文件 → 改名；占用或失败时清掉临时文件并给出可读原因。 */
function writeBinaryAtomic(target, buffer, info = {}) {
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
      // 临时文件清不掉不影响结论：原文件没被改动。
    }
    const code = String(error?.code ?? '')
    if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
      fail('conflict', `文件正被其他程序占用，写回失败：${info.relPath ?? target}`, '请先在 Word / Excel / WPS 里关闭这个文件再试。')
    }
    fail('internal', `写回失败：${String(error?.message || error)}`)
  }
  return {
    path: info.relPath ?? target,
    name: basename(target),
    size: buffer.length,
    created: !existed,
    overwritten: existed,
    updatedAt: statSync(target).mtimeMs,
  }
}

export function editText(rootRealPath, rawPath, edits, options = {}) {
  const allowSensitive = Boolean(options.allowSensitive)
  if (options.mode === 'read_only') fail('forbidden', '当前项目是只读模式')
  if (!isTextEditablePath(rawPath)) fail('validation', '该文件类型暂不支持局部文本编辑')
  if (!Array.isArray(edits) || edits.length === 0) fail('validation', 'edits 不能为空')
  if (edits.length > MAX_EDIT_ITEMS) fail('validation', '一次最多修改 50 处')
  const { target, root } = resolveInRoot(rootRealPath, rawPath, allowSensitive)
  if (!existsSync(target)) fail('not_found', '要修改的文件不存在', '新文件请先用 project.write 创建')
  const info = statSync(target)
  if (!info.isFile()) fail('validation', 'project.edit 只能修改文件')
  if (info.size > MAX_WRITE_BYTES) fail('validation', '文件超过 5 MB，暂不支持局部编辑')
  let text = readFileSync(target, 'utf8')
  let changes = 0
  // 每处改动在原文里的起始行：界面「在第 N 行查看原文」要靠它定位，
  // 只有真正算过位置才回，算不出就留 0，不猜。
  const regions = []
  const lineAt = (offset) => String(text.slice(0, Math.max(0, offset))).split('\n').length
  for (const [index, raw] of edits.entries()) {
    const find = String(raw?.find ?? '')
    const replace = String(raw?.replace ?? '')
    if (!find) fail('validation', `第 ${index + 1} 项 find 不能为空`)
    if (find === replace) fail('validation', 'replace 与 find 相同，没有实际修改')
    const occurrence = Number(raw?.occurrence ?? 0)
    if (!Number.isInteger(occurrence) || occurrence < 0) fail('validation', 'occurrence 必须是正整数或省略')
    if (occurrence > 0) {
      let at = -1
      let from = 0
      for (let count = 0; count < occurrence; count += 1) {
        at = text.indexOf(find, from)
        if (at < 0) break
        from = at + find.length
      }
      if (at < 0) fail('validation', `第 ${occurrence} 个匹配不存在`)
      regions.push({ index, line: lineAt(at) })
      text = `${text.slice(0, at)}${replace}${text.slice(at + find.length)}`
      changes += 1
      continue
    }
    let at = text.indexOf(find)
    if (at < 0) fail('validation', '没有找到要替换的原文', 'find 必须与文件内容完全一致')
    // 全量替换会随着写回不断位移，只记第一次命中的行——那才是用户要看的「改动在哪」。
    regions.push({ index, line: lineAt(at) })
    let count = 0
    while (at >= 0) {
      text = `${text.slice(0, at)}${replace}${text.slice(at + find.length)}`
      count += 1
      at = text.indexOf(find, at + replace.length)
    }
    changes += count
  }
  const changeSet = openChangeSet(options)
  recordBeforeWrite(changeSet, target, 'write')
  writeFileSync(target, text, 'utf8')
  return {
    path: toRel(root, target),
    size: Buffer.byteLength(text, 'utf8'),
    changes,
    matchedEdits: edits.length,
    edited: true,
    regions,
    ...undoPayload(changeSet),
  }
}

/* ── 本机跨盘文件能力 ─────────────────────────────────────────────────
   上面所有操作都锁在「项目根」内；这一段是给整台电脑用的文件原语：
   按文件名搜索、新建目录、复制、移动。范围限定为 Windows 固定磁盘，
   系统目录与用户 AppData 一律拒绝，避免模型误伤系统文件和凭据。 */
const MAX_MACHINE_RESULTS = 1000
const MACHINE_SEARCH_CONCURRENCY = 8
const MACHINE_SEARCH_DEFAULT_BUDGET_MS = 8000
const MACHINE_SEARCH_MAX_BUDGET_MS = 30000
const MACHINE_COPY_MAX_ENTRIES = 20000
const MACHINE_BLOCKED_SEGMENTS = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'recovery', 'boot',
  'system volume information', '$recycle.bin', 'perflogs', 'config.msi', '$windows.~bt',
  '$windows.~ws', 'windows.old', 'appdata', 'application data', 'local settings',
  'default user', 'all users', 'documents and settings',
])
const MACHINE_BLOCKED_FILES = new Set([
  'pagefile.sys', 'hiberfil.sys', 'swapfile.sys', 'ntuser.dat', 'ntuser.ini',
])
const MACHINE_SKIP_DIRS = new Set([...HEAVY_DIRS, '.cache', 'cache', 'temp', 'tmp', 'windowsapps'])

let fixedDriveCache = { at: 0, drives: [] }

/** 本机固定磁盘（DriveType=3）。取不到时退回盘符探测，并缓存 60 秒。 */
export function listFixedDrives() {
  const now = Date.now()
  if (now - fixedDriveCache.at < 60_000 && fixedDriveCache.drives.length > 0) return fixedDriveCache.drives.slice()
  let drives = []
  if (process.platform === 'win32') {
    try {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -eq 3 } | Select-Object -ExpandProperty DeviceID',
        ],
        { encoding: 'utf8', timeout: 8000, windowsHide: true },
      )
      const found = String(out ?? '')
        .split(/\r?\n/)
        .map((line) => line.trim().toUpperCase())
        .filter((line) => /^[A-Z]:$/.test(line))
      drives = [...new Set(found)].map((letter) => `${letter}\\`)
    } catch {
      drives = []
    }
    if (drives.length === 0) {
      for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
        try {
          if (statSync(`${letter}:\\`).isDirectory()) drives.push(`${letter}:\\`)
        } catch {
          // 该盘符没有挂载，跳过
        }
      }
    }
  }
  fixedDriveCache = { at: now, drives }
  return drives.slice()
}

/** 返回拒绝原因；返回空串表示这个绝对路径允许操作。 */
function machineDeniedReason(absPath) {
  const drive = listFixedDrives().find((root) => pathInside(root, absPath))
  if (!drive) return '只能操作本机固定磁盘上的路径'
  const rel = relative(drive, absPath).replace(/\\/g, '/').toLowerCase()
  const segments = rel.split('/').filter(Boolean)
  const name = segments.at(-1) ?? ''
  if (MACHINE_BLOCKED_FILES.has(name)) return `系统文件不允许操作：${name}`
  for (const segment of segments) {
    if (MACHINE_BLOCKED_SEGMENTS.has(segment)) return `系统目录不允许访问：${segment}`
  }
  return ''
}

/** 校验并规范化一个机器级绝对路径；软链接按真实路径再查一次，防止绕过。 */
export function assertMachinePath(rawPath, options = {}) {
  const value = String(rawPath ?? '').trim()
  if (!value) fail('validation', 'path 不能为空')
  if (value.length > MAX_PATH_LENGTH) fail('validation', '路径过长')
  if (!isAbsolute(value)) fail('validation', '必须传绝对路径，例如 D:\\下载')
  const target = resolve(value)
  const denied = machineDeniedReason(target)
  if (denied) fail('forbidden', denied)
  const real = safeRealpath(target)
  if (real) {
    const realDenied = machineDeniedReason(real)
    if (realDenied) fail('forbidden', realDenied)
  }
  if (options.mustExist && !existsSync(target)) fail('not_found', `路径不存在：${target}`)
  return { target: real ?? target }
}

/**
 * 判断文件是否被别人占着（Word/Excel 打开就是这种状态）。
 *
 * 用「以读写方式抢一下句柄」来判断：能抢到就立刻关掉，抢不到（EPERM/EBUSY/EACCES）
 * 才认为被占用。只对文件做，目录不做这个探测。
 */
function isPathLocked(target, stat) {
  if (!stat.isFile()) return false
  let fd = null
  try {
    fd = openSync(target, 'r+')
    return false
  } catch (error) {
    const code = String(error?.code ?? '')
    return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // 关不掉不放眼里，文件已经探测过。
      }
    }
  }
}

function describeStat(target) {
  const info = statSync(target)
  return {
    path: target,
    name: basename(target),
    type: info.isDirectory() ? 'dir' : 'file',
    size: info.size,
    updatedAt: info.mtimeMs,
    createdAt: info.birthtimeMs || info.mtimeMs,
    locked: isPathLocked(target, info),
  }
}

export function statMachinePath(rawPath) {
  const { target } = assertMachinePath(rawPath, { mustExist: true })
  return describeStat(target)
}

const MACHINE_LIST_LIMIT = 500
const MAX_MACHINE_TEXT_BYTES = 512 * 1024

/**
 * 列本机目录（项目外绝对路径）。
 *
 * 模型处理「D:\下载 里有什么」时原先只能靠 fs.search 猜关键词，或者干脆让用户自己看。
 * 这里给一个和资源管理器一致的即时视图：目录在前、按名称排序、带大小与修改时间。
 * 敏感文件（.env、密钥）默认不列，只回一个计数——不静默吞掉，也不把名字吐给模型。
 */
export function listMachineDir(rawPath, options = {}) {
  const { target } = assertMachinePath(rawPath, { mustExist: true })
  if (!statSync(target).isDirectory()) fail('validation', 'fs.list 只能列出文件夹；看单个文件请用 fs.stat')
  const limit = Math.min(MACHINE_LIST_LIMIT, Math.max(1, Math.trunc(Number(options.limit ?? 200))))
  let list
  try {
    list = readdirSync(target, { withFileTypes: true })
  } catch (error) {
    fail('forbidden', `读不了这个文件夹：${error?.code ?? error?.message ?? 'unknown'}`)
  }
  const sorted = [...list].sort((left, right) => {
    if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1
    return left.name.localeCompare(right.name, 'zh-CN')
  })
  const entries = []
  let hiddenSensitive = 0
  let limitHit = false
  for (const item of sorted) {
    if (entries.length >= limit) {
      limitHit = true
      break
    }
    if (item.isSymbolicLink()) continue
    if (isSensitivePath(item.name)) {
      hiddenSensitive += 1
      continue
    }
    const abs = join(target, item.name)
    const type = item.isDirectory() ? 'dir' : item.isFile() ? 'file' : 'other'
    let size = 0
    let updatedAt = 0
    try {
      const info = statSync(abs)
      size = info.size
      updatedAt = info.mtimeMs
    } catch {
      // 单个条目的元信息读不到不影响整张目录
    }
    entries.push({ name: item.name, path: abs, type, size, updatedAt })
  }
  const parent = dirname(target)
  return {
    path: target,
    parent: parent === target ? null : parent,
    entries,
    total: sorted.length,
    truncated: limitHit,
    hiddenSensitive,
  }
}

/** 文本解码：先按严格 UTF-8 试，失败再按 GBK（中文 Windows 的记事本默认就是 GBK）。 */
function decodeMachineText(buffer) {
  const body = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
    ? buffer.subarray(3)
    : buffer
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(body), encoding: 'utf-8' }
  } catch {
    try {
      return { text: new TextDecoder('gbk').decode(body), encoding: 'gbk' }
    } catch {
      return { text: new TextDecoder('utf-8').decode(body), encoding: 'utf-8-lossy' }
    }
  }
}

/** 截断落在多字节字符中间时，去掉末尾那半个字，别让模型读到乱码。 */
function trimPartialUtf8(text) {
  let cut = 0
  for (let index = text.length - 1; index >= 0 && index >= text.length - 4; index -= 1) {
    const code = text.charCodeAt(index)
    if (code === 0xfffd) cut = text.length - index
    else break
  }
  return cut ? text.slice(0, text.length - cut) : text
}

/**
 * 读本机文本文件（项目外绝对路径）。
 *
 * 与 `fs.read` 的差别：这里不按行切，而是按字节窗口读，适合日志、csv、json 这类
 * 「先看头部，再决定要不要全读」的场景；二进制文件直接拒绝，不吐乱码。
 */
export function readMachineText(rawPath, options = {}) {
  const { target } = assertMachinePath(rawPath, { mustExist: true })
  const info = statSync(target)
  if (!info.isFile()) fail('validation', 'fs.read 只能读文件；看文件夹请用 fs.list')
  const maxBytes = Math.min(
    MAX_MACHINE_TEXT_BYTES,
    Math.max(1024, Math.trunc(Number(options.maxBytes ?? 256 * 1024))),
  )
  const offset = Math.max(0, Math.trunc(Number(options.offsetBytes ?? 0)))
  if (offset >= info.size && info.size > 0) fail('validation', `offsetBytes 超过文件大小 ${info.size}`)
  const length = Math.max(0, Math.min(maxBytes, info.size - offset))
  const buffer = Buffer.alloc(length)
  if (length > 0) {
    let fd = null
    try {
      fd = openSync(target, 'r')
      readSync(fd, buffer, 0, length, offset)
    } catch (error) {
      fail('forbidden', `读不了这个文件：${error?.code ?? error?.message ?? 'unknown'}`)
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // 句柄关不掉不影响已经读到的内容
        }
      }
    }
  }
  if (buffer.subarray(0, Math.min(length, 8192)).includes(0)) {
    fail(
      'validation',
      '这是二进制文件，fs.read 只读文本',
      'docx/xlsx/pptx 用 office.* 读；图片、PDF、视频用右侧预览或对应工具；压缩包先解压。',
    )
  }
  const truncated = offset + length < info.size
  const decoded = decodeMachineText(buffer)
  return {
    path: target,
    name: basename(target),
    size: info.size,
    text: truncated && decoded.encoding === 'utf-8' ? trimPartialUtf8(decoded.text) : decoded.text,
    encoding: decoded.encoding,
    offsetBytes: offset,
    readBytes: length,
    truncated,
    nextOffsetBytes: truncated ? offset + length : null,
  }
}

/** 项目内文件/目录的体检：大小、时间、是否被 Office 占用。 */
export function statProjectEntry(rootRealPath, rawPath, options = {}) {
  const value = String(rawPath ?? '').trim() || '.'
  if (isSensitivePath(value)) fail('forbidden', `敏感文件默认不可访问：${value}`)
  const { target, root } = resolveInRoot(rootRealPath, value, Boolean(options.allowSensitive))
  if (!existsSync(target)) fail('not_found', `项目文件不存在：${value}`)
  return { ...describeStat(target), relPath: toRel(root, target) }
}

export function makeMachineDir(rawPath) {
  const { target } = assertMachinePath(rawPath)
  if (existsSync(target)) {
    if (!statSync(target).isDirectory()) fail('validation', '目标已存在且不是文件夹')
    return { path: target, created: false, existed: true }
  }
  mkdirSync(target, { recursive: true })
  return { path: target, created: true, existed: false }
}

function copyTargetFor(source, target, overwrite) {
  let finalTarget = target
  if (existsSync(finalTarget) && !overwrite) fail('conflict', `目标已存在：${finalTarget}`, '需要覆盖请传 overwrite=true')
  if (existsSync(finalTarget) && overwrite) unlinkSync(finalTarget)
  mkdirSync(dirname(finalTarget), { recursive: true })
  return finalTarget
}

export function copyMachinePath(fromRaw, toRaw, options = {}) {
  const overwrite = options.overwrite === true
  const { target: source } = assertMachinePath(fromRaw, { mustExist: true })
  let { target } = assertMachinePath(toRaw)
  if (pathInside(source, target)) fail('validation', '不能把文件夹复制到它自己的子目录里')
  const info = statSync(source)
  if (info.isDirectory()) {
    // 目标是已存在的目录时，复制成它下面的同名子目录
    if (existsSync(target) && statSync(target).isDirectory()) target = join(target, basename(source))
    mkdirSync(target, { recursive: true })
    let entries = 0
    const walk = (from, to) => {
      for (const item of readdirSync(from, { withFileTypes: true })) {
        if (item.isSymbolicLink()) continue
        if (MACHINE_BLOCKED_SEGMENTS.has(item.name.toLowerCase())) continue
        const src = join(from, item.name)
        const dst = join(to, item.name)
        entries += 1
        if (entries > MACHINE_COPY_MAX_ENTRIES) fail('validation', `单次最多复制 ${MACHINE_COPY_MAX_ENTRIES} 个条目，请分批`)
        if (item.isDirectory()) {
          if (MACHINE_SKIP_DIRS.has(item.name.toLowerCase())) continue
          mkdirSync(dst, { recursive: true })
          walk(src, dst)
        } else if (item.isFile()) {
          copyFileSync(src, dst)
        }
      }
    }
    walk(source, target)
    return { from: source, to: target, type: 'dir', entries, copied: true }
  }
  const finalTarget = copyTargetFor(source, target, overwrite)
  copyFileSync(source, finalTarget)
  return { from: source, to: finalTarget, type: 'file', size: info.size, copied: true }
}

export function moveMachinePath(fromRaw, toRaw, options = {}) {
  const overwrite = options.overwrite === true
  const { target: source } = assertMachinePath(fromRaw, { mustExist: true })
  let { target } = assertMachinePath(toRaw)
  if (source === target) fail('validation', '源和目标相同，没有需要移动的内容')
  if (pathInside(source, target)) fail('validation', '不能把文件夹移动到它自己的子目录里')
  const info = statSync(source)
  const sameDrive = dirname(source).slice(0, 2).toLowerCase() === target.slice(0, 2).toLowerCase()
  if (existsSync(target)) {
    const targetInfo = statSync(target)
    if (targetInfo.isDirectory() && info.isFile()) target = join(target, basename(source))
    else if (!overwrite) fail('conflict', `目标已存在：${target}`, '需要覆盖请传 overwrite=true')
    else if (targetInfo.isFile()) unlinkSync(target)
  }
  mkdirSync(dirname(target), { recursive: true })
  const changeSet = openChangeSet(options)
  if (sameDrive) {
    try {
      renameSync(source, target)
      recordChangeEntry(changeSet, { kind: 'move', from: source, to: target })
      return { from: source, to: target, type: info.isDirectory() ? 'dir' : 'file', moved: true, mode: 'rename', ...undoPayload(changeSet) }
    } catch (error) {
      if (error?.code !== 'EXDEV' && error?.code !== 'EPERM') throw error
    }
  }
  // 跨盘或占用中：先复制再删源
  copyMachinePath(source, target, { overwrite: true })
  if (info.isDirectory()) rmSync(source, { recursive: true, force: true })
  else unlinkSync(source)
  recordChangeEntry(changeSet, { kind: 'move', from: source, to: target })
  return { from: source, to: target, type: info.isDirectory() ? 'dir' : 'file', moved: true, mode: 'copy', ...undoPayload(changeSet) }
}

/** 机器级二进制读：不绑定项目，路径同样限定在固定磁盘内并排除系统目录。 */
export function readMachineBinary(rawPath) {
  const { target } = assertMachinePath(rawPath, { mustExist: true })
  const info = statSync(target)
  if (!info.isFile()) fail('validation', '只能读取文件')
  if (info.size > MAX_BINARY_BYTES) fail('validation', '文件超过 50 MB，请改用下载或分段工具')
  return {
    path: target,
    name: basename(target),
    size: info.size,
    updatedAt: info.mtimeMs,
    base64: readFileSync(target).toString('base64'),
  }
}

/** 机器级二进制写：原子改名；文件被 Office 占用时明确报错。 */
export function writeMachineBinary(rawPath, base64, options = {}) {
  const { target } = assertMachinePath(rawPath)
  const buffer = Buffer.from(String(base64 ?? ''), 'base64')
  if (buffer.length === 0) fail('validation', '文件内容为空，拒绝覆盖原文件')
  if (buffer.length > MAX_BINARY_BYTES) fail('validation', '文件超过 50 MB，暂不支持直接写回')
  if (existsSync(target) && !statSync(target).isFile()) fail('validation', '目标路径已经是目录')
  const changeSet = openChangeSet(options)
  recordBeforeWrite(changeSet, target, 'write')
  return {
    ...writeBinaryAtomic(target, buffer, { relPath: target }),
    ...undoPayload(changeSet),
  }
}

/** 改名：同目录改名或移动；默认不覆盖，避免整理文件时把同名文件盖掉。 */
export function renameMachinePath(fromRaw, toRaw, options = {}) {
  const overwrite = options.overwrite === true
  const { target: source } = assertMachinePath(fromRaw, { mustExist: true })
  const { target } = assertMachinePath(toRaw)
  if (source === target) fail('validation', '源和目标相同，不需要改名')
  if (pathInside(source, target)) fail('validation', '不能把文件夹改名到它自己的子目录里')
  const info = statSync(source)
  if (existsSync(target) && !overwrite) {
    fail('conflict', `目标已存在：${target}`, '改名默认不覆盖；需要覆盖请传 overwrite=true')
  }
  mkdirSync(dirname(target), { recursive: true })
  const changeSet = openChangeSet(options)
  try {
    renameSync(source, target)
  } catch (error) {
    const code = String(error?.code ?? '')
    if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
      fail('conflict', `文件正被其他程序占用，改名失败：${basename(source)}`, '请先关闭占用它的程序再试。')
    }
    if (code === 'EXDEV') fail('conflict', '跨磁盘改名请改用移动工具', 'rename 只在同一磁盘内生效。')
    fail('internal', `改名失败：${String(error?.message || error)}`)
  }
  recordChangeEntry(changeSet, { kind: 'move', from: source, to: target })
  return {
    from: source,
    to: target,
    name: basename(target),
    type: info.isDirectory() ? 'dir' : 'file',
    renamed: true,
    ...undoPayload(changeSet),
  }
}

/**
 * 删除到 EAB 回收站（不是永久删除）。
 *
 * 文件移到 `<indexDir>/trash/<时间戳>-<随机>-<原名>`，并写一条 manifest 记录原路径；
 * 用户误删时能照 manifest 挪回去。整目录删除暂不支持，避免一次误删整棵目录树。
 */
export function trashMachinePath(rawPath, options = {}) {
  const { target } = assertMachinePath(rawPath, { mustExist: true })
  const info = statSync(target)
  if (!info.isFile()) fail('validation', '暂不支持删除整个文件夹，请先清空目录或逐个删除')
  const trashDir = join(indexDirFor(options.indexDir), 'trash')
  mkdirSync(trashDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const stored = join(trashDir, `${stamp}-${Math.random().toString(36).slice(2, 8)}-${basename(target)}`)
  renameSync(target, stored)
  const manifest = `${stored}.json`
  writeFileSync(
    manifest,
    JSON.stringify({ originalPath: target, size: info.size, deletedAt: Date.now() }, null, 2),
    'utf8',
  )
  const changeSet = openChangeSet(options)
  recordChangeEntry(changeSet, { kind: 'trash', path: target, trashPath: stored, manifestPath: manifest })
  return {
    path: target,
    trashed: true,
    size: info.size,
    trashPath: stored,
    manifestPath: manifest,
    ...undoPayload(changeSet),
  }
}

/* ------------------------------------------------------------------ *
 * 压缩与解压
 *
 * 自己读写 zip / tar / tar.gz（见 archive-codec.mjs），不再调系统的 tar.exe：
 * 英文 Windows 的控制台代码页是 1252，把中文文件名交给外部命令会被转成 `?`，
 * 在那种机器上打包必然失败。自己解析格式就跟代码页彻底无关，也不用用户装 7-Zip。
 * 解压前先把条目列出来逐条校验（绝对路径、`..`、盘符一律拒绝），不让压缩包把文件写到目标目录外。
 * ------------------------------------------------------------------ */

const ARCHIVE_MAX_ENTRIES = 2000

/** 按扩展名决定压缩格式；不支持的格式明确报错，不猜。 */
function archiveFormatOf(target) {
  const lower = target.toLowerCase()
  if (lower.endsWith('.zip')) return 'zip'
  if (lower.endsWith('.tar')) return 'tar'
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz'
  if (lower.endsWith('.7z') || lower.endsWith('.rar')) {
    fail('validation', '暂不支持 7z / rar 格式', '请打包成 .zip 或 .tar.gz；解压 7z / rar 也请先用 7-Zip 转成 zip。')
  }
  fail('validation', '压缩包扩展名必须是 .zip / .tar / .tar.gz', '例如 D:\\资料\\十月报告.zip')
}

/**
 * 打包：把一个文件或整个文件夹压成一个压缩包。
 *
 * 包内是干净的一层 `<名字>/…`，不含盘符和上级目录，解压到哪里都不会多出一串 `Users\...`。
 */
export function archiveMachinePath(fromRaw, toRaw, options = {}) {
  const overwrite = options.overwrite === true
  const { target: source } = assertMachinePath(fromRaw, { mustExist: true })
  const { target } = assertMachinePath(toRaw)
  const format = archiveFormatOf(target)
  const sourceInfo = statSync(source)
  if (source === target) fail('validation', '压缩包不能就是被打包的文件本身')
  if (sourceInfo.isDirectory() && pathInside(source, target)) {
    fail('validation', '压缩包不能放进被打包的文件夹里面', '请换一个输出位置。')
  }
  if (existsSync(target) && !overwrite) {
    fail('conflict', `目标已存在：${target}`, '默认不覆盖；需要覆盖请传 overwrite=true')
  }
  mkdirSync(dirname(target), { recursive: true })
  const changeSet = openChangeSet(options)
  recordBeforeWrite(changeSet, target, 'write')
  const tmp = join(dirname(target), `.eab-archive-${process.pid}-${Date.now().toString(36)}.tmp`)
  try {
    writeFileSync(tmp, buildArchiveBuffer(source, format))
    renameSync(tmp, target)
  } catch (error) {
    if (existsSync(tmp)) {
      try { rmSync(tmp, { force: true }) } catch { /* 临时文件删不掉也不影响主流程 */ }
    }
    if (String(error?.name) === 'ArchiveCodecError') {
      fail('internal', `打包失败：${error.message}`, '如果文件正被其他程序占用，请先关闭再试。')
    }
    throw error
  }
  const info = statSync(target)
  if (!info.isFile() || info.size === 0) {
    fail('internal', '压缩包没有生成成功', '目标目录可能不可写，或源文件被占用。')
  }
  return {
    path: target,
    name: basename(target),
    format,
    source,
    type: sourceInfo.isDirectory() ? 'dir' : 'file',
    size: info.size,
    totalBytes: sourceInfo.isDirectory() ? undefined : sourceInfo.size,
    updatedAt: info.mtimeMs,
    ...undoPayload(changeSet),
  }
}

/** 校验压缩包内条目：不允许绝对路径、盘符、`..` 逃逸。 */
function assertSafeArchiveEntry(entry) {
  const clean = String(entry ?? '').replace(/\\/g, '/').trim()
  if (!clean) return
  if (clean.startsWith('/')) fail('forbidden', `压缩包里有绝对路径条目：${clean}`, '为防路径逃逸，整个包拒绝解压。')
  if (/^[a-zA-Z]:/.test(clean)) fail('forbidden', `压缩包里有盘符条目：${clean}`, '为防路径逃逸，整个包拒绝解压。')
  const segments = clean.split('/').filter(Boolean)
  if (segments.some((segment) => segment === '..')) {
    fail('forbidden', `压缩包里有上级目录条目：${clean}`, '为防路径逃逸，整个包拒绝解压。')
  }
  if (clean.length > MAX_PATH_LENGTH) fail('validation', `压缩包条目路径过长：${clean.slice(0, 120)}…`)
}

/**
 * 解压：默认解到与压缩包同名的文件夹（已存在则解进去合并）。
 *
 * 解压前先列条目做逃逸校验，再逐条登记变更集——
 * 用户说“刚才解压错了”时，`fs.undo` 能把这次解出来的文件删掉，原有文件按备份还原。
 */
export function unpackMachinePath(archiveRaw, toRaw, options = {}) {
  const { target: archive } = assertMachinePath(archiveRaw, { mustExist: true })
  const archiveInfo = statSync(archive)
  if (!archiveInfo.isFile()) fail('validation', '只能解压文件，不能解压文件夹')
  const format = archiveFormatOf(archive)
  const fallback = join(dirname(archive), basename(archive).replace(/\.(zip|tar\.gz|tgz|tar)$/i, ''))
  const { target: dest } = assertMachinePath(String(toRaw ?? '').trim() || fallback)
  if (dest === archive) fail('validation', '解压目标不能就是压缩包本身')
  let buffer
  let listed
  try {
    buffer = readArchiveFile(archive)
    listed = readArchiveEntries(buffer, format)
  } catch (error) {
    if (String(error?.name) === 'ArchiveCodecError') fail('internal', `读取压缩包内容失败：${error.message}`)
    throw error
  }
  if (!listed.length) fail('validation', '这个压缩包是空的，没有可解压的内容')
  // 先校验再建目录：包不合法时连目标目录都不留。
  for (const item of listed) assertSafeArchiveEntry(item.name)
  mkdirSync(dest, { recursive: true })
  const changeSet = listed.length <= ARCHIVE_MAX_ENTRIES ? openChangeSet(options) : null
  if (changeSet) {
    for (const item of listed) {
      if (item.dir) continue
      const target = join(dest, item.name)
      if (!pathInside(dest, target) && target !== dest) {
        fail('forbidden', `压缩包条目会写到目标目录外：${item.name}`, '为防路径逃逸，整个包拒绝解压。')
      }
      recordBeforeWrite(changeSet, target, 'write')
    }
  }
  try {
    extractArchive(buffer, format, dest)
  } catch (error) {
    if (String(error?.name) === 'ArchiveCodecError') fail('internal', `解压失败：${error.message}`)
    throw error
  }
  const files = listed.filter((item) => !item.dir).length
  return {
    path: dest,
    archive,
    files,
    entries: listed.length,
    size: archiveInfo.size,
    ...undoPayload(changeSet),
    ...(changeSet ? {} : { undoable: false, undoNote: `条目超过 ${ARCHIVE_MAX_ENTRIES} 个，本次解压不留撤回快照` }),
  }
}

/* ------------------------------------------------------------------ *
 * 变更集：每次写盘前留一份可撤回的快照
 *
 * 结构：`<indexDir>/changes/<opId>/manifest.json` + 同目录 `N-<原名>` 备份。
 * 一次工具调用一个 opId（服务端生成，同一批操作用同一个 id），
 * `undoChangeSet` 按 manifest 逆序还原，彼此独立、可重复撤回。
 * 不记录内容摘要不参与校验：撤回只看“当时有没有原文件”。
 * ------------------------------------------------------------------ */

const CHANGE_KEEP_MAX = 200
/** 快照再多也不能一直占盘：超过 30 天的改动集按过期处理，总量超过预算再按最旧往前删。 */
const CHANGE_KEEP_DAYS = 30
const CHANGE_TOTAL_BYTES_MAX = 1024 * 1024 * 1024
/** 预算裁剪时至少留最近这么多批，避免一次大写入把刚做完的改动全删光。 */
const CHANGE_ALWAYS_KEEP = 20
const DAY_MS = 24 * 60 * 60 * 1000

function newChangeOpId() {
  return `chg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function changeRoot(indexDir) {
  return join(indexDir, 'changes')
}

/** 打开（或创建）一个变更集；没有索引目录时返回 null，调用方按“不可撤回”处理。 */
function openChangeSet(options = {}) {
  const indexDir = indexDirFor(options.indexDir)
  if (!indexDir) return null
  const raw = String(options.opId ?? '').trim()
  const opId = /^[\w-]{3,64}$/.test(raw) ? raw : newChangeOpId()
  const dir = join(changeRoot(indexDir), opId)
  mkdirSync(dir, { recursive: true })
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    writeFileSync(
      manifestPath,
      JSON.stringify({ opId, createdAt: Date.now(), undoneAt: null, entries: [] }, null, 2),
      'utf8',
    )
  }
  pruneChangeSets(indexDir)
  return { indexDir, opId, dir, manifestPath }
}

function readChangeManifest(manifestPath) {
  try {
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!raw || typeof raw !== 'object') return null
    if (!Array.isArray(raw.entries)) raw.entries = []
    return raw
  } catch {
    return null
  }
}

function writeChangeManifest(manifestPath, manifest) {
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
}

/**
 * 清理旧的改动集：条数、年龄、占用三条线一起管。
 *
 * - 超过 `keepMax` 批：只留最近的；
 * - 超过 `keepDays` 天没动过：按过期删（此时撤回报「已过期」，比悄悄占着盘更诚实）；
 * - 总量超过 `maxBytes`：从最旧往前删，但最近 `alwaysKeep` 批无论如何保留。
 * 清理失败不影响本次写入，也不回滚任何已写文件。
 */
export function pruneChangeSets(indexDir, options = {}) {
  const keepMax = Number(options.keepMax ?? CHANGE_KEEP_MAX)
  const keepDays = Number(options.keepDays ?? CHANGE_KEEP_DAYS)
  const maxBytes = Number(options.maxBytes ?? CHANGE_TOTAL_BYTES_MAX)
  const alwaysKeep = Number(options.alwaysKeep ?? CHANGE_ALWAYS_KEEP)
  const now = Number(options.now ?? Date.now())
  try {
    const dir = changeRoot(indexDir)
    if (!existsSync(dir)) return
    const items = readdirSync(dir, { withFileTypes: true })
      .filter((item) => item.isDirectory())
      .map((item) => {
        const full = join(dir, item.name)
        let at = 0
        let bytes = 0
        try {
          at = statSync(full).mtimeMs
          bytes = measureTreeBytes(full)
        } catch {
          at = 0
        }
        return { name: item.name, at, bytes, full }
      })
      .sort((a, b) => b.at - a.at)
    const expired = new Set(
      keepDays > 0 ? items.filter((item) => now - item.at > keepDays * DAY_MS).map((item) => item.name) : [],
    )
    // 条数、年龄先划出必删范围；预算只在这两刀之后再补刀。
    const removable = new Set(
      items.filter((item, index) => index >= keepMax || expired.has(item.name)).map((item) => item.name),
    )
    let total = items.reduce((sum, item) => sum + (removable.has(item.name) ? 0 : item.bytes), 0)
    for (const item of [...items].reverse()) {
      if (total <= maxBytes) break
      const index = items.indexOf(item)
      if (index < alwaysKeep || removable.has(item.name)) continue
      removable.add(item.name)
      total -= item.bytes
    }
    for (const item of items) {
      if (!removable.has(item.name)) continue
      rmSync(item.full, { recursive: true, force: true })
    }
  } catch {
    // 清理失败不影响本次写入。
  }
}

/** 统计一个改动集目录的总字节（含 manifest 与所有快照副本）。 */
function measureTreeBytes(dirPath) {
  let bytes = 0
  const stack = [dirPath]
  while (stack.length) {
    const dir = stack.pop()
    let items = []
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
      try {
        bytes += statSync(full).size
      } catch {
        // 统计不到大小按 0 算，不影响清理。
      }
    }
  }
  return bytes
}

/**
 * 写文件之前调用：有原文件就复制一份进变更集，返回本次条目。
 * 目标不存在时返回 `kind` 相同但 `existed:false` 的条目，撤回时改为删除。
 */
function recordBeforeWrite(changeSet, target, kind = 'write') {
  if (!changeSet) return null
  const manifest = readChangeManifest(changeSet.manifestPath) ?? { opId: changeSet.opId, entries: [] }
  const existed = existsSync(target)
  const entry = {
    kind,
    path: target,
    existed,
    size: existed ? statSync(target).size : 0,
    at: Date.now(),
  }
  if (existed) {
    const backupName = `${manifest.entries.length}-${basename(target)}`
    try {
      copyFileSync(target, join(changeSet.dir, backupName))
      entry.backup = backupName
    } catch (error) {
      // 备份失败就不声称可撤回：宁可没有撤回，也不能撤回出半个文件。
      fail('internal', `无法创建撤回快照：${String(error?.message || error)}`)
    }
  }
  manifest.entries.push(entry)
  writeChangeManifest(changeSet.manifestPath, manifest)
  return entry
}

/** 移动/改名/回收站这类“换位置”的操作，直接记前后路径。 */
function recordChangeEntry(changeSet, entry) {
  if (!changeSet) return null
  const manifest = readChangeManifest(changeSet.manifestPath) ?? { opId: changeSet.opId, entries: [] }
  manifest.entries.push({ ...entry, at: Date.now() })
  writeChangeManifest(changeSet.manifestPath, manifest)
  return entry
}

/**
 * 撤回一批改动：按记录逆序还原。
 *
 * 逐条独立尝试，一条失败不阻断其它条；返回 restored / failed 两列表，
 * 由调用方如实告诉用户哪几条没恢复，不假装全成功。
 */
export function undoChangeSet(indexDirRaw, opIdRaw) {
  const indexDir = indexDirFor(indexDirRaw)
  if (!indexDir) fail('conflict', '桌面端没有保存变更记录，无法撤回')
  const opId = String(opIdRaw ?? '').trim()
  if (!/^[\w-]{3,64}$/.test(opId)) fail('validation', '撤回需要有效的变更编号')
  const dir = join(changeRoot(indexDir), opId)
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(manifestPath)) fail('not_found', '找不到这次改动记录，可能已被清理')
  const manifest = readChangeManifest(manifestPath)
  if (!manifest) fail('internal', '改动记录已损坏，无法撤回')
  if (manifest.undoneAt) {
    return { opId, restored: [], failed: [], alreadyUndone: true, undoneAt: manifest.undoneAt }
  }
  const restored = []
  const failed = []
  const entries = [...manifest.entries].reverse()
  for (const entry of entries) {
    try {
      const kind = String(entry.kind ?? '')
      if (kind === 'write') {
        if (entry.existed && entry.backup) {
          const backupPath = join(dir, entry.backup)
          if (!existsSync(backupPath)) throw new Error('备份文件已丢失')
          mkdirSync(dirname(entry.path), { recursive: true })
          copyFileSync(backupPath, entry.path)
        } else if (existsSync(entry.path)) {
          unlinkSync(entry.path)
        }
        restored.push({ kind, path: entry.path })
      } else if (kind === 'move') {
        if (!existsSync(entry.to) && existsSync(entry.from)) {
          restored.push({ kind, path: entry.from, note: '已经在原位置' })
          continue
        }
        if (!existsSync(entry.to)) throw new Error('目标文件已不在，无法移回')
        mkdirSync(dirname(entry.from), { recursive: true })
        renameSync(entry.to, entry.from)
        restored.push({ kind, path: entry.from })
      } else if (kind === 'trash') {
        if (!entry.trashPath || !existsSync(entry.trashPath)) throw new Error('回收站里的副本已被清空')
        mkdirSync(dirname(entry.path), { recursive: true })
        renameSync(entry.trashPath, entry.path)
        if (entry.manifestPath && existsSync(entry.manifestPath)) unlinkSync(entry.manifestPath)
        restored.push({ kind, path: entry.path })
      } else {
        failed.push({ kind, path: entry.path, reason: `不认识的改动类型：${kind}` })
      }
    } catch (error) {
      failed.push({ kind: String(entry.kind ?? ''), path: entry.path ?? entry.to ?? '', reason: String(error?.message || error) })
    }
  }
  manifest.undoneAt = Date.now()
  manifest.failed = failed
  writeChangeManifest(manifestPath, manifest)
  return { opId, restored, failed, alreadyUndone: false, undoable: failed.length === 0 }
}

/** 给工具结果附上可撤回信息；没有变更集时返回空对象，不编造 undoId。 */
function undoPayload(changeSet, extra = {}) {
  if (!changeSet) return {}
  return { undoId: changeSet.opId, undoable: true, ...extra }
}

/**
 * 一批操作的预演：只校验路径与冲突，不动磁盘。
 *
 * 批量整理动辄几十个文件，“先看清单再落盘”是避免误伤的唯一稳妥做法；
 * 这里返回逐条 ok/reason，让模型把冲突一次性报给用户。
 */
export function planMachineOps(ops, options = {}) {
  if (!Array.isArray(ops) || ops.length === 0) fail('validation', 'ops 不能为空')
  if (ops.length > MAX_BATCH_OPS) fail('validation', `单批最多 ${MAX_BATCH_OPS} 条，请分批`)
  const overwrite = options.overwrite === true
  const items = []
  const targets = new Map()
  const sources = new Map()
  for (const [index, raw] of ops.entries()) {
    const op = String(raw?.op ?? 'move').trim().toLowerCase()
    try {
      if (op === 'trash') {
        const { target } = assertMachinePath(raw.path, { mustExist: true })
        const info = statSync(target)
        if (!info.isFile()) fail('validation', '回收站只收文件，目录请先清空或逐个删')
        const sourceKey = target.toLowerCase()
        const takenBy = sources.get(sourceKey)
        if (takenBy !== undefined) fail('conflict', `和第 ${takenBy + 1} 条动的是同一个文件`)
        sources.set(sourceKey, index)
        items.push({ index, op, ok: true, path: target, type: 'file', size: info.size, action: '移到 EAB 回收站' })
        continue
      }
      if (op !== 'move') fail('validation', `不支持的操作：${op || '(空)'}`)
      const { target: source } = assertMachinePath(raw.from, { mustExist: true })
      const sourceKey = source.toLowerCase()
      const takenBy = sources.get(sourceKey)
      if (takenBy !== undefined) fail('conflict', `和第 ${takenBy + 1} 条动的是同一个文件`)
      let { target } = assertMachinePath(raw.to)
      if (source === target) fail('validation', '源和目标相同')
      if (pathInside(source, target)) fail('validation', '不能把目录移到它自己的子目录里')
      const info = statSync(source)
      if (existsSync(target)) {
        const targetInfo = statSync(target)
        if (targetInfo.isDirectory() && info.isFile()) target = join(target, basename(source))
        else if (!overwrite) fail('conflict', `目标已存在：${target}`)
      }
      const key = target.toLowerCase()
      const duplicated = targets.get(key)
      if (duplicated !== undefined) fail('conflict', `和第 ${duplicated + 1} 条写到同一个目标`)
      targets.set(key, index)
      sources.set(sourceKey, index)
      items.push({
        index,
        op,
        ok: true,
        from: source,
        to: target,
        type: info.isDirectory() ? 'dir' : 'file',
        size: info.isDirectory() ? 0 : info.size,
        action: `移到 ${target}`,
      })
    } catch (error) {
      items.push({
        index,
        op,
        ok: false,
        from: String(raw?.from ?? raw?.path ?? ''),
        to: String(raw?.to ?? ''),
        reason: String(error?.message || error),
      })
    }
  }
  const failed = items.filter((item) => item.ok !== true)
  return {
    items,
    total: items.length,
    ready: items.length - failed.length,
    conflicts: failed.length,
    preview: true,
    wrote: false,
  }
}

/**
 * 按预演清单落盘。任意一条失败就撤回本批已执行的部分，保证“要么整批成，要么原样”。
 * 整批共用一个 opId，用户点一次撤回能全部还原。
 */
export function applyMachineOps(ops, options = {}) {
  if (!Array.isArray(ops) || ops.length === 0) fail('validation', 'ops 不能为空')
  if (ops.length > MAX_BATCH_OPS) fail('validation', `单批最多 ${MAX_BATCH_OPS} 条，请分批`)
  const changeSet = openChangeSet(options)
  const applied = []
  for (const [index, raw] of ops.entries()) {
    const op = String(raw?.op ?? 'move').trim().toLowerCase()
    const shared = { indexDir: options.indexDir, opId: changeSet?.opId }
    try {
      if (op === 'trash') {
        applied.push({ index, op, ...trashMachinePath(raw.path, shared) })
        continue
      }
      applied.push({ index, op, ...moveMachinePath(raw.from, raw.to, { ...shared, overwrite: options.overwrite === true }) })
    } catch (error) {
      const rollback = changeSet ? undoChangeSet(options.indexDir, changeSet.opId) : { restored: [] }
      const reason = String(error?.message || error)
      fail(
        'conflict',
        `第 ${index + 1} 条失败：${reason}；已回滚 ${rollback.restored?.length ?? 0} 条`,
        rollback.restored?.length
          ? '整批已恢复原状，修正后重新预演再执行。'
          : '这一条失败前没有产生改动，修正后重新预演。',
      )
    }
  }
  return {
    applied,
    total: applied.length,
    undoId: changeSet?.opId,
    undoable: Boolean(changeSet),
    wrote: true,
  }
}

const MAX_BATCH_OPS = 200

function nameMatcher(query) {
  const raw = String(query ?? '').trim()
  if (!raw) return () => true
  if (!/[*?]/.test(raw)) {
    const needle = raw.toLowerCase()
    return (name) => name.toLowerCase().includes(needle)
  }
  const source = raw
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  const pattern = new RegExp(`^${source}$`, 'i')
  return (name) => pattern.test(name)
}

/**
 * 按文件名在本机固定磁盘里找文件。默认扫描全部固定磁盘，可用 path 缩小到某个目录。
 * 目录遍历用并发 worker 池，比顺序扫快一个数量级。
 */
async function scanMachineByName(options = {}, rootsOverride = null) {
  const query = String(options.query ?? '').trim()
  // 空字符串不能走 replace(/^\.?/)，否则会被补成一个 "." 把所有结果都过滤掉。
  const extRaw = String(options.ext ?? '').trim().toLowerCase()
  const ext = extRaw ? `.${extRaw.replace(/^\./, '')}` : ''
  const matches = nameMatcher(query)
  const limit = Math.min(MAX_MACHINE_RESULTS, Math.max(1, Math.trunc(Number(options.limit ?? 200)) || 200))
  const rawDepth = Number(options.maxDepth)
  const maxDepth = Number.isFinite(rawDepth) && rawDepth > 0 ? Math.min(32, Math.trunc(rawDepth)) : 12
  const budget = Math.min(
    MACHINE_SEARCH_MAX_BUDGET_MS,
    Math.max(500, Math.trunc(Number(options.timeBudgetMs ?? MACHINE_SEARCH_DEFAULT_BUDGET_MS)) || MACHINE_SEARCH_DEFAULT_BUDGET_MS),
  )
  const includeDirs = options.includeDirs === true
  const minSize = Number.isFinite(Number(options.minSize)) ? Number(options.minSize) : 0
  const maxSize = Number.isFinite(Number(options.maxSize)) ? Number(options.maxSize) : 0
  const modifiedAfter = Number.isFinite(Number(options.modifiedAfter)) ? Number(options.modifiedAfter) : 0
  const startedAt = Date.now()
  const deadline = startedAt + budget

  const roots = []
  if (Array.isArray(rootsOverride) && rootsOverride.length > 0) {
    for (const item of rootsOverride) roots.push(item)
  } else if (String(options.path ?? '').trim()) {
    const { target } = assertMachinePath(options.path, { mustExist: true })
    roots.push(target)
  } else {
    for (const drive of listFixedDrives()) roots.push(drive)
  }

  const results = []
  // 用共享队列 + 游标 + 并发 worker：目录 I/O 并行能比单线程顺序扫快一个数量级，
  // 又不会像 Promise.all 那样一次压出几十万个句柄。
  const queue = roots.map((dir) => ({ dir, depth: 0 }))
  let head = 0
  let active = 0
  let scanned = 0
  let stopped = false
  let timeLimitHit = false
  let truncated = false

  const visit = async ({ dir, depth }) => {
    let list
    try {
      list = await readdirAsync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of list) {
      if (stopped) return
      scanned += 1
      if (item.isSymbolicLink()) continue
      const lower = item.name.toLowerCase()
      const abs = join(dir, item.name)
      if (item.isDirectory()) {
        if (MACHINE_BLOCKED_SEGMENTS.has(lower) || MACHINE_SKIP_DIRS.has(lower)) continue
        if (includeDirs && matches(item.name)) {
          results.push({ path: abs, name: item.name, ext: '', type: 'dir', size: 0, updatedAt: 0 })
          if (results.length >= limit) {
            truncated = true
            stopped = true
            return
          }
        }
        if (depth < maxDepth) queue.push({ dir: abs, depth: depth + 1 })
        continue
      }
      if (!item.isFile()) continue
      if (MACHINE_BLOCKED_FILES.has(lower)) continue
      if (!matches(item.name)) continue
      if (ext && extname(item.name).toLowerCase() !== ext) continue
      let size = 0
      let updatedAt = 0
      try {
        const info = await statAsync(abs)
        size = info.size
        updatedAt = info.mtimeMs
      } catch {
        continue
      }
      if (minSize > 0 && size < minSize) continue
      if (maxSize > 0 && size > maxSize) continue
      if (modifiedAfter > 0 && updatedAt < modifiedAfter) continue
      results.push({ path: abs, name: item.name, ext: extname(item.name).toLowerCase(), type: 'file', size, updatedAt })
      if (results.length >= limit) {
        truncated = true
        stopped = true
        return
      }
    }
  }

  await new Promise((resolveAll) => {
    const settle = () => {
      active -= 1
      if (active === 0 && (stopped || head >= queue.length)) {
        resolveAll()
        return
      }
      if (!stopped) pump()
      else if (active === 0) resolveAll()
    }
    const pump = () => {
      while (!stopped && active < MACHINE_SEARCH_CONCURRENCY && head < queue.length) {
        if (Date.now() > deadline) {
          timeLimitHit = true
          stopped = true
          break
        }
        const item = queue[head]
        head += 1
        active += 1
        visit(item).then(settle, settle)
      }
      if (active === 0 && (stopped || head >= queue.length)) resolveAll()
    }
    pump()
  })
  results.sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
  return {
    query,
    ext,
    roots,
    drives: listFixedDrives(),
    scanned,
    matched: results.length,
    truncated,
    timeLimitHit,
    elapsedMs: Date.now() - startedAt,
    source: 'scan',
    indexState: machineIndexStatus(),
    results,
  }
}

/* ── 全盘文件名索引 ───────────────────────────────────────────────────
   逐层扫描只能到十几万条目/秒，文件多的机器会被时间预算截断。这里维护一份
   TSV 索引（路径\tsize\tmtime），首次在后台建，之后按时效增量重建；
   查询按行流式过滤，不把整份索引读进内存。
   索引只负责「老文件」；桌面/下载/文档这些热点目录每次再轻扫一遍，
   保证刚下载、刚拖上桌面的文件不用等重建也能立刻找到。 */
const MACHINE_INDEX_VERSION = 1
const MACHINE_INDEX_META = 'file-index.json'
const MACHINE_INDEX_BODY = 'file-index.tsv'
const MACHINE_INDEX_MAX_AGE_MS = 30 * 60 * 1000
const MACHINE_INDEX_MAX_ENTRIES = 1_500_000
const MACHINE_INDEX_MAX_DEPTH = 40
const MACHINE_HOT_DEPTH = 2

const indexRuntime = { dir: '', building: false, meta: null, loadedAt: 0, error: '', progress: 0 }

function machineIndexStatus() {
  const meta = indexRuntime.meta
  return {
    dir: indexRuntime.dir || '',
    building: indexRuntime.building,
    entries: meta ? Math.max(0, Number(meta.count) || 0) : 0,
    builtAt: meta ? Math.max(0, Number(meta.builtAt) || 0) : 0,
    stale: meta ? Date.now() - Number(meta.builtAt || 0) > MACHINE_INDEX_MAX_AGE_MS : true,
    error: indexRuntime.error,
  }
}

function indexDirFor(rawDir) {
  const dir = String(rawDir ?? '').trim()
  if (!dir) return ''
  try {
    mkdirSync(dir, { recursive: true })
    return dir
  } catch {
    return ''
  }
}

function readIndexMeta(dir) {
  try {
    const raw = JSON.parse(readFileSync(join(dir, MACHINE_INDEX_META), 'utf8'))
    if (Number(raw?.version) !== MACHINE_INDEX_VERSION) return null
    if (!Number.isFinite(Number(raw?.builtAt))) return null
    return raw
  } catch {
    return null
  }
}

/** 桌面、下载、文档这些目录变动最频繁，每次查询都轻扫一遍。 */
function hotSearchRoots() {
  const home = process.env.USERPROFILE || process.env.HOME || ''
  const roots = []
  if (home) {
    for (const name of ['Desktop', 'Downloads', 'Documents', '桌面', '下载', '文档']) {
      const candidate = join(home, name)
      try {
        if (statSync(candidate).isDirectory()) roots.push(candidate)
      } catch {
        // 该目录不存在，跳过
      }
    }
  }
  for (const drive of listFixedDrives()) roots.push(drive)
  return [...new Set(roots)]
}

async function queryMachineIndex(dir, options) {
  const meta = indexRuntime.meta ?? readIndexMeta(dir)
  if (!meta) return null
  const bodyPath = join(dir, MACHINE_INDEX_BODY)
  if (!existsSync(bodyPath)) return null
  const matches = nameMatcher(options.query)
  const extRaw = String(options.ext ?? '').trim().toLowerCase()
  const ext = extRaw ? `.${extRaw.replace(/^\./, '')}` : ''
  const limit = Math.min(MAX_MACHINE_RESULTS, Math.max(1, Math.trunc(Number(options.limit ?? 200)) || 200))
  const candidateCap = Math.min(4000, Math.max(limit * 4, 400))
  const minSize = Number.isFinite(Number(options.minSize)) ? Number(options.minSize) : 0
  const maxSize = Number.isFinite(Number(options.maxSize)) ? Number(options.maxSize) : 0
  const modifiedAfter = Number.isFinite(Number(options.modifiedAfter)) ? Number(options.modifiedAfter) : 0
  // 索引只存路径：先按文件名粗筛，命中后再 stat 取大小/时间。
  // 这样建索引时每个文件都不用额外一次系统调用，命中路径上的 stat 也只有几十到几百次。
  const candidates = []
  let scanned = 0
  let capped = false
  const stream = createReadStream(bodyPath, { encoding: 'utf8' })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (!line) continue
      scanned += 1
      const name = line.slice(Math.max(line.lastIndexOf('\\'), line.lastIndexOf('/')) + 1)
      if (!matches(name)) continue
      if (ext && extname(name).toLowerCase() !== ext) continue
      candidates.push(line)
      if (candidates.length >= candidateCap) {
        capped = true
        break
      }
    }
  } finally {
    lines.close()
    stream.destroy()
  }
  const results = []
  for (let start = 0; start < candidates.length; start += 16) {
    const batch = candidates.slice(start, start + 16)
    const infos = await Promise.all(batch.map(async (path) => {
      try {
        const info = await statAsync(path)
        return { path, size: info.size, updatedAt: info.mtimeMs }
      } catch {
        return null
      }
    }))
    for (const info of infos) {
      if (!info) continue
      if (minSize > 0 && info.size < minSize) continue
      if (maxSize > 0 && info.size > maxSize) continue
      if (modifiedAfter > 0 && info.updatedAt < modifiedAfter) continue
      results.push({
        path: info.path,
        name: info.path.slice(Math.max(info.path.lastIndexOf('\\'), info.path.lastIndexOf('/')) + 1),
        ext: extname(info.path).toLowerCase(),
        type: 'file',
        size: info.size,
        updatedAt: info.updatedAt,
      })
      if (results.length >= limit) break
    }
    if (results.length >= limit) break
  }
  return { scanned, truncated: capped || results.length >= limit, results, entries: Math.max(0, Number(meta.count) || 0) }
}

/**
 * 后台建索引：全量扫一遍固定磁盘写成 TSV。用临时文件写完再改名，
 * 中途失败或被关掉都不会留下半份索引。同一时间只允许一个建索引任务。
 */
async function buildMachineIndex(rawDir, options = {}) {
  const dir = indexDirFor(rawDir)
  if (!dir || indexRuntime.building) return false
  indexRuntime.building = true
  indexRuntime.dir = dir
  indexRuntime.error = ''
  indexRuntime.progress = 0
  const roots = Array.isArray(options.roots) && options.roots.length > 0 ? options.roots : listFixedDrives()
  const bodyTmp = join(dir, `${MACHINE_INDEX_BODY}.tmp`)
  const startedAt = Date.now()
  let count = 0
  let stopped = false
  const out = createWriteStream(bodyTmp, { flags: 'w' })
  const queue = roots.map((item) => ({ dir: item, depth: 0 }))
  let head = 0
  let active = 0
  let dirsDone = 0
  const visit = async ({ dir: current, depth }) => {
    let list
    try {
      list = await readdirAsync(current, { withFileTypes: true })
    } catch {
      return
    }
    dirsDone += 1
    indexRuntime.progress = dirsDone
    for (const item of list) {
      if (stopped) return
      if (item.isSymbolicLink()) continue
      const lower = item.name.toLowerCase()
      const abs = join(current, item.name)
      if (item.isDirectory()) {
        if (MACHINE_BLOCKED_SEGMENTS.has(lower) || MACHINE_SKIP_DIRS.has(lower)) continue
        if (depth < MACHINE_INDEX_MAX_DEPTH) queue.push({ dir: abs, depth: depth + 1 })
        continue
      }
      if (!item.isFile()) continue
      if (MACHINE_BLOCKED_FILES.has(lower)) continue
      count += 1
      if (count > MACHINE_INDEX_MAX_ENTRIES) {
        stopped = true
        return
      }
      // 只写路径：建索引时不再逐个 stat，文件越多这一步省得越多。
      if (!out.write(`${abs}\n`)) await once(out, 'drain')
    }
  }
  try {
    await new Promise((resolveAll) => {
      const settle = () => {
        active -= 1
        if (active === 0 && (stopped || head >= queue.length)) {
          resolveAll()
          return
        }
        if (!stopped) pump()
        else if (active === 0) resolveAll()
      }
      const pump = () => {
        while (!stopped && active < MACHINE_SEARCH_CONCURRENCY && head < queue.length) {
          const item = queue[head]
          head += 1
          active += 1
          visit(item).then(settle, settle)
        }
        if (active === 0 && (stopped || head >= queue.length)) resolveAll()
      }
      pump()
    })
    await new Promise((resolveEnd) => out.end(resolveEnd))
    renameSync(bodyTmp, join(dir, MACHINE_INDEX_BODY))
    const meta = {
      version: MACHINE_INDEX_VERSION,
      builtAt: Date.now(),
      drives: roots,
      count,
      elapsedMs: Date.now() - startedAt,
      truncated: stopped,
    }
    writeFileSync(join(dir, MACHINE_INDEX_META), JSON.stringify(meta))
    indexRuntime.meta = meta
    return true
  } catch (error) {
    indexRuntime.error = String(error?.message || error)
    try {
      out.destroy()
      rmSync(bodyTmp, { force: true })
    } catch {
      // 清理失败不影响查询回退到实时扫描
    }
    return false
  } finally {
    indexRuntime.building = false
  }
}

let indexBuildScheduled = false

function maybeRefreshIndex(rawDir) {
  const dir = indexDirFor(rawDir)
  if (!dir || indexRuntime.building) return
  if (!indexRuntime.meta || Date.now() - Number(indexRuntime.meta.builtAt || 0) > MACHINE_INDEX_MAX_AGE_MS) {
    indexRuntime.meta = indexRuntime.meta ?? readIndexMeta(dir)
  }
  const meta = indexRuntime.meta
  const fresh = meta && Date.now() - Number(meta.builtAt || 0) <= MACHINE_INDEX_MAX_AGE_MS
  if (fresh || indexBuildScheduled) return
  // 延后一点再建：让这次查询先跑完，不和它抢磁盘 IO。
  indexBuildScheduled = true
  const timer = setTimeout(() => {
    indexBuildScheduled = false
    void buildMachineIndex(dir).catch(() => {})
  }, 2500)
  timer.unref?.()
}

/**
 * 对外入口：能读索引就走索引，再叠加一次热点目录轻扫（覆盖刚下载的文件），
 * 索引不可用或指定了 path 时退回实时扫描。
 */
export async function searchMachineByName(options = {}) {
  const startedAt = Date.now()
  const query = String(options.query ?? '').trim()
  const wantsDirs = options.includeDirs === true
  const scopePath = String(options.path ?? '').trim()
  const indexDir = indexDirFor(options.indexDir)
  if (!query && !String(options.ext ?? '').trim()) {
    // 纯条件筛选也要能跑，但索引流式过滤代价相同，继续往下走。
  }

  if (!scopePath && indexDir && !wantsDirs) {
    maybeRefreshIndex(indexDir)
    const indexed = await queryMachineIndex(indexDir, options)
    if (indexed) {
      const limit = Math.min(MAX_MACHINE_RESULTS, Math.max(1, Math.trunc(Number(options.limit ?? 200)) || 200))
      const hot = await scanMachineByName({ ...options, limit, timeBudgetMs: Math.min(2500, Number(options.timeBudgetMs) || 2500) }, hotSearchRoots())
      const merged = new Map()
      for (const item of [...indexed.results, ...hot.results]) {
        const key = item.path.toLowerCase()
        const existing = merged.get(key)
        if (!existing || (item.updatedAt || 0) > (existing.updatedAt || 0)) merged.set(key, item)
      }
      const results = [...merged.values()]
        .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
        .slice(0, limit)
      return {
        query,
        roots: ['全部固定磁盘'],
        drives: listFixedDrives(),
        scanned: indexed.scanned + hot.scanned,
        matched: results.length,
        truncated: indexed.truncated || results.length >= limit,
        timeLimitHit: hot.timeLimitHit,
        elapsedMs: Date.now() - startedAt,
        source: 'index',
        indexState: machineIndexStatus(),
        results,
      }
    }
  }

  const scanned = await scanMachineByName(options)
  if (!scopePath) maybeRefreshIndex(indexDir)
  return { ...scanned, elapsedMs: Date.now() - startedAt, indexState: machineIndexStatus() }
}

/** 会话临时引用根闲置兜底 TTL：过期即失效；会话结束/切走由主动注销清理。 */
const LOCAL_REF_DEFAULT_TTL_MS = 2 * 60 * 60 * 1000

/**
 * 桌面桥执行入口。bindings 以 projectId 为键，值必须是本机真实目录；
 * 服务端任务不带根路径，因此无法借任务越权读取项目外的文件。
 */
export class DesktopLocalProjects {
  constructor(options = {}) {
    this.bindings = { ...(options.bindings ?? {}) }
    // 模式 B 会话临时引用根：只驻留内存，不写正式项目台账、不进项目列表。
    this.localRefs = new Map()
    this.localRefTtlMs = Number(options.localRefTtlMs) > 0 ? Number(options.localRefTtlMs) : LOCAL_REF_DEFAULT_TTL_MS
    this.now = typeof options.now === 'function' ? options.now : Date.now
    this.onChange = typeof options.onChange === 'function' ? options.onChange : null
    // 全盘索引落在桌面端数据目录；不传时退化成每次实时扫描。
    this.indexDir = String(options.indexDir ?? '').trim()
  }

  bind(projectId, rawPath) {
    const id = String(projectId ?? '').trim()
    if (!/^lp_[A-Za-z0-9]+$/.test(id)) fail('validation', '项目标识无效')
    const descriptor = describeRoot(rawPath)
    this.bindings[id] = descriptor.rootRealPath
    this.onChange?.({ ...this.bindings })
    return { projectId: id, ...descriptor }
  }

  unbind(projectId) {
    const id = String(projectId ?? '').trim()
    if (!id) return { removed: false }
    const removed = Boolean(this.bindings[id])
    delete this.bindings[id]
    this.onChange?.({ ...this.bindings })
    return { removed }
  }

  /** 登记会话临时引用根：只驻留内存，realpath 与黑名单复用 describeRoot 既有闸口。 */
  registerLocalRef(conversationId, rawPath, deviceId = '') {
    const id = String(conversationId ?? '').trim()
    if (!id) fail('validation', '会话标识为空')
    const descriptor = describeRoot(rawPath)
    this.localRefs.set(id, {
      rootRealPath: descriptor.rootRealPath,
      registeredAt: this.now(),
      deviceId: String(deviceId || ''),
    })
    return { conversationId: id, ...descriptor }
  }

  /** 按会话取回临时引用根；未登记或已过 TTL 返回 null（过期条目随即清出内存）。 */
  resolveLocalRef(conversationId, now = this.now()) {
    const id = String(conversationId ?? '').trim()
    const ref = this.localRefs.get(id)
    if (!ref) return null
    if (now - ref.registeredAt > this.localRefTtlMs) {
      this.localRefs.delete(id)
      return null
    }
    return ref
  }

  /** 会话结束/切走时主动注销该会话的临时引用根。 */
  unregisterLocalRef(conversationId) {
    const id = String(conversationId ?? '').trim()
    if (!id) return { removed: false }
    const removed = this.localRefs.delete(id)
    return { removed }
  }

  /**
   * 草稿态先用临时键登记，首条消息落库拿到真实会话 id 后，把条目迁移到会话 id 键下；
   * 桥接派发以会话 id 为 projectId 槽位，重绑后才能命中。迁移不改根路径与归属设备。
   */
  rebindLocalRef(oldConversationId, newConversationId) {
    const oldId = String(oldConversationId ?? '').trim()
    const newId = String(newConversationId ?? '').trim()
    if (!oldId || !newId || oldId === newId) return { rebound: false, reason: 'invalid' }
    const ref = this.localRefs.get(oldId)
    if (!ref) return { rebound: false, reason: 'missing' }
    this.localRefs.set(newId, ref)
    this.localRefs.delete(oldId)
    return { rebound: true, conversationId: newId }
  }

  /** 兜底回收所有已过 TTL 的临时引用根，返回被清出的会话标识列表。 */
  sweepExpiredLocalRefs(now = this.now()) {
    const expired = []
    for (const [id, ref] of this.localRefs) {
      if (now - ref.registeredAt > this.localRefTtlMs) {
        this.localRefs.delete(id)
        expired.push(id)
      }
    }
    return expired
  }

  /**
   * 右侧标签页预览专用：只接受已绑定项目里的真实文件。
   * 入口页限制为 HTML，资源（CSS/JS/图片）允许同目录任意非敏感文件。
   */
  resolvePreview(projectId, rawPath, options = {}) {
    const id = String(projectId ?? '').trim()
    const root = this.bindings[id]
    if (!root) fail('conflict', '这个项目还没有在这台电脑上绑定工作目录，请重新创建项目并选择文件夹')
    if (!existsSync(root)) fail('not_found', '项目目录不存在或已被移动，请重新创建项目并选择文件夹')
    const value = String(rawPath ?? '').trim() || '.'
    if (value.length > MAX_PATH_LENGTH) fail('validation', '路径过长')
    if (isSensitivePath(value)) fail('forbidden', `敏感文件默认不可访问：${value}`)
    const { target, root: realRoot } = resolveInRoot(root, value, false)
    if (!existsSync(target)) fail('not_found', `项目文件不存在：${value}`)
    const stat = statSync(target)
    if (stat.isDirectory()) {
      const index = join(target, 'index.html')
      if (!existsSync(index)) fail('not_found', '目录下没有 index.html')
      return { filePath: index, relPath: toRel(realRoot, index), rootRealPath: realRoot, size: statSync(index).size }
    }
    if (!stat.isFile()) fail('validation', '只能预览项目内的普通文件')
    if (options.htmlOnly === true) {
      const ext = extname(target).toLowerCase()
      if (ext !== '.html' && ext !== '.htm') fail('validation', '标签页预览只支持 HTML 文件')
    }
    return { filePath: target, relPath: toRel(realRoot, target), rootRealPath: realRoot, size: stat.size }
  }

  async execute(job) {
    try {
      const projectId = String(job?.projectId ?? '')
      const args = job?.args && typeof job.args === 'object' ? job.args : {}
      // 机器级文件操作不依赖项目绑定，路径由 assertMachinePath 统一限定在固定磁盘内。
      switch (job?.op) {
        case 'fsDrives':
          return { ok: true, result: { drives: listFixedDrives(), platform: process.platform } }
        case 'fsStat':
          return { ok: true, result: statMachinePath(args.path) }
        case 'fsList':
          return { ok: true, result: listMachineDir(args.path, args) }
        case 'fsReadText':
          return { ok: true, result: readMachineText(args.path, args) }
        case 'fsArchive':
          return {
            ok: true,
            result: archiveMachinePath(args.from, args.to, {
              overwrite: args.overwrite === true,
              indexDir: this.indexDir,
              opId: args.opId,
            }),
          }
        case 'fsUnpack':
          return {
            ok: true,
            result: unpackMachinePath(args.from, args.to, {
              indexDir: this.indexDir,
              opId: args.opId,
            }),
          }
        case 'fsMkdir':
          return { ok: true, result: makeMachineDir(args.path) }
        case 'fsCopy':
          return { ok: true, result: copyMachinePath(args.from, args.to, { overwrite: args.overwrite === true }) }
        case 'fsMove':
          return { ok: true, result: moveMachinePath(args.from, args.to, { overwrite: args.overwrite === true, indexDir: this.indexDir, opId: args.opId }) }
        case 'fsRename':
          return { ok: true, result: renameMachinePath(args.from, args.to, { overwrite: args.overwrite === true, indexDir: this.indexDir, opId: args.opId }) }
        case 'fsTrash':
          return { ok: true, result: trashMachinePath(args.path, { indexDir: this.indexDir, opId: args.opId }) }
        case 'fsReadBinary':
          return { ok: true, result: readMachineBinary(args.path) }
        case 'fsWriteBinary':
          return { ok: true, result: writeMachineBinary(args.path, args.base64, { indexDir: this.indexDir, opId: args.opId }) }
        case 'fsSearch':
          return { ok: true, result: await searchMachineByName({ ...args, indexDir: this.indexDir }) }
        case 'fsPlan':
          return { ok: true, result: planMachineOps(args.ops, { overwrite: args.overwrite === true }) }
        case 'fsBatch':
          return {
            ok: true,
            result: applyMachineOps(args.ops, {
              indexDir: this.indexDir,
              opId: args.opId,
              overwrite: args.overwrite === true,
            }),
          }
        case 'undo':
          return { ok: true, result: undoChangeSet(this.indexDir, args.opId) }
        default:
          break
      }
      if (job?.op === 'describeRoot') return { ok: true, result: describeRoot(job?.args?.path) }
      const root = this.bindings[projectId] ?? this.resolveLocalRef(projectId)?.rootRealPath
      if (!root) {
        fail('conflict', '这个项目还没有在这台电脑上绑定工作目录，请重新创建项目并选择文件夹')
      }
      if (!existsSync(root)) fail('not_found', '项目目录不存在或已被移动，请重新创建项目并选择文件夹')
      const common = {
        mode: String(args.mode ?? 'read_write'),
        allowSensitive: Boolean(args.allowSensitive),
        indexDir: this.indexDir,
        opId: args.opId,
      }
      let result
      switch (job?.op) {
        case 'list':
          result = listEntries(root, args.path, { depth: args.depth, limit: args.limit, allowSensitive: common.allowSensitive })
          break
        case 'read':
          result = readText(root, args.path, { ...args, allowSensitive: common.allowSensitive })
          break
        case 'search':
          result = searchText(root, args.path, { ...args, allowSensitive: common.allowSensitive })
          break
        case 'stat':
          result = statProjectEntry(root, args.path, { allowSensitive: common.allowSensitive })
          break
        case 'write':
          result = writeText(root, args.path, args.text, common)
          break
        case 'edit':
          result = editText(root, args.path, args.edits, common)
          break
        case 'delete':
          result = deleteText(root, args.path, common)
          break
        case 'mkdir':
          result = makeProjectDir(root, args.path, common)
          break
        case 'rename':
          result = renameProjectEntry(root, args.path, args.name, common)
          break
        case 'move':
          result = moveProjectEntry(root, args.path, args.to, common)
          break
        case 'readBinary':
          result = readBinary(root, args.path, { allowSensitive: common.allowSensitive })
          break
        case 'writeBinary':
          result = writeBinary(root, args.path, args.base64, common)
          break
        default:
          fail('validation', `不支持的文件操作：${String(job?.op ?? '')}`)
      }
      return { ok: true, result }
    } catch (error) {
      if (error instanceof LocalProjectFsError) {
        return { ok: false, error: { status: error.status, message: error.message, hint: error.hint } }
      }
      return { ok: false, error: { status: 'internal', message: String(error?.message || error) } }
    }
  }
}
