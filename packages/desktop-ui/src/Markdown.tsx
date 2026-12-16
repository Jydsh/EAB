import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { isChartSpecCode, renderChartBlock } from './chart-runtime.js'
import { sanitizeToolLeak } from '@eab/domain/src/tool-leak'

export interface MarkdownPreviewTarget {
  name: string
  src: string
}

export interface MarkdownImageAsset {
  src: string
  dispose?: () => void
}

interface MarkdownProps {
  text: string
  /** 点正文图片时打开应用内大图，不再依赖浏览器新开标签。 */
  onPreviewImage?: (target: MarkdownPreviewTarget) => void
  /** `/api/*` 图片需要 Bearer：由渲染层取 blob，换成 objectURL 后交给 <img>。 */
  resolveImage?: (src: string) => Promise<MarkdownImageAsset>
}

interface RenderContext {
  onPreviewImage?: (target: MarkdownPreviewTarget) => void
  resolveImage?: (src: string) => Promise<MarkdownImageAsset>
}

/**
 * 正文排版，规则与网页版 `renderAnswer` / `answerInline` 对齐：
 * 标题 1-6、列表（`- * +` 与 `1.` `1)`）、表格（含宽表）、引用、分隔线（`--- *** ___`）、
 * 代码块、行内代码、加粗、斜体、删除线、链接（http / mailto）、图片（网络与 /api/kb/assets）。
 * 本机绝对路径的图片、视频、音频走桌面桥的回环服务，不塞 data URL。
 */
export function Markdown({ text, onPreviewImage, resolveImage }: MarkdownProps) {
  // 模型偶尔把工具调用协议当正文吐出来（`<tool_call><function=browser>`），渲染前统一清掉。
  // 实现与网页版、手机端同一套规则，见 @eab/domain 的 sanitizeToolLeak。
  const blocks = useMemo(() => parseBlocks(sanitizeToolLeak(String(text || ''))), [text])
  const context: RenderContext = { onPreviewImage, resolveImage }
  return <div className="markdown">{blocks.map((block, index) => renderBlock(block, index, context))}</div>
}

type Block =
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'code'; language: string; text: string; open: boolean }
  | { kind: 'table'; rows: string[][] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'divider' }
  | { kind: 'image'; alt: string; src: string }
  | { kind: 'localImage'; alt: string; path: string }
  | { kind: 'localMedia'; media: 'video' | 'audio'; path: string }

const LOCAL_IMAGE_PATH = /^[a-zA-Z]:[\\/][^\n]*\.(?:png|jpe?g|webp|gif|bmp|avif)$/i
const LOCAL_VIDEO_PATH = /^[a-zA-Z]:[\\/][^\n]*\.(?:mp4|m4v|webm|mov|ogv|mkv)$/i
const LOCAL_AUDIO_PATH = /^[a-zA-Z]:[\\/][^\n]*\.(?:mp3|m4a|wav|ogg|oga|aac|flac|opus)$/i
const BARE_PATH = /^[a-zA-Z]:[\\/][^\n]*$/
const IMAGE_LINE = /^\s*!\[([^\]\n]*)\]\(\s*((?:https?:\/\/|\/api\/kb\/assets\/)[^\s)]+)\s*\)\s*$/
const LOCAL_IMAGE_LINE = /^\s*!\[([^\]\n]*)\]\(\s*([a-zA-Z]:[\\/][^)\n]*?)\s*\)\s*$/

function bareMediaPath(line: string): string {
  return line.trim().replace(/^`|`$/g, '').trim()
}

/** 整行就是一个本机路径（模型常把产物路径单独写一行）时，按媒体渲染。 */
function localMediaOfLine(line: string): Block | null {
  const text = bareMediaPath(line)
  if (!BARE_PATH.test(text)) return null
  if (LOCAL_VIDEO_PATH.test(text)) return { kind: 'localMedia', media: 'video', path: text }
  if (LOCAL_AUDIO_PATH.test(text)) return { kind: 'localMedia', media: 'audio', path: text }
  return null
}

