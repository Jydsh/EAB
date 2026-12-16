// 文件工作区的「改动」视图：读 git 状态 / 单文件 diff，以及暂存、取消暂存、丢弃、提交这几条写动作。
// 命令走 rev-parse / status / diff / add / restore / clean / commit，cwd 固定锁在项目根，参数用数组传，不拼 shell。
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

const GIT_TIMEOUT_MS = 15_000
const MAX_FILES = 400
const MAX_WRITE_PATHS = 200
const MAX_COMMIT_CHARS = 200
const MAX_DIFF_CHARS = 200_000
const MAX_UNTRACKED_BYTES = 400 * 1024

const GIT_CANDIDATES = [
  'git',
  'C:\\Program Files\\Git\\cmd\\git.exe',
  'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
  'C:\\Program Files\\Git\\bin\\git.exe',
]

let resolvedGit

/** 找可用的 git：先试 PATH，再试 Windows 常见安装位置；找不到就记住空串，后面不再反复起进程。 */
function resolveGit() {
  if (resolvedGit !== undefined) return resolvedGit
  for (const candidate of GIT_CANDIDATES) {
    try {
      const probe = spawnSync(candidate, ['--version'], { timeout: 8_000, windowsHide: true, encoding: 'utf8' })
      if (probe.status === 0) {
        resolvedGit = candidate
        return resolvedGit
      }
    } catch {
      // 这个候选位置没有 git，换下一个。
    }
  }
  resolvedGit = ''
  return resolvedGit
}

function runGit(rootPath, args, timeout = GIT_TIMEOUT_MS) {
  const git = resolveGit()
  if (!git) return { ok: false, error: '没找到 git，先装 Git for Windows 再用改动视图' }
  // core.quotepath=false 让中文文件名按原样输出，否则 status 的原始路径和 diff 输出里
  // 的转义路径对不上，增删行数会挂到错的文件上。
  const run = spawnSync(git, ['-c', 'core.quotepath=false', ...args], {
    cwd: rootPath,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (run.error) return { ok: false, error: String(run.error.message || run.error) }
  if (run.status !== 0) {
    const message = String(run.stderr || run.stdout || '').trim()
    return { ok: false, error: message || `git 退出码 ${run.status}` }
  }
  return { ok: true, stdout: String(run.stdout || '') }
}

/** numstat 每行是「增 删 路径」，二进制文件是「- - 路径」。 */
function parseNumstat(stdout) {
  const map = new Map()
  for (const line of String(stdout || '').split('\n')) {
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const added = parts[0] === '-' ? 0 : Number(parts[0]) || 0
    const deleted = parts[1] === '-' ? 0 : Number(parts[1]) || 0
    const filePath = parts.slice(2).join('\t').trim()
    if (filePath) map.set(filePath, { added, deleted, binary: parts[0] === '-' })
  }
  return map
}

/** 未跟踪文件不会出现在 numstat 里，按行数自己数一遍（限 400 KB，超了就当二进制）。 */
function countUntracked(rootRealPath, relPath) {
  const absPath = path.resolve(rootRealPath, relPath)
  if (!isInsideRoot(rootRealPath, absPath)) return { added: 0, deleted: 0, binary: false }
  try {
    const info = statSync(absPath)
    if (!info.isFile() || info.size > MAX_UNTRACKED_BYTES) return { added: 0, deleted: 0, binary: true }
    const text = readFileSync(absPath, 'utf8')
    // 末尾换行不算一行，否则 1 行的未跟踪文件会显示 +2，和编辑器里的行号对不上。
    const body = text.replace(/\r\n/g, '\n').replace(/\n$/, '')
    const lines = body.length ? body.split('\n').length : 0
    return { added: lines, deleted: 0, binary: false }
  } catch {
    return { added: 0, deleted: 0, binary: false }
  }
}

function isInsideRoot(rootRealPath, absPath) {
  const root = path.resolve(rootRealPath)
  const target = path.resolve(absPath)
  const withSep = root.endsWith(path.sep) ? root : root + path.sep
  return target === root || target.startsWith(withSep)
}

/**
 * 工作区改动清单。
 * 返回 ok=true 且 isRepo=false 表示「这个项目不是 git 仓库」，页面按空态处理。
 */
export function gitStatus(rootRealPath) {
  const root = String(rootRealPath || '').trim()
  if (!root || !existsSync(root)) return { ok: false, error: '项目文件夹不存在或已移走' }
  const inside = runGit(root, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok) return { ok: true, isRepo: false, reason: inside.error }
  const branchRes = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const statusRes = runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])
  if (!statusRes.ok) return { ok: false, error: statusRes.error }
  const stagedNumstat = parseNumstat(runGit(root, ['diff', '--cached', '--numstat']).stdout)
  const unstagedNumstat = parseNumstat(runGit(root, ['diff', '--numstat']).stdout)

  const files = []
  for (const entry of String(statusRes.stdout || '').split('\0')) {
    if (!entry) continue
    const index = entry[0] || ' '
    const worktree = entry[1] || ' '
    const relPath = entry.slice(3).trim()
    if (!relPath) continue
    const untracked = index === '?' && worktree === '?'
    const staged = stagedNumstat.get(relPath)
    const unstaged = unstagedNumstat.get(relPath)
    const stats = untracked
      ? countUntracked(root, relPath)
      : {
          added: (staged?.added || 0) + (unstaged?.added || 0),
          deleted: (staged?.deleted || 0) + (unstaged?.deleted || 0),
          binary: Boolean(staged?.binary || unstaged?.binary),
        }
    files.push({
      path: relPath,
      index,
      worktree,
      untracked,
      staged: !untracked && index !== ' ',
      added: stats.added,
      deleted: stats.deleted,
      binary: stats.binary,
    })
    if (files.length >= MAX_FILES) break
  }

  return {
    ok: true,
    isRepo: true,
    branch: branchRes.ok ? branchRes.stdout.trim() : '',
    files,
    total: files.length,
    truncated: files.length >= MAX_FILES,
  }
}

