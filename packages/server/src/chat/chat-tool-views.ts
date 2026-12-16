/**
 * 工具卡视图：把工具返回的原始 payload 收敛成界面可渲染的结构化视图。
 * 纯函数，不依赖 DB / 全局状态；类型与构建函数从 routes/chat.ts 抽出。
 */

export interface AgentToolReadView {
  kind: 'read'
  path: string
  size: number
  startLine: number
  endLine: number
  totalLines: number
  truncated: boolean
  truncatedByBytes: boolean
  longLines: number
  nextOffset: number | null
  /** 仅用于界面的有界预览，最多 20 行 / 3000 字符。 */
  previewText: string
  previewLines: number
}

export interface AgentToolSearchMatchView {
  path: string
  line: number
  column: number
  text: string
}

export interface AgentToolSearchView {
  kind: 'search'
  query: string
  path: string
  count: number
  total: number
  filesScanned: number
  truncated: boolean
  timeLimitHit: boolean
  /** 仅给界面展示前 8 条；完整结果不进入工具卡。 */
  matches: AgentToolSearchMatchView[]
  /** 文件名/路径命中；正文 0 命中时也能把可用路径交给模型。 */
  nameMatches?: Array<{ path: string; name: string }>
}

export interface AgentToolPluginView {
  kind: 'plugin'
  action: 'create' | 'install'
  pluginId: string
  title: string
  version: string
  checksum: string
  previewPath: string
  directory: string
  pageCount: number
}

export interface AgentToolSkillView {
  kind: 'skill'
  action: 'install'
  skillId: string
  title: string
  version: string
  checksum: string
  level: string
  risk: string
  previewPath: string
  directory: string
  triggerCount: number
  instructionPreview: string
}

export interface AgentToolBrowserView {
  kind: 'browser'
  action: string
  title: string
  url: string
  pageId: string
  /** true=桌面右侧原生标签页；前端不要再向服务端投屏。 */
  native?: boolean
  /** 仅用于界面的正文摘录，最多 300 字；完整正文仍只进模型上下文。 */
  textPreview: string
  elementCount: number
  screenshot: {
    fileId: string
    name: string
    relPath: string
  } | null
}

export interface AgentToolComputerView {
  kind: 'computer'
  /** click / type / launch / screenshot … */
  action: string
  /** 界面一句话：窗口标题或屏幕尺寸；没有就给空串。 */
  label: string
  screenshot: {
    fileId: string
    name: string
    relPath: string
  } | null
}

export interface AgentToolTerminalView {
  kind: 'terminal'
  /** 只保留尾部输出，避免把整段终端历史塞进界面 DOM。 */
  outputTail: string
  exitCode: number | null
  running: boolean
  timedOut: boolean
}

export interface AgentToolFilesView {
  kind: 'files'
  /** search=全盘/目录搜索命中；read=读过那个文件；list=列过的目录；move=搬动/复制过 */
  action: 'search' | 'read' | 'list' | 'move'
  query: string
  scope: string
  count: number
  total: number
  scanned: number
  elapsedMs: number
  truncated: boolean
  timeLimitHit: boolean
  /**
   * project=项目内相对路径（点击时用当前项目根还原绝对路径）；
   * machine=本机绝对路径。缺省按 machine 处理，兼容早先只有 fs.search 的旧消息。
   */
  origin?: 'project' | 'machine'
  /** 只给界面展示前 10 条路径；完整结果仍只进模型上下文。 */
  items: Array<{ path: string; name: string; ext: string; size: number; updatedAt: number; type: 'file' | 'dir' }>
}

export type AgentToolView =
  | AgentToolReadView
  | AgentToolSearchView
  | AgentToolFilesView
  | AgentToolPluginView
  | AgentToolSkillView
  | AgentToolBrowserView
  | AgentToolComputerView
  | AgentToolTerminalView

/**
 * 文件读取/搜索只给界面接近 DSH 的结构化信息：路径、行段、总行数、命中数和少量预览。
 * 原始结果仍留在 payload 里给模型和右侧文件预览，但工具卡不再直接铺整段 JSON。
 */
