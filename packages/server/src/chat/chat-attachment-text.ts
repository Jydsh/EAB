/**
 * 对话附件 / 引用对象的文本与模型内容构造簇。
 *
 * 从 routes/chat.ts 外迁：把附件、云空间对象、对话引用投影成注入模型的文本段与
 * 多模态内容；另含常驻引用 / 附件的解析与 meta 映射纯函数。纯过滤、字符串模板
 * 拼接与数组拼装，不碰 DB、模块级 Map 或全局状态。
 */
import type { LlmContent, LlmContentPart } from '../llm.js'

/** 单条消息附件的输入结构；历史卡片与云空间回填字段都在这一层。 */
export interface ChatAttachmentInput {
  name: string
  size: number
  type: string
  text?: string
  dataUrl?: string
  /** 附件已落个人云空间时只记文件 ID；正文/图片按需从云空间读取。 */
  workspaceFileId?: string
  workspaceRelPath?: string
  workspaceMime?: string | null
  /** 从侧栏拖进来的云空间对象：文件走 fileId，文件夹走完整相对路径。 */
  workspaceKind?: 'file' | 'folder'
  workspaceFolderPath?: string
  /** 文件夹引用展示用的当前数量；只作 UI 提示，不参与权限判断。 */
  workspaceFileCount?: number
  workspaceFolderCount?: number
  /** 本地拖入（模式 A 上传式）：来源标记与拖拽相对路径、顶层目录名；仅作卡片展示与 meta 持久化，不参与权限判断。 */
  source?: string
  relPath?: string
  folderName?: string
  /** 模式 B 路径引用式：本地条目种类、归属设备、原生绝对路径与登记引用根。
   *  这些字段由桌面壳 IPC 回填，服务端只持久化与回放，不据此读磁盘；网页端不带这些字段。 */
  localKind?: 'file' | 'folder'
  deviceId?: string
  absPath?: string
  rootPath?: string
  /** 从侧栏拖进来的其他对话：只在发送时取一次历史转录，作为本轮上下文。 */
  conversationId?: string
  conversationTitle?: string
  conversationText?: string
  conversationMessageCount?: number
  conversationIsCurrent?: boolean
  /** 会话级常驻引用：用户未点 × 删除前，每一轮都继续注入。 */
  persistent?: boolean
  /**
   * §295 临时画面（语音通话里抓的一帧，照豆包）：只当作这一轮提问的“眼睛”，
   * 用完即弃——不落云空间、不进消息 meta、历史里也不回放。
   */
  ephemeral?: boolean
  workspaceStatus?: 'active' | 'deleted' | 'forbidden'
  /** 历史消息卡片用：文件当前名称/大小/更新时间，避免软删或改名后仍显示旧值。 */
  workspaceName?: string
  workspaceSize?: number
  workspaceUpdatedAt?: number
  /** 附件正文超过单次注入上限时，全文保存为批次，供 batch_read / batch_analyze 使用。 */
  batchId?: string
  batchChars?: number
  /** 文档附件解析结果；text 为空时用 warning 说明为什么没有正文。 */
  parseKind?: string
  parsePageCount?: number
  parseOcrPageCount?: number
  parseWarning?: string
  parseTruncated?: boolean
}

/** 附件正文单次注入的截断上限；批次落库与执行链截断共用同一口径。 */
export const MAX_ATTACHMENT_TEXT = 12_000

/** 单条消息附件 / 常驻引用的防滥用宽松上限；撞到即明确报错，不静默截断。 */
export const MAX_CHAT_ATTACHMENTS = 50

/** 内联图片 data URL 的接收体积上限；超过直接拒绝，避免单条请求打满内存。 */
export const MAX_ATTACHMENT_DATA_URL = 14_000_000

/** 允许内联进视觉模型的 data URL 图片前缀；其余按非图片附件处理。 */
export const CHAT_IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i

/** 会话级常驻引用只保存稳定标识；正文和临时文件仍然由消息附件通道处理。 */
export interface ChatSessionReference extends ChatAttachmentInput {
  persistent: true
}

/** 模式 B 路径引用条目：只回传有值的归属/路径字段；空串归一为 undefined，避免 meta_json 存空串。 */
function modeBRef(item: Record<string, unknown>): {
  localKind: 'file' | 'folder' | undefined
  deviceId: string | undefined
  absPath: string | undefined
  rootPath: string | undefined
} {
  const str = (key: string) => {
    const value = String(item[key] ?? '').trim()
    return value || undefined
  }
  const rawKind = str('localKind')
  const localKind = rawKind === 'file' || rawKind === 'folder' ? rawKind : undefined
  return { localKind, deviceId: str('deviceId'), absPath: str('absPath'), rootPath: str('rootPath') }
}

function attachmentMeta(list: ChatAttachmentInput[]): Array<Record<string, unknown>> {
  // §295 临时画面不入库：它在库里没有身份（没有文件、没有 ID），刷新后也不该冒出来
  return list.filter((item) => !item.ephemeral).map((item) => {
    const { dataUrl, text, conversationText, ...base } = item
    return {
      ...base,
      chars: text?.length ?? 0,
      hasImage: Boolean(dataUrl),
      readable: Boolean(text || dataUrl || conversationText),
    }
  })
}

function attachmentBatchNote(item: ChatAttachmentInput): string {
  if (!item.batchId) return ''
  const chars = item.batchChars ?? item.text?.length ?? 0
  return `\n\n【附件全文已保存为批次 ${item.batchId}，共 ${chars} 字符；需要基于全文分析时调用 batch_analyze（传 batchId 和用户问题），查看明细用 batch_read（文本批次按字符翻页）。】`
}

/** 拖进对话的对象：先给模型一个稳定的“当前指代”，避免它再搜名字或重新拉取。 */
function referenceObjectNote(list: ChatAttachmentInput[]): string {
  const workspaceRefs = list.filter((item) => item.workspaceKind === 'folder' || Boolean(item.workspaceFileId))
  const conversationRefs = list.filter((item) => Boolean(item.conversationId))
  if (workspaceRefs.length === 0 && conversationRefs.length === 0) return ''
  const persistentCount = list.filter((item) => item.persistent).length
  const lines: string[] = []
  let index = 1
  const prefixOf = (item: ChatAttachmentInput) => (item.persistent ? '［常驻，每轮有效］' : '')
  for (const item of conversationRefs) {
    lines.push(
      `${index++}. ${prefixOf(item)}对话「${item.conversationTitle || item.name}」：最近 ${item.conversationMessageCount ?? 0} 条消息已作为系统背景资料提供，不是本轮用户消息。`,
    )
  }
  for (const item of workspaceRefs) {
    if (item.workspaceKind === 'folder' && item.workspaceFolderPath) {
      lines.push(
        `${index++}. ${prefixOf(item)}文件夹「${item.name}」：path="${item.workspaceFolderPath}"；删除时调用 workspace.folder，参数 action=delete、path="${item.workspaceFolderPath}"。`,
      )
    } else {
      const relPath = String(item.workspaceRelPath ?? '').trim()
      const localRel = item.source === 'local-ref' ? String(item.relPath ?? '').trim() : ''
      lines.push(
        `${index++}. ${prefixOf(item)}文件「${item.name}」：fileId="${item.workspaceFileId}"${relPath ? `，path="${relPath}"` : ''}${localRel && localRel !== item.name ? `，本地目录="${localRel}"` : ''}；删除时调用 workspace.delete，参数 fileId="${item.workspaceFileId}"。`,
      )
    }
  }
  const hints: string[] = []
  if (conversationRefs.length) {
    hints.push(
      '用户说“这个对话 / 这段聊天 / 之前聊的”时，指上面的对话引用；只从背景资料里提取与本轮问题相关的事实，不要逐条回答里面的旧问题，也不要调用接口重复拉取同一段历史。',
    )
  }
  if (workspaceRefs.length) {
    hints.push(
      '用户说“这个 / 它 / 删除这个 / 这个文件 / 这个文件夹”时，指上面的云空间对象。它们是云空间里已有的对象，不是待上传的新附件；不要再调用 workspace.search 或 tool_search 去找名字，也不要重新上传。',
    )
  }
  if (conversationRefs.length && workspaceRefs.length) {
    hints.push('“这个”有歧义时，按用户后半句更具体的“文件 / 文件夹 / 对话”判断。')
  }
  const header = persistentCount > 0
    ? '【引用对象：标记“常驻”的在用户删除前每轮都有效，其余仅本轮有效】'
    : '【本轮引用的对象】'
  return `${header}\n${lines.join('\n')}\n${hints.join('')}`
}

