/**
 * PPTX（.pptx）文本级读取 / 查找 / 局部替换。
 * 只改指定段落的文本节点，保留其余 XML、样式与其他内容不动。
 */
import { unzipSync, zipSync } from 'fflate'
import { decodeXmlText, encodeXmlText, xmlAttr } from './office-xml.js'

export interface OfficePptxParagraph {
  id: string
  kind: 'slide_paragraph'
  index: number
  text: string
}

export interface OfficePptxSlide {
  id: string
  name: string
  paragraphCount: number
  paragraphs: OfficePptxParagraph[]
  truncated: boolean
}

export interface OfficePptxOutline {
  fileName: string
  slideCount: number
  slides: OfficePptxSlide[]
  truncated: boolean
}

export interface OfficePptxMatch {
  elementId: string
  slideId: string
  slideName: string
  paragraphIndex: number
  text: string
  start: number
  end: number
  context: string
}

export interface OfficePptxReplaceOptions {
  elementId: string
  oldText?: string
  newText: string
  occurrence?: number
}

export interface OfficePptxReplaceResult {
  buffer: Buffer
  elementId: string
  kind: 'slide_paragraph'
  previousText: string
  nextText: string
  replacements: number
}

interface PptxSlideRef {
  id: string
  name: string
  path: string
}

interface PptxTextNode {
  start: number
  end: number
  attrs: string
  text: string
}

interface PptxParagraphRef {
  id: string
  index: number
  start: number
  end: number
  xml: string
  text: string
  nodes: PptxTextNode[]
}

function pptxTargetPath(target: string): string {
  const clean = target.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!clean) return ''
  if (clean.startsWith('ppt/')) return clean
  const parts = clean.split('/').filter(Boolean)
  const out = ['ppt']
  for (const part of parts) {
    if (part === '..') out.pop()
    else if (part !== '.') out.push(part)
  }
  return out.join('/')
}

function pptxSlideRefs(files: Record<string, Uint8Array>): PptxSlideRef[] {
  const relsXml = files['ppt/_rels/presentation.xml.rels']
    ? new TextDecoder().decode(files['ppt/_rels/presentation.xml.rels'])
    : ''
  const relTargets = new Map<string, string>()
  const relRe = /<Relationship\b([^>]*)\/?>/gi
  let relMatch: RegExpExecArray | null
  while ((relMatch = relRe.exec(relsXml))) {
    const id = xmlAttr(relMatch[1], 'Id')
    const target = xmlAttr(relMatch[1], 'Target')
    if (id && target) relTargets.set(id, pptxTargetPath(target))
  }

  const presentationXml = files['ppt/presentation.xml']
    ? new TextDecoder().decode(files['ppt/presentation.xml'])
    : ''
  const slides: PptxSlideRef[] = []
  const sldRe = /<p:sldId\b([^>]*)\/?>/gi
  let sldMatch: RegExpExecArray | null
  while ((sldMatch = sldRe.exec(presentationXml))) {
    const rid = xmlAttr(sldMatch[1], 'r:id')
    const path = rid ? relTargets.get(rid) : undefined
    if (path) slides.push({ id: `s${slides.length + 1}`, name: `幻灯片 ${slides.length + 1}`, path })
  }
  if (slides.length > 0) return slides

  return Object.keys(files)
    .filter((path) => /^ppt\/slides\/slide\d+\.xml$/i.test(path))
    .sort((a, b) => Number(a.match(/slide(\d+)\.xml/i)?.[1]) - Number(b.match(/slide(\d+)\.xml/i)?.[1]))
    .map((path, index) => ({ id: `s${index + 1}`, name: `幻灯片 ${index + 1}`, path }))
}

function pptxOpenPackage(buffer: Buffer): { files: Record<string, Uint8Array>; slides: PptxSlideRef[] } {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(new Uint8Array(buffer))
  } catch {
    throw new Error('pptx 文件不是有效的 Office Open XML 压缩包')
  }
  if (!files['ppt/presentation.xml']) throw new Error('pptx 缺少 ppt/presentation.xml')
  const slides = pptxSlideRefs(files)
  if (slides.length === 0) throw new Error('pptx 中没有幻灯片')
  return { files, slides }
}

function pptxParseParagraphs(slideXml: string, slideIndex: number): PptxParagraphRef[] {
  const paragraphs: PptxParagraphRef[] = []
  const paragraphRe = /<a:p\b([^>]*)>([\s\S]*?)<\/a:p>/gi
  let paragraphMatch: RegExpExecArray | null
  while ((paragraphMatch = paragraphRe.exec(slideXml))) {
    const openEnd = paragraphMatch[0].indexOf('>') + 1
    const innerStart = paragraphMatch.index + openEnd
    const inner = paragraphMatch[2] ?? ''
    const nodes: PptxTextNode[] = []
    const textRe = /<a:t\b([^>]*)>([\s\S]*?)<\/a:t>/gi
    let textMatch: RegExpExecArray | null
    while ((textMatch = textRe.exec(inner))) {
      const start = innerStart + textMatch.index
      nodes.push({
        start,
        end: start + textMatch[0].length,
        attrs: textMatch[1] ?? '',
        text: decodeXmlText(textMatch[2] ?? ''),
      })
    }
    paragraphs.push({
      id: `s${slideIndex}-p${paragraphs.length + 1}`,
      index: paragraphs.length + 1,
      start: paragraphMatch.index,
      end: paragraphMatch.index + paragraphMatch[0].length,
      xml: paragraphMatch[0],
      text: nodes.map((node) => node.text).join(''),
      nodes,
    })
  }
  return paragraphs
}

function pptxLoadSlides(
  pkg: { files: Record<string, Uint8Array>; slides: PptxSlideRef[] },
): Array<{ ref: PptxSlideRef; paragraphs: PptxParagraphRef[] }> {
  return pkg.slides.map((ref, index) => {
    const bytes = pkg.files[ref.path]
    const xml = bytes ? new TextDecoder().decode(bytes) : ''
    return { ref, paragraphs: pptxParseParagraphs(xml, index + 1) }
  })
}

export function readPptxOutline(buffer: Buffer, maxParagraphs = 200): OfficePptxOutline {
  const pkg = pptxOpenPackage(buffer)
  const limit = Math.max(1, Math.min(1000, maxParagraphs))
  const loaded = pptxLoadSlides(pkg)
  const total = loaded.reduce((sum, item) => sum + item.paragraphs.length, 0)
  let remaining = limit
  const slides = loaded.map(({ ref, paragraphs }) => {
    const shown = paragraphs.slice(0, Math.max(0, remaining))
    remaining -= shown.length
    return {
      id: ref.id,
      name: ref.name,
      paragraphCount: paragraphs.length,
      paragraphs: shown.map((paragraph) => ({
        id: paragraph.id,
        kind: 'slide_paragraph' as const,
        index: paragraph.index,
        text: paragraph.text,
      })),
      truncated: shown.length < paragraphs.length,
    }
  })
  return {
    fileName: '',
    slideCount: slides.length,
    slides,
    truncated: total > limit,
  }
}

export function findInPptx(
  buffer: Buffer,
  query: string,
  options: { regex?: boolean; limit?: number } = {},
): OfficePptxMatch[] {
  const limit = Math.max(1, Math.min(100, options.limit ?? 20))
  let matcher: RegExp
  if (options.regex) {
    try {
      matcher = new RegExp(query, 'gi')
    } catch {
      throw new Error(`正则表达式无效: ${query}`)
    }
  } else {
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    matcher = new RegExp(escaped, 'gi')
  }

  const pkg = pptxOpenPackage(buffer)
  const matches: OfficePptxMatch[] = []
  for (const { ref, paragraphs } of pptxLoadSlides(pkg)) {
    for (const paragraph of paragraphs) {
      matcher.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = matcher.exec(paragraph.text))) {
        if (matches.length >= limit) return matches
        const start = match.index
        const end = start + match[0].length
        matches.push({
          elementId: paragraph.id,
          slideId: ref.id,
          slideName: ref.name,
          paragraphIndex: paragraph.index,
          text: paragraph.text,
          start,
          end,
          context: `${paragraph.text.slice(0, start)}【${paragraph.text.slice(start, end)}】${paragraph.text.slice(end)}`,
        })
      }
    }
  }
  return matches
}

function pptxReplaceValue(
  text: string,
  oldText: string | undefined,
  occurrence: number | undefined,
): { start: number; end: number; replacements: number } {
  if (oldText === undefined) return { start: 0, end: text.length, replacements: 1 }
  if (!oldText) throw new Error('oldText 不能为空；要替换整段请省略 oldText')
  const matches: number[] = []
  let from = 0
  while (from <= text.length) {
    const found = text.indexOf(oldText, from)
    if (found < 0) break
    matches.push(found)
    from = found + Math.max(1, oldText.length)
  }
  if (matches.length === 0) throw new Error(`目标幻灯片段落中没有找到 oldText: ${oldText}`)
  const selected = occurrence ?? 1
  if (selected === 0) {
    throw new Error('pptx 段落替换暂不支持 occurrence=0；请分别指定命中的第几处')
  }
  if (selected < 1 || selected > matches.length) {
    throw new Error(`目标幻灯片段落中 oldText 命中 ${matches.length} 次，occurrence=${selected} 超出范围`)
  }
  if (matches.length > 1 && occurrence === undefined) {
    throw new Error(`目标幻灯片段落中 oldText 命中 ${matches.length} 次，请指定 occurrence（1 起）`)
  }
  const start = matches[selected - 1]
  return { start, end: start + oldText.length, replacements: 1 }
}

function pptxBuildParagraph(
  slideXml: string,
  paragraph: PptxParagraphRef,
  newText: string,
  start: number,
  end: number,
): string {
  if (paragraph.nodes.length === 0) throw new Error(`幻灯片段落 ${paragraph.id} 没有可写文本节点`)
  const offsets: number[] = []
  let offset = 0
  for (const node of paragraph.nodes) {
    offsets.push(offset)
    offset += node.text.length
  }
  let startNode = -1
  let endNode = -1
  let startOffset = 0
  let endOffset = 0
  for (let index = 0; index < paragraph.nodes.length; index += 1) {
    const node = paragraph.nodes[index]
    const nodeStart = offsets[index]
    const nodeEnd = nodeStart + node.text.length
    if (startNode < 0 && start >= nodeStart && (start < nodeEnd || (nodeEnd === nodeStart && start === nodeStart))) {
      startNode = index
      startOffset = start - nodeStart
    }
    if (endNode < 0 && end > nodeStart && end <= nodeEnd) {
      endNode = index
      endOffset = end - nodeStart
    }
  }
  if (startNode < 0) startNode = paragraph.nodes.length - 1
  if (endNode < 0) endNode = startNode

  const nextTexts = paragraph.nodes.map((node, index) => {
    if (index === startNode) {
      const prefix = node.text.slice(0, startOffset)
      const suffix = index === endNode ? node.text.slice(endOffset) : ''
      return `${prefix}${newText}${suffix}`
    }
    if (index === endNode) return node.text.slice(endOffset)
    if (index > startNode && index < endNode) return ''
    return node.text
  })

  let result = ''
  let cursor = paragraph.start
  for (let index = 0; index < paragraph.nodes.length; index += 1) {
    const node = paragraph.nodes[index]
    result += `${slideXml.slice(cursor, node.start)}<a:t${node.attrs}>${encodeXmlText(nextTexts[index])}</a:t>`
    cursor = node.end
  }
  result += slideXml.slice(cursor, paragraph.end)
  return `${slideXml.slice(0, paragraph.start)}${result}${slideXml.slice(paragraph.end)}`
}

export function replacePptxText(
  buffer: Buffer,
  options: OfficePptxReplaceOptions,
): OfficePptxReplaceResult {
  const match = /^s(\d+)-p(\d+)$/i.exec(options.elementId)
  if (!match) throw new Error(`无法识别的 pptx 段落 ID: ${options.elementId}`)
  const slideIndex = Number.parseInt(match[1], 10)
  const paragraphIndex = Number.parseInt(match[2], 10)
  if (options.newText.includes('\n') || options.newText.includes('\r')) {
    throw new Error('pptx 段落内暂不支持换行；请拆成多个段落或改用空格')
  }
  const pkg = pptxOpenPackage(buffer)
  const slide = pkg.slides[slideIndex - 1]
  if (!slide) throw new Error(`pptx 中没有幻灯片 s${slideIndex}`)
  const bytes = pkg.files[slide.path]
  if (!bytes) throw new Error(`pptx 缺少幻灯片文件 ${slide.path}`)
  const slideXml = new TextDecoder().decode(bytes)
  const paragraph = pptxParseParagraphs(slideXml, slideIndex).find(
    (item) => item.index === paragraphIndex,
  )
  if (!paragraph) throw new Error(`幻灯片 ${slide.name} 没有段落 p${paragraphIndex}`)
  const replacement = pptxReplaceValue(
    paragraph.text,
    options.oldText,
    options.occurrence,
  )
  const nextText =
    options.oldText === undefined
      ? options.newText
      : `${paragraph.text.slice(0, replacement.start)}${options.newText}${paragraph.text.slice(replacement.end)}`
  const nextSlideXml = pptxBuildParagraph(
    slideXml,
    paragraph,
    options.newText,
    replacement.start,
    replacement.end,
  )
  pkg.files[slide.path] = new TextEncoder().encode(nextSlideXml)
  return {
    buffer: Buffer.from(zipSync(pkg.files, { level: 6 })),
    elementId: options.elementId,
    kind: 'slide_paragraph',
    previousText: paragraph.text,
    nextText,
    replacements: replacement.replacements,
  }
}