/** 项目内路径按 POSIX 收敛，卡片只存相对路径，绝对路径留到点击时用项目根还原。 */
function projectFileItem(rawPath: string, size: number, updatedAt: number) {
  const path = rawPath.replace(/\\/g, '/').replace(/^\/+/, '').trim()
  const name = path.split('/').pop() || path
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase().slice(0, 12) : ''
  return {
    path,
    name,
    ext,
    size: Math.max(0, size),
    updatedAt: Math.max(0, updatedAt),
    type: 'file' as const,
  }
}

export function buildWorkspaceToolView(functionName: string, value: unknown): AgentToolView | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (functionName === 'workspace_read' || functionName === 'workspace.read') {
    if (record.error) return null
    const path = String(record.path ?? '').trim()
    if (!path) return null
    const mode = String(record.mode ?? '').trim()
    if (mode === 'analyze' || mode === 'overview') {
      const totalLines = Math.max(0, Number(record.totalLines) || 0)
      const answer = typeof record.answer === 'string' ? record.answer : ''
      return {
        kind: 'read',
        path,
        size: Math.max(0, Number(record.size) || 0),
        startLine: totalLines > 0 ? 1 : 0,
        endLine: totalLines,
        totalLines,
        truncated: false,
        truncatedByBytes: false,
        longLines: 0,
        nextOffset: null,
        previewText: answer.length > 3_000 ? answer.slice(0, 3_000) : answer,
        previewLines: answer ? Math.min(answer.split(/\r\n|\r|\n/).length, 20) : 0,
      }
    }
    const text = typeof record.text === 'string' ? record.text : ''
    const previewRows = text ? text.split(/\r\n|\r|\n/) : []
    const maxPreviewLines = 20
    const shown = previewRows.slice(0, maxPreviewLines).join('\n')
    return {
      kind: 'read',
      path,
      size: Math.max(0, Number(record.size) || 0),
      startLine: Math.max(1, Number(record.startLine) || 1),
      endLine: Math.max(0, Number(record.endLine) || 0),
      totalLines: Math.max(0, Number(record.totalLines) || 0),
      truncated: record.truncated === true,
      truncatedByBytes: record.truncatedByBytes === true,
      longLines: Math.max(0, Number(record.longLines) || 0),
      nextOffset: record.nextOffset === null || record.nextOffset === undefined
        ? null
        : Math.max(1, Number(record.nextOffset) || 1),
      previewText: shown.length > 3_000 ? shown.slice(0, 3_000) : shown,
      previewLines: Math.min(previewRows.length, maxPreviewLines),
    }
  }
  if (functionName === 'workspace_search' || functionName === 'workspace.search') {
    const query = String(record.query ?? '').trim()
    if (!query || record.error) return null
    const matches = Array.isArray(record.matches) ? record.matches : []
    return {
      kind: 'search',
      query,
      path: String(record.path ?? '').trim(),
      count: Math.max(0, Number(record.count) || matches.length),
      total: Math.max(0, Number(record.total) || Number(record.count) || matches.length),
      filesScanned: Math.max(0, Number(record.filesScanned) || 0),
      truncated: record.truncated === true,
      timeLimitHit: record.timeLimitHit === true,
      matches: matches.slice(0, 8).map((item) => {
        const match = (item ?? {}) as Record<string, unknown>
        return {
          path: String(match.path ?? ''),
          line: Math.max(1, Number(match.line) || 1),
          column: Math.max(1, Number(match.column) || 1),
          text: String(match.text ?? '').slice(0, 180),
        }
      }),
      nameMatches: (Array.isArray(record.nameMatches) ? record.nameMatches : [])
        .slice(0, 8)
        .map((item) => {
          const match = (item ?? {}) as Record<string, unknown>
          return {
            path: String(match.path ?? ''),
            name: String(match.name ?? ''),
          }
        })
        .filter((item) => item.path),
    }
  }
  if (functionName === 'fs_search' || functionName === 'fs.search') {
    if (record.error) return null
    const items = Array.isArray(record.results) ? record.results : []
    const roots = Array.isArray(record.roots) ? record.roots : []
    return {
      kind: 'files',
      action: 'search',
      origin: 'machine',
      query: String(record.query ?? '').trim(),
      scope: roots.map((item) => String(item ?? '')).filter(Boolean).join('、').slice(0, 200),
      count: items.length,
      total: Math.max(0, Number(record.matched) || items.length),
      scanned: Math.max(0, Number(record.scanned) || 0),
      elapsedMs: Math.max(0, Number(record.elapsedMs) || 0),
      truncated: record.truncated === true,
      timeLimitHit: record.timeLimitHit === true,
      items: items.slice(0, 10).map((item) => {
        const file = (item ?? {}) as Record<string, unknown>
        return {
          path: String(file.path ?? ''),
          name: String(file.name ?? ''),
          ext: String(file.ext ?? '').slice(0, 12),
          size: Math.max(0, Number(file.size) || 0),
          updatedAt: Math.max(0, Number(file.updatedAt) || 0),
          type: file.type === 'dir' ? ('dir' as const) : ('file' as const),
        }
      }).filter((item) => item.path),
    }
  }
  if (functionName === 'fs_read' || functionName === 'fs.read') {
    if (record.error) return null
    const path = String(record.path ?? '').trim()
    if (!path) return null
    const absolute = /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('\\\\')
    const name = String(record.name || path.split(/[\\/]/).filter(Boolean).pop() || path)
    const dot = name.lastIndexOf('.')
    const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase().slice(0, 12) : ''
    return {
      kind: 'files',
      action: 'read',
      origin: absolute ? 'machine' : 'project',
      query: '',
      scope: '',
      count: 1,
      total: 1,
      scanned: 0,
      elapsedMs: 0,
      truncated: record.truncated === true,
      timeLimitHit: false,
      items: [
        absolute
          ? {
              path,
              name,
              ext,
              size: Math.max(0, Number(record.size) || 0),
              updatedAt: 0,
              type: 'file' as const,
            }
          : projectFileItem(path, Number(record.size) || 0, 0),
      ],
    }
  }
  if (functionName === 'project.read' || functionName === 'project_read') {
    if (record.error) return null
    const path = String(record.path ?? '').trim()
    if (!path) return null
    return {
      kind: 'files',
      action: 'read',
      origin: 'project',
      query: '',
      scope: '',
      count: 1,
      total: 1,
      scanned: 0,
      elapsedMs: 0,
      truncated: record.truncated === true,
      timeLimitHit: false,
      items: [projectFileItem(path, Number(record.size) || 0, 0)],
    }
  }
  if (functionName === 'project.search' || functionName === 'project_search') {
    if (record.error) return null
    const query = String(record.query ?? '').trim()
    if (!query) return null
    const nameMatches = Array.isArray(record.nameMatches) ? record.nameMatches : []
    const matches = Array.isArray(record.matches) ? record.matches : []
    const seen = new Set<string>()
    const items: AgentToolFilesView['items'] = []
    const pushPath = (rawPath: unknown) => {
      const path = String(rawPath ?? '').trim()
      if (!path) return
      const key = path.toLowerCase()
      if (seen.has(key)) return
      seen.add(key)
      items.push(projectFileItem(path, 0, 0))
    }
    for (const item of nameMatches) pushPath((item as Record<string, unknown>)?.path)
    for (const item of matches) pushPath((item as Record<string, unknown>)?.path)
    if (items.length === 0) return null
    const total = Math.max(0, Number(record.total) || Number(record.count) || items.length)
    return {
      kind: 'files',
      action: 'search',
      origin: 'project',
      query,
      scope: String(record.path ?? '').trim(),
      count: items.length,
      total: Math.max(total, items.length),
      scanned: Math.max(0, Number(record.filesScanned) || 0),
      elapsedMs: 0,
      truncated: record.truncated === true,
      timeLimitHit: record.timeLimitHit === true,
      items: items.slice(0, 10),
    }
  }
  if (functionName === 'plugin_dev' || functionName === 'plugin.dev') {
    const action = String(record.action ?? '').trim()
    if (action !== 'install') return null
    const plugin = (record.plugin ?? {}) as Record<string, unknown>
    const pluginId = String(plugin.id ?? '').trim()
    const previewPath = String(record.previewPath ?? '').trim()
    if (!pluginId || !previewPath) return null
    return {
      kind: 'plugin',
      action: 'install',
      pluginId,
      title: String(plugin.name ?? pluginId).trim() || pluginId,
      version: String(plugin.version ?? '').trim(),
      checksum: String(plugin.checksum ?? '').trim(),
      previewPath,
      directory: String(record.dir ?? '').trim(),
      pageCount: Math.max(0, Number(plugin.pageCount) || 0),
    }
  }
  if (functionName === 'skill_dev' || functionName === 'skill.dev') {
    const action = String(record.action ?? '').trim()
    if (action !== 'install') return null
    const skill = (record.skill ?? {}) as Record<string, unknown>
    const skillId = String(skill.id ?? '').trim()
    const previewPath = String(record.previewPath ?? '').trim()
    if (!skillId || !previewPath) return null
    return {
      kind: 'skill',
      action: 'install',
      skillId,
      title: String(skill.name ?? skillId).trim() || skillId,
      version: String(skill.version ?? '').trim(),
      checksum: String(skill.checksum ?? '').trim(),
      level: String(skill.level ?? '').trim(),
      risk: String(skill.risk ?? '').trim(),
      previewPath,
      directory: String(record.dir ?? '').trim(),
      triggerCount: Array.isArray(skill.triggers) ? skill.triggers.length : 0,
      instructionPreview: String(record.instructionPreview ?? '').slice(0, 900),
    }
  }
  return null
}

/** 内置浏览器工具卡：标题、网址、正文摘录和截图，不铺整段 JSON。 */
export function buildBrowserToolView(functionName: string, value: unknown): AgentToolView | null {
  if (functionName !== 'browser' || !value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const action = String(record.action ?? '').trim()
  if (!action) return null
  const screenshotRecord =
    record.screenshot && typeof record.screenshot === 'object'
      ? (record.screenshot as Record<string, unknown>)
      : null
  const fileId = String(screenshotRecord?.fileId ?? '').trim()
  return {
    kind: 'browser',
    action,
    title: String(record.title ?? '').trim(),
    url: String(record.url ?? '').trim(),
    pageId: String(record.pageId ?? '').trim(),
    native: record.native === true,
    textPreview: String(record.text ?? '').slice(0, 300),
    elementCount: Array.isArray(record.elements) ? record.elements.length : 0,
    screenshot: fileId
      ? {
          fileId,
          name: String(screenshotRecord?.name ?? '').trim(),
          relPath: String(screenshotRecord?.relPath ?? '').trim(),
        }
      : null,
  }
}

/**
 * 电脑接管工具卡：只保留操作名、一句话上下文和桌面截图。
 * 截图由 tools.ts 落成云空间文件（screenshot.fileId），界面拿它渲染图片，不再传 base64。
 */
export function buildComputerToolView(functionName: string, value: unknown): AgentToolView | null {
  if (functionName !== 'computer' || !value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const action = String(record.action ?? '').trim()
  if (!action) return null
  const screenshotRecord =
    record.screenshot && typeof record.screenshot === 'object'
      ? (record.screenshot as Record<string, unknown>)
      : null
  const fileId = String(screenshotRecord?.fileId ?? '').trim()
  const size =
    record.size && typeof record.size === 'object' ? (record.size as Record<string, unknown>) : null
  const label = [
    String(record.title ?? record.window ?? '').trim(),
    size ? `${Math.round(Number(size.width) || 0)}×${Math.round(Number(size.height) || 0)}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return {
    kind: 'computer',
    action,
    label,
    screenshot: fileId
      ? {
          fileId,
          name: String(screenshotRecord?.name ?? '').trim(),
          relPath: String(screenshotRecord?.relPath ?? '').trim(),
        }
      : null,
  }
}

/**
 * 终端工具卡：保留尾部输出和退出码，界面不用再解析被 1200 字截断的 JSON 摘要。
 * 命令刚开始时 output 为空，靠 running 显示“执行中”；结束时再补退出码和最后一行输出。
 */
export function buildTerminalToolView(functionName: string, value: unknown): AgentToolView | null {
  if (functionName !== 'terminal' || !value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const result =
    record.result && typeof record.result === 'object'
      ? (record.result as Record<string, unknown>)
      : record
  if (record.ok === false && !result.output) return null
  const output = typeof result.output === 'string' ? result.output : ''
  const exitRaw = result.exitCode
  const exitValue = exitRaw === null || exitRaw === undefined || exitRaw === '' ? Number.NaN : Number(exitRaw)
  const exitCode = Number.isFinite(exitValue) ? exitValue : null
  const running = result.running === true
  if (!output && !running && exitCode === null) return null
  return {
    kind: 'terminal',
    outputTail: output.slice(-1400),
    exitCode,
    running,
    timedOut: result.timedOut === true,
  }
}