function parseBlocks(raw: string): Block[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) { index += 1; continue }

    if (/^\s{0,3}```/.test(line)) {
      const language = line.trim().slice(3).trim().split(/\s+/)[0] || ''
      const body: string[] = []
      index += 1
      let open = true
      while (index < lines.length) {
        if (/^\s{0,3}```/.test(lines[index])) { open = false; index += 1; break }
        body.push(lines[index])
        index += 1
      }
      blocks.push({ kind: 'code', language, text: body.join('\n'), open })
      continue
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      blocks.push({ kind: 'heading', level: Math.min(6, heading[1].length), text: heading[2].trim() })
      index += 1
      continue
    }

    if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push({ kind: 'divider' })
      index += 1
      continue
    }

    if (line.includes('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
      const rows: string[][] = [splitTableRow(line)]
      let cursor = index + 2
      while (cursor < lines.length && lines[cursor].includes('|') && lines[cursor].trim()) {
        rows.push(splitTableRow(lines[cursor]))
        cursor += 1
      }
      blocks.push({ kind: 'table', rows })
      index = cursor
      continue
    }

    if (/^\s{0,3}>\s?/.test(line)) {
      const quote: string[] = []
      let cursor = index
      while (cursor < lines.length && /^\s{0,3}>\s?/.test(lines[cursor])) {
        quote.push(lines[cursor].replace(/^\s{0,3}>\s?/, ''))
        cursor += 1
      }
      blocks.push({ kind: 'quote', lines: quote })
      index = cursor
      continue
    }

    const unordered = /^\s{0,3}[-*+]\s+(.+)$/.exec(line)
    const ordered = /^\s{0,3}\d+[.)]\s+(.+)$/.exec(line)
    if (unordered || ordered) {
      const pattern = unordered ? /^\s{0,3}[-*+]\s+(.+)$/ : /^\s{0,3}\d+[.)]\s+(.+)$/
      const items: string[] = []
      let cursor = index
      while (cursor < lines.length) {
        const match = pattern.exec(lines[cursor])
        if (!match) break
        items.push(match[1])
        cursor += 1
      }
      blocks.push({ kind: 'list', ordered: Boolean(ordered), items })
      index = cursor
      continue
    }

    const image = IMAGE_LINE.exec(line)
    if (image) {
      blocks.push({ kind: 'image', alt: image[1] || '', src: image[2] })
      index += 1
      continue
    }
    const localImage = LOCAL_IMAGE_LINE.exec(line)
    if (localImage && LOCAL_IMAGE_PATH.test(localImage[2])) {
      blocks.push({ kind: 'localImage', alt: localImage[1] || '', path: localImage[2] })
      index += 1
      continue
    }
    const localMedia = localMediaOfLine(line)
    if (localMedia) {
      blocks.push(localMedia)
      index += 1
      continue
    }

    const paragraph: string[] = []
    let cursor = index
    while (cursor < lines.length && !isBlockStart(lines, cursor)) {
      paragraph.push(lines[cursor])
      cursor += 1
    }
    if (paragraph.length) blocks.push({ kind: 'paragraph', lines: paragraph })
    index = cursor > index ? cursor : index + 1
  }
  return blocks
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index]
  if (!line.trim()) return true
  if (/^\s{0,3}```/.test(line)) return true
  if (/^\s{0,3}#{1,6}\s+/.test(line)) return true
  if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) return true
  if (/^\s{0,3}>\s?/.test(line)) return true
  if (/^\s{0,3}[-*+]\s+/.test(line)) return true
  if (/^\s{0,3}\d+[.)]\s+/.test(line)) return true
  if (line.includes('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1])) return true
  if (IMAGE_LINE.test(line)) return true
  const localImage = LOCAL_IMAGE_LINE.exec(line)
  if (localImage && LOCAL_IMAGE_PATH.test(localImage[2])) return true
  if (localMediaOfLine(line)) return true
  return false
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes('-')
}

function splitTableRow(line: string): string[] {
  return line.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((cell) => cell.trim())
}

function renderBlock(block: Block, key: number, context: RenderContext): ReactNode {
  if (block.kind === 'heading') {
    const content = inline(block.text, context)
    if (block.level === 1) return <h1 key={key}>{content}</h1>
    if (block.level === 2) return <h2 key={key}>{content}</h2>
    if (block.level === 3) return <h3 key={key}>{content}</h3>
    if (block.level === 4) return <h4 key={key}>{content}</h4>
    if (block.level === 5) return <h5 key={key}>{content}</h5>
    return <h6 key={key}>{content}</h6>
  }
  if (block.kind === 'code') return <CodeBlock key={key} language={block.language} text={block.text} open={block.open} />
  if (block.kind === 'list') {
    const Tag = block.ordered ? 'ol' : 'ul'
    return (
      <Tag key={key}>
        {block.items.map((item, index) => <li key={index}>{inline(item, context)}</li>)}
      </Tag>
    )
  }
  if (block.kind === 'table') {
    const [head, ...body] = block.rows
    return (
      <div className={`md-table-wrap${head.length >= 4 ? ' is-wide' : ''}`} key={key}>
        <table>
          <thead><tr>{head.map((cell, index) => <th key={index}>{inline(cell, context)}</th>)}</tr></thead>
          <tbody>{body.map((row, rowIndex) => (
            <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}>{inline(cell, context)}</td>)}</tr>
          ))}</tbody>
        </table>
      </div>
    )
  }
  if (block.kind === 'quote') {
    return (
      <blockquote key={key}>
        {block.lines.map((line, index) => (
          <span key={index}>
            {inline(line, context)}
            {index < block.lines.length - 1 ? <br /> : null}
          </span>
        ))}
      </blockquote>
    )
  }
  if (block.kind === 'divider') return <hr key={key} />
  if (block.kind === 'image') {
    return <MarkdownImage key={key} src={block.src} alt={block.alt} context={context} />
  }
  if (block.kind === 'localImage') {
    return <MarkdownImage key={key} src={block.path} alt={block.alt} context={context} />
  }
  if (block.kind === 'localMedia') {
    return <LocalMedia key={key} path={block.path} media={block.media} alt="" />
  }
  return (
    <p key={key}>
      {block.lines.map((line, index) => (
        <span key={index}>
          {inline(line, context)}
          {index < block.lines.length - 1 ? <br /> : null}
        </span>
      ))}
    </p>
  )
}

function CodeBlock({ language, text, open }: { language: string; text: string; open: boolean }) {
  const [copied, setCopied] = useState(false)
  // ```chart 或者普通 json 块里放的是图表配置：闭合后直接画成图表，跟网页版同一套规则。
  // 语言写成 chart 就一律交给图表渲染器：坏配置在卡片里降级成一行提示，而不是退回代码块。
  const chart = useMemo(() => {
    if (open) return ''
    const lang = language.toLowerCase()
    if (lang === 'chart') return renderChartBlock(text)
    if (lang !== 'json' && lang !== '') return ''
    if (!isChartSpecCode(text)) return ''
    return renderChartBlock(text)
  }, [language, text, open])
  if (chart) return <ChartCard html={chart} />
  const label = language ? (open ? `${language} · 生成中` : language) : open ? '生成中' : 'text'
  return (
    <div className="md-code">
      <div className="md-code-bar">
        <span>{label}</span>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(text).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
          }}
        >
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre><code>{text}</code></pre>
    </div>
  )
}

/** 图表卡片：HTML 由 chart-runtime 拼好（所有文本已经过 esc），这里只负责挂载。 */
function ChartCard({ html }: { html: string }) {
  const rootRef = useRef<HTMLDivElement>(null)
  return (
    <div
      ref={rootRef}
      className="md-chart"
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(event) => {
        const button = (event.target as Element | null)?.closest?.('[data-chart-export]') as HTMLButtonElement | null
        if (!button || !rootRef.current) return
        event.preventDefault()
        void exportChartPng(rootRef.current, button)
      }}
    />
  )
}

/** 把图表 SVG 里来自 CSS 的可见样式写回属性，序列化后脱离页面样式也能独立成像。 */
function inlineChartSvgStyles(source: SVGSVGElement, clone: SVGSVGElement) {
  const sourceNodes = [source, ...source.querySelectorAll('*')]
  const cloneNodes = [clone, ...clone.querySelectorAll('*')]
  sourceNodes.forEach((node, index) => {
    const target = cloneNodes[index] as Element | undefined
    if (!target) return
    const style = getComputedStyle(node)
    for (const name of ['fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'font-size', 'font-weight', 'font-family', 'opacity', 'fill-opacity', 'stroke-opacity']) {
      const value = style.getPropertyValue(name)
      if (value) target.setAttribute(name, value)
    }
  })
}

/** app:// 下 Chrome 不解码 blob: SVG，统一转 data URL 再交给 Image。 */
function blobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('读取图表数据失败'))
    reader.readAsDataURL(blob)
  })
}