/**
 * 单文件 diff。未跟踪文件没有 diff 可拿，按「整份新增」渲染成 + 行。
 * 输出是原始 unified diff 文本，着色交给页面（页面只按行首字符着 class）。
 */
export function gitDiff(rootRealPath, rawRelPath, staged = false) {
  const root = String(rootRealPath || '').trim()
  if (!root || !existsSync(root)) return { ok: false, error: '项目文件夹不存在或已移走' }
  const relPath = String(rawRelPath || '').trim().replace(/\\/g, '/')
  if (!relPath) return { ok: false, error: '没有指定文件' }
  const absPath = path.resolve(root, relPath)
  if (!isInsideRoot(root, absPath)) return { ok: false, error: '只能看项目内的文件' }

  const inside = runGit(root, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok) return { ok: true, isRepo: false, text: '', reason: inside.error }

  const tracked = runGit(root, ['ls-files', '--error-unmatch', '--', relPath])
  if (!tracked.ok) {
    let text = ''
    try {
      const info = statSync(absPath)
      if (!info.isFile()) return { ok: false, error: '这个路径不是文件' }
      if (info.size > MAX_UNTRACKED_BYTES) {
        return { ok: true, isRepo: true, text: '', binary: true, untracked: true, added: 0, deleted: 0, truncated: false }
      }
      text = readFileSync(absPath, 'utf8')
    } catch {
      return { ok: false, error: '读不到这个文件' }
    }
    const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
    const body = lines.map((line) => `+${line}`).join('\n')
    const head = `--- /dev/null\n+++ b/${relPath}\n@@ 新增文件（未纳入 git） @@\n`
    const full = head + body
    return {
      ok: true,
      isRepo: true,
      untracked: true,
      staged: false,
      text: full.length > MAX_DIFF_CHARS ? full.slice(0, MAX_DIFF_CHARS) : full,
      truncated: full.length > MAX_DIFF_CHARS,
      added: lines.length,
      deleted: 0,
    }
  }

  const args = ['diff', '--no-color', '-U3']
  if (staged) args.push('--cached')
  args.push('--', relPath)
  let res = runGit(root, args)
  if (res.ok && !res.stdout.trim() && !staged) {
    // 只有暂存改动时，工作区 diff 是空的；退回看暂存区，免得页面显示「没有改动」。
    res = runGit(root, ['diff', '--no-color', '-U3', '--cached', '--', relPath])
  }
  if (!res.ok) return { ok: false, error: res.error }
  const text = res.stdout
  return {
    ok: true,
    isRepo: true,
    untracked: false,
    staged,
    text: text.length > MAX_DIFF_CHARS ? text.slice(0, MAX_DIFF_CHARS) : text,
    truncated: text.length > MAX_DIFF_CHARS,
    added: countDiffLines(text, '+'),
    deleted: countDiffLines(text, '-'),
  }
}

