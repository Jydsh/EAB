import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ChatMessage, ChatMessageAttachment, ChatTimelineItem, ChatToolCall, EabClient } from './api'
import { Icon } from './Icons'
import { Markdown } from './Markdown'
import { MessageAttachments, type ImagePreviewTarget } from './MessageAttachments'
import { UserAvatar } from './UserAvatar'
import { captureOverlayTrigger, closeOverlayOnEscape, restoreOverlayTrigger, trapOverlayTab } from './overlayTrap'

interface MessageCardProps {
  message: ChatMessage & { pending?: boolean; statusText?: string }
  last: boolean
  answering: boolean
  /** 当前唯一的活动状态文案：只在消息内显示，输入框上方不再重复一排状态条。 */
  liveStatus?: string
  canAnswer: boolean
  client: EabClient
  onAnswer: (text: string) => void
  onOpenProcess: (id: string) => void
  onPreviewImage: (target: ImagePreviewTarget) => void
  onDownloadAttachment: (attachment: ChatMessageAttachment) => void
  /** 引用/追问：把这条消息带进输入框，和网页版同一交互。 */
  onQuote?: (message: ChatMessage) => void
  /** 删除单条消息：用户消息按“一轮”删，助手回答只删这一条。 */
  onDelete?: (message: ChatMessage) => void
  deleteDisabled?: boolean
  onSpeak?: (message: ChatMessage) => void
  speaking?: boolean
  canSpeak?: boolean
  /** 回答上方那条提问，用来给导出的文档起名。 */
  sourceTitle?: string
  /** 当前登录人姓名：用户消息右侧显示姓名与首字头像，和网页版一致。 */
  selfName?: string
  /** 当前登录人的头像；有照片时不再显示首字。 */
  selfAvatarUrl?: string
  /** 助手身份：名字与头像都跟管理后台「企业身份」一致，没配头像时才退回首字方块。 */
  assistantName?: string
  assistantAvatarUrl?: string
  /** 回答转为工作区 Markdown 文档并在桌面内编辑。 */
  onToDocument?: (message: ChatMessage, sourceTitle?: string) => void
  /** 以当前会话为常驻引用，新开一条对话继续。 */
  onContinueInNewChat?: (message: ChatMessage) => void
  /** 把这条回答沉淀为个人技能。 */
  onSaveAsSkill?: (message: ChatMessage) => void
  /** 用户消息：用这段新文字替换原消息，并重新让 Agent 回答。 */
  onEditResend?: (message: ChatMessage, text: string) => void
  /** 用户或助手消息：以当前会话为常驻引用，新开一条对话继续。 */
  onBranch?: (message: ChatMessage) => void
  editDisabled?: boolean
  actionBusy?: boolean
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('图片读取失败'))
    reader.readAsDataURL(blob)
  })
}

/** 回合状态文案：照网页端 run-head 的口径，失败与截断都不算「已完成」。 */
function runStateTextOf(message: ChatMessage & { pending?: boolean }, answering: boolean): string {
  if (message.pending) return answering ? '处理中' : '等待回答'
  if (message.meta?.turnState === 'failed') return '未完成'
  if (message.meta?.partial) return '未完成'
  return '已完成'
}

/** 整轮用时文案：和网页版一致，60 秒以内写「X秒」，过了写「X分Y秒」。 */
function turnDurationText(ms: number): string {
  const seconds = Math.max(1, Math.round(Math.max(0, ms) / 1000))
  if (seconds < 60) return `${seconds}秒`
  const rest = seconds % 60
  return rest ? `${Math.floor(seconds / 60)}分${rest}秒` : `${Math.floor(seconds / 60)}分`
}

