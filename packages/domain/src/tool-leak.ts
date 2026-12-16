/**
 * 模型偶尔把「工具调用协议」当正文吐出来（`<tool_call><function=browser></tool_call>`）。
 * 那是引擎内部方言，不该出现在回答里 —— 三端（网页 / 桌面 / 手机）都要在渲染前清掉。
 *
 * 规则的唯一实现放在这里；手机端的 `app.js` 是浏览器经典脚本，不能 import TS，
 * 因此保留了一份同样带 `tool-leak:start/end` 标记的镜像，由 `.eab-dev/tool-leak-parity.mjs`
 * 拿同一组样例逐条比对，防止两边说法不一致。
 */

/** 这些标签一旦出现就是协议，不是正文 */
const TOOL_TAG = /<\/?(?:tool_(?:call|result|use)s?|function)\b[^>]*>/gi
/** 成对的整块（含里面的参数），直接丢 */
const TOOL_BLOCK = /<tool_calls?\b[^>]*>[\s\S]*?<\/tool_calls?>/gi
/** 只有开标签、没有闭合：流式时最常见，从开标签起到结尾全不算正文 */
const TOOL_OPEN_TAIL = /<tool_calls?\b[^>]*>[\s\S]*$/i

/** 流式打到一半的 `<fun` 先扣住不显示，等后一个字凑上来再判 */
const HOLD_PREFIXES = [
  '<tool_call>', '</tool_call>', '<tool_calls>', '</tool_calls>',
  '<tool_result>', '</tool_result>', '<tool_use>', '</tool_use>',
  '<function=',
]

/** 正文里的 ``` 围栏段不能被清洗（那是用户要看/要复制的代码示例） */
function splitFences(text: string): Array<{ fenced: boolean; body: string }> {
  const out: Array<{ fenced: boolean; body: string }> = []
  const lines = text.split('\n')
  let buf: string[] = []
  let fenced = false
  const flush = (): void => {
    if (!buf.length) return
    out.push({ fenced, body: buf.join('\n') })
    buf = []
  }
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (!fenced) {
        // 开围栏本身属于正文，但不能被当成普通文本清洗
        flush()
        buf.push(line)
        fenced = true
      } else {
        buf.push(line)
        flush()
        fenced = false
      }
      continue
    }
    buf.push(line)
  }
  flush()
  return out
}

function holdHalfTag(text: string): string {
  const s = text.replace(/[ \t]+$/, '')
  const at = s.lastIndexOf('<')
  if (at < 0) return text
  const tail = s.slice(at)
  if (tail.length > 24) return text
  if (HOLD_PREFIXES.some((tag) => tag.startsWith(tail))) return s.slice(0, at)
  return text
}

function cleanSegment(seg: string, isTail: boolean): string {
  let s = seg
  s = s.replace(TOOL_BLOCK, '')
  s = s.replace(TOOL_OPEN_TAIL, '')
  s = s.replace(TOOL_TAG, '')
  if (isTail) s = holdHalfTag(s)
  return s
}

/**
 * 去掉正文里泄漏的工具调用协议。
 * 围栏代码块内部原样保留（那里的 `<tool_call>` 是文档示例，不是泄漏）。
 */
export function sanitizeToolLeak(raw: string | null | undefined): string {
  const text = String(raw ?? '')
  if (!text) return ''
  const segs = splitFences(text)
  const cleaned = segs.map((seg, i) => (seg.fenced ? seg.body : cleanSegment(seg.body, i === segs.length - 1)))
  // 段与段之间必须补回换行：围栏段是按行切开的，直接用空串拼会把「```」和后文粘成一行
  return cleaned
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}

/** 只判断「有没有泄漏」，给需要打日志/埋点的地方用 */
export function hasToolLeak(raw: string | null | undefined): boolean {
  const text = String(raw ?? '')
  if (!text) return false
  return splitFences(text).some((seg) => !seg.fenced && /<\/?tool_call\b|<\/?function=/i.test(seg.body))
}