function countDiffLines(text, sign) {
  let count = 0
  for (const line of String(text || '').split('\n')) {
    if (!line.startsWith(sign)) continue
    if (line.startsWith(sign + sign + sign)) continue
    count += 1
  }
  return count
}

/** 写动作的路径校验：只接受项目内的相对路径，限制一批的数量，不接受绝对路径和 `..`。 */
function normalizePaths(rootRealPath, rawPaths) {
  const list = Array.isArray(rawPaths) ? rawPaths : [rawPaths]
  const cleaned = []
  for (const raw of list) {
    const rel = String(raw || '').trim().replace(/\\/g, '/')
    if (!rel) continue
    if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return { ok: false, error: '只能处理项目内的相对路径' }
    const segments = rel.split('/')
    if (segments.includes('..') || segments.includes('.')) return { ok: false, error: '路径不合法' }
    if (!isInsideRoot(rootRealPath, path.resolve(rootRealPath, rel))) return { ok: false, error: '只能改项目内的文件' }
    if (!cleaned.includes(rel)) cleaned.push(rel)
  }
  if (!cleaned.length) return { ok: false, error: '没有指定文件' }
  if (cleaned.length > MAX_WRITE_PATHS) return { ok: false, error: `一次最多处理 ${MAX_WRITE_PATHS} 个文件` }
  return { ok: true, paths: cleaned }
}