async function chartPngDataUrl(card: HTMLElement): Promise<string> {
  const svg = card.querySelector<SVGSVGElement>('.answer-chart-body svg')
  if (!svg) throw new Error('没有可导出的图表')
  const viewBox = svg.viewBox?.baseVal
  const chartWidth = Math.max(220, Math.round(viewBox?.width || svg.getBoundingClientRect().width || 640))
  const chartHeight = Math.max(160, Math.round(viewBox?.height || svg.getBoundingClientRect().height || 240))
  const clone = svg.cloneNode(true) as SVGSVGElement
  inlineChartSvgStyles(svg, clone)
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  clone.setAttribute('width', String(chartWidth))
  clone.setAttribute('height', String(chartHeight))
  const serialized = new XMLSerializer().serializeToString(clone)
  const imageUrl = await blobAsDataUrl(new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' }))
  const image = new Image()
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve()
    image.onerror = () => reject(new Error('图表图片加载失败'))
    image.src = imageUrl
  })

  const padding = 24
  const header = 52
  const fontFamily = '"PingFang SC", "Microsoft YaHei", sans-serif'
  const dotColor = (item: Element | null) => {
    const dot = item?.querySelector('.answer-chart-dot')
    return dot ? getComputedStyle(dot).backgroundColor : '#111827'
  }
  const pieLegend = [...card.querySelectorAll('.answer-chart-legend li')].map((item) => ({
    label: item.querySelector('.answer-chart-label')?.textContent?.trim() || '',
    value: item.querySelector('strong')?.textContent?.trim() || '',
    pct: item.querySelector('em')?.textContent?.trim() || '',
    color: dotColor(item),
    labelColor: getComputedStyle(item).color,
    valueColor: item.querySelector('strong') ? getComputedStyle(item.querySelector('strong') as Element).color : '#111827',
  }))
  const seriesLegend = [...card.querySelectorAll('.answer-chart-series li')].map((item) => ({
    text: [item.querySelector('.answer-chart-label')?.textContent?.trim(), item.querySelector('em')?.textContent?.trim()]
      .filter(Boolean)
      .join(' · '),
    color: dotColor(item),
    labelColor: getComputedStyle(item).color,
  }))
  const isPie = pieLegend.length > 0
  const contentWidth = isPie ? 640 : chartWidth + padding * 2
  const measure = document.createElement('canvas').getContext('2d')
  const legendRows: Array<Array<{ text: string; color: string; labelColor: string; x: number }>> = []
  if (measure && seriesLegend.length && !isPie) {
    measure.font = `12px ${fontFamily}`
    let row: Array<{ text: string; color: string; labelColor: string; x: number }> = []
    let rowWidth = 0
    for (const item of seriesLegend) {
      const itemWidth = 20 + measure.measureText(item.text).width + 18
      if (row.length && rowWidth + itemWidth > chartWidth) {
        legendRows.push(row)
        row = []
        rowWidth = 0
      }
      row.push({ ...item, x: rowWidth })
      rowWidth += itemWidth
    }
    if (row.length) legendRows.push(row)
  }
  const legendHeight = legendRows.length ? legendRows.length * 20 + 4 : 0
  const bodyHeight = isPie ? Math.max(chartHeight, pieLegend.length * 22 + 8) : chartHeight
  const scale = Math.min(3, Math.max(2, 2400 / contentWidth))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(contentWidth * scale)
  canvas.height = Math.round((header + legendHeight + bodyHeight + padding) * scale)
  const context = canvas.getContext('2d')
  if (!context) throw new Error('当前环境不支持导出')
  context.scale(scale, scale)
  const cardBackground = getComputedStyle(card).backgroundColor
  context.fillStyle = !cardBackground || cardBackground === 'rgba(0, 0, 0, 0)' ? '#ffffff' : cardBackground
  context.fillRect(0, 0, contentWidth, header + legendHeight + bodyHeight + padding)
  const titleNode = card.querySelector('.answer-chart-title')
  context.fillStyle = titleNode ? getComputedStyle(titleNode).color || '#111827' : '#111827'
  context.font = `600 18px ${fontFamily}`
  context.textBaseline = 'middle'
  context.fillText(titleNode?.textContent?.trim() || '图表', padding, header / 2 - 2)
  const bodyY = header + legendHeight
  if (legendRows.length && !isPie) {
    context.font = `12px ${fontFamily}`
    legendRows.forEach((row, rowIndex) => {
      const y = header + rowIndex * 20 + 8
      for (const item of row) {
        const x = padding + item.x
        context.fillStyle = item.color
        context.beginPath()
        context.arc(x + 4, y, 4, 0, Math.PI * 2)
        context.fill()
        context.fillStyle = item.labelColor || '#6b7280'
        context.fillText(item.text, x + 15, y)
      }
    })
  }
  if (isPie) {
    context.drawImage(image, padding + 4, bodyY, chartWidth, chartHeight)
    const legendX = padding + chartWidth + 42
    pieLegend.forEach((item, index) => {
      const y = bodyY + 14 + index * 22
      context.fillStyle = item.color
      context.beginPath()
      context.arc(legendX + 4, y, 4, 0, Math.PI * 2)
      context.fill()
      context.font = `12px ${fontFamily}`
      context.fillStyle = item.labelColor || '#6b7280'
      context.fillText(shortChartLabel(item.label), legendX + 15, y)
      context.font = `600 12px ${fontFamily}`
      context.fillStyle = item.valueColor || '#111827'
      context.textAlign = 'right'
      context.fillText(item.value, contentWidth - padding - 54, y)
      context.font = `11px ${fontFamily}`
      context.fillStyle = item.labelColor || '#6b7280'
      context.fillText(item.pct, contentWidth - padding, y)
      context.textAlign = 'left'
    })
  } else {
    context.drawImage(image, padding, bodyY, chartWidth, chartHeight)
  }
  return canvas.toDataURL('image/png')
}

