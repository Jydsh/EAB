/**
 * 澄清 / 选择题 / 出题（quiz）文本解析纯函数族。
 *
 * 从 routes/chat.ts 外迁：模型把澄清问题、可点击方向、题面写成正文时，
 * 解析成前端可渲染的 ClarifyRequest 结构；纯文本/参数 → 纯结构，不碰 DB 与会话状态。
 */
import type { ChatMessage as LlmMessage } from '../llm.js'


/**
 * 引导式澄清：模型没有足够方向时，先给用户一个问题、2–4 个可点击方向，
 * 并允许用户自己补充。选项由前端渲染成按钮，不是把文字写进回答里。
 */
export interface ClarifyOption {
  id: string
  label: string
  description?: string
  /** 推荐项；单选最多一个，长时间不选时自动执行。 */
  recommended?: boolean
}

export type ClarifyKind = 'single' | 'multiple' | 'text'

/** 题组中的一道题；多题一次下发时由卡片逐页展示。 */
export interface ClarifyQuestion {
  id?: string
  question: string
  options: ClarifyOption[]
  allowCustom: boolean
  kind: ClarifyKind
  placeholder?: string
}

export interface ClarifyRequest extends ClarifyQuestion {
  /** 卡片上方的背景摘要：保留模型在给选项前已经写好的关键结论，避免转卡后信息丢失。 */
  intro?: string
  /** 多题模式：一次 ask_user 下发整组题，卡片逐页作答后统一提交。 */
  questions?: ClarifyQuestion[]
  /** 引导分步向导（guide）与测验题组（quiz）共用 questions，但文案和节点标签不同。 */
  mode?: 'guide' | 'quiz'
}

/** 把模型给的题型和 options 统一成前端可渲染的单题结构。 */
function parseClarifyQuestion(args: Record<string, unknown>, index = 0): ClarifyQuestion | null {
  const question = String(args.question ?? '').replace(/\s+/g, ' ').trim().slice(0, 240)
  if (!question) return null

  const rawKind = String(args.kind ?? args.type ?? '').trim().toLowerCase()
  const kind: ClarifyKind =
    rawKind === 'multiple' || rawKind === 'multi' || rawKind === 'multiSelect'
      ? 'multiple'
      : rawKind === 'text' || rawKind === 'input' || rawKind === 'fill'
        ? 'text'
        : 'single'
  const placeholder = String(args.placeholder ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  const allowCustom = args.allowCustom === undefined ? true : args.allowCustom !== false && args.allowCustom !== 'false'

  // 填空题不要求选项；模型仍给了选项时保留下来作为提示，不当成必填校验失败。
  if (kind === 'text') {
    return {
      id: `q${index + 1}`,
      question,
      options: [],
      allowCustom: true,
      kind: 'text',
      ...(placeholder ? { placeholder } : {}),
    }
  }

  let rawOptions: unknown = args.options
  if (typeof rawOptions === 'string') {
    const text = rawOptions.trim()
    if (!text) return null
    try {
      rawOptions = JSON.parse(text)
    } catch {
      rawOptions = text.split(/\r?\n|｜|\|/).map((item) => item.trim()).filter(Boolean)
    }
  }
  if (!Array.isArray(rawOptions)) return null

  const options: ClarifyOption[] = []
  for (const item of rawOptions) {
    const label = typeof item === 'string'
      ? item.replace(/\s+/g, ' ').trim()
      : String((item as Record<string, unknown> | null)?.label ?? '').replace(/\s+/g, ' ').trim()
    if (!label) continue
    const description = typeof item === 'object' && item !== null
      ? String((item as Record<string, unknown>).description ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
      : ''
    const recommended = typeof item === 'object' && item !== null
      && ((item as Record<string, unknown>).recommended === true
        || (item as Record<string, unknown>).recommended === 'true')
    if (options.some((option) => option.label === label)) continue
    if (recommended && kind === 'single' && options.some((option) => option.recommended)) continue
    options.push({
      id: `option-${options.length + 1}`,
      label: label.slice(0, 60),
      ...(description ? { description } : {}),
      ...(recommended ? { recommended: true } : {}),
    })
    if (options.length >= 4) break
  }
  if (options.length < 2) return null
  // 单选没有明确推荐时，把第一个方向作为默认推荐；卡片显示“推荐”，超时后自动执行。
  if (kind === 'single' && !options.some((option) => option.recommended)) {
    options[0].recommended = true
  }

  return {
    id: `q${index + 1}`,
    question,
    options,
    allowCustom,
    kind,
    ...(placeholder ? { placeholder } : {}),
  }
}

/** 把模型给的题型和 options 统一成前端可渲染的结构（单题或题组）。 */
export function parseClarifyRequest(args: Record<string, unknown>): ClarifyRequest | null {
  let rawQuestions: unknown = args.questions
  if (typeof rawQuestions === 'string') {
    try {
      rawQuestions = JSON.parse(rawQuestions)
    } catch {
      rawQuestions = null
    }
  }
  if (Array.isArray(rawQuestions) && rawQuestions.length > 0) {
    const parsed: ClarifyQuestion[] = []
    for (const item of rawQuestions) {
      if (!item || typeof item !== 'object') continue
      const question = parseClarifyQuestion(item as Record<string, unknown>, parsed.length)
      if (question) parsed.push(question)
    }
    if (parsed.length === 0) return null
    const first = parsed[0]
    // 只有一道题时保持普通单题结构；两道及以上才挂 questions，
    // 卡片据此决定是否启用“上一题/下一题”和统一提交。
    if (parsed.length === 1) return first
    return {
      ...first,
      question: first.question,
      options: first.options,
      questions: parsed,
    }
  }
  return parseClarifyQuestion(args)
}

/**
 * 模型有时会把澄清问题只写成正文。这里识别“短问句”并在下一调用里强制走
 * ask_user，避免用户只看到一句问题、没有可点击方向；正常长回答不会命中。
 */
export function looksLikeClarifyQuestion(text: string): boolean {
  const compact = String(text || '').replace(/\s+/g, '').trim()
  if (!compact || compact.length > 180 || !/[？?]$/.test(compact)) return false
  if (/[。！!]/.test(compact.slice(0, -1))) return false
  return /(你|您).*(哪|什么|怎么|如何|希望|想先|方向|方面|开始|安排|帮我)|请告诉我|要不要我|需要我帮/i.test(compact)
}

/**
 * 长回复里带“请告诉我：是哪个任务？换哪个模型？”这类追问时，
 * 也是在等用户补充关键信息，应该走可点击/结构化澄清，而不是纯正文。
 */
export function looksLikeMissingInfoRequest(text: string): boolean {
  const source = stripFencedCodeBlocks(text).trim()
  if (!source || source.length > 4000) return false
  if (!/(?:请(?:你|您)?(?:告诉|补充|确认|回复|提供)|需要(?:你|您)(?:告诉|补充|确认|回复|提供))/.test(source)) return false
  const tail = source.slice(-800)
  const questions = (tail.match(/[？?]/g) ?? []).length
  if (questions === 0) return false
  const directAsk = /(?:请|需要)[^。！？\n]{0,60}[？?]/.test(tail)
  const listedAsk = questions >= 2 && /[：:]/.test(tail)
  return directAsk || listedAsk
}

/**
 * “要不要现在转发 / 继续等待 / 稍后再问”这类需要用户拍板的回复，
 * 模型也常常只写成正文。这里只识别明确邀请选择且带 2–4 个候选的文本，
 * 纯方案对比、普通长回答不会命中。
 */
const CHOICE_INVITE_RE =
  /(?:请(?:你|您)?(?:选择|选定|决定|确认|明确|回复)|(?:你|您)(?:想|希望|要|准备|打算)(?:怎么|如何|选择|选|决定|处理)|(?:你|您)的(?:选择|决定|意见)|请告诉我(?:你|您)?的?(?:决定|选择|想法)|选(?:哪|什么)(?:个|一种)?|哪(?:个|一种)(?:方案|方式|选项)?|是否(?:继续|需要|执行|确认|取消|转发|重试|等待)|要不要(?:我|继续|现在|马上|先)|需要(?:你|您)(?:确认|决定|选择|拍板|回复)|等(?:你|您)(?:确认|决定|选择|回复)|(?:继续|等待|取消|转发)[^。！？\n]{0,12}(?:还是|或)|(?:还是|或)[^。！？\n]{0,12}(?:继续|等待|取消|转发))/i

/** 只有明确在“选一个/怎么处理”的邀请，编号清单才算选项；普通“请确认以下步骤”不算。 */
const CHOICE_INTENT_RE =
  /选择|选定|选哪|哪一个|哪一种|哪种|怎么处理|怎么做|如何处理|如何做|(?:你|您)(?:想|希望|要|准备|打算)(?:怎么|如何|选择|选|决定|处理)|方案|选项|是否继续|是否(?:转发|等待|取消|重试)|继续.{0,8}还是|还是.{0,8}(?:继续|等待|取消|转发)|要不要(?:我|继续|现在|马上)|需要(?:你|您)(?:拍板|决定|选择)/i

function stripFencedCodeBlocks(text: string): string {
  return String(text || '').replace(/```[\s\S]*?```/g, (block) => {
    const lines = block.split('\n').length
    return '\n'.repeat(Math.max(1, lines - 1))
  })
}

function lastChoiceInviteIndex(text: string): number {
  const re = new RegExp(CHOICE_INVITE_RE.source, 'gi')
  let index = -1
  let match: RegExpExecArray | null
  while ((match = re.exec(text))) {
    index = match.index
    if (match.index === re.lastIndex) re.lastIndex += 1
  }
  return index
}

/** 只在括号外的冒号/逗号处切开，避免把“（推荐，不占用会话）”拆坏。 */
function splitChoiceLabel(line: string): { label: string; description: string } {
  let depth = 0
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (char === '（' || char === '(') depth += 1
    else if (char === '）' || char === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && (char === '：' || char === ':')) {
      return { label: line.slice(0, index), description: line.slice(index + 1) }
    }
  }
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (char === '（' || char === '(') depth += 1
    else if (char === '）' || char === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && (char === '，' || char === ',' || char === '。' || char === '；' || char === ';')) {
      return { label: line.slice(0, index), description: line.slice(index + 1) }
    }
  }
  return { label: line, description: '' }
}