function splitLines(stdout) {
  return String(stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/**
 * 暂存 / 取消暂存：只动索引，不碰工作区里的文件内容。
 * 取消暂存优先用 `restore --staged`，老版本 git 退回 `reset --quiet`。
 */
export function gitStage(rootRealPath, rawPaths, staged = true) {
  const root = String(rootRealPath || '').trim()
  if (!root || !existsSync(root)) return { ok: false, error: '项目文件夹不存在或已移走' }
  const inside = runGit(root, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok) return { ok: false, error: '这个项目不是 git 仓库' }
  const normalized = normalizePaths(root, rawPaths)
  if (!normalized.ok) return normalized

  if (staged) {
    const res = runGit(root, ['add', '--', ...normalized.paths])
    if (!res.ok) return { ok: false, error: res.error }
  } else {
    let res = runGit(root, ['restore', '--staged', '--', ...normalized.paths])
    if (!res.ok) res = runGit(root, ['reset', '--quiet', '--', ...normalized.paths])
    if (!res.ok) return { ok: false, error: res.error }
  }
  return { ok: true, action: staged ? 'stage' : 'unstage', paths: normalized.paths }
}

/**
 * 丢弃改动：回到 HEAD 的版本，不可恢复，页面必须先确认。
 * 三类分别处理——HEAD 里有的走 `restore --worktree`，没进过 git 的走 `clean -f -d`，
 * 暂存过的新增文件不在这里猜，交回页面提示「先取消暂存」。
 */
export function gitDiscard(rootRealPath, rawPaths) {
  const root = String(rootRealPath || '').trim()
  if (!root || !existsSync(root)) return { ok: false, error: '项目文件夹不存在或已移走' }
  const inside = runGit(root, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok) return { ok: false, error: '这个项目不是 git 仓库' }
  const normalized = normalizePaths(root, rawPaths)
  if (!normalized.ok) return normalized

  const headRes = runGit(root, ['ls-tree', '-r', '--name-only', 'HEAD', '--', ...normalized.paths])
  const inHead = new Set(headRes.ok ? splitLines(headRes.stdout) : [])
  const tracked = []
  const untracked = []
  const blocked = []
  for (const relPath of normalized.paths) {
    if (inHead.has(relPath)) tracked.push(relPath)
    else {
      const known = runGit(root, ['ls-files', '--error-unmatch', '--', relPath])
      if (known.ok) blocked.push(relPath)
      else untracked.push(relPath)
    }
  }
  if (!tracked.length && !untracked.length) {
    return {
      ok: false,
      error: blocked.length
        ? '这个文件是暂存过的新文件，先取消暂存再丢弃'
        : '这个文件没有可丢弃的改动',
      blocked,
    }
  }

  if (tracked.length) {
    // 索引也一起还原：只还原工作区会留下暂存区里的旧改动，看着像「丢弃了但其实还在」。
    let res = runGit(root, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...tracked])
    if (!res.ok) res = runGit(root, ['checkout', 'HEAD', '--', ...tracked])
    if (!res.ok) return { ok: false, error: res.error }
  }
  if (untracked.length) {
    const res = runGit(root, ['clean', '-f', '-d', '--', ...untracked])
    if (!res.ok) return { ok: false, error: res.error }
  }
  return { ok: true, action: 'discard', restored: tracked, removed: untracked, blocked }
}

/**
 * 只提交暂存区里的内容（不带 -a）：先看暂存区有没有东西，再看这台机器有没有配 git 身份。
 * 这两件事 git 自己也会拦，但它的报错是给命令行看的，界面上要能一眼看懂。
 */
export function gitCommit(rootRealPath, message) {
  const root = String(rootRealPath || '').trim()
  if (!root || !existsSync(root)) return { ok: false, error: '项目文件夹不存在或已移走' }
  const inside = runGit(root, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok) return { ok: false, error: '这个项目不是 git 仓库' }

  const text = String(message || '').trim()
  if (!text) return { ok: false, error: '提交信息不能为空' }
  if (text.length > MAX_COMMIT_CHARS) return { ok: false, error: `提交信息最多 ${MAX_COMMIT_CHARS} 个字` }

  const stagedRes = runGit(root, ['diff', '--cached', '--name-only', '--no-renames'])
  if (!stagedRes.ok) return { ok: false, error: stagedRes.error }
  const staged = splitLines(stagedRes.stdout)
  if (!staged.length) return { ok: false, error: '暂存区没有内容，先暂存要提交的文件' }

  const nameRes = runGit(root, ['config', '--get', 'user.name'])
  const mailRes = runGit(root, ['config', '--get', 'user.email'])
  const hasName = nameRes.ok && String(nameRes.stdout || '').trim() !== ''
  const hasMail = mailRes.ok && String(mailRes.stdout || '').trim() !== ''
  if (!hasName || !hasMail) return { ok: false, error: '这个仓库还没设置 git 用户名和邮箱，先配好 user.name 和 user.email' }

  const res = runGit(root, ['commit', '--no-gpg-sign', '-m', text], 30_000)
  if (!res.ok) return { ok: false, error: res.error }

  const headRes = runGit(root, ['rev-parse', '--short', 'HEAD'])
  const subjectRes = runGit(root, ['log', '-1', '--pretty=%s'])
  return {
    ok: true,
    action: 'commit',
    hash: headRes.ok ? String(headRes.stdout || '').trim() : '',
    subject: subjectRes.ok ? String(subjectRes.stdout || '').trim() : text,
    files: staged.length,
  }
}