/** 画布文字不会自动换行：图例标签按网页版口径截到 14 字，完整内容仍在页面图例里。 */
function shortChartLabel(value: string, max = 14) {
  const chars = Array.from(String(value || ''))
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('')
}

async function exportChartPng(container: HTMLElement, button: HTMLButtonElement) {
  const card = container.querySelector('.answer-chart')
  if (!card) return
  const label = button.textContent || '导出 PNG'
  button.disabled = true
  button.textContent = '导出中…'
  try {
    const dataUrl = await chartPngDataUrl(card as HTMLElement)
    const title = (card.querySelector('.answer-chart-title')?.textContent || '图表').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 60) || '图表'
    const bridge = window.eabDesktop
    let saved = false
    let canceled = false
    if (bridge?.saveDataUrl) {
      try {
        const result = await bridge.saveDataUrl({ dataUrl, defaultName: `${title}.png` })
        if (result?.ok) saved = true
        if (result?.canceled) canceled = true
        if (result?.error) throw new Error(result.error)
        if (!result?.ok && !result?.canceled) throw new Error('保存失败')
      } catch (error) {
        // 旧版主进程没有这个 IPC：退回到浏览器下载，不让用户看到一句冷冰冰的报错。
        console.warn('[eab-desktop] native chart save unavailable, fallback to download', error)
      }
    }
    if (!saved && !canceled) {
      const link = document.createElement('a')
      link.href = dataUrl
      link.download = `${title}.png`
      document.body.appendChild(link)
      link.click()
      link.remove()
      saved = true
    }
    button.textContent = saved ? '已导出' : '未保存'
    window.dispatchEvent(new CustomEvent('eab-chart-exported', { detail: { title, saved } }))
  } catch (error) {
    console.warn('[eab-desktop] export chart failed', error)
    button.textContent = '导出失败'
  } finally {
    button.disabled = false
    setTimeout(() => {
      if (button.isConnected) button.textContent = label
    }, 1500)
  }
}