function buildAttachmentText(text: string, list: ChatAttachmentInput[]): string {
  const chunks: string[] = []
  const referenceNote = referenceObjectNote(list)
  if (text.trim()) chunks.push(referenceNote ? `${referenceNote}\n\n${text.trim()}` : text.trim())
  else if (referenceNote) chunks.push(referenceNote)
  for (const item of list) {
    // 对话引用已经从“当前用户消息”里拿出来，作为系统提示中的独立背景资料。
    // 这里跳过它，避免模型把整段旧转录当成本轮用户说的话。
    if (item.conversationId && item.conversationText) continue
    if (item.text) {
      const visible = item.text.slice(0, MAX_ATTACHMENT_TEXT)
      const clipped = item.text.length > MAX_ATTACHMENT_TEXT
        ? `\n\n【附件正文较长，这里只展示前 ${MAX_ATTACHMENT_TEXT} 字符，共 ${item.text.length} 字符】`
        : ''
      const parseLabel = item.parseKind
        ? `｜已解析${item.parsePageCount ? ` ${item.parsePageCount} 页` : ''}${item.parseOcrPageCount ? `（OCR ${item.parseOcrPageCount} 页）` : ''}`
        : ''
      const parseNote = item.parseWarning ? `\n\n【解析提示：${item.parseWarning}】` : ''
      chunks.push(`【附件：${item.name}${parseLabel}】\n${visible}${clipped}${parseNote}${attachmentBatchNote(item)}`)
    } else if (item.dataUrl) {
      chunks.push(item.ephemeral
        ? '【实时画面】随这句话一起发来的一帧通话画面，就是用户此刻正对着的东西。先看清画面里有什么再回答，不要反问用户拍了什么，也不要说自己"看不到"。'
        : `【图片附件：${item.name}】图片已随消息附带，请直接查看图片内容后回答。`)
    } else if (item.workspaceKind === 'folder' && item.workspaceFolderPath) {
      chunks.push(`【云空间文件夹：${item.name}】完整路径=${item.workspaceFolderPath}。用户说“这个文件夹 / 这个目录 / 它”时默认指这个文件夹；查看内容用 workspace.list，删除用 workspace.folder 且 action=delete、path 直接传上面的完整路径，不要重新猜路径或反问是哪个文件夹。`)
    } else if (item.workspaceFileId) {
      const relPath = String(item.workspaceRelPath ?? '').trim()
      const localRel = item.source === 'local-ref' ? String(item.relPath ?? '').trim() : ''
      const localDir = localRel && localRel !== item.name ? `，本地目录=${localRel}` : ''
      const warning = item.parseWarning ? `解析提示：${item.parseWarning}。` : ''
      chunks.push(`【附件：${item.name}】${warning}已保存到个人云空间，文件ID=${item.workspaceFileId}${relPath ? `，路径=${relPath}` : ''}${localDir}。需要正文或解析内容时，直接按这个文件ID/路径用 workspace 工具读取；用户说“删除这个”时直接对同一文件调用 workspace.delete，不要再反问是哪个文件。不要假设附件内容。`)
    } else {
      chunks.push(`【附件：${item.name}】这个附件暂时无法读取正文，请明确告诉用户需要转成文本或截图。`)
    }
  }
  return chunks.join('\n\n') || '（只发了附件）'
}

function buildUserContent(text: string, list: ChatAttachmentInput[]): LlmContent {
  const prompt = buildAttachmentText(text, list)
  const images = list.filter((item) => item.dataUrl)
  if (images.length === 0) return prompt
  const parts: LlmContentPart[] = [{ type: 'text', text: prompt }]
  for (const item of images) {
    parts.push({ type: 'image_url', image_url: { url: item.dataUrl as string } })
  }
  return parts
}

export {
  attachmentBatchNote,
  referenceObjectNote,
  buildAttachmentText,
  buildUserContent,
  modeBRef,
  attachmentMeta,
}
