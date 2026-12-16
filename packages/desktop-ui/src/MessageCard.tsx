import { useCallback, useEffect, useRef, useState } from 'react'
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
  const reasoning = message.meta?.reasoning || ''
  const tools = message.meta?.toolCalls || []
  const timeline = message.meta?.timeline || []
  // 思考已经在上面单独成行，执行过程只留工具与进度，避免同一段内容出现两次。
  const processTimeline = timeline.filter((item) => item.kind !== 'reasoning')
  const plan = message.meta?.plan || null
  const clarify = message.meta?.clarify || null
  const attachments = message.meta?.attachments || []
  const clarifyQuestion = clarify && typeof clarify === 'object' ? String((clarify as Record<string, unknown>).question || '') : ''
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
                {attachments.length > 0 && <p className="user-edit-note">重新发送只带文字，原消息的附件不会跟过来。</p>}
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
              <div className="user-actions">
                {props.onQuote && (
                  <button type="button" title="引用这条消息继续追问" onClick={() => props.onQuote?.(message)}>
                    <Icon name="quote" />引用
                  </button>
                )}
                <button type="button" title="复制这条消息" onClick={() => {
                  void navigator.clipboard.writeText(message.text).then(() => {
                    setCopied(true)
                    setTimeout(() => setCopied(false), 1500)
                  })
                }}>
                  <Icon name="copy" />{copied ? '已复制' : '复制'}
                </button>
                {props.onEditResend && (
                  <button type="button" title="编辑这条消息并重新发送" disabled={props.editDisabled} onClick={beginEdit}>
                    <Icon name="edit" />编辑
                  </button>
                )}
                {props.onBranch && (
                  <button type="button" title="在新对话中继续" disabled={props.editDisabled} onClick={() => props.onBranch?.(message)}>
                    <Icon name="branch" />新对话
                  </button>
                )}
                {props.onDelete && (
                  <button type="button" title="删除这条消息" disabled={props.deleteDisabled} onClick={() => props.onDelete?.(message)}>
                    <Icon name="trash" />删除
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
  // 网页版消息头口径：只在正文落定后显示「已完成，用时 X」，进行中仍写状态词。
  const wallMs = Number(message.meta?.timing?.wallMs) || 0
  const statusLabel = message.pending
    ? (props.answering ? '正在回答' : '等待回答')
    : (wallMs > 0 ? `已完成，用时 ${turnDurationText(wallMs)}` : '已完成')
  return (
    <article className={`message-row assistant${message.pending ? ' is-pending' : ''}`} id={`message-${message.id}`}>
      <div className="assistant-avatar"><i>小</i><i>E</i></div>
      <div className="assistant-main">
        <div className="assistant-head">
          <span className="assistant-status">{statusLabel}</span>
        </div>

        {reasoning && (
          <div className={`thought-box${message.pending ? ' is-live' : ''}${showThought ? ' is-open' : ''}`}>
            <button
              type="button"
              className="thought-head"
              onClick={() => setShowThought((open) => !open)}
              aria-expanded={showThought}
              aria-label={thoughtPreview ? `展开思考：${thoughtPreview}` : '展开思考'}
            >
              <span className="thought-kicker">{message.pending ? '思考中' : '思考'}</span>
              <span className="thought-preview">{thoughtPreview}</span>
              <span className="thought-chevron"><Icon name="chevron" /></span>
            </button>
            {showThought && <div className="thought-body">{reasoning}</div>}
          </div>
        )}

        {(tools.length > 0 || processTimeline.length > 0) && (
          <div className={`process-box${showProcess ? ' is-open' : ''}`}>
            <button type="button" className="process-toggle" onClick={() => setShowProcess((open) => !open)} aria-expanded={showProcess}>
              <span className="process-icon"><Icon name="layers" /></span>
              <span>{message.pending ? '正在执行' : `执行过程 · ${Math.max(tools.length, processTimeline.length)} 步`}</span>
              <span className="process-chevron"><Icon name="chevron" /></span>
            </button>
            {showProcess && tools.length > 0 && (
              <div className="process-tools">
                {tools.map((tool) => <ToolChip key={tool.id} tool={tool} />)}
              </div>
            )}
            {showProcess && processTimeline.length > 0 && (
              <div className="process-timeline">
                {processTimeline.slice(-12).map((item) => (
                  <div className={`timeline-item is-${item.kind}`} key={item.id}>
                    <span className="timeline-dot" />
                    <span>{timelineLabel(item)}</span>
                  </div>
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

        {clarifyQuestion && props.canAnswer && (
          <ClarifyCard
            clarify={clarify as Record<string, unknown>}
            onAnswer={props.onAnswer}
          />
        )}

        {!message.pending && message.text && (
          <div className="message-actions">
            <button type="button" title="复制回答" onClick={() => {
              void navigator.clipboard.writeText(message.text).then(() => {
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              })
            }}>
              <Icon name="copy" />{copied ? '已复制' : '复制'}
            </button>
            {props.onQuote && (
              <button type="button" title="引用这条回答继续追问" onClick={() => props.onQuote?.(message)}>
                <Icon name="quote" />追问
              </button>
            )}
            {(props.onToDocument || props.onContinueInNewChat || props.onSaveAsSkill) && (
              <button
                ref={moreButtonRef}
                type="button"
                className={moreOpen ? 'is-active' : ''}
                title="更多消息操作"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                onClick={toggleMoreMenu}
              >
                <Icon name="more" />更多
              </button>
            )}
            {props.onSpeak && props.canSpeak !== false && (
              <button
                type="button"
                className={props.speaking ? 'is-active' : ''}
                title={props.speaking ? '停止朗读' : '朗读这条回答'}
                aria-pressed={props.speaking}
                onClick={() => props.onSpeak?.(message)}
              >
                <Icon name="voice" />{props.speaking ? '停止' : '朗读'}
              </button>
            )}
            <button type="button" title="查看这次回答的思考与工具" onClick={() => props.onOpenProcess(message.id)}>
              <Icon name="layers" />过程
            </button>
            <span className="message-feedback-actions" role="group" aria-label="这条回答有帮助吗">
              <button
                type="button"
                className={`feedback-button${feedback?.rating === 'up' ? ' is-active' : ''}`}
                title={feedback?.rating === 'up' ? '已标记有帮助，再点一次取消' : '这条回答有帮助'}
                aria-pressed={feedback?.rating === 'up'}
                disabled={feedbackBusy}
                onClick={() => void handleHelpful()}
              >
                <Icon name="thumb" />有帮助
              </button>
              <button
                type="button"
                className={`feedback-button${feedback?.rating === 'down' ? ' is-active is-down' : ''}`}
                title={feedback?.rating === 'down' ? '已标记没帮助，再点一次取消' : '这条回答没帮助'}
                aria-pressed={feedback?.rating === 'down'}
                disabled={feedbackBusy}
                onClick={() => void handleUnhelpful()}
              >
                <Icon name="thumbDown" />没帮助
              </button>
            </span>
            <button
              type="button"
              className={`feedback-button report-button${reported ? ' is-active is-down' : ''}`}
              title={reported ? '这条回答已举报，平台会按规则处理' : '举报这条回答'}
              aria-pressed={reported}
              disabled={reported}
              onClick={openReport}
            >
              <Icon name="alert" />{reported ? '已举报' : '举报'}
            </button>
            {props.onDelete && (
              <button
                type="button"
                className="is-danger"
                title="删除这条回答"
                disabled={props.deleteDisabled}
                onClick={() => props.onDelete?.(message)}
              >
                <Icon name="trash" />删除
              </button>
            )}
            {(message.meta?.tokens?.completion || message.meta?.tokens?.prompt) && (
              <span className="message-tokens">
                {message.meta?.tokens?.prompt || 0} → {message.meta?.tokens?.completion || 0} tokens
              </span>
            )}
            {feedbackError && !feedbackOpen && <span className="message-feedback-error" role="alert">{feedbackError}</span>}
          </div>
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
                <span><strong>转为文档编辑</strong><small>存到云空间，打开文档继续改</small></span>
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
                <span><strong>在新对话中继续</strong><small>这一段作为常驻引用</small></span>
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
                <span><strong>存为技能</strong><small>把这套流程沉淀成个人技能</small></span>
              </button>
            )}
            {props.actionBusy && <p className="message-more-hint">正在处理，请稍候</p>}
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
                  <p>选择最接近的原因，可补充说明。评价只记录在当前回答上，不会改变对话内容。</p>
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
                  placeholder="例如：漏掉了某个前提，或结论和文档不一致"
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
                  <p>举报会提交给平台管理员核查，不会通知其他对话成员。请选择原因并尽量说明问题所在。</p>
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
                  placeholder="例如：回答给出了错误的操作步骤，或包含不该出现的隐私信息"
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

function ToolChip({ tool }: { tool: ChatToolCall }) {
  const label = toolSummaryLabel(tool)
  return (
    <span className={`tool-chip is-${tool.status || 'done'}`} title={label}>
      <span className="tool-chip-dot" />
      <span className="tool-chip-label">{label}</span>
      {tool.durationMs ? <em>{formatMs(tool.durationMs)}</em> : null}
    </span>
  )
}

function timelineLabel(item: ChatTimelineItem): string {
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

function ClarifyCard({ clarify, onAnswer }: { clarify: Record<string, unknown>; onAnswer: (text: string) => void }) {
  const intro = String(clarify.intro || '')
  const question = String(clarify.question || '')
  const kind = String(clarify.kind || 'single')
  const allowCustom = Boolean(clarify.allowCustom)
  const rawOptions = Array.isArray(clarify.options) ? clarify.options as ClarifyOption[] : []
  const [selected, setSelected] = useState<string[]>([])
  const [custom, setCustom] = useState('')

  function submit() {
    if (kind === 'text') {
      if (custom.trim()) onAnswer(custom.trim())
      return
    }
    if (selected.length === 0) return
    onAnswer(selected.join('、'))
  }

  return (
    <section className="clarify-card" aria-label="需要你确认">
      {intro && <p className="clarify-intro">{intro}</p>}
      <h3>{question || '需要你确认下一步'}</h3>
      {kind !== 'text' && rawOptions.length > 0 && (
        <div className={`clarify-options${kind === 'multiple' ? ' is-multiple' : ''}`}>
          {rawOptions.map((option) => {
            const checked = selected.includes(option.label)
            return (
              <button
                type="button"
                key={option.id || option.label}
                className={`clarify-option${checked ? ' is-selected' : ''}`}
                onClick={() => {
                  if (kind === 'multiple') {
                    setSelected((current) => current.includes(option.label)
                      ? current.filter((item) => item !== option.label)
                      : [...current, option.label])
                  } else {
                    setSelected([option.label])
                    onAnswer(option.label)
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
      {allowCustom && (
        <div className="clarify-custom">
          <input
            value={custom}
            onChange={(event) => setCustom(event.target.value)}
            placeholder={String(clarify.placeholder || '也可以直接补充你的想法')}
            onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) submit() }}
          />
        </div>
      )}
      {(kind !== 'single' || custom) && (
        <div className="clarify-actions">
          <button type="button" className="primary" onClick={submit} disabled={kind !== 'text' && selected.length === 0}>继续</button>
        </div>
      )}
      <small className="clarify-note">选择后会作为你的回复发送到当前会话，所有端同步可见。</small>
    </section>
  )
}

function formatClock(value?: string) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function formatMs(ms: number) {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
}