/** 正文图片：网络图直接加载；`/api/*` 走 Bearer 取 blob；本机路径交给回环服务。 */
function MarkdownImage({
  src,
  alt,
  context,
  inline = false,
}: {
  src: string
  alt: string
  context: RenderContext
  inline?: boolean
}) {
  const [source, setSource] = useState('')
  const [error, setError] = useState('')
  const disposeRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    let alive = true
    disposeRef.current?.()
    disposeRef.current = null
    setSource('')
    setError('')
    const load = async () => {
      if (/^(?:https?:|data:|blob:|file:|app:)/i.test(src)) {
        if (alive) setSource(src)
        return
      }
      if (src.startsWith('/api/')) {
        if (!context.resolveImage) throw new Error('需要登录后才能读取这张图片')
        const asset = await context.resolveImage(src)
        if (!alive) {
          asset.dispose?.()
          return
        }
        disposeRef.current = asset.dispose || null
        setSource(asset.src)
        return
      }
      if (/^[a-zA-Z]:[\\/]/.test(src)) {
        const bridge = typeof window === 'undefined' ? null : window.eabDesktop
        if (!bridge) throw new Error('这个文件在本机，需要桌面端才能预览')
        const peek = await bridge.filePeek?.(src)
        if (!alive) return
        if (peek?.ok && peek.kind === 'image' && peek.dataUrl) {
          setSource(peek.dataUrl)
          return
        }
        if (bridge.localMediaUrl) {
          const result = await bridge.localMediaUrl(src)
          if (!alive) return
          if (result?.ok && result.url) {
            setSource(result.url)
            return
          }
          throw new Error(result?.error || peek?.error || '打不开这个文件')
        }
        throw new Error(peek?.error || '这个文件在本机，需要桌面端才能预览')
      }
      throw new Error('不支持的图片地址')
    }
    void load().catch((reason) => {
      if (alive) setError(String((reason as Error)?.message || '图片加载失败'))
    })
    return () => {
      alive = false
      disposeRef.current?.()
      disposeRef.current = null
    }
  }, [src, context.resolveImage])

  const name = alt || nameOfSource(src)
  const preview = () => {
    if (source && context.onPreviewImage) context.onPreviewImage({ name, src: source })
  }

  if (error) {
    if (inline) return <span className="md-inline-fallback">{alt || name}</span>
    return (
      <figure className="md-figure is-failed">
        <div className="md-media-fallback">{error}</div>
        {name ? <figcaption>{name}</figcaption> : null}
      </figure>
    )
  }
  if (!source) {
    if (inline) return <span className="md-inline-skeleton" aria-busy="true" />
    return <figure className="md-figure is-loading"><div className="md-media-skeleton" /></figure>
  }

  if (inline) {
    return (
      <img
        className={`md-inline-image${context.onPreviewImage ? ' is-previewable' : ''}`}
        src={source}
        alt={alt}
        loading="lazy"
        onClick={preview}
      />
    )
  }
  // 本机图片走 data URL / 回环服务，几毫秒就能到；远程图仍按需加载，避免长会话一次性拉满。
  const eager = /^(?:data:|http:\/\/127\.0\.0\.1)/i.test(source)
  if (!context.onPreviewImage) {
    return (
      <figure className="md-figure">
        <img src={source} alt={alt} loading={eager ? 'eager' : 'lazy'} />
        {alt ? <figcaption>{alt}</figcaption> : null}
      </figure>
    )
  }
  return (
    <figure className="md-figure">
      <button type="button" className="md-figure-image" onClick={preview} title={`查看大图：${name}`}>
        <img src={source} alt={alt} loading={eager ? 'eager' : 'lazy'} />
      </button>
      {alt ? <figcaption>{alt}</figcaption> : null}
    </figure>
  )
}