/** 和网页版 runReasoningPreview 同一规则：流式看尾部，收尾看第一句。 */
function reasoningPreview(text: string, live: boolean): string {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  if (live) return cleaned.length > 56 ? `…${cleaned.slice(-56)}` : cleaned
  const firstLine = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\*\*/g, '').replace(/^\s*[#>*-]+\s*/, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)[0] || cleaned
  return firstLine.length > 56 ? `${firstLine.slice(0, 56).trimEnd()}…` : firstLine
}

export function MessageCard(props: MessageCardProps) {
  const { message } = props
  const [showProcess, setShowProcess] = useState(Boolean(message.pending))
  const [showThought, setShowThought] = useState(false)
  const [copied, setCopied] = useState(false)
  const [editing, setEditing] = useState(false)
  const [editText, setEditText] = useState(message.text || '')
  const editRef = useRef<HTMLTextAreaElement | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)
  const [morePos, setMorePos] = useState({ left: 0, top: 0 })
  const moreButtonRef = useRef<HTMLButtonElement | null>(null)
  // 网页版回答操作里有「参考的记忆」：服务端在消息 meta 里回传本轮召回轨迹，没有召回就不出这枚按钮。
  const memoryRecall = Array.isArray(message.meta?.longTermMemoryRecall)
    ? message.meta.longTermMemoryRecall.filter((item) => item && typeof item === 'object' && String(item.excerpt || '').trim())
    : []
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [memoryPos, setMemoryPos] = useState({ left: 0, top: 0 })
  const memoryButtonRef = useRef<HTMLButtonElement | null>(null)
  const reasoning = message.meta?.reasoning || ''
  const tools = message.meta?.toolCalls || []
  const timeline = message.meta?.timeline || []
  // 思考已经在上面单独成行，执行过程只留工具与进度，避免同一段内容出现两次。
  const processTimeline = timeline.filter((item) => item.kind !== 'reasoning')
  const plan = message.meta?.plan || null
  const clarify = message.meta?.clarify || null
  const attachments = message.meta?.attachments || []
  const clarifyQuestion = clarify && typeof clarify === 'object'
    ? String(
        (clarify as Record<string, unknown>).question
        || (Array.isArray((clarify as { questions?: unknown }).questions)
          ? String(((clarify as { questions: Array<{ question?: unknown }> }).questions[0] || {}).question || '')
          : '')
        || '',
      )
    : ''
  // 待答判定照网页端口径：时序里有 clarify 节点就看有没有 pending，
  // 老数据把 meta.clarify 一直挂在根气泡上，不能再弹一次已经答过的卡。
  const clarifyTimeline = timeline.filter((item) => item.kind === 'clarify')
  const clarifyPending = Boolean(clarifyQuestion) && (clarifyTimeline.length > 0
    ? clarifyTimeline.some((item) => item.state === 'pending')
    : true)
  const [feedback, setFeedback] = useState(message.feedback || null)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [feedbackReason, setFeedbackReason] = useState('不准确')
  const [feedbackDetail, setFeedbackDetail] = useState('')
  const [feedbackBusy, setFeedbackBusy] = useState(false)
  const [feedbackError, setFeedbackError] = useState('')
  const [reported, setReported] = useState(Boolean(message.reported))
  const [reportOpen, setReportOpen] = useState(false)
  const [reportReason, setReportReason] = useState(REPORT_REASONS[0])
  const [reportDetail, setReportDetail] = useState('')
  const [reportBusy, setReportBusy] = useState(false)
  const [reportError, setReportError] = useState('')
  const feedbackTriggerRef = useRef<HTMLElement | null>(null)
  const reportTriggerRef = useRef<HTMLElement | null>(null)

  function closeFeedback() {
    setFeedbackOpen(false)
    restoreOverlayTrigger(feedbackTriggerRef.current)
  }

  function closeReport() {
    setReportOpen(false)
    restoreOverlayTrigger(reportTriggerRef.current)
  }

  const resolveMarkdownImage = useCallback(async (src: string) => {
    const file = await props.client.assetBlob(src)
    // 桌面端跑在自定义 app:// 协议下，blob:app://… 地址在部分 Electron 版本里不解码；
    // 接口图片统一转成 data URL，既保持 Bearer 读取，也能正常进对话正文和大图预览。
    const dataUrl = await blobToDataUrl(file.blob)
    return { src: dataUrl }
  }, [props.client])

  useEffect(() => {
    if (!editing) return
    const area = editRef.current
    if (!area) return
    area.focus()
    area.setSelectionRange(area.value.length, area.value.length)
  }, [editing])

  useEffect(() => {
    setFeedback(message.feedback || null)
  }, [message.feedback])

  useEffect(() => {
    setReported(Boolean(message.reported))
  }, [message.reported])

  /** “更多”菜单浮在页面最外层：消息列表会滚动，内联菜单容易被裁掉。 */
  useEffect(() => {
    if (!moreOpen) return
    const close = (event: MouseEvent) => {
      const target = event.target as Element | null
      if (target?.closest('.message-more-menu')) return
      setMoreOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMoreOpen(false)
    }
    const onScroll = () => setMoreOpen(false)
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onScroll)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onScroll)
    }
  }, [moreOpen])

  /** 「参考的记忆」浮层：贴在这枚按钮上方或下方，列表只列本轮真正召回的记忆。 */
  useEffect(() => {
    if (!memoryOpen) return
    const close = (event: MouseEvent) => {
      const target = event.target as Element | null
      if (target?.closest('.memory-popover') || target?.closest('[data-memory-button]')) return
      setMemoryOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMemoryOpen(false)
    }
    const onScroll = () => setMemoryOpen(false)
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onScroll)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onScroll)
    }
  }, [memoryOpen])

  function toggleMemoryPopover() {
    const button = memoryButtonRef.current
    if (!button) return
    if (memoryOpen) {
      setMemoryOpen(false)
      return
    }
    const rect = button.getBoundingClientRect()
    const width = 288
    const height = Math.min(memoryRecall.length, 4) * 52 + 54
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
    const above = rect.top - height - 5
    const below = rect.bottom + 5
    // 和网页版一致：优先向上弹，按钮贴近窗口底部时才往下。
    const top = above >= 8 ? above : Math.max(8, Math.min(below, window.innerHeight - height - 8))
    setMemoryPos({ left, top })
    setMemoryOpen(true)
  }

  function toggleMoreMenu() {
    const button = moreButtonRef.current
    if (!button) return
    if (moreOpen) {
      setMoreOpen(false)
      return
    }
    const rect = button.getBoundingClientRect()
    const menuWidth = 196
    const menuHeight = 126
    const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8))
    const top = window.innerHeight - rect.bottom > menuHeight + 12
      ? rect.bottom + 5
      : Math.max(8, rect.top - menuHeight - 5)
    setMorePos({ left, top })
    setMoreOpen(true)
  }

  async function saveFeedback(rating: 'up' | 'down' | null, reason = '', detail = '') {
    if (feedbackBusy) return false
    setFeedbackBusy(true)
    setFeedbackError('')
    try {
      const result = await props.client.saveMessageFeedback(message.id, { rating, reason, detail })
      setFeedback(result.feedback || null)
      return true
    } catch (failed) {
      setFeedbackError((failed as Error).message || '评价没有保存')
      return false
    } finally {
      setFeedbackBusy(false)
    }
  }

  async function handleHelpful() {
    if (message.pending || feedbackBusy) return
    if (feedback?.rating === 'up') {
      await saveFeedback(null)
      return
    }
    await saveFeedback('up')
  }

  async function handleUnhelpful() {
    if (message.pending || feedbackBusy) return
    if (feedback?.rating === 'down') {
      await saveFeedback(null)
      return
    }
    setFeedbackReason('不准确')
    setFeedbackDetail('')
    setFeedbackError('')
    feedbackTriggerRef.current = captureOverlayTrigger()
    setFeedbackOpen(true)
  }

  async function submitUnhelpful() {
    const saved = await saveFeedback('down', feedbackReason, feedbackDetail.trim())
    if (saved) closeFeedback()
  }

  function beginEdit() {
    if (props.editDisabled) return
    setEditText(message.text || '')
    setEditing(true)
  }

  function submitEdit() {
    const text = editText.trim()
    if (!text || props.editDisabled) return
    setEditing(false)
    props.onEditResend?.(message, text)
  }

  function openReport() {
    if (reported || message.pending) return
    setReportReason(REPORT_REASONS[0])
    setReportDetail('')
    setReportError('')
    reportTriggerRef.current = captureOverlayTrigger()
    setReportOpen(true)
  }

  async function submitReport() {
    if (reportBusy) return
    setReportBusy(true)
    setReportError('')
    try {
      await props.client.reportMessage(message.id, { reason: reportReason, detail: reportDetail.trim() })
      setReported(true)
      closeReport()
    } catch (failed) {
      setReportError((failed as Error).message || '举报没有提交')
    } finally {
      setReportBusy(false)
    }
  }

  useEffect(() => {
    if (message.pending) setShowProcess(true)
  }, [message.pending])

  if (message.role === 'user') {
    return (
      <article className="message-row user" id={`message-${message.id}`}>
        <div className="user-main">
          <div className={`user-bubble${message.text ? '' : ' is-attachment-only'}${editing ? ' is-editing' : ''}`}>
            <MessageAttachments
              client={props.client}
              attachments={attachments}
              onPreviewImage={props.onPreviewImage}
              onDownload={props.onDownloadAttachment}
            />
            {editing ? (
              <div className="user-edit">
                <textarea
                  ref={editRef}
                  className="user-edit-input"
                  value={editText}
                  rows={Math.min(8, Math.max(2, editText.split('\n').length))}
                  spellCheck={false}
                  aria-label="编辑这条消息"
                  onChange={(event) => setEditText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      setEditing(false)
                    } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault()
                      submitEdit()
                    }
                  }}
                />
                
                <div className="user-edit-actions">
                  <span>Esc 取消 · Ctrl/⌘+Enter 发送</span>
                  <button type="button" onClick={() => setEditing(false)}>取消</button>
                  <button type="button" className="primary" disabled={!editText.trim() || props.editDisabled} onClick={submitEdit}>发送</button>
                </div>
              </div>
            ) : message.text ? (
              message.text.split('\n').map((line, index) => <p key={index}>{line || '\u00a0'}</p>)
            ) : null}
          </div>
          <div className="user-meta-row">
            {message.text && (props.onQuote || props.onDelete || props.onEditResend || props.onBranch) && (
              <div className="message-actions" role="group" aria-label="消息操作">
                {props.onQuote && (
                  <button type="button" title="引用这条消息继续追问" aria-label="引用这条消息继续追问" onClick={() => props.onQuote?.(message)}>
                    <Icon name="quote" />
                  </button>
                )}
                <button type="button" title={copied ? '已复制' : '复制这条消息'} aria-label={copied ? '已复制' : '复制这条消息'} onClick={() => {
                  void navigator.clipboard.writeText(message.text).then(() => {
                    setCopied(true)
                    setTimeout(() => setCopied(false), 1500)
                  })
                }}>
                  <Icon name={copied ? 'check' : 'copy'} />
                </button>
                {props.onEditResend && (
                  <button type="button" title="编辑这条消息并重新发送" aria-label="编辑这条消息并重新发送" disabled={props.editDisabled} onClick={beginEdit}>
                    <Icon name="edit" />
                  </button>
                )}
                {props.onBranch && (
                  <button type="button" title="在新对话中继续" aria-label="在新对话中继续" disabled={props.editDisabled} onClick={() => props.onBranch?.(message)}>
                    <Icon name="branch" />
                  </button>
                )}
                {props.onDelete && (
                  <button type="button" className="is-danger" title="删除这条消息" aria-label="删除这条消息" disabled={props.deleteDisabled} onClick={() => props.onDelete?.(message)}>
                    <Icon name="trash" />
                  </button>
                )}
              </div>
            )}
            <div className="message-side-meta">{formatClock(message.createdAt)}</div>
          </div>
        </div>
        <div className="user-who">
          <span className="user-who-name">{props.selfName || '我'}</span>
          <UserAvatar className="user-who-avatar" name={props.selfName || '我'} src={props.selfAvatarUrl} fallback="我" />
        </div>
      </article>
    )
  }

  const thoughtPreview = reasoning ? reasoningPreview(reasoning, Boolean(message.pending)) : ''
  // 网页版回合头（chat.js run-head / chat.css @38185 起）：33 高、14 号字、底部 0.5px 发丝线，
  //   状态 + 「，」+ 「用时 X」同一行；只有存在可展开的执行过程时才是按钮并带箭头。
  const wallMs = Number(message.meta?.timing?.wallMs) || 0
  const hasRunBody = tools.length > 0 || processTimeline.length > 0
  // 展开头只写动作类别（网页端 runProcessTitle：执行了命令 / 修改了文件 / 已调用工具…）。
  const chainLabel = runProcessTitle(tools) || '已完成分析'
  const notes = useMemo(() => {
    // 多步澄清续跑时同一节点会重复落到时序里，同一句「已答 …」只留一条。
    const seen = new Set<string>()
    return timeline
      .filter((item) => item.kind !== 'reasoning' && item.kind !== 'tool')
      .filter((item) => {
        const label = timelineLabel(item)
        if (!label || seen.has(label)) return false
        seen.add(label)
        return true
      })
  }, [timeline])
  const runStateText = runStateTextOf(message, Boolean(props.answering))
  const runFailed = !message.pending && (message.meta?.turnState === 'failed' || Boolean(message.meta?.partial))
  const planTitle = String(message.meta?.plan?.title || '').trim()
  const runDurationText = message.pending ? '' : (wallMs > 0 ? turnDurationText(wallMs) : '')
  const runHeadInner = (
    <>
      <span className="run-state">{runStateText}</span>
      {runDurationText ? (
        <>
          <span className="run-sep" aria-hidden="true">，</span>
          <span className="run-meter">
            <span className="run-meter-prefix">用时</span>
            <span className="run-duration-value">{runDurationText}</span>
          </span>
        </>
      ) : null}
      {hasRunBody && planTitle ? (
        <>
          <span className="run-sep" aria-hidden="true">·</span>
          <span className="run-title" title={planTitle}>{planTitle}</span>
        </>
      ) : null}
    </>
  )
  return (
    <article className={`message-row assistant${message.pending ? ' is-pending' : ''}`} id={`message-${message.id}`}>
      <div className={`assistant-avatar${props.assistantAvatarUrl ? ' has-photo' : ''}`}>
        {props.assistantAvatarUrl
          ? <img src={props.assistantAvatarUrl} alt={props.assistantName || '助手'} />
          : (props.assistantName || '小E').slice(0, 2).split('').map((char, i) => <i key={i}>{char}</i>)}
      </div>
      <div className="assistant-main">
        <div className={`run-panel${message.pending ? ' is-active' : ''}${runFailed ? ' is-error' : ''}${hasRunBody ? '' : ' is-head-only'}${hasRunBody && showProcess ? ' is-expanded' : ''}`}>
          {hasRunBody ? (
            <button
              type="button"
              className="run-head"
              aria-expanded={showProcess}
              aria-label={`${showProcess ? '收起' : '展开'}执行过程，${runStateText}${runDurationText ? `，用时 ${runDurationText}` : ''}`}
              onClick={() => setShowProcess((open) => !open)}
            >
              {runHeadInner}
              <span className="run-chevron"><Icon name="chevron" /></span>
            </button>
          ) : (
            <div className="run-head is-static" role="status">{runHeadInner}</div>
          )}
        </div>

        {reasoning && (
          <div className={`run-cot${message.pending ? ' is-live' : ''}${showThought ? ' is-open' : ''}`}>
            <button
              type="button"
              className="run-cot-head"
              onClick={() => setShowThought((open) => !open)}
              aria-expanded={showThought}
              aria-label={thoughtPreview ? `展开思考：${thoughtPreview}` : '展开思考'}
            >
              <span className="run-cot-kicker">{message.pending ? '思考中' : '思考'}</span>
              <span className="run-cot-preview">{thoughtPreview}</span>
              <span className="run-cot-chevron" aria-hidden="true">›</span>
            </button>
            {showThought && <div className="run-cot-body">{reasoning}</div>}
          </div>
        )}

        {/* 执行过程是回合头点开的正文（网页版 run-body）：展开头只写动作类别，
            步骤行是 24 高的 DisclosureRow——14px 图标、13px 文案，悬停时图标让位给箭头。 */}
        {hasRunBody && showProcess && (
          <div className="run-body">
            <div className="run-chain-head">
              <span className="run-chain-label">{chainLabel}</span>
            </div>
            {tools.length > 0 && (
              <div className="run-steps">
                {tools.map((tool) => <RunStep key={tool.id} tool={tool} />)}
              </div>
            )}
            {notes.length > 0 && (
              <div className="run-notes">
                {notes.slice(-12).map((item) => (
                  <div className={`run-note is-${item.kind}`} key={item.id}>{timelineLabel(item)}</div>
                ))}
              </div>
            )}
          </div>
        )}

        {plan && (
          <div className="message-plan">
            <div className="message-plan-head">
              <Icon name="check" />
              <strong>{plan.title}</strong>
              <span>{plan.steps.filter((step) => step.status === 'done').length}/{plan.steps.length}</span>
            </div>
            {plan.status !== 'done' && (
              <div className="message-plan-steps">
                {plan.steps.slice(0, 6).map((step, index) => (
                  <div className={`message-plan-step is-${step.status || 'pending'}`} key={step.id || index}>
                    <span>{step.status === 'done' ? <Icon name="check" /> : index + 1}</span>
                    <em>{step.title}</em>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="assistant-content">
          {message.text ? (
            <Markdown
              text={message.text}
              onPreviewImage={props.onPreviewImage}
              resolveImage={resolveMarkdownImage}
            />
          ) : message.pending ? (
            <div className="thinking-line">
              <span className="spinner small" />
              <span>{props.liveStatus || message.statusText || (props.answering ? '正在生成回答…' : '等待回答…')}</span>
            </div>
          ) : (
            <p className="empty-answer">（本轮没有生成内容）</p>
          )}
        </div>

        {/* 网页版把本轮模型名放在正文末尾的一行小灰字上，头部只留状态。 */}
        {message.modelName && !message.pending && (
          <div className="assistant-model-foot">{message.modelName}</div>
        )}

        {clarifyPending && props.canAnswer && (
          <ClarifyCard
            clarify={clarify as Record<string, unknown>}
            hideQuestion={String(message.text || '').trim() === clarifyQuestion}
            onSubmit={props.onAnswer}
          />
        )}

        {!message.pending && message.text && (
          <div className="message-actions" role="group" aria-label="消息操作">
            <button type="button" title={copied ? '已复制' : '复制这条回答的正文'} aria-label={copied ? '已复制' : '复制回答'} onClick={() => {
              void navigator.clipboard.writeText(message.text).then(() => {
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              })
            }}>
              <Icon name={copied ? 'check' : 'copy'} />
            </button>
            {props.onSpeak && props.canSpeak !== false && (
              <button
                type="button"
                className={props.speaking ? 'is-active' : ''}
                title={props.speaking ? '停止朗读' : '朗读这条回答'}
                aria-label={props.speaking ? '停止朗读' : '朗读这条回答'}
                aria-pressed={props.speaking}
                onClick={() => props.onSpeak?.(message)}
              >
                <Icon name="voice" />
              </button>
            )}
            <button
              type="button"
              className={feedback?.rating === 'up' ? 'is-active' : ''}
              title={feedback?.rating === 'up' ? '已标记有帮助，再点一次取消' : '这条回答有帮助'}
              aria-label={feedback?.rating === 'up' ? '已标记有帮助，再点一次取消' : '这条回答有帮助'}
              aria-pressed={feedback?.rating === 'up'}
              disabled={feedbackBusy}
              onClick={() => void handleHelpful()}
            >
              <Icon name="thumb" />
            </button>
            <button
              type="button"
              className={feedback?.rating === 'down' ? 'is-active is-down' : ''}
              title={feedback?.rating === 'down' ? '已标记没帮助，再点一次取消' : '这条回答没帮助'}
              aria-label={feedback?.rating === 'down' ? '已标记没帮助，再点一次取消' : '这条回答没帮助'}
              aria-pressed={feedback?.rating === 'down'}
              disabled={feedbackBusy}
              onClick={() => void handleUnhelpful()}
            >
              <Icon name="thumbDown" />
            </button>
            {memoryRecall.length > 0 && (
              <button
                ref={memoryButtonRef}
                type="button"
                data-memory-button="1"
                className={memoryOpen ? 'is-active' : ''}
                title="查看这次回答参考的记忆"
                aria-label="查看这次回答参考的记忆"
                aria-haspopup="dialog"
                aria-expanded={memoryOpen}
                onClick={toggleMemoryPopover}
              >
                <Icon name="book" />
              </button>
            )}
            {props.onQuote && (
              <button type="button" title="引用这条回答继续追问" aria-label="引用这条回答继续追问" onClick={() => props.onQuote?.(message)}>
                <Icon name="quote" />
              </button>
            )}
            <button type="button" title="查看这次回答的思考与工具" aria-label="查看这次回答的思考与工具" onClick={() => props.onOpenProcess(message.id)}>
              <Icon name="layers" />
            </button>
            {(props.onToDocument || props.onContinueInNewChat || props.onSaveAsSkill || props.onDelete) && (
              <button
                ref={moreButtonRef}
                type="button"
                className={moreOpen ? 'is-active' : ''}
                title="更多操作"
                aria-label="更多操作"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                onClick={toggleMoreMenu}
              >
                <Icon name="more" />
              </button>
            )}
            {feedbackError && !feedbackOpen && <span className="message-feedback-error" role="alert">{feedbackError}</span>}
          </div>
        )}

        {memoryOpen && createPortal(
          <div
            className="memory-popover"
            role="dialog"
            aria-label="参考的记忆"
            style={{ left: memoryPos.left, top: memoryPos.top }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="memory-popover-head">
              <span>参考的记忆</span>
            </div>
            <div className="memory-popover-list">
              {memoryRecall.map((item, index) => (
                <p key={String(item.id || index)}>{String(item.excerpt || '').trim()}</p>
              ))}
            </div>
          </div>,
          document.body,
        )}

        {moreOpen && createPortal(
          <div
            className="message-more-menu"
            role="menu"
            aria-label="更多消息操作"
            style={{ left: morePos.left, top: morePos.top }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            {props.onToDocument && (
              <button
                type="button"
                role="menuitem"
                disabled={props.actionBusy}
                onClick={() => {
                  setMoreOpen(false)
                  props.onToDocument?.(message, props.sourceTitle)
                }}
              >
                <span className="message-more-icon"><Icon name="file" /></span>
                <span><strong>转为文档编辑</strong></span>
              </button>
            )}
            {props.onContinueInNewChat && (
              <button
                type="button"
                role="menuitem"
                disabled={props.actionBusy}
                onClick={() => {
                  setMoreOpen(false)
                  props.onContinueInNewChat?.(message)
                }}
              >
                <span className="message-more-icon"><Icon name="forward" /></span>
                <span><strong>在新对话中继续</strong></span>
              </button>
            )}
            {props.onSaveAsSkill && (
              <button
                type="button"
                role="menuitem"
                disabled={props.actionBusy}
                onClick={() => {
                  setMoreOpen(false)
                  props.onSaveAsSkill?.(message)
                }}
              >
                <span className="message-more-icon"><Icon name="book" /></span>
                <span><strong>存为技能</strong></span>
              </button>
            )}
            
            <button
              type="button"
              role="menuitem"
              disabled={reported}
              onClick={() => {
                setMoreOpen(false)
                openReport()
              }}
            >
              <span className="message-more-icon"><Icon name="alert" /></span>
              <span><strong>{reported ? '已举报' : '举报这条回答'}</strong></span>
            </button>
            {props.onDelete && (
              <button
                type="button"
                role="menuitem"
                className="is-danger"
                disabled={props.deleteDisabled}
                onClick={() => {
                  setMoreOpen(false)
                  props.onDelete?.(message)
                }}
              >
                <span className="message-more-icon"><Icon name="trash" /></span>
                <span><strong>删除这条回答</strong></span>
              </button>
            )}
          </div>,
          document.body,
        )}

        {feedbackOpen && createPortal(
          <div
            className="eab-dialog-layer feedback-layer"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`feedback-title-${message.id}`}
            onMouseDown={(event) => {
              if (event.target === event.currentTarget && !feedbackBusy) closeFeedback()
            }}
            onKeyDown={(event) => {
              if (!feedbackBusy && closeOverlayOnEscape(event, closeFeedback, feedbackTriggerRef.current)) return
              trapOverlayTab(event, event.currentTarget)
            }}
          >
            <div className="feedback-modal" role="document">
              <header className="feedback-modal-head">
                <div>
                  <span>ANSWER FEEDBACK</span>
                  <h2 id={`feedback-title-${message.id}`}>这条回答哪里没帮到你？</h2>
                  
                </div>
                <button type="button" className="icon-button" aria-label="关闭评价" disabled={feedbackBusy} onClick={() => closeFeedback()}>
                  <Icon name="close" />
                </button>
              </header>
              <div className="feedback-reasons" role="group" aria-label="评价原因">
                {FEEDBACK_REASONS.map((reason) => (
                  <button
                    key={reason}
                    type="button"
                    className={`feedback-reason${feedbackReason === reason ? ' is-selected' : ''}`}
                    aria-pressed={feedbackReason === reason}
                    onClick={() => setFeedbackReason(reason)}
                  >
                    {reason}
                  </button>
                ))}
              </div>
              <label className="feedback-detail">
                <span>补充说明（可选）</span>
                <textarea
                  value={feedbackDetail}
                  maxLength={1000}
                  rows={3}
                  autoFocus
                  placeholder="补充说明"
                  onChange={(event) => setFeedbackDetail(event.target.value)}
                />
              </label>
              {feedbackError && <p className="feedback-modal-error" role="alert">{feedbackError}</p>}
              <div className="feedback-modal-actions">
                <button type="button" className="wb-text-button" disabled={feedbackBusy} onClick={() => closeFeedback()}>取消</button>
                <button type="button" className="primary" disabled={feedbackBusy} onClick={() => void submitUnhelpful()}>
                  {feedbackBusy ? '正在保存…' : '提交评价'}
                </button>
              </div>
            </div>
          </div>
          , document.body)}

        {reportOpen && createPortal(
          <div
            className="eab-dialog-layer feedback-layer"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`report-title-${message.id}`}
            onMouseDown={(event) => {
              if (event.target === event.currentTarget && !reportBusy) closeReport()
            }}
            onKeyDown={(event) => {
              if (!reportBusy && closeOverlayOnEscape(event, closeReport, reportTriggerRef.current)) return
              trapOverlayTab(event, event.currentTarget)
            }}
          >
            <div className="feedback-modal" role="document">
              <header className="feedback-modal-head">
                <div>
                  <span>REPORT ANSWER</span>
                  <h2 id={`report-title-${message.id}`}>举报这条回答</h2>
                  
                </div>
                <button type="button" className="icon-button" aria-label="关闭举报" disabled={reportBusy} onClick={() => closeReport()}>
                  <Icon name="close" />
                </button>
              </header>
              <div className="feedback-reasons" role="group" aria-label="举报原因">
                {REPORT_REASONS.map((reason) => (
                  <button
                    key={reason}
                    type="button"
                    className={`feedback-reason${reportReason === reason ? ' is-selected' : ''}`}
                    aria-pressed={reportReason === reason}
                    onClick={() => setReportReason(reason)}
                  >
                    {reason}
                  </button>
                ))}
              </div>
              <label className="feedback-detail">
                <span>补充说明（可选）</span>
                <textarea
                  value={reportDetail}
                  maxLength={2000}
                  rows={3}
                  autoFocus
                  placeholder="补充说明"
                  onChange={(event) => setReportDetail(event.target.value)}
                />
              </label>
              {reportError && <p className="feedback-modal-error" role="alert">{reportError}</p>}
              <div className="feedback-modal-actions">
                <button type="button" className="wb-text-button" disabled={reportBusy} onClick={() => closeReport()}>取消</button>
                <button type="button" className="primary" disabled={reportBusy} onClick={() => void submitReport()}>
                  {reportBusy ? '正在提交…' : '提交举报'}
                </button>
              </div>
            </div>
          </div>
          , document.body)}
      </div>
    </article>
  )
}

const FEEDBACK_REASONS = ['不准确', '不完整', '没有帮助', '格式问题', '其他']
const REPORT_REASONS = ['不准确', '有害内容', '侵权或隐私', '其他']

type RunStepKind = 'read' | 'edit' | 'run' | 'browse' | 'tool'

/** 与网页端 chat.js runStepKind 同一套分类规则：同一类动作永远用同一个图标。 */
function runStepKind(tool: ChatToolCall): RunStepKind {
  const toolId = String(tool.toolId || '')
  const name = String(tool.name || '')
  if (toolId === 'browser' || name === '内置浏览器') return 'browse'
  if (toolId === 'project.exec' || toolId === 'project.job' || name === '执行项目命令' || name === '项目后台任务') return 'run'
  if (/workspace\.(edit|write|rename|delete)|office\./i.test(toolId) || /编辑|写入|保存|重命名|删除/.test(name)) return 'edit'
  if (/workspace\.(read|search|list)|web\.(search|fetch)|kb\.search|skill|plugin/i.test(toolId) || /读取|搜索|检索|技能|插件/.test(name)) return 'read'
  return 'tool'
}

/** 网页端 chat.js RUN_STEP_ICONS 原样搬过来：16 视框、1.2 描边、14px 渲染。 */
function RunStepIcon({ kind }: { kind: RunStepKind }) {
  if (kind === 'read') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3.5 2.5h5l3 3v8h-8v-11Z" fill="none" stroke="currentColor" strokeWidth="1.2" />
        <path d="M8.3 2.8v3.1h3M5.3 8h4.4M5.3 10.4h3.1" fill="none" stroke="currentColor" strokeWidth="1.1" />
      </svg>
    )
  }
  if (kind === 'edit') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3 13l.7-3.2L10.9 2.6a1.2 1.2 0 0 1 1.7 1.7L5.9 11.6 3 13Z" fill="none" stroke="currentColor" strokeWidth="1.2" />
        <path d="M9.7 4.2l1.9 1.9" fill="none" stroke="currentColor" strokeWidth="1.1" />
      </svg>
    )
  }
  if (kind === 'run') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2.8 3.5h10.4v9H2.8z" fill="none" stroke="currentColor" strokeWidth="1.2" />
        <path d="M4.4 6.2l2 1.8-2 1.8M8 9.6h3.2" fill="none" stroke="currentColor" strokeWidth="1.1" />
      </svg>
    )
  }
  if (kind === 'browse') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <rect x="2.5" y="3" width="11" height="9.2" rx="1.1" fill="none" stroke="currentColor" strokeWidth="1.2" />
        <path d="M2.8 5.9h10.4M4.3 4.5h.1M5.8 4.5h.1" fill="none" stroke="currentColor" strokeWidth="1.1" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="3.3" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <path d="M8 2.4v1.4M8 12.2v1.4M2.4 8h1.4M12.2 8h1.4" fill="none" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  )
}

const RUN_PROCESS_LABELS: Record<string, string> = {
  run: '执行了命令',
  edit: '修改了文件',
  read: '已读取文件',
  code: '已搜索代码',
  web: '已搜索网页',
  browse: '已访问网页',
  tool: '已调用工具',
}

/** 网页端 chat.js runProcessCategory：展开头的归类口径，比图标分类更细（代码/网页分开）。 */
function runProcessCategory(tool: ChatToolCall): string {
  const toolId = String(tool.toolId || '')
  const name = String(tool.name || '')
  if (toolId === 'browser' || name === '内置浏览器') return 'browse'
  if (toolId === 'project.exec' || toolId === 'project.job' || toolId === 'terminal' || name === '执行项目命令' || name === '项目后台任务') return 'run'
  if (/workspace\.(edit|write|rename|delete)|office\./i.test(toolId) || /编辑|写入|保存|重命名|删除/.test(name)) return 'edit'
  if (/web\.(search|fetch)|网页|联网/i.test(`${toolId} ${name}`)) return 'web'
  if (/workspace\.search|kb\.search|搜索代码|检索代码/i.test(`${toolId} ${name}`)) return 'code'
  if (/workspace\.(read|list)|读取|列出|查看文件/i.test(`${toolId} ${name}`)) return 'read'
  return 'tool'
}

/** 网页端 chat.js runProcessTitle：按出现次数排前三类，两类用「并」相连，三类以上用「，」。 */
function runProcessTitle(tools: ChatToolCall[]): string {
  const order: string[] = []
  const counts = new Map<string, number>()
  for (const tool of tools) {
    const category = runProcessCategory(tool)
    if (!counts.has(category)) {
      counts.set(category, 0)
      order.push(category)
    }
    counts.set(category, (counts.get(category) || 0) + 1)
  }
  const ranked = order
    .map((category, index) => ({ category, index, count: counts.get(category) || 0 }))
    .sort((left, right) => right.count - left.count || left.index - right.index)
  const labels = ranked.slice(0, 3).map(({ category }) => RUN_PROCESS_LABELS[category] || RUN_PROCESS_LABELS.tool)
  const first = labels[0]
  if (!first) return ''
  const continuation = (label: string) => (label.startsWith('已') && first.startsWith('已') ? label.slice(1) : label)
  const second = labels[1]
  if (!second) return first
  if (labels.length === 2) return `${first}并${continuation(second)}`
  const title = [first, ...labels.slice(1).map(continuation)].join('，')
  return ranked.length > 3 ? `${title}等` : title
}

/** 参数/结果是整段 JSON 时按缩进展开，和网页端 prettyPayload 一个读法。 */
function prettyPayload(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return ''
    if (/^[[{]/.test(text)) {
      try {
        return JSON.stringify(JSON.parse(text), null, 2)
      } catch {
        return text
      }
    }
    return text
  }
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/** 网页端 runStepHtml 的一条步骤行：图标 + 文案 + 状态徽标，展开后是参数/结果。 */
function RunStep({ tool }: { tool: ChatToolCall }) {
  const label = toolSummaryLabel(tool)
  const status = tool.status === 'error' ? 'is-error' : tool.status === 'running' ? 'is-running' : 'is-done'
  const argsText = tool.args && Object.keys(tool.args).length > 0 ? prettyPayload(tool.args) : ''
  const resultText = prettyPayload(tool.summary)
  const hasDetail = Boolean(argsText || resultText)
  const row = (
    <>
      <span className="run-step-icon" aria-hidden="true"><RunStepIcon kind={runStepKind(tool)} /></span>
      <span className="run-step-label">{label}</span>
      {tool.status === 'running' && <span className="run-step-badge is-running"><i />执行中</span>}
      {tool.status === 'error' && <span className="run-step-badge is-error"><i />失败</span>}
      {hasDetail && (
        <span className="run-step-chevron" aria-hidden="true">
          <svg viewBox="0 0 16 16"><path d="M5 6.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>
        </span>
      )}
    </>
  )
  if (!hasDetail) {
    return <div className={`run-step ${status}`}><div className="run-step-row">{row}</div></div>
  }
  return (
    <details className={`run-step ${status}`}>
      <summary className="run-step-row">{row}</summary>
      <div className="run-step-body">
        {argsText && (
          <div className="tool-row"><span>参数</span><pre>{argsText}</pre></div>
        )}
        {resultText && (
          <div className="tool-row"><span>{tool.status === 'error' ? '错误' : '结果'}</span><pre>{resultText}</pre></div>
        )}
      </div>
    </details>
  )
}

function timelineLabel(item: ChatTimelineItem): string {
  // 澄清节点在时序里要读得懂：「已答：选项」比原始题面更有信息量。
  if (item.kind === 'clarify') {
    const answer = String(item.answer || '').trim().replace(/\s+/g, ' ')
    const question = String(item.text || '').trim()
    if (item.state === 'answered') {
      // 多题一次提交时答案是整段汇总，压成项数；单题才回显选了什么。
      const items = String(item.answer || '').split('\n').filter((line) => line.trim().startsWith('-')).length
      if (items > 1) return `已答 ${items} 项`
      const shortAnswer = answer.length > 24 ? `${answer.slice(0, 24)}…` : answer
      return shortAnswer ? `已答：${shortAnswer}` : '已答'
    }
    return question || '等待作答'
  }
  const text = String(item.text || item.name || item.toolId || item.kind || '').trim()
  if (text.length > 24 && !/[\u4e00-\u9fa5\s]/.test(text)) return '外部工具调用'
  return text
}

/** 工具结果经常是整段 JSON；chip 只取可读摘要，原文不在对话里横向铺开。 */
function toolSummaryLabel(tool: ChatToolCall): string {
  const rawName = String(tool.name || tool.toolId || '工具').trim() || '工具'
  // 部分内部接口把工具名写成哈希串；对话里只保留可读称呼，不把机器 ID 铺给用户看。
  const name = rawName.length > 24 && !/[\u4e00-\u9fa5\s]/.test(rawName) ? '外部工具' : rawName
  const summary = String(tool.summary || '').trim()
  if (!summary) return name
  if (!summary.startsWith('{') && !summary.startsWith('[')) {
    const oneLine = summary.replace(/\s+/g, ' ')
    return oneLine.length > 48 ? `${oneLine.slice(0, 48)}…` : oneLine
  }
  try {
    const parsed = JSON.parse(summary) as unknown
    if (Array.isArray(parsed)) return `${name} · ${parsed.length} 项`
    if (parsed && typeof parsed === 'object') {
      const data = parsed as {
        total?: unknown
        Successful?: unknown
        me?: { name?: unknown }
        ReturnData?: { data?: Array<{ name?: unknown }> }
      }
      if (typeof data.total === 'number') return `${name} · ${data.total} 项`
      if (typeof data.me?.name === 'string') return `${name} · ${data.me.name}`
      const first = data.ReturnData?.data?.[0]
      if (typeof first?.name === 'string') return `${name} · ${first.name}`
      if (typeof data.Successful === 'boolean') return `${name} · ${data.Successful ? '完成' : '失败'}`
    }
  } catch {
    // 不是合法 JSON 时退回工具名，不把原文重新塞回界面。
  }
  return name
}

interface ClarifyOption { id?: string; label: string; description?: string; recommended?: boolean }

interface ClarifyQuestionView {
  id?: string
  question: string
  options?: ClarifyOption[]
  allowCustom?: boolean
  kind?: string
  placeholder?: string
}

/**
 * 服务端 ask_user 的卡片：单题（单选 / 多选 / 填空，可补充自定义）与多题题组
 * （guide 逐步、quiz 逐题，答完全部页再一次性提交，按网页端同一文案）。
 */
function ClarifyCard({
  clarify,
  hideQuestion,
  onSubmit,
}: {
  clarify: Record<string, unknown>
  hideQuestion?: boolean
  onSubmit: (text: string) => void
 }) {
  const intro = String(clarify.intro || '')
  const unit = clarify.mode === 'quiz' ? '题' : '步'
  const questions = Array.isArray(clarify.questions)
    ? (clarify.questions as ClarifyQuestionView[]).filter((item) => item && String(item.question || '').trim())
    : []
  const total = questions.length
  const [page, setPage] = useState(0)
  const [drafts, setDrafts] = useState<Record<number, { selected: string[]; text: string }>>({})
  // 选中与翻页可能发生在同一帧（连点选项马上点「下一步」），
  // 状态更新还没重渲染，读 state 会拿到上一版草稿；以 ref 为准。
  const draftsRef = useRef<Record<number, { selected: string[]; text: string }>>({})
  const [warn, setWarn] = useState('')

  const single: ClarifyQuestionView = {
    question: String(clarify.question || ''),
    options: Array.isArray(clarify.options) ? clarify.options as ClarifyOption[] : [],
    allowCustom: clarify.allowCustom === undefined ? true : clarify.allowCustom !== false,
    kind: String(clarify.kind || 'single'),
    placeholder: String(clarify.placeholder || ''),
  }
  const index = total > 0 ? Math.min(page, total - 1) : 0
  const current = total > 0 ? questions[index] : single
  const kind = current.kind === 'multiple' || current.kind === 'text' ? current.kind : 'single'
  const options = Array.isArray(current.options) ? current.options.slice(0, 4) : []
  const allowCustom = current.allowCustom === undefined ? true : current.allowCustom !== false
  const draft = drafts[index] || { selected: [], text: '' }

  const isBlank = (item?: { selected: string[]; text: string }) => {
    if (!item) return true
    return item.selected.length === 0 && !item.text.trim()
  }

  function save(next: { selected: string[]; text: string }) {
    setWarn('')
    draftsRef.current = { ...draftsRef.current, [index]: next }
    setDrafts(draftsRef.current)
  }

  function submitAll() {
    const answers = draftsRef.current
    const missing = questions.findIndex((_question, questionIndex) => isBlank(answers[questionIndex]))
    if (missing >= 0) {
      setPage(missing)
      setWarn('这一步还没选，补上就能提交')
      return
    }
    const lines = questions.map((question, questionIndex) => {
      const item = answers[questionIndex] || { selected: [], text: '' }
      const value = [item.selected.join('、'), item.text.trim()].filter(Boolean).join('；')
      return `- 第${questionIndex + 1}${unit}（${String(question.question || '').trim()}）：${value}`
    })
    onSubmit(`我确认了以下信息：\n${lines.join('\n')}`)
  }

  return (
    <section className="clarify-card" aria-label={kind === 'text' ? '需要你填写答案' : '需要你确认'}>
      {total > 0 && (
        <div className="clarify-stepline">
          <span className="clarify-step">第 {index + 1} / {total} {unit}</span>
        </div>
      )}
      {intro && <p className="clarify-intro">{intro}</p>}
      {(!hideQuestion || total > 1) && <h3>{current.question || '需要你确认下一步'}</h3>}
      {kind !== 'text' && options.length > 0 && (
        <div className={`clarify-options${kind === 'multiple' ? ' is-multiple' : ''}`}>
          {options.map((option) => {
            const checked = draft.selected.includes(option.label)
            return (
              <button
                type="button"
                key={option.id || option.label}
                className={`clarify-option${checked ? ' is-selected' : ''}`}
                aria-pressed={checked}
                onClick={() => {
                  const picked = draftsRef.current[index] || { selected: [], text: '' }
                  if (kind === 'multiple') {
                    save({
                      selected: picked.selected.includes(option.label)
                        ? picked.selected.filter((item) => item !== option.label)
                        : [...picked.selected, option.label],
                      text: picked.text,
                    })
                    return
                  }
                  if (total === 0) {
                    onSubmit(option.label)
                    return
                  }
                  save({ selected: [option.label], text: '' })
                  if (index < total - 1) {
                    window.setTimeout(() => setPage(index + 1), 160)
                  }
                }}
              >
                <span className="clarify-radio">{checked ? (kind === 'multiple' ? <Icon name="check" /> : <i />) : null}</span>
                <span>
                  <strong>{option.label}{option.recommended ? <em>推荐</em> : null}</strong>
                  {option.description && <small>{option.description}</small>}
                </span>
              </button>
            )
          })}
        </div>
      )}
      {(kind === 'text' || (kind === 'single' && allowCustom && total === 0)) && (
        <div className="clarify-custom">
          <input
            value={draft.text}
            onChange={(event) => save({ selected: (draftsRef.current[index] || { selected: [] }).selected, text: event.target.value })}
            placeholder={String(current.placeholder || (kind === 'text' ? '请输入你的答案…' : '也可以直接补充你的想法'))}
            aria-label={kind === 'text' ? '填写答案' : '补充你的方向'}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
              const text = draft.text.trim()
              if (!text) return
              if (total === 0) onSubmit(text)
              else if (index === total - 1) submitAll()
            }}
          />
        </div>
      )}
      {kind === 'multiple' || kind === 'text' ? (
        total === 0 ? (
          <div className="clarify-actions">
            <button
              type="button"
              className="primary"
              disabled={isBlank(draft)}
              onClick={() => {
                const value = kind === 'text' ? draft.text.trim() : draft.selected.join('、')
                if (value) onSubmit(value)
              }}
            >
              {kind === 'text' ? '提交答案' : '提交多选'}
            </button>
          </div>
        ) : null
      ) : null}
      {total > 0 && (
        <div className="clarify-nav">
          <button type="button" className="clarify-nav-btn" disabled={index === 0} onClick={() => setPage(Math.max(0, index - 1))}>
            上一{unit}
          </button>
          <span className="clarify-nav-progress">{index + 1} / {total}</span>
          {index === total - 1 ? (
            <button type="button" className="clarify-nav-btn is-submit" onClick={submitAll}>{unit === '题' ? '交卷' : '提交'}</button>
          ) : (
            <button
              type="button"
              className="clarify-nav-btn"
              onClick={() => {
                const picked = draftsRef.current[index]
                if (isBlank(picked) && kind !== 'multiple') {
                  setWarn('这一步还没选，补上就能继续')
                  return
                }
                setPage(index + 1)
              }}
            >
              下一{unit}
            </button>
          )}
        </div>
      )}
      {warn && <p className="clarify-warn">{warn}</p>}
    </section>
  )
}

function formatClock(value?: string) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}



