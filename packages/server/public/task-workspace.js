/**
 * 工作任务在当前会话里的状态条与详情。
 *
 * 统一历史后不再有独立任务列表：左侧历史由 chat.js 渲染会话行，任务只是会话上的
 * workTask 摘要。这里只维护“当前会话的任务”：一条轻量状态带 + 右侧工作台详情，
 * 不复制 sessionId，也不覆盖文件预览。
 */
(() => {
  const STATUS = {
    draft: { label: '准备中', tone: 'idle' },
    planning: { label: '拆解任务', tone: 'running' },
    waiting_plan_confirm: { label: '待确认计划', tone: 'wait' },
    running: { label: '执行中', tone: 'running' },
    waiting_user: { label: '待你补充', tone: 'wait' },
    waiting_approval: { label: '待审批', tone: 'wait' },
    paused: { label: '已暂停', tone: 'paused' },
    partial: { label: '部分完成', tone: 'warn' },
    completed: { label: '已完成', tone: 'done' },
    failed: { label: '未完成', tone: 'bad' },
    cancelled: { label: '已取消', tone: 'idle' },
  }
  const TERMINAL = new Set(['completed', 'cancelled'])
  const RUNNING = new Set(['draft', 'planning', 'waiting_plan_confirm', 'running', 'waiting_user', 'waiting_approval'])
  const RESUMABLE = new Set(['paused', 'partial', 'failed', 'waiting_user', 'waiting_plan_confirm'])
  const EVENT_LABEL = {
    'task.created': '任务创建',
    'task.status.changed': '状态更新',
    'task.plan.created': '计划生成',
    'task.plan.updated': '计划更新',
    'task.step.changed': '步骤更新',
    'task.tool': '工具执行',
    'task.approval.pending': '等待审批',
    'task.artifact.added': '产物登记',
    'task.run.started': '开始执行',
    'task.run.finished': '本轮结束',
    'task.acceptance.checked': '验收检查',
    'task.renamed': '重命名',
    'task.deleted': '任务删除',
  }

  const q = (selector, root = document) => root.querySelector(selector)
  const esc = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

  const state = {
    activeId: null,
    activeSessionId: null,
    detail: null,
    tasks: [],
    taskTotal: 0,
    taskCounts: {},
    boardOpen: false,
    boardScope: 'session',
    boardProjectId: null,
    boardQuery: '',
    boardResults: [],
    boardTotal: 0,
    boardCounts: {},
    boardHasMore: false,
    boardLoading: false,
    boardSearchTimer: 0,
    boardSearchSeq: 0,
    boardDragId: null,
    boardEditId: '',
    projectTaskName: '',
    projectTaskSearchOpen: false,
    projectTaskRestore: null,
    projectTaskName: '',
    projectTaskSearchOpen: false,
    projectTaskRestore: null,
    context: null,
    tab: 'events',
    events: [],
    // 改动页签里展开着的那一条（按 opId 记），换任务或收起时清空。
    openChange: '',
    files: [],
    filesTaskId: null,
    filesLoaded: false,
    filesLoading: false,
    filesTotal: 0,
    filesTruncated: false,
    lastSeq: 0,
    source: null,
    detailSeq: 0,
    refreshTimer: 0,
  }

  async function api(path, options = {}) {
    const response = await fetch(path, {
      credentials: 'same-origin',
      headers: {
        accept: 'application/json',
        ...(options.body ? { 'content-type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
      ...options,
      body: options.body ? JSON.stringify(options.body) : undefined,
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok) {
      const message = payload?.error?.message || payload?.message || `请求失败（${response.status}）`
      throw new Error(message)
    }
    return payload?.data ?? payload
  }

  function statusMeta(status) {
    return STATUS[status] || { label: String(status || '未知'), tone: 'idle' }
  }

  function statusChip(status) {
    const meta = statusMeta(status)
    return `<span class="task-status task-status-${meta.tone}"><i aria-hidden="true"></i>${esc(meta.label)}</span>`
  }

  function timeLabel(ms) {
    const date = new Date(Number(ms) || Date.now())
    if (Number.isNaN(date.getTime())) return ''
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }

  function shortText(value, limit = 120) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim()
    return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
  }

  function stepStatusLabel(status) {
    return {
      pending: '待开始',
      running: '进行中',
      done: '完成',
      failed: '失败',
      skipped: '跳过',
    }[status] || String(status || '')
  }

  function eventLine(event) {
    const payload = event.payload && typeof event.payload === 'object' ? event.payload : {}
    if (event.type === 'task.status.changed') {
      return `${payload.fromLabel || payload.from || '—'} → ${payload.toLabel || payload.to || '—'}${payload.reason ? ` · ${shortText(payload.reason, 80)}` : ''}`
    }
    if (event.type === 'task.step.changed') {
      return `${Number(payload.seq) || ''}${Number(payload.seq) ? '. ' : ''}${shortText(payload.title || '步骤', 70)} · ${stepStatusLabel(payload.status)}${payload.note ? ` · ${shortText(payload.note, 90)}` : ''}`
    }
    if (event.type === 'task.tool') {
      const name = shortText(payload.name || payload.toolId || '工具', 40)
      return `${name} · ${payload.status === 'error' ? '失败' : '完成'}${payload.summary ? ` · ${shortText(payload.summary, 110)}` : ''}`
    }
    if (event.type === 'task.artifact.added') {
      return `${shortText(payload.name || '产物', 70)}${payload.relPath ? ` · ${shortText(payload.relPath, 80)}` : ''}`
    }
    if (event.type === 'task.approval.pending') {
      return `${shortText(payload.toolName || payload.toolId || '敏感操作', 40)}需要确认${payload.argsSummary ? ` · ${shortText(payload.argsSummary, 80)}` : ''}`
    }
    if (event.type === 'task.plan.created' || event.type === 'task.plan.updated') {
      return `${shortText(payload.title || '任务计划', 60)}${payload.stepCount ? ` · ${payload.stepCount} 步` : ''}${payload.created ? ' · 新建' : ''}`
    }
    if (event.type === 'task.run.finished') {
      const accepted = payload.acceptanceStatus === 'passed' ? '验收通过' : payload.acceptanceStatus === 'unmet' ? '验收未通过' : '已结束'
      return `${accepted}${payload.stopReason ? ` · ${shortText(payload.stopReason, 90)}` : ''}`
    }
    if (event.type === 'task.acceptance.checked') {
      return payload.passed ? '验收通过' : `验收未通过${payload.missing?.length ? ` · ${payload.missing.map((item) => shortText(item, 40)).join('、')}` : ''}`
    }
    if (event.type === 'task.renamed') return `${shortText(payload.from || '—', 40)} → ${shortText(payload.to || '—', 40)}`
    if (event.type === 'task.created') return shortText(payload.title || '工作任务', 70)
    if (event.type === 'task.deleted') return shortText(payload.reason || '任务已删除', 80)
    if (payload.summary) return shortText(payload.summary, 120)
    return ''
  }

  function progressOf() {
    const progress = state.detail?.progress || {}
    const total = Math.max(0, Number(progress.stepTotal) || 0)
    const done = Math.max(0, Math.min(total, Number(progress.stepDone) || 0))
    return { total, done, artifacts: Math.max(0, Number(progress.artifactCount) || 0) }
  }

  function renderProgressSegments(total, done, task) {
    const track = q('#task-dock-segments')
    if (!track) return
    const percent = total > 0 ? Math.round(done / total * 100) : (task.status === 'completed' ? 100 : 0)
    const count = total > 0 ? Math.min(total, 8) : 1
    const running = RUNNING.has(task.status)
    const segmentState = (index) => {
      if (total === 0) return 'empty'
      if (index < done) return 'done'
      if (running && index === done) return 'current'
      return 'pending'
    }
    track.innerHTML = Array.from({ length: count }, (_, index) => (
      `<span class="task-progress-segment is-${segmentState(index)}" aria-hidden="true"></span>`
    )).join('')
    track.setAttribute('aria-valuenow', String(percent))
    track.setAttribute('aria-valuetext', total > 0 ? `${done}/${total} 步完成` : '尚未生成计划')
  }

  function renderDock() {
    const dock = q('#task-dock')
    if (!dock) return
    const task = state.detail?.task
    if (!task || TERMINAL.has(task.status)) {
      // 任务已完成或已取消后，顶部状态带只剩摘要信息，正文与任务详情里都能看到；
      // 不再占用对话区顶部，仅执行中的任务保留这条状态与暂停/取消入口。
      dock.hidden = true
      return
    }
    dock.hidden = false
    const meta = statusMeta(task.status)
    const { total, done, artifacts } = progressOf()
    const status = q('#task-dock-status')
    if (status) status.innerHTML = statusChip(task.status)
    const progressText = q('#task-dock-progress-text')
    if (progressText) {
      progressText.textContent = total > 0 ? `${done}/${total} 步` : (task.status === 'planning' ? '正在拆解' : '准备开始')
    }
    renderProgressSegments(total, done, task)
    const artifactsNode = q('#task-dock-artifacts')
    if (artifactsNode) {
      artifactsNode.hidden = artifacts === 0
      artifactsNode.innerHTML = artifacts > 0
        ? `<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3.1 1.8h5l2.8 2.8v7.6H3.1V1.8Z" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M8.1 1.9v2.8h2.7" fill="none" stroke="currentColor" stroke-width="1.1"/></svg><span>${artifacts} 个产物</span>`
        : ''
    }
    const pause = q('#task-dock-pause')
    const resume = q('#task-dock-resume')
    const cancel = q('#task-dock-cancel')
    if (pause) pause.hidden = !RUNNING.has(task.status)
    if (resume) resume.hidden = !RESUMABLE.has(task.status)
    if (cancel) cancel.hidden = TERMINAL.has(task.status)
    dock.dataset.status = task.status
    dock.dataset.tone = meta.tone
  }

  function eventsHtml() {
    const events = state.events.slice(-80)
    if (events.length === 0) {
      return `<div class="task-empty">还没有执行事件。任务开始后，计划、步骤、工具和产物会按时间出现在这里。</div>`
    }
    return `<ol class="task-event-list" aria-label="任务执行事件">
      ${events.map((event) => `<li class="task-event type-${esc(String(event.type || '').replace(/\./g, '-'))}">
        <span class="task-event-time">${timeLabel(event.createdAt)}</span>
        <span class="task-event-main">
          <strong>${esc(EVENT_LABEL[event.type] || event.type || '事件')}</strong>
          <span>${esc(eventLine(event))}</span>
        </span>
      </li>`).join('')}
    </ol>`
  }

  function artifactSourceLabel(artifact) {
    if (artifact.fileId) return '云空间'
    const path = String(artifact.relPath || '')
    if (/^[a-zA-Z]:[\\/]/.test(path) || /^\\\\/.test(path)) return '本机'
    return path ? '项目' : ''
  }

  function artifactTypeLabel(name) {
    const ext = (/\.([a-z0-9]+)$/i.exec(String(name || ''))?.[1] || '').toLowerCase()
    if (['docx', 'doc', 'rtf', 'odt'].includes(ext)) return '文档'
    if (['xlsx', 'xls', 'csv', 'tsv'].includes(ext)) return '表格'
    if (['pptx', 'ppt'].includes(ext)) return '演示'
    if (ext === 'pdf') return 'PDF'
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext)) return '图片'
    if (['html', 'htm'].includes(ext)) return '网页'
    if (['md', 'markdown', 'txt', 'log', 'json'].includes(ext)) return '文本'
    if (['zip', 'tar', 'gz', 'tgz', '7z', 'rar'].includes(ext)) return '压缩包'
    return ''
  }

  function artifactsHtml(detail) {
    const artifacts = Array.isArray(detail.artifacts) ? detail.artifacts : []
    const projectId = String(detail.task?.projectId || '')
    if (artifacts.length === 0) {
      return `<div class="task-empty">还没有登记产物。交付型任务至少需要一个可打开产物；文件写入成功后会出现在这里。</div>`
    }
    return `<div class="task-artifact-list">
      ${artifacts.map((artifact) => {
        const openable = Boolean(artifact.fileId || artifact.relPath)
        const meta = [artifactSourceLabel(artifact), artifactTypeLabel(artifact.name), artifact.sizeBytes ? formatSize(artifact.sizeBytes) : '']
          .filter(Boolean)
          .join(' · ')
        return `<button class="task-artifact" type="button" ${openable ? '' : 'disabled'} data-artifact-id="${esc(artifact.id)}" data-file-id="${esc(artifact.fileId || '')}" data-project-id="${esc(projectId)}" data-rel-path="${esc(artifact.relPath || '')}">
          <span class="task-artifact-icon" aria-hidden="true">${artifact.kind === 'sheet' ? '▦' : artifact.kind === 'image' ? '▧' : '▤'}</span>
          <span class="task-artifact-main">
            <strong>${esc(artifact.name || '未命名产物')}</strong>
            <span>${esc(artifact.relPath || artifact.fileId || '云空间产物')}</span>
            ${meta ? `<small>${esc(meta)}</small>` : ''}
          </span>
          <span class="task-artifact-open" aria-hidden="true">${openable ? '打开' : '已失效'}</span>
        </button>`
      }).join('')}
    </div>`
  }

  function acceptanceHtml(detail) {
    const task = detail.task || {}
    const items = Array.isArray(task.acceptance) ? task.acceptance : []
    const summary = task.acceptanceStatus === 'passed' ? '验收通过' : task.acceptanceStatus === 'unmet' ? '验收未通过' : '待验收'
    return `<div class="task-acceptance">
      <div class="task-acceptance-head ${esc(task.acceptanceStatus || 'pending')}">
        <strong>${summary}</strong>
        <span>${items.filter((item) => item.status === 'passed').length}/${items.length} 条通过</span>
      </div>
      ${items.length === 0 ? '<div class="task-empty">还没有验收标准。计划步骤写入 acceptance 后，这里会逐条核对。</div>' : `<ul>
        ${items.map((item) => `<li class="is-${esc(item.status)}">
          <span class="task-accept-mark" aria-hidden="true">${item.status === 'passed' ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5"/></svg>' : item.status === 'unmet' ? '!' : '·'}</span>
          <span><strong>${esc(item.label || item.key || '验收项')}</strong>${item.evidence?.length ? `<small>${esc(item.evidence.map((line) => shortText(line, 70)).join('；'))}</small>` : '<small>缺少证据</small>'}</span>
        </li>`).join('')}
      </ul>`}
      ${task.resultSummary ? `<div class="task-result"><span>本轮结论</span><p>${esc(shortText(task.resultSummary, 400))}</p></div>` : ''}
      ${Array.isArray(detail.runs) && detail.runs.length > 0 ? `<div class="task-run-list"><span>执行记录</span>${detail.runs.slice(-6).reverse().map((run) => `<div><strong>第 ${esc(run.attempt)} 次</strong><small>${esc(run.status)} · ${timeLabel(run.startedAt)}${run.stopReason ? ` · ${esc(shortText(run.stopReason, 60))}` : ''}</small></div>`).join('')}</div>` : ''}
    </div>`
  }

  const CHANGE_TOOL_LABEL = {
    'project.write': '写入项目文件',
    'project.edit': '修改项目文件',
    'project.delete': '删除项目文件',
    'fs.write': '写入本机文件',
    'fs.writeBinary': '写入本机文件',
    'fs.edit': '修改本机文件',
    'fs.trash': '删除本机文件',
    'fs.move': '移动本机文件',
    'fs.rename': '重命名本机文件',
    'fs.archive': '打包',
    'fs.unpack': '解压',
    'fs.batch': '批量整理',
  }

  function changeStatusText(change) {
    const status = String(change.status || '')
    if (status === 'undone') return '已撤回'
    if (status === 'failed') return '撤回失败'
    if (status === 'expired') return '快照已失效'
    return ''
  }

  const CHANGE_KIND_LABEL = {
    create: '新建',
    overwrite: '覆盖',
    edit: '修改',
    write: '写入',
    delete: '删除',
    move: '移动',
    copy: '复制',
  }

  /** 大小只给一个粗粒度读数：改动台账回答「改了多少」，不需要字节级精度。 */
  function changeSizeText(size) {
    const value = Number(size) || 0
    if (value <= 0) return ''
    if (value < 1024) return `${value} B`
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10240 ? 1 : 0)} KB`
    return `${(value / (1024 * 1024)).toFixed(1)} MB`
  }

  function changeDiffStat(diff) {
    if (!diff || !Array.isArray(diff.lines) || diff.lines.length === 0) return ''
    return `+${Number(diff.added) || 0} −${Number(diff.removed) || 0}`
  }

  function changeDiffHtml(diff) {
    if (!diff || !Array.isArray(diff.lines) || diff.lines.length === 0) return ''
    const rows = diff.lines.map((line) => {
      const type = line.type === 'add' ? 'add' : 'del'
      const sign = type === 'add' ? '+' : '−'
      return `<div class="task-change-diff-line is-${type}"><span class="task-change-diff-sign">${sign}</span><span>${esc(line.text || '')}</span></div>`
    }).join('')
    const more = diff.truncated
      ? '<div class="task-change-diff-more">只列出前 80 行，想看全文点上面的路径打开文件</div>'
      : ''
    return `<div class="task-change-diff" role="region" aria-label="这次改动的内容">${rows}${more}</div>`
  }

  function changesHtml(detail) {
    const changes = Array.isArray(detail?.changes) ? detail.changes : []
    if (changes.length === 0) {
      return '<div class="task-empty">这个任务还没有改过文件。写入、改名、删除都会记在这里，可以逐条撤回。</div>'
    }
    const rows = changes.slice().reverse()
    return `<div class="task-change-list" aria-label="本任务改动">
      ${rows.map((change) => {
        const status = String(change.status || '')
        const active = status === 'active'
        const tool = CHANGE_TOOL_LABEL[change.toolId] || change.toolId || '改动'
        const path = String(change.path || '')
        const statusText = changeStatusText(change)
        const kindLabel = CHANGE_KIND_LABEL[String(change.kind || '')] || ''
        const sizeText = changeSizeText(change.sizeAfter)
        const diffStat = changeDiffStat(change.diff)
        const diffHtml = changeDiffHtml(change.diff)
        const open = Boolean(diffHtml) && statusText === '' && state.openChange === change.opId
        const line = Number(change.line) || 0
        const meta = [kindLabel || tool, sizeText, diffStat, timeLabel(change.createdAt)]
          .filter((part) => Boolean(part))
          .join(' · ')
        // 行号只在展开后给一个入口：平时挤在副行里没必要，展开的人才是想看原文定位的人。
        const locate = open && line > 0
          ? `<button class="task-change-locate" type="button" data-change-locate="${esc(change.opId)}">在第 ${line} 行查看原文</button>`
          : ''
        return `<div class="task-change is-${esc(status)}${diffHtml && active ? ' is-diffable' : ''}${open ? ' is-open' : ''}"
          ${diffHtml && active ? `data-change-toggle="${esc(change.opId)}" role="button" tabindex="0" aria-expanded="${open ? 'true' : 'false'}"` : ''}>
          <span class="task-change-main">
            <strong title="${esc(path)}">${esc(path || '未知路径')}</strong>
            <span>${esc(meta)}</span>
          </span>
          ${active
            ? `<button class="task-change-undo" type="button" data-change-op="${esc(change.opId)}">撤回</button>`
            : `<span class="task-change-state"${change.note ? ` title="${esc(change.note)}"` : ''}>${esc(statusText)}</span>`}
          ${open ? `${diffHtml}${locate}` : ''}
        </div>`
      }).join('')}
    </div>`
  }

  function fileAccessLabel(file) {
    if (file.kind === 'dir') return '目录'
    if (file.access === 'delete') return '删'
    if (file.access === 'write') return '写'
    return '读'
  }

  function fileMetaText(file) {
    const parts = []
    // 来源先给：同一个清单里既有项目内相对路径也有本机绝对路径，不标来源分不清是哪台机器。
    const scope = String(file.scope || 'project')
    parts.push(scope === 'machine' ? '本机' : scope === 'cloud' ? '云空间' : '项目')
    if (file.kind === 'dir') {
      parts.push('看过目录')
    } else if (file.access === 'delete') {
      parts.push(changeStatusText(file) || '删除')
    } else if (file.access === 'write') {
      const state_ = changeStatusText(file)
      parts.push(state_ ? `写入后${state_}` : '写入')
    }
    if (file.kind !== 'dir' && Number(file.reads) > 0) {
      parts.push(Number(file.reads) > 1 ? `读 ${Number(file.reads)} 次` : '读过')
    }
    parts.push(timeLabel(file.lastAt))
    return parts.join(' · ')
  }

  function filesHtml() {
    // 整个项目的入口放在清单上方：清单只列「这个任务碰过的」，想翻全量得靠文件浏览器。
    const projectId = String(state.detail?.task?.projectId || '')
    const browser = projectId
      ? `<div class="task-files-head"><span>这个任务碰过的文件</span><button class="task-files-browser" type="button" data-task-file-browser="${esc(projectId)}">打开工作空间</button></div>`
      : ''
    if (!state.filesLoaded || state.filesTaskId !== state.activeId) {
      return `${browser}<div class="task-empty">${state.filesLoading ? '正在整理这个任务碰过的文件…' : '还没有加载文件清单。'}</div>`
    }
    const files = Array.isArray(state.files) ? state.files : []
    if (files.length === 0) {
      return `${browser}<div class="task-empty">这个任务还没有碰过文件。读过、写过、删过的文件都会列在这里，标着来源，点一下就能打开。</div>`
    }
    const body = files.map((file) => {
      const access = String(file.access || 'read')
      const scope = String(file.scope || 'project')
      const path = String(file.path || '')
      const main = `<span class="task-file-badge is-${esc(access)}${file.kind === 'dir' ? ' is-dir' : ''}" aria-hidden="true">${esc(fileAccessLabel(file))}</span>
        <span class="task-file-main">
          <strong title="${esc(path)}">${esc(path || '未知路径')}</strong>
          <span>${esc(fileMetaText(file))}</span>
        </span>`
      if (file.kind === 'dir') {
        return `<div class="task-file is-dir">${main}</div>`
      }
      // 能撤回的条目直接在行尾给按钮，不逼用户切到「改动」页再找同一条。
      // undoOpId 指向最新一条仍 active 的记录：最新那条撤回后，前一版还能继续撤回。
      const undoOp = String(file.undoOpId || '')
      const tail = undoOp
        ? `<button class="task-file-undo" type="button" data-file-undo="${esc(undoOp)}">撤回</button>`
        : '<span class="task-file-open" aria-hidden="true">打开</span>'
      return `<div class="task-file" role="button" tabindex="0" data-file-path="${esc(path)}" data-file-scope="${esc(scope)}">${main}${tail}</div>`
    }).join('')
    const note = state.filesTruncated
      ? `<div class="task-files-note">只显示最近 ${files.length} 个文件，共 ${Number(state.filesTotal) || files.length} 个。</div>`
      : ''
    return `${browser}<div class="task-file-list" aria-label="本任务碰过的文件">${body}</div>${note}`
  }

  /** 工作空间是桌面端能力：优先开成主窗口里的标签，老客户端退回独立窗口。 */
  function openProjectFileBrowser(projectId) {
    const id = String(projectId || '')
    if (!id) return
    const host = window.eabDesktop
    const openTab = host?.isDesktop && typeof host.openFileWorkspace === 'function'
      ? host.openFileWorkspace
      : null
    const openWindow = host?.isDesktop && typeof host.openFileBrowser === 'function' ? host.openFileBrowser : null
    if (!openTab && !openWindow) {
      // 网页端没有桌面宿主：优先复用主界面的右栏标签，把只读工作空间嵌进去。
      if (typeof window.openWorkspaceReadonlyPage === 'function') {
        window.openWorkspaceReadonlyPage(id)
        return
      }
      // 兜底才开新窗口（某些浏览器会拦新窗口）。
      const url = new URL('/workspace', location.origin)
      url.searchParams.set('project', id)
      const company = new URLSearchParams(location.search).get('company')
      if (company) url.searchParams.set('company', company)
      const as = new URLSearchParams(location.search).get('as')
      if (as) url.searchParams.set('as', as)
      url.searchParams.set('embed', '1')
      window.open(url.toString(), '_blank')
      return
    }
    const call = openTab
      ? () => openTab(id, String(state.activeSessionId || state.detail?.task?.sessionId || ''))
      : () => openWindow(id)
    Promise.resolve(call())
      .then((res) => {
        if (res && res.ok === false) notify(res.error || '打不开工作空间')
      })
      .catch((error) => notify(error?.message || '打不开工作空间'))
  }

  async function loadFiles(taskId, { quiet = false } = {}) {
    if (!taskId || state.filesLoading) return
    state.filesLoading = true
    if (state.tab === 'files') renderPane()
    try {
      const data = await api(`/api/work-tasks/${encodeURIComponent(taskId)}/files?limit=200`)
      if (state.activeId !== taskId) return
      state.files = Array.isArray(data?.files) ? data.files : []
      state.filesTotal = Number(data?.total) || state.files.length
      state.filesTruncated = Boolean(data?.truncated)
      state.filesTaskId = taskId
      state.filesLoaded = true
    } catch (error) {
      if (!quiet) notify(error.message || '读取任务文件清单失败')
    } finally {
      state.filesLoading = false
      if (state.tab === 'files') renderPane()
    }
  }

  function openTaskFile(path, scope, line = 0) {
    if (!path) return
    const at = Number(line) || 0
    if (scope === 'machine') {
      window.dispatchEvent(new CustomEvent('eab:task-open-abs', { detail: { path, line: at } }))
      return
    }
    const projectId = String(state.detail?.task?.projectId || '')
    window.dispatchEvent(new CustomEvent('eab:task-open-local', { detail: { relPath: path, projectId, line: at } }))
  }

  function formatSize(bytes) {
    const value = Number(bytes) || 0
    if (value < 1024) return `${value} B`
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
    return `${(value / 1024 / 1024).toFixed(1)} MB`
  }

  function mergeTaskSummary(task) {
    if (!task?.id) return
    const index = state.tasks.findIndex((item) => item.id === task.id)
    if (index >= 0) state.tasks[index] = { ...state.tasks[index], ...task }
    const boardIndex = state.boardResults.findIndex((item) => item.id === task.id)
    if (boardIndex >= 0) state.boardResults[boardIndex] = { ...state.boardResults[boardIndex], ...task }
  }

  function dayLabel(ms) {
    const date = new Date(Number(ms) || Date.now())
    if (Number.isNaN(date.getTime())) return ''
    const pad = (value) => String(value).padStart(2, '0')
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  }

  async function loadBoardPage({ query = '', offset = 0, append = false } = {}) {
    const sessionId = state.activeSessionId || state.detail?.task?.sessionId
    const projectId = state.boardProjectId
    if (!projectId && !sessionId) return
    const seq = ++state.boardSearchSeq
    state.boardLoading = true
    renderProjectTaskList()
    try {
      const scopeQuery = projectId
        ? `projectId=${encodeURIComponent(projectId)}${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ''}`
        : `sessionId=${encodeURIComponent(sessionId)}`
      const data = await api(`/api/work-tasks?${scopeQuery}&q=${encodeURIComponent(query)}&limit=200&offset=${Math.max(0, Number(offset) || 0)}`)
      if (seq !== state.boardSearchSeq) return
      const tasks = Array.isArray(data?.tasks) ? data.tasks : []
      if (append) {
        const seen = new Set(state.boardResults.map((task) => task.id))
        state.boardResults = state.boardResults.concat(tasks.filter((task) => !seen.has(task.id)))
      } else {
        state.boardResults = tasks
      }
      state.boardQuery = String(data?.query ?? query)
      state.boardTotal = Number(data?.total) || state.boardResults.length
      state.boardCounts = data?.statusCounts && typeof data.statusCounts === 'object' ? data.statusCounts : {}
      state.boardHasMore = Boolean(data?.hasMore)
      state.boardLoading = false
      renderProjectTaskList()
    } catch (error) {
      if (seq !== state.boardSearchSeq) return
      state.boardLoading = false
      renderProjectTaskList()
      notify(error.message)
    }
  }

  function projectTaskProgress(task) {
    return Number(task.stepTotal) > 0
      ? `${Number(task.stepDone) || 0}/${Number(task.stepTotal)} 步`
      : '未拆解'
  }

  function projectTaskSource(task) {
    if (!task.sessionId || task.sessionId === state.activeSessionId) return ''
    return `来自 ${shortText(task.sessionTitle || '其他会话', 16)}`
  }

  function openProjectTasks({ projectId, projectName, sessionId, sessionName } = {}) {
    const panel = q('#project-task-panel')
    if (!panel) return
    const sid = String(sessionId || '').trim()
    const pid = String(projectId || state.context?.projectId || '').trim()
    if (!pid && !sid) return
    const wasOpen = state.boardOpen && !panel.hidden
    state.boardOpen = true
    state.boardScope = pid ? 'project' : 'session'
    state.boardProjectId = pid
    if (sid) state.activeSessionId = sid
    state.projectTaskName = String(projectName || sessionName || state.context?.projectName || (pid ? '项目' : '会话'))
    state.boardQuery = ''
    state.boardResults = []
    state.boardTotal = 0
    state.boardCounts = {}
    state.boardHasMore = false
    state.boardLoading = true
    state.projectTaskSearchOpen = false
    if (!wasOpen) {
      state.projectTaskRestore = {
        projectListHidden: Boolean(q('#project-list')?.hidden),
        sessionsHidden: Boolean(q('#side-sessions')?.hidden),
      }
    }
    const projectList = q('#project-list')
    const sessions = q('#side-sessions')
    if (projectList) projectList.hidden = true
    if (sessions) sessions.hidden = true
    panel.hidden = false
    renderProjectTaskShell()
    void loadBoardPage({ query: '', offset: 0 })
    window.dispatchEvent(new CustomEvent('eab:task-panel', { detail: { open: true } }))
  }

  function closeProjectTasks({ focus = false, silent = false } = {}) {
    const panel = q('#project-task-panel')
    const projectId = state.boardProjectId
    const wasOpen = state.boardOpen || Boolean(panel && !panel.hidden)
    state.boardOpen = false
    state.boardLoading = false
    state.boardQuery = ''
    state.boardDragId = null
    state.boardEditId = ''
    state.projectTaskSearchOpen = false
    state.boardSearchSeq += 1
    if (panel) {
      panel.hidden = true
      panel.innerHTML = ''
    }
    const restore = state.projectTaskRestore
    const projectList = q('#project-list')
    const sessions = q('#side-sessions')
    if (projectList) projectList.hidden = restore?.projectListHidden ?? false
    if (sessions) sessions.hidden = restore?.sessionsHidden ?? true
    state.projectTaskRestore = null
    if (focus && projectId) {
      const entry = Array.from(document.querySelectorAll('[data-project-tasks]'))
        .find((item) => item.dataset.projectTasks === projectId)
      entry?.focus()
    }
    if (wasOpen && !silent) {
      window.dispatchEvent(new CustomEvent('eab:task-panel', { detail: { open: false } }))
    }
  }

  function renderProjectTaskShell() {
    const panel = q('#project-task-panel')
    if (!panel) return
    const total = Math.max(Number(state.boardTotal) || 0, state.boardResults.length)
    const query = String(state.boardQuery || '').trim()
    panel.innerHTML = `<div class="project-task-head">
        <button class="project-task-back" type="button" data-project-task-back title="返回项目与对话" aria-label="返回项目与对话">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 4 6 8l4 4" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <div class="project-task-head-copy">
          <strong>${esc(shortText(state.projectTaskName || '项目', 24))}</strong>
          <span id="project-task-count">${state.boardLoading ? '正在加载' : (query ? `${total} 个匹配` : `${total} 个任务`)}</span>
        </div>
        <button class="project-task-search-btn" type="button" data-project-task-search aria-label="搜索任务" title="搜索任务" aria-expanded="${state.projectTaskSearchOpen}">
          <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="6.8" cy="6.8" r="4.2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="m10 10 2.9 2.9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
        </button>
      </div>
      <div class="project-task-search-row" ${state.projectTaskSearchOpen ? '' : 'hidden'}>
        <input id="project-task-search" type="search" placeholder="搜索任务" value="${esc(query)}" autocomplete="off" />
      </div>
      <div class="project-task-list" id="project-task-list"></div>`
    renderProjectTaskList()
  }

  function sortedBoardTasks(tasks) {
    return [...tasks].sort((a, b) => {
      const so = (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0)
      if (so) return so
      const ts = (Number(a.taskSeq) || 0) - (Number(b.taskSeq) || 0)
      if (ts) return ts
      return (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0)
    })
  }

  function renderProjectTaskList() {
    const list = q('#project-task-list')
    if (!list) return
    const tasks = sortedBoardTasks(state.boardResults)
    const total = Math.max(Number(state.boardTotal) || 0, tasks.length)
    const query = String(state.boardQuery || '').trim()
    const count = q('#project-task-count')
    if (count) count.textContent = state.boardLoading && tasks.length === 0
      ? '正在加载'
      : (query ? `${total} 个匹配` : `${total} 个任务`)
    if (tasks.length === 0) {
      list.innerHTML = state.boardLoading
        ? '<div class="project-task-empty">正在加载…</div>'
        : `<div class="project-task-empty">${query ? '没有匹配的任务' : '这个项目还没有任务'}</div>`
      return
    }
    const canDrag = !query
    list.innerHTML = `${tasks.map((task, index) => {
      const meta = statusMeta(task.status)
      const active = task.id === state.activeId
      const progress = projectTaskProgress(task)
      const source = projectTaskSource(task)
      const editing = state.boardEditId === task.id
      const dragCls = state.boardDragId === task.id ? ' is-dragging' : ''
      const copyBody = editing
        ? `<input class="project-task-rename-input" type="text" value="${esc(task.title || '')}" maxlength="120" autocomplete="off" aria-label="重命名任务" />`
        : `<strong>${esc(shortText(task.title || '工作任务', 80))}</strong>
          <span>${esc(meta.label)} · ${esc(progress)}${source ? ` · ${esc(source)}` : ''}</span>`
      return `<div class="project-task-row${active ? ' is-active' : ''}${dragCls}" data-task-row="${esc(task.id)}">
        <span class="project-task-grip" ${canDrag ? 'draggable="true"' : ''} title="拖拽排序" aria-hidden="true">
          <svg viewBox="0 0 16 16"><circle cx="5.5" cy="3.2" r="1.1" fill="currentColor"/><circle cx="10.5" cy="3.2" r="1.1" fill="currentColor"/><circle cx="5.5" cy="8" r="1.1" fill="currentColor"/><circle cx="10.5" cy="8" r="1.1" fill="currentColor"/><circle cx="5.5" cy="12.8" r="1.1" fill="currentColor"/><circle cx="10.5" cy="12.8" r="1.1" fill="currentColor"/></svg>
        </span>
        <button class="project-task-item" type="button" data-project-task-open="${esc(task.id)}" aria-current="${active ? 'true' : 'false'}" title="${esc(shortText(task.title || '工作任务', 80))}">
          <span class="project-task-dot is-${esc(meta.tone)}" aria-hidden="true"></span>
          <span class="project-task-copy">${copyBody}</span>
        </button>
        <span class="project-task-actions">
          <button class="project-task-icon project-task-move-up" type="button" data-project-task-move-up="${esc(task.id)}" title="上移" aria-label="上移" ${index === 0 ? 'disabled' : ''}>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 12V4M4.5 7.5 8 4l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          <button class="project-task-icon project-task-delete" type="button" data-project-task-delete="${esc(task.id)}" title="删除任务：${esc(shortText(task.title || '工作任务', 40))}" aria-label="删除任务：${esc(shortText(task.title || '工作任务', 40))}">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 4.4h9.6M6.4 4.4V3.1c0-.4.3-.7.7-.7h1.8c.4 0 .7.3.7.7v1.3M4.7 4.4l.5 8.3c0 .5.4.9.9.9h3.8c.5 0 .9-.4.9-.9l.5-8.3" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          <button class="project-task-icon project-task-edit" type="button" data-project-task-edit="${esc(task.id)}" title="重命名" aria-label="重命名">
            <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="3" r="1.1" fill="currentColor"/><circle cx="8" cy="8" r="1.1" fill="currentColor"/><circle cx="8" cy="13" r="1.1" fill="currentColor"/></svg>
          </button>
        </span>
      </div>`
    }).join('')}${state.boardHasMore
      ? `<button class="project-task-more" type="button" id="project-task-more" ${state.boardLoading ? 'disabled' : ''}>${state.boardLoading ? '加载中…' : `加载更多（${tasks.length} / ${total}）`}</button>`
      : ''}`
  }

  function toggleProjectTaskSearch(open) {
    state.projectTaskSearchOpen = Boolean(open)
    const row = q('.project-task-search-row')
    const button = q('[data-project-task-search]')
    if (row) row.hidden = !state.projectTaskSearchOpen
    if (button) button.setAttribute('aria-expanded', String(state.projectTaskSearchOpen))
    if (state.projectTaskSearchOpen) q('#project-task-search')?.focus()
  }

  function openProjectTask(taskId) {
    const task = state.boardResults.find((item) => item.id === taskId)
    if (!task?.sessionId) {
      notify('任务所属对话不存在，无法打开')
      return
    }
    void (async () => {
      try {
        await api(`/api/work-tasks/${encodeURIComponent(taskId)}/activate`, { method: 'POST' })
        const sameSession = task.sessionId === state.activeSessionId
        closeProjectTasks()
        if (!sameSession) {
          window.dispatchEvent(new CustomEvent('eab:task-open-session', {
            detail: { sessionId: task.sessionId, taskId },
          }))
          return
        }
        await loadDetail(taskId)
        window.dispatchEvent(new CustomEvent('eab:task-pane', {
          detail: { open: true, sessionId: task.sessionId },
        }))
      } catch (error) {
        notify(error.message)
      }
    })()
  }

  /** 按目标顺序本地乐观重排并上报后端；失败回滚到原顺序。 */
  async function applyReorder(orderedIds) {
    const snapshot = state.boardResults.map((item) => item.id)
    const byId = new Map(state.boardResults.map((item) => [item.id, item]))
    state.boardResults = orderedIds.map((id) => byId.get(id)).filter(Boolean)
    renderProjectTaskList()
    try {
      await api('/api/work-tasks/reorder', { method: 'POST', body: { orderedIds } })
    } catch (error) {
      const rollback = new Map(state.boardResults.map((item) => [item.id, item]))
      state.boardResults = snapshot.map((id) => rollback.get(id)).filter(Boolean)
      renderProjectTaskList()
      notify(error.message)
    }
  }

  function moveBoardTaskUp(taskId) {
    const ids = sortedBoardTasks(state.boardResults).map((item) => item.id)
    const index = ids.indexOf(taskId)
    if (index <= 0) return
    const prev = ids[index - 1]
    ids[index - 1] = taskId
    ids[index] = prev
    void applyReorder(ids)
  }

  function startEditTask(taskId) {
    state.boardEditId = taskId
    renderProjectTaskList()
    requestAnimationFrame(() => {
      const input = q('.project-task-rename-input')
      input?.focus()
      input?.select()
    })
  }

  function cancelEditTask() {
    state.boardEditId = ''
    renderProjectTaskList()
  }

  async function commitEditTask(taskId, rawValue) {
    const title = String(rawValue ?? '').trim()
    const task = state.boardResults.find((item) => item.id === taskId)
    state.boardEditId = ''
    if (!task) return
    if (!title || title === task.title) {
      renderProjectTaskList()
      return
    }
    const index = state.boardResults.findIndex((item) => item.id === taskId)
    const snapshot = index >= 0 ? { ...state.boardResults[index] } : null
    if (index >= 0) state.boardResults[index] = { ...state.boardResults[index], title }
    renderProjectTaskList()
    try {
      await api(`/api/work-tasks/${encodeURIComponent(taskId)}`, { method: 'PATCH', body: { title } })
      toast('任务已重命名')
    } catch (error) {
      if (index >= 0 && snapshot) state.boardResults[index] = snapshot
      renderProjectTaskList()
      notify(error.message)
    }
  }

  function renderPaneActions(task) {
    const pause = q('#task-pane-pause')
    const resume = q('#task-pane-resume')
    const cancel = q('#task-pane-cancel')
    if (!pause || !resume || !cancel) return
    const status = String(task?.status || '')
    pause.hidden = !task || !RUNNING.has(status)
    resume.hidden = !task || !RESUMABLE.has(status)
    cancel.hidden = !task || TERMINAL.has(status)
  }

  function renderPane() {
    const pane = q('#task-pane')
    if (!pane) return
    const task = state.detail?.task
    const tabs = q('#task-pane-tabs')
    if (tabs) tabs.hidden = false
    if (!task) {
      q('#task-pane-title').textContent = '工作任务'
      q('#task-pane-status').innerHTML = ''
      q('#task-pane-body').innerHTML = ''
      renderPaneActions(null)
      return
    }
    q('#task-pane-title').textContent = task.title || '工作任务'
    q('#task-pane-status').innerHTML = statusChip(task.status)
    // 对话里不再挂常驻任务条（和豆包/DSH 一样，进度只出现在消息内），
    // 暂停/继续/取消统一收到右侧任务详情里；用户主动打开才看得见。
    renderPaneActions(task)
    for (const tab of pane.querySelectorAll('[data-task-tab]')) {
      const active = tab.dataset.taskTab === state.tab
      tab.classList.toggle('is-active', active)
      tab.setAttribute('aria-selected', active ? 'true' : 'false')
    }
    const body = q('#task-pane-body')
    if (!body) return
    if (state.tab === 'artifacts') body.innerHTML = artifactsHtml(state.detail)
    else if (state.tab === 'acceptance') body.innerHTML = acceptanceHtml(state.detail)
    else if (state.tab === 'changes') body.innerHTML = changesHtml(state.detail)
    else if (state.tab === 'files') body.innerHTML = filesHtml()
    else body.innerHTML = eventsHtml()
  }

  function renderAll() {
    renderDock()
    renderPane()
    if (state.boardOpen) renderProjectTaskList()
  }

  async function loadDetail(taskId, { quiet = false } = {}) {
    if (!taskId) return
    const seq = ++state.detailSeq
    const previousId = state.activeId
    try {
      const detail = await api(`/api/work-tasks/${encodeURIComponent(taskId)}?events=80&runs=20`)
      if (seq !== state.detailSeq) return
      state.detail = detail
      state.activeId = detail?.task?.id || taskId
      state.activeSessionId = detail?.task?.sessionId || state.activeSessionId
      if (previousId !== state.activeId) {
        // 换任务就丢掉上一个任务的文件清单，避免串味儿。
        state.files = []
        state.filesTaskId = null
        state.filesLoaded = false
        state.openChange = ''
      }
      if (detail?.task && !state.tasks.some((item) => item.id === detail.task.id)) {
        state.tasks.push(detail.task)
      }
      mergeTaskSummary(detail?.task)
      if (detail?.progress && detail?.task) {
        mergeTaskSummary({
          id: detail.task.id,
          stepDone: detail.progress.stepDone,
          stepTotal: detail.progress.stepTotal,
        })
      }
      state.events = Array.isArray(detail?.events) ? detail.events.slice() : []
      state.lastSeq = state.events.reduce((max, event) => Math.max(max, Number(event.seq) || 0), 0)
      renderAll()
      if (state.tab === 'files' && (!state.filesLoaded || state.filesTaskId !== state.activeId)) {
        void loadFiles(state.activeId, { quiet: true })
      }
      if (previousId !== state.activeId || !state.source) {
        connectStream(state.activeId, state.lastSeq)
      }
    } catch (error) {
      if (!quiet) notify(error.message)
    }
  }

  function connectStream(taskId, after) {
    closeStream()
    if (!taskId) return
    const source = new EventSource(`/api/work-tasks/${encodeURIComponent(taskId)}/events/stream?after=${Math.max(0, Number(after) || 0)}`)
    state.source = source
    source.addEventListener('task-event', (message) => {
      try {
        const event = JSON.parse(message.data)
        if (!event || !event.seq) return
        if (state.events.some((item) => item.seq === event.seq)) return
        state.events.push(event)
        if (state.events.length > 200) state.events = state.events.slice(-200)
        state.lastSeq = Math.max(state.lastSeq, Number(event.seq) || 0)
        if (state.tab === 'events') renderPane()
        scheduleDetailRefresh()
      } catch {
        // SSE 片段损坏时等下一次全量刷新，不在前端拼假事件。
      }
    })
    source.addEventListener('task-state', (message) => {
      try {
        const snapshot = JSON.parse(message.data)
        if (!state.detail?.task || snapshot.id !== state.detail.task.id) return
        state.detail.task = {
          ...state.detail.task,
          status: snapshot.status,
          acceptanceStatus: snapshot.acceptanceStatus,
          acceptance: snapshot.acceptance,
          resultSummary: snapshot.resultSummary,
          updatedAt: snapshot.updatedAt,
        }
        mergeTaskSummary(state.detail.task)
        renderAll()
        scheduleDetailRefresh()
      } catch {
        // 同上。
      }
    })
  }

  function closeStream() {
    if (state.source) {
      state.source.close()
      state.source = null
    }
  }

  function scheduleDetailRefresh() {
    if (state.refreshTimer) return
    state.refreshTimer = window.setTimeout(() => {
      state.refreshTimer = 0
      if (state.activeId) void loadDetail(state.activeId, { quiet: true })
    }, 900)
  }

  async function resolveBySession(sessionId) {
    if (!sessionId) {
      clearActive()
      return
    }
    try {
      const data = await api(`/api/work-tasks?sessionId=${encodeURIComponent(sessionId)}&limit=200`)
      const tasks = Array.isArray(data?.tasks) ? data.tasks : []
      state.tasks = tasks
      state.taskTotal = Number(data?.total) || tasks.length
      state.taskCounts = data?.statusCounts && typeof data.statusCounts === 'object' ? data.statusCounts : {}
      state.boardResults = tasks.slice()
      state.boardTotal = state.taskTotal
      state.boardCounts = { ...state.taskCounts }
      state.boardHasMore = Boolean(data?.hasMore)
      state.boardOpen = false
      state.boardScope = 'session'
      state.boardProjectId = null
      state.boardQuery = ''
      const task = data?.task || tasks[0] || null
      if (!task) {
        clearActive()
        return
      }
      state.activeSessionId = sessionId
      await loadDetail(task.id, { quiet: true })
    } catch {
      clearActive()
    }
  }

  function setContext(context = {}) {
    state.context = context
    const sessionId = String(context.sessionId || '')
    const projectMode = context.projectMode === 'task' ? 'task' : 'chat'
    if ((!sessionId && context.draft && projectMode === 'task') || !sessionId || projectMode !== 'task') {
      // 普通对话和空白任务草稿都没有真实任务对象；任务头等首条消息落库后再出现。
      clearActive()
      return
    }
    if (state.activeSessionId === sessionId && state.detail?.task) {
      renderAll()
      return
    }
    state.activeSessionId = sessionId
    void resolveBySession(sessionId)
  }

  function clearActive() {
    closeStream()
    if (state.boardOpen) closeProjectTasks({ silent: true })
    if (state.boardOpen) closeProjectTasks({ silent: true })
    state.detail = null
    state.activeId = null
    state.activeSessionId = null
    state.tasks = []
    state.taskTotal = 0
    state.taskCounts = {}
    state.boardOpen = false
    state.boardScope = 'session'
    state.boardProjectId = null
    state.boardQuery = ''
    state.boardResults = []
    state.boardTotal = 0
    state.boardCounts = {}
    state.boardHasMore = false
    state.boardLoading = false
    state.boardSearchSeq += 1
    if (state.boardSearchTimer) {
      window.clearTimeout(state.boardSearchTimer)
      state.boardSearchTimer = 0
    }
    state.events = []
    state.lastSeq = 0
    renderAll()
    // 任务已经不在这个会话里时，右栏标签也不能继续挂着旧详情。
    window.dispatchEvent(new CustomEvent('eab:task-pane', { detail: { open: false } }))
  }

  function notify(message) {
    if (typeof window.EAB?.banner === 'function') {
      window.EAB.banner(message, 'bad')
      return
    }
    if (typeof window.banner === 'function') {
      window.banner(message, 'bad')
      return
    }
    const dock = q('#task-dock')
    if (!dock) return
    let line = q('#task-dock-notice', dock)
    if (!line) {
      line = document.createElement('span')
      line.id = 'task-dock-notice'
      line.className = 'task-dock-notice'
      line.setAttribute('role', 'status')
      dock.appendChild(line)
    }
    line.textContent = message
    window.setTimeout(() => line.remove(), 3600)
  }

  function toast(message, tone = 'ok') {
    const text = String(message ?? '').trim()
    if (!text) return
    if (typeof window.EAB?.banner === 'function') {
      window.EAB.banner(text, tone)
      return
    }
    if (typeof window.banner === 'function') {
      window.banner(text, tone)
      return
    }
    window.EABOverlay?.toast?.(text, {
      tone: tone === 'bad' ? 'error' : tone === 'warn' ? 'warn' : 'success',
    })
  }

  async function rollbackChange(opId, trigger) {
    const task = state.detail?.task
    if (!task || !opId) return
    if (trigger) {
      trigger.disabled = true
      trigger.textContent = '撤回中'
    }
    try {
      const result = await api('/api/tools/task.rollback/invoke', {
        method: 'POST',
        body: { args: { taskId: task.id, opId } },
      })
      const payload = result?.result ?? result ?? {}
      if (Number(payload.failed) > 0) {
        const reason = payload.items?.find?.((item) => item.status === 'failed')?.reason || '有文件没能还原'
        notify(String(reason))
      } else {
        toast('已撤回这条改动')
      }
      await loadDetail(task.id, { quiet: true })
      state.openChange = ''
      if (state.tab === 'files') void loadFiles(task.id, { quiet: true })
      window.dispatchEvent(new CustomEvent('eab:task-updated', { detail: { taskId: task.id, sessionId: task.sessionId } }))
    } catch (error) {
      notify(error.message)
      if (trigger) {
        trigger.disabled = false
        trigger.textContent = '撤回'
      }
    }
  }

  function taskAction(action) {
    const task = state.detail?.task
    if (!task) return
    if (action === 'pause') {
      void api(`/api/work-tasks/${encodeURIComponent(task.id)}/pause`, { method: 'POST', body: { reason: '用户暂停了任务' } })
        .then(() => loadDetail(task.id))
        .then(() => window.dispatchEvent(new CustomEvent('eab:task-updated', { detail: { taskId: task.id, sessionId: task.sessionId } })))
        .catch((error) => notify(error.message))
      return
    }
    if (action === 'cancel') {
      void (async () => {
        const confirmed = typeof window.openDangerConfirm === 'function'
          ? await window.openDangerConfirm({
              title: '确定取消这个任务？',
              message: '取消后任务会立即停止继续执行，已经生成的产物会保留。',
              confirmText: '取消任务',
              cancelText: '继续执行',
            })
          : window.confirm('取消后任务会停止继续执行，已生成的产物会保留。确定取消这个任务吗？')
        if (!confirmed) return
        try {
          await api(`/api/work-tasks/${encodeURIComponent(task.id)}/cancel`, { method: 'POST', body: { reason: '用户取消了任务' } })
          await loadDetail(task.id)
          window.dispatchEvent(new CustomEvent('eab:task-updated', { detail: { taskId: task.id, sessionId: task.sessionId } }))
        } catch (error) {
          notify(error.message)
        }
      })()
      return
    }
    if (action === 'resume') {
      void api(`/api/work-tasks/${encodeURIComponent(task.id)}/resume`, { method: 'POST' })
        .then((data) => {
          const prompt = String(data?.prompt || '继续这个工作任务。')
          window.dispatchEvent(new CustomEvent('eab:task-send', {
            detail: { sessionId: task.sessionId, text: prompt },
          }))
        })
        .catch((error) => notify(error.message))
    }
  }

  async function deleteBoardTask(taskId, trigger) {
    if (!taskId) return
    const task = state.boardResults.find((item) => item.id === taskId)
    if (!task) return
    const runActive = ['running', 'planning', 'waiting_user', 'waiting_approval'].includes(task.status)
    const confirmed = typeof window.openDangerConfirm === 'function'
      ? await window.openDangerConfirm({
          title: runActive ? '确定停止并删除这个任务？' : '确定删除这个任务？',
          message: runActive
            ? '任务会先停止运行再删除，已经生成的产物文件会保留。'
            : '只删除这个任务，同会话其他任务和已生成的产物文件都会保留。',
          confirmText: '删除任务',
          cancelText: '保留',
        })
      : window.confirm('只删除这个任务，其他任务和产物文件会保留。确定删除吗？')
    if (!confirmed) return
    if (trigger) trigger.disabled = true
    try {
      const result = await api(`/api/work-tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' })
      const sessionId = String(task.sessionId || result?.task?.sessionId || '')
      const status = String(task.status || '')
      state.boardResults = state.boardResults.filter((item) => item.id !== taskId)
      state.boardTotal = Math.max(0, (Number(state.boardTotal) || 0) - 1)
      if (status) {
        state.boardCounts[status] = Math.max(0, (Number(state.boardCounts[status]) || 0) - 1)
        if (sessionId === state.activeSessionId) {
          state.taskCounts[status] = Math.max(0, (Number(state.taskCounts[status]) || 0) - 1)
        }
      }
      if (sessionId === state.activeSessionId) {
        state.tasks = Array.isArray(result?.tasks)
          ? result.tasks
          : state.tasks.filter((item) => item.id !== taskId)
        state.taskTotal = Math.max(0, (Number(state.taskTotal) || 0) - 1)
        if (taskId === state.activeId) {
          const nextTask = result?.task
          if (nextTask?.id) {
            await loadDetail(nextTask.id, { quiet: true })
          } else {
            clearActive()
            window.dispatchEvent(new CustomEvent('eab:task-deleted', {
              detail: { sessionId, taskId },
            }))
            toast('任务已删除，产物文件保留')
            return
          }
        }
      }
      window.dispatchEvent(new CustomEvent('eab:task-updated', {
        detail: { taskId, sessionId },
      }))
      if (state.boardOpen) {
        await loadBoardPage({ query: state.boardQuery, offset: 0 })
      } else if (state.activeSessionId) {
        await resolveBySession(state.activeSessionId)
      }
      toast('任务已删除，产物文件保留')
    } catch (error) {
      notify(error.message)
    } finally {
      if (trigger?.isConnected) trigger.disabled = false
    }
  }

  function bind() {
    q('#task-dock-details')?.addEventListener('click', () => {
      closeProjectTasks({ silent: true })
      window.dispatchEvent(new CustomEvent('eab:task-pane', { detail: { open: true, sessionId: state.activeSessionId } }))
    })
    q('#task-dock-pause')?.addEventListener('click', () => taskAction('pause'))
    q('#task-dock-resume')?.addEventListener('click', () => taskAction('resume'))
    q('#task-dock-cancel')?.addEventListener('click', () => taskAction('cancel'))
    // 右侧任务详情头部的同一组动作：任务条下线后的唯一入口。
    q('#task-pane-pause')?.addEventListener('click', () => taskAction('pause'))
    q('#task-pane-resume')?.addEventListener('click', () => taskAction('resume'))
    q('#task-pane-cancel')?.addEventListener('click', () => taskAction('cancel'))

    q('#task-pane-tabs')?.addEventListener('click', (event) => {
      const tab = event.target.closest('[data-task-tab]')
      if (!tab) return
      state.tab = tab.dataset.taskTab || 'events'
      renderPane()
      if (state.tab === 'files' && (!state.filesLoaded || state.filesTaskId !== state.activeId)) {
        void loadFiles(state.activeId)
      }
    })

    q('#task-pane-body')?.addEventListener('click', (event) => {
      const fileUndo = event.target.closest('[data-file-undo]')
      if (fileUndo && !fileUndo.disabled) {
        void rollbackChange(String(fileUndo.dataset.fileUndo || ''), fileUndo)
        return
      }
      const browserBtn = event.target.closest('[data-task-file-browser]')
      if (browserBtn && !browserBtn.disabled) {
        openProjectFileBrowser(String(browserBtn.dataset.taskFileBrowser || ''))
        return
      }
      const undo = event.target.closest('[data-change-op]')
      if (undo && !undo.disabled) {
        void rollbackChange(String(undo.dataset.changeOp || ''), undo)
        return
      }
      // 定位按钮在可展开的行内部，必须排在 toggle 之前判断，否则点它只会被当成展开/收起。
      const locate = event.target.closest('[data-change-locate]')
      if (locate && !locate.disabled) {
        const opId = String(locate.dataset.changeLocate || '')
        const change = (Array.isArray(state.detail?.changes) ? state.detail.changes : [])
          .find((item) => String(item.opId || '') === opId)
        if (change) {
          openTaskFile(
            String(change.path || ''),
            String(change.origin || 'project') === 'machine' ? 'machine' : 'project',
            Number(change.line) || 0,
          )
        }
        return
      }
      const toggle = event.target.closest('[data-change-toggle]')
      if (toggle) {
        const opId = String(toggle.dataset.changeToggle || '')
        state.openChange = state.openChange === opId ? '' : opId
        renderPane()
        return
      }
      const fileRow = event.target.closest('[data-file-path]')
      if (fileRow && !fileRow.disabled) {
        openTaskFile(String(fileRow.dataset.filePath || ''), String(fileRow.dataset.fileScope || 'project'))
        return
      }
      const artifact = event.target.closest('[data-artifact-id]')
      if (!artifact || artifact.disabled) return
      const fileId = artifact.dataset.fileId
      const relPath = artifact.dataset.relPath
      const projectId = artifact.dataset.projectId || ''
      if (fileId) {
        window.dispatchEvent(new CustomEvent('eab:task-open-artifact', {
          detail: { fileId, opener: artifact },
        }))
      } else if (relPath) {
        window.dispatchEvent(new CustomEvent('eab:task-open-local', {
          detail: { relPath, projectId, opener: artifact },
        }))
      }
    })

    q('#task-pane-body')?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      if (event.target.closest('[data-file-undo]')) return
      const fileRow = event.target.closest('[data-file-path]')
      if (fileRow) {
        event.preventDefault()
        openTaskFile(String(fileRow.dataset.filePath || ''), String(fileRow.dataset.fileScope || 'project'))
        return
      }
      const toggle = event.target.closest('[data-change-toggle]')
      if (!toggle) return
      event.preventDefault()
      const opId = String(toggle.dataset.changeToggle || '')
      state.openChange = state.openChange === opId ? '' : opId
      renderPane()
    })

    const projectPanel = q('#project-task-panel')
    projectPanel?.addEventListener('click', (event) => {
      if (event.target.closest('[data-project-task-back]')) {
        closeProjectTasks({ focus: true })
        return
      }
      if (event.target.closest('[data-project-task-search]')) {
        toggleProjectTaskSearch(!state.projectTaskSearchOpen)
        return
      }
      if (event.target.closest('#project-task-more')) {
        void loadBoardPage({ query: state.boardQuery, offset: state.boardResults.length, append: true })
        return
      }
      const moveUpButton = event.target.closest('[data-project-task-move-up]')
      if (moveUpButton) {
        moveBoardTaskUp(String(moveUpButton.dataset.projectTaskMoveUp || ''))
        return
      }
      const editButton = event.target.closest('[data-project-task-edit]')
      if (editButton) {
        startEditTask(String(editButton.dataset.projectTaskEdit || ''))
        return
      }
      const deleteButton = event.target.closest('[data-project-task-delete]')
      if (deleteButton) {
        void deleteBoardTask(String(deleteButton.dataset.projectTaskDelete || ''), deleteButton)
        return
      }
      const openButton = event.target.closest('[data-project-task-open]')
      if (openButton) {
        if (state.boardEditId) return
        openProjectTask(String(openButton.dataset.projectTaskOpen || ''))
      }
    })
    projectPanel?.addEventListener('input', (event) => {
      const input = event.target.closest('#project-task-search')
      if (!input) return
      const value = String(input.value || '').trim()
      if (state.boardSearchTimer) window.clearTimeout(state.boardSearchTimer)
      state.boardSearchTimer = window.setTimeout(() => {
        state.boardSearchTimer = 0
        void loadBoardPage({ query: value, offset: 0 })
      }, 220)
    })
    projectPanel?.addEventListener('keydown', (event) => {
      const renameInput = event.target.closest('.project-task-rename-input')
      if (renameInput) {
        if (event.key === 'Enter') {
          event.preventDefault()
          const row = renameInput.closest('[data-task-row]')
          void commitEditTask(row?.dataset.taskRow || '', renameInput.value)
        } else if (event.key === 'Escape') {
          event.preventDefault()
          cancelEditTask()
        }
        return
      }
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      const input = event.target.closest('#project-task-search')
      if (input && input.value) {
        input.value = ''
        state.boardQuery = ''
        void loadBoardPage({ query: '', offset: 0 })
        input.focus()
        return
      }
      closeProjectTasks({ focus: true })
    })
    projectPanel?.addEventListener('focusout', (event) => {
      const renameInput = event.target.closest('.project-task-rename-input')
      if (!renameInput) return
      const row = renameInput.closest('[data-task-row]')
      const taskId = row?.dataset.taskRow || ''
      const value = renameInput.value
      window.setTimeout(() => {
        void commitEditTask(taskId, value)
      }, 0)
    })

    projectPanel?.addEventListener('dragstart', (event) => {
      const grip = event.target.closest('.project-task-grip')
      const row = grip?.closest('[data-task-row]')
      if (!row) return
      state.boardDragId = row.dataset.taskRow || ''
      if (event.dataTransfer) {
        event.dataTransfer.setData('text/plain', state.boardDragId)
        event.dataTransfer.effectAllowed = 'move'
      }
    })
    projectPanel?.addEventListener('dragover', (event) => {
      const row = event.target.closest('[data-task-row]')
      if (!row || state.boardQuery) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      const rect = row.getBoundingClientRect()
      const before = event.clientY < rect.top + rect.height / 2
      projectPanel?.querySelectorAll('.drop-before, .drop-after')
        .forEach((el) => el.classList.remove('drop-before', 'drop-after'))
      row.classList.add(before ? 'drop-before' : 'drop-after')
    })
    projectPanel?.addEventListener('drop', (event) => {
      const row = event.target.closest('[data-task-row]')
      if (!row || state.boardQuery) return
      event.preventDefault()
      const dragId = state.boardDragId || event.dataTransfer?.getData('text/plain')
      const targetId = row.dataset.taskRow || ''
      if (!dragId || !targetId || dragId === targetId) return
      const after = row.classList.contains('drop-after')
      const ids = sortedBoardTasks(state.boardResults).map((item) => item.id)
      const from = ids.indexOf(dragId)
      if (from < 0) return
      ids.splice(from, 1)
      const insertAt = ids.indexOf(targetId)
      ids.splice(after ? insertAt + 1 : insertAt, 0, dragId)
      void applyReorder(ids)
    })
    projectPanel?.addEventListener('dragend', () => {
      state.boardDragId = null
      projectPanel?.querySelectorAll('.drop-before, .drop-after')
        .forEach((el) => el.classList.remove('drop-before', 'drop-after'))
      renderProjectTaskList()
    })

    document.addEventListener('eab:task-context', (event) => {
      setContext(event.detail || {})
    })

    document.addEventListener('eab:task-updated', (event) => {
      const taskId = String(event.detail?.taskId || '')
      if (state.context?.projectMode !== 'task') return
      if (taskId && taskId === state.activeId) void loadDetail(taskId, { quiet: true })
      else if (state.activeSessionId && String(event.detail?.sessionId || '') === state.activeSessionId) {
        void resolveBySession(state.activeSessionId)
      }
    })

    window.addEventListener('eab:task-pane-show', () => {
      if (!state.detail?.task && state.activeSessionId) {
        void resolveBySession(state.activeSessionId).then(() => renderPane())
      } else {
        renderPane()
      }
    })

    window.addEventListener('eab:task-deleted', (event) => {
      const taskId = String(event.detail?.taskId || '')
      const sessionId = String(event.detail?.sessionId || '')
      if ((taskId && taskId === state.activeId) || (sessionId && sessionId === state.activeSessionId)) {
        clearActive()
      }
    })

    window.addEventListener('focus', () => {
      if (state.activeId && state.context?.projectMode === 'task') {
        void loadDetail(state.activeId, { quiet: true })
      }
    })
  }

  async function boot() {
    bind()
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => void boot(), { once: true })
  } else {
    void boot()
  }

  window.EABTaskWorkspace = {
    refresh: () => {
      if (state.activeId) void loadDetail(state.activeId)
    },
    setContext,
    openProjectTasks,
    closeProjectTasks,
    openTask: (taskId) => {
      void loadDetail(taskId).then(() => {
        window.dispatchEvent(new CustomEvent('eab:task-pane', { detail: { open: true, sessionId: state.activeSessionId } }))
      })
    },
    closeDrawer: () => window.dispatchEvent(new CustomEvent('eab:task-pane', { detail: { open: false } })),
  }
})()