function nameOfSource(src: string): string {
  const clean = String(src || '').split(/[?#]/)[0]
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || '图片'
}

/**
 * 本机媒体：主进程起了只绑 127.0.0.1 的回环服务，按 Range 回字节，
 * 视频能直接拖进度条；浏览器里读不了 C:\ 路径，所以必须先换 URL。
 */
function LocalMedia({ path, media, alt }: { path: string; media: 'image' | 'video' | 'audio'; alt: string }) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    setUrl('')
    setError('')
    const bridge = typeof window === 'undefined' ? null : window.eabDesktop
    if (!bridge?.localMediaUrl) {
      setError('这个文件在本机，需要桌面端才能预览')
      return
    }
    void bridge.localMediaUrl(path)
      .then((result) => {
        if (!alive) return
        if (result?.ok && result.url) setUrl(result.url)
        else setError(result?.error || '打不开这个文件')
      })
      .catch((reason) => {
        if (alive) setError(String((reason as Error)?.message || '打不开这个文件'))
      })
    return () => { alive = false }
  }, [path])

  if (error) {
    return (
      <figure className="md-figure is-failed">
        <div className="md-media-fallback">{error}</div>
        <figcaption>{path}</figcaption>
      </figure>
    )
  }
  if (!url) {
    return (
      <figure className="md-figure is-loading">
        <div className="md-media-skeleton" />
      </figure>
    )
  }
  if (media === 'video') {
    return (
      <figure className="md-figure md-figure-video">
        <video src={url} controls preload="metadata" />
      </figure>
    )
  }
  if (media === 'audio') {
    return (
      <figure className="md-figure md-figure-audio">
        <audio src={url} controls preload="metadata" />
      </figure>
    )
  }
  return (
    <figure className="md-figure">
      <img src={url} alt={alt} />
      {alt ? <figcaption>{alt}</figcaption> : null}
    </figure>
  )
}

/** 行内解析：图片 → 代码 → 加粗 → 斜体 → 链接 → 删除线，与网页版同一顺序。 */
function inline(text: string, context: RenderContext): ReactNode[] {
  const nodes: ReactNode[] = []
  const pattern = /(!\[[^\]\n]*\]\((?:https?:\/\/|\/api\/kb\/assets\/)[^\s)]+\)|`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\((?:https?:\/\/|mailto:)[^\s)]+\)|~~[^~\n]+~~)/g
  let last = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index))
    const token = match[0]
    const key = match.index
    if (token.startsWith('![')) {
      const parsed = /^!\[([^\]\n]*)\]\(((?:https?:\/\/|\/api\/kb\/assets\/)[^\s)]+)\)$/.exec(token)
      if (parsed) nodes.push(<MarkdownImage key={key} src={parsed[2]} alt={parsed[1]} context={context} inline />)
    } else if (token.startsWith('`')) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>)
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('~~')) {
      nodes.push(<s key={key}>{token.slice(2, -2)}</s>)
    } else if (token.startsWith('*')) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>)
    } else {
      const link = /^\[([^\]\n]+)\]\(([^\s)]+)\)$/.exec(token)
      if (link) {
        const href = link[2]
        nodes.push(
          <a
            key={key}
            href={href}
            onClick={(event) => {
              event.preventDefault()
              void window.eabDesktop?.open(href)
            }}
          >
            {link[1]}
          </a>,
        )
      }
    }
    last = match.index + token.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}