function parseChoiceOptionLine(rawLine: string): { label: string; description?: string } | null {
  let line = String(rawLine || '').trim()
  if (!line || /^#{1,6}\s/.test(line) || /^```/.test(line)) return null
  const startsLikeOption =
    /^[-*•]\s+/.test(line) ||
    /^\*{0,2}\s*选项\s*(?:[A-Da-d]|[一二三四1-4])(?=\s|（|\(|[:：]|$)/.test(line) ||
    /^\*{0,2}\s*[A-Da-d]\s*[.、:：)）]\s*/.test(line) ||
    /^\*{0,2}\s*\d+\s*[.、:：)）]\s*/.test(line)
  if (!startsLikeOption) return null

  line = line
    .replace(/^[-*•]\s+/, '')
    .replace(/\*\*/g, '')
    .replace(/^\*{0,2}\s*选项\s*(?:[A-Da-d]|[一二三四1-4])\s*(?:（[^）]*）)?\s*[:：]\s*/, '')
    .replace(/^\*{0,2}\s*[A-Da-d]\s*[.、:：)）]\s*/, '')
    .replace(/^\*{0,2}\s*\d+\s*[.、:：)）]\s*/, '')
    .trim()
  if (!line) return null

  let { label, description } = splitChoiceLabel(line)
  label = label.replace(/^[“"']|[”"']$/g, '').trim()
  description = description.trim()
  const parentheticals = [...label.matchAll(/（([^）]{1,80})）/g)].map((match) => match[1].trim()).filter(Boolean)
  if (parentheticals.length > 0) {
    label = label.replace(/（[^）]{1,80}）/g, '').trim()
    description = [parentheticals.join('；'), description].filter(Boolean).join('；')
  }
  label = label.replace(/^[：:，,、\s]+/, '').replace(/[。；;]+$/, '').trim()
  if (!label || label.length > 80) return null
  return {
    label: label.slice(0, 60),
    ...(description ? { description: description.slice(0, 120) } : {}),
  }
}

interface ChoiceOptionGroup {
  start: number
  end: number
  options: ClarifyOption[]
}

function collectChoiceOptionGroups(text: string): ChoiceOptionGroup[] {
  const groups: ChoiceOptionGroup[] = []
  const lines = text.split('\n')
  let offset = 0
  let current: ChoiceOptionGroup | null = null
  const close = (): void => {
    if (current && current.options.length >= 2) groups.push(current)
    current = null
  }
  for (const line of lines) {
    const lineStart = offset
    offset += line.length + 1
    const parsed = parseChoiceOptionLine(line)
    if (parsed) {
      if (!current) current = { start: lineStart, end: lineStart + line.length, options: [] }
      if (!current.options.some((option) => option.label === parsed.label)) {
        current.options.push({
          id: `option-${current.options.length + 1}`,
          label: parsed.label,
          ...(parsed.description ? { description: parsed.description } : {}),
        })
      }
      current.end = lineStart + line.length
      continue
    }
    // 选项之间允许空行；标题、说明句、邀请句都会结束当前选项组。
    if (line.trim()) close()
  }
  close()
  return groups
}

/** 卡片上方的摘要用纯文本展示，去掉 Markdown 记号，避免露出 ### 和 **。 */
function plainTextForIntro(raw: string): string {
  return String(raw || '')
    .replace(/\r/g, '')
    .replace(/```[^\n]*/g, '')
    .replace(/^\s*#{1,6}\s*/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '• ')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/^\s*---+\s*$/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function cleanChoiceQuestionLine(rawLine: string): string {
  return String(rawLine || '')
    .replace(/^\s*#{1,6}\s*/, '')
    .replace(/^\s*[-*•]\s+/, '')
    .replace(/^\s*\d+\s*[.、:：)）]\s+/, '')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .trim()
}

function extractChoiceQuestion(
  text: string,
  groupStart: number,
  inviteIndex: number,
): { question: string; start: number } {
  const before = text.slice(0, groupStart)
  const lines = before.split('\n')
  const starts: number[] = []
  let offset = 0
  for (const line of lines) {
    starts.push(offset)
    offset += line.length + 1
  }
  const candidates = lines
    .map((line, index) => ({ line: cleanChoiceQuestionLine(line), start: starts[index] ?? 0 }))
    .filter((item) => item.line)
  for (let index = candidates.length - 1; index >= Math.max(0, candidates.length - 10); index -= 1) {
    const candidate = candidates[index]
    const questionMatches = candidate.line.match(/[^。！？\n]{2,120}[？?]/g)
    if (questionMatches?.length) {
      return { question: questionMatches[questionMatches.length - 1], start: candidate.start }
    }
    if (CHOICE_INVITE_RE.test(candidate.line) && candidate.line.length <= 160) {
      const question = /[？?]$/.test(candidate.line) ? candidate.line : `${candidate.line}？`
      return { question, start: candidate.start }
    }
  }
  const inviteLine = text.slice(inviteIndex).split('\n')[0]
  const inviteQuestion = cleanChoiceQuestionLine(inviteLine)
  if (inviteQuestion) {
    return {
      question: /[？?]$/.test(inviteQuestion) ? inviteQuestion : `${inviteQuestion}？`,
      start: inviteIndex,
    }
  }
  return { question: '请选择下一步处理方式', start: groupStart }
}

/**
 * 把“长汇报 + 选项 A/B/C + 请选择”这种正文转成结构化选择卡。
 * 只匹配明确邀请用户选择、且末尾有 2–4 个候选的文本；解析失败返回 null，
 * 由调用方决定是否强制模型重答一次。
 */
export function parseChoiceTextToClarify(text: string): ClarifyRequest | null {
  const source = stripFencedCodeBlocks(text).trim()
  if (source.length < 20 || source.length > 12000) return null
  const inviteIndex = lastChoiceInviteIndex(source)
  if (inviteIndex < 0) return null

  const groups = collectChoiceOptionGroups(source)
  if (groups.length === 0) return null
  const afterInvite = groups.filter((group) => group.start >= inviteIndex)
  const group = afterInvite.length > 0
    ? afterInvite[afterInvite.length - 1]
    : groups[groups.length - 1]
  if (!afterInvite.length && Math.abs(group.start - inviteIndex) > 1500) return null
  if (group.options.length < 2) return null

  const options = group.options.slice(0, 4)
  if (options.length < 2) return null
  const { question, start } = extractChoiceQuestion(source, group.start, inviteIndex)
  // 编号清单也可能是“请确认以下步骤”，不能只凭“请确认”就转成选项。
  // 显式“选项 A/B/C”、问句里明确要求选一个、或候选本身就是继续/取消这类二选一，
  // 才认定用户真的需要拍板。
  const explicitOptionLabels = /选项\s*(?:[A-Da-d]|[一二三四１-４1-4])/.test(source.slice(group.start, group.end))
  const confirmChoice = options.every((option) =>
    /^(?:继续|取消|等待|转发|确认|不确认|暂停|重试|是|否|不|先不|暂不)$/.test(option.label.trim()),
  )
  if (!explicitOptionLabels && !CHOICE_INTENT_RE.test(question) && !confirmChoice) return null
  const intro = plainTextForIntro(source.slice(0, start)).slice(0, 1600)
  return {
    id: 'q1',
    question,
    options,
    allowCustom: true,
    kind: 'single',
    ...(intro ? { intro } : {}),
  }
}

export function withClarifyIntro(clarify: ClarifyRequest, source: string): ClarifyRequest {
  if (clarify.intro) return clarify
  const intro = plainTextForIntro(source).slice(0, 1600)
  if (!intro || intro === clarify.question) return clarify
  return { ...clarify, intro }
}

/**
 * 出题也属于 ask_user 的结构化交互场景：用户说“出 N 道题/做题/刷题/测验”
 * 或历史上已经在答题时，模型把题面写成正文要能识别出来并修复。
 */
export function hasQuizContext(messages: readonly LlmMessage[]): boolean {
  const recent = messages.slice(-10)
  const userText = recent
    .filter((message) => message.role === 'user')
    .map((message) => {
      if (typeof message.content === 'string') return message.content
      return message.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
    })
    .join('\n')
  // 只从真实对话内容判断答题上下文：系统提示词里本身就有“出题/上一题/题组”等说明，
  // 把它算进来会让任何含“继续”的普通任务被误判成出题。
  const allText = recent
    .filter((message) => message.role !== 'system')
    .map((message) => {
      if (typeof message.content === 'string') return message.content
      return message.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
    })
    .join('\n')
  const quizIntent = /(?:出|来|做|练|刷)[^。！？\n]{0,12}(?:题|套题)|做题|答题|刷题|测验|考试|选择题|判断题|填空题|问答题|引导(?:式)?(?:对话|模式)|继续(?:出题|答题|做题)/.test(userText)
  // 连续答题时，最近一条用户消息通常只是“正确/错误/A/B/继续”，
  // 也可能只是“现在能引导对话吗”；历史里有“第 N 题”时，当前这类话也算答题上下文。
  const last = lastUserText(messages).trim()
  const answering = /^(?:正确|错误|对|错|是|否|[A-Da-d]|[1-4]|继续|下一题|下一道|再来|开始)$/.test(last)
    || /^(?:我选|答案|选)/.test(last)
  const quizHistoryMarker = /第\s*[0-9一二三四五六七八九十百]+\s*题|(?:\*\*)?(?:判断|选择|填空|问答)题/.test(allText)
  const continuingQuiz = quizHistoryMarker && (answering || /引导|继续|出题|答题|做题|下一题|下一道|翻页/.test(last))
  return quizIntent || continuingQuiz
}

/**
 * 本轮出题要走“整组题卡”还是“单题卡”。
 * 关键点：历史里模型常把“引导模式/引导对话”理解成“一次一题”，
 * 用户真正要的是可翻页的题组卡片；只有本轮明确说“一次一题”才单题。
 */
export function detectQuizRouteMode(messages: readonly LlmMessage[]): 'batch' | 'single' | null {
  if (!hasQuizContext(messages)) return null
  const last = lastUserText(messages).trim()
  if (!last) return null
  const answering = /^(?:正确|错误|对|错|是|否|[A-Da-d]|[1-4]|继续|下一题|下一道|再来|开始)$/.test(last)
    || /^(?:我选|答案|选)/.test(last)
  if (answering) return null
  const oneAtATime = /一次一题|一题一题|答完即判|答一题判一题|逐题|一道道来/.test(last)
  const negatedOneAtATime = /(?:不要|不用|别|不是|无需|拒绝|别搞)[^。！？\n]{0,8}(?:一次一题|一题一题|答完即判|逐题|一道道来)/.test(last)
  const explicitlyOneQuestion = /一道题|出(?:一|1)道题|只出(?:一|1)题/.test(last)
  const asksForMultiple = /出\s*(?:[2-9]|[1-9][0-9]+|[０-９]{2,}|两|十|百|几)\s*道题|出\s*(?:[二三四五六七八九十百几]|两)+\s*道题/.test(last)
    || /出\s*(?:[2-9]|[1-9][0-9]+|两|二|三|四|五|六|七|八|九|十|百|几)\s*(?:道)?[^。！？\n]{0,10}?题/.test(last)
    || /(?:两|二|三|四|五|六|七|八|九|十|百|几)\s*道题|一套题|一组题|整组题|题组|多道题/.test(last)
  // 题目数量优先：只有明确一道题才走单题；两道及以上一律走题组卡，
  // 即使同时说了“一次一题/逐题”也不改变卡片形态，避免多题被拆成单题。
  if (explicitlyOneQuestion && !asksForMultiple) {
    return 'single'
  }
  if (asksForMultiple) {
    return 'batch'
  }
  if (oneAtATime && !negatedOneAtATime) {
    return 'single'
  }
  if (/出[0-9一二三四五六七八九十百]+道题|出题|做题|答题|刷题|测验|考试|题组|上一题|下一题|统一提交|交卷|引导模式|引导对话|带我做题|继续出题|再来几道/.test(last)) {
    return 'batch'
  }
  return null
}

/** 在模型调用前插入本轮出题模式，避免模型沿用历史中的单题设定。 */
export function quizRouteSystemNote(mode: 'batch' | 'single'): string {  if (mode === 'single') {
    return [
      '【本轮出题路由：单题卡】',
      '用户本轮明确要求一次一题。',
      '必须调用 ask_user 只出当前一题，不要输出题面正文；用户答完后再出下一题，并立即判分。',
    ].join('\n')
  }
  return [
    '【本轮出题路由：题组卡】',
    '用户要的是整组题卡，不是一次一题。',
    '请直接调用 ask_user，把所有题目放进同一个 questions 数组一次下发；卡片会一题一页并显示上一题/下一题，最后统一提交。',
    '不要只出当前一题，不要把题目写成正文，不要先输出“好的/开始”等前言。',
    '历史里把“引导模式”理解成“一次一题”的说法本轮不适用；用户没有在本轮明确说“一次一题、答完即判”。',
  ].join('\n')
}

/**
 * 出题是否依赖先查资料。依赖资料时不能强行指定 ask_user，
 * 否则模型会跳过知识库检索直接编题；这类请求仍走正常工具链。
 */
export function quizNeedsContext(text: string): boolean {
  return /根据|基于|依据|按照|结合|引用|检索|查(?:一下|查|询)?|知识库|资料|制度|文档|文件|公司.{0,6}(?:规定|流程|标准)/.test(String(text || ''))
}

/**
 * 题目选项的行首标记：`A.` / `A、` / `A：` / `（A）` / `1.` / `一、` / 全角 `Ａ．` 都算。
 * 小模型出题时最常用 A/B/C/D，早先只认数字序号，整段题面就会漏成正文。
 */
const QUIZ_OPTION_MARKER = '(?:[（(]\\s*(?:[A-Da-dＡ-Ｄａ-ｄ]|[1-9０-９]|[一二三四])\\s*[）)]|(?:[A-Da-dＡ-Ｄａ-ｄ]|[1-9０-９]|[一二三四])\\s*[.、:：)）])'

/** 识别一段“第 N 题 + 至少两个选项”的纯文本题面。 */
export function looksLikeQuizOutput(text: string): boolean {
  // 模型常把题干和选项写成加粗，先去掉 ** 再判断，否则 “**A.** 选项” 会漏识别。
  const source = String(text || '').replace(/\*\*/g, '')
  if (!source || source.length > 8000) return false
  if (!/第\s*[0-9一二三四五六七八九十百]+\s*题|(?:\*\*)?(?:判断|选择|填空|问答)题/.test(source)) return false
  const optionLines = source.match(new RegExp(`(?:^|\\n)\\s*${QUIZ_OPTION_MARKER}\\s*[^\\n]{1,80}`, 'g')) ?? []
  if (optionLines.length < 2) return false
  // 只认“题干 + 选项”，避免把最后的判分/答案清单又转成一张新题卡。
  const beforeOptions = source.split(new RegExp(`(?:^|\\n)\\s*${QUIZ_OPTION_MARKER}`))[0] ?? ''
  return /(?:判断|选择|填空|问答)题|[？?]|什么|哪|是否|表示|应该|应当|属于|如何|怎样|为什么|请选择/.test(beforeOptions)
}

/**
 * 计算题、应用题、比例题等开放题没有选项，但也属于整组题。
 * 出题路由已明确时，只要正文里出现两段以上“第 N 题”，就按整组题处理。
 */
export function looksLikeQuizBatchText(text: string): boolean {
  const source = String(text || '')
  if (!source || source.length > 12000) return false
  const markers = source.match(/第\s*[0-9０-９一二三四五六七八九十百]+\s*题/g) ?? []
  return markers.length >= 2
}

/**
 * 强制 ask_user 失败时的服务端兜底：把模型已经写出的纯文本题面拆成题卡。
 * 题面里有多个“第 N 题”就作为一组题下发（卡片支持上一题/下一题）；
 * 只有当前一题时作为单题下发（点选项即可提交）。
 */
export function parseQuizTextToClarify(input: string): ClarifyRequest | null {
  const text = String(input || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\*\*/g, '')
    .trim()
  if (!text) return null
  const marker = /(?:^|\n)\s*(?:[#>\s-]*)\s*第\s*([0-9一二三四五六七八九十百]+)\s*题\s*[·:：\-—]?\s*/g
  const starts = Array.from(text.matchAll(marker))
  if (starts.length === 0) return null
  const blocks = starts.map((match, index) => {
    const start = match.index ?? 0
    const next = starts[index + 1]?.index ?? text.length
    return text.slice(start, next).trim()
  })
  const parsed: ClarifyQuestion[] = []
  const optionStartRe = new RegExp(`^${QUIZ_OPTION_MARKER}\\s*\\S`)
  const optionLabelRe = new RegExp(`^${QUIZ_OPTION_MARKER}\\s*(.+)$`)
  for (const block of blocks) {
    const lines = block.split('\n').map((line) => line.trim()).filter(Boolean)
    const optionStart = lines.findIndex((line) => optionStartRe.test(line))
    const questionLines = optionStart >= 0 ? lines.slice(0, optionStart) : lines
    const question = questionLines
      .filter((line) => !/^[-—–_]{2,}$/.test(line))
      .join('\n')
      .trim()
    if (!question) continue
    const rawOptions = optionStart >= 0
      ? lines.slice(optionStart)
        .map((line) => line.match(optionLabelRe)?.[1]?.trim() ?? '')
        .filter(Boolean)
      : []
    // 计算题、应用题等开放题没有选项，也应按填空题卡片处理，
    // 否则会被当成“没有选项的单选题”丢掉，整组题只剩正文。
    const isText = /填空|____|（\s*）|\(\s*\)/.test(block) || rawOptions.length < 2
    const kind: ClarifyKind = isText ? 'text' : /多选|可多选|哪些/.test(block) ? 'multiple' : 'single'
    if (!isText && rawOptions.length < 2) continue
    parsed.push({
      id: `q${parsed.length + 1}`,
      question: question.slice(0, 400),
      options: isText
        ? []
        : rawOptions.slice(0, 4).map((label, optionIndex) => ({
            id: `option-${optionIndex + 1}`,
            label: label.slice(0, 60),
          })),
      allowCustom: isText,
      kind,
      ...(isText ? { placeholder: '请填写答案' } : {}),
    })
  }
  if (parsed.length === 0) return null
  const first = parsed[0]
  // 单题只返回单题结构；多题才挂 questions，交给题组卡片翻页。
  if (parsed.length === 1) return first
  return {
    ...first,
    question: first.question,
    options: first.options,
    questions: parsed,
  }
}

export function lastUserText(messages: readonly LlmMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role !== 'user') continue
    if (typeof message.content === 'string') return message.content.trim()
    return message.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
      .trim()
  }
  return ''
}

/** 真正“没说明方向”的短请求，才允许用通用方向兜底。 */
export function looksLikeVagueRequest(text: string): boolean {
  const compact = String(text || '').replace(/\s+/g, '').trim()
  if (!compact || compact.length > 80) return false
  if (/随便|都行|看着办|没想好|不确定|不太清楚|迷茫|不知道|从哪|先做什么|该做什么|怎么安排|有什么建议|给点建议/.test(compact)) {
    return true
  }
  return /^(帮我看看|看看吧|你说呢|怎么办|咋办)[？?]?$/.test(compact)
}

/**
 * 用户直接点名要“可点击选项/选择卡”时，即使模型擅自决定下一步，
 * 也要强制走一次 ask_user，而不是把决定藏在正文里。
 */
export function userWantsChoiceCard(text: string): boolean {
  const compact = String(text || '').replace(/\s+/g, ' ').trim()
  if (!compact) return false
  const asksUi = /(?:可点击|点击|按钮|选项卡|选择卡|交互卡|A2UI)/i.test(compact)
  const asksOptions = /(?:选项|选择|让我选|让我挑|选一个|挑一个|哪一个)/.test(compact)
  const directOptionsRequest = /(?:给我|列出|提供|生成|来)[^。！？\n]{0,10}(?:选项|选择)/.test(compact)
  const alternatives = /(?:还是|或者)/.test(compact)
  return (asksUi && (asksOptions || alternatives))
    || directOptionsRequest
    || (asksOptions && alternatives && /[？?]/.test(compact))
}

/**
 * 模型只写了澄清问题、没有给出结构化方向时的兜底。问题仍用模型原文，
 * 方向取当前工作台最常用的四类能力，保证用户能点击或手动补充，而不是
 * 停留在一句无法操作的正文问句上。
 */
export function fallbackClarify(question: string): ClarifyRequest {
  return {
    id: 'q1',
    question: question.trim(),
    allowCustom: true,
    kind: 'single',
    options: [
      { id: 'fallback-work', label: '梳理今日工作重点', description: '一起列出今天要做的事并排优先级' },
      { id: 'fallback-org', label: '查看组织信息', description: '查我的部门、组长或同事信息' },
      { id: 'fallback-kb', label: '查找公司资料', description: '在知识库里找制度、流程或相关文档' },
      { id: 'fallback-remind', label: '设个提醒或待办', description: '帮你创建定时提醒或安排事项' },
    ],
  }
}

/** 渠道消息没有可点击卡片时，把澄清问题、选项和“可补充”说明一起发给用户。 */
export function formatClarifyText(clarify: ClarifyRequest | null | undefined): string {
  if (!clarify) return ''
  const intro = String(clarify.intro ?? '').trim()
  const prefix = intro ? `${intro}\n\n` : ''
  const questions = clarify.questions ?? []
  if (questions.length > 1) {
    // 纯文本渠道没有分页卡片，至少把整组题完整列出来，避免只看到第一题。
    const blocks = questions.map((question, index) => {
      const stem = `第${index + 1}题：${question.question}`
      if (question.kind === 'text') {
        return `${stem}\n${question.placeholder || '请直接回复答案。'}`
      }
      const options = (question.options ?? [])
        .map((option, optionIndex) => `${optionIndex + 1}. ${option.label}`)
        .join('\n')
      const hint = question.kind === 'multiple' ? '（可多选）' : ''
      return `${stem}${hint}\n${options}`
    })
    return `${prefix}一组共 ${questions.length} 道题，请依次回复每道题的答案：\n\n${blocks.join('\n\n')}`
  }
  if (clarify.kind === 'text') {
    return `${prefix}${clarify.question}\n\n${clarify.placeholder || '请直接回复你的答案。'}`
  }
  const options = clarify.options
    .map((option, index) => `${index + 1}. ${option.label}${option.description ? `：${option.description}` : ''}`)
    .join('\n')
  const hint = clarify.kind === 'multiple'
    ? '可以多选，回复时把选中的序号一起发给我。'
    : clarify.allowCustom
      ? '也可以直接回复你自己的方向。'
      : ''
  return `${prefix}${clarify.question}\n\n${options}${hint ? `\n\n${hint}` : ''}`
}
