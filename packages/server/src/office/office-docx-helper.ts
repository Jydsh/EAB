/**
 * docx（Word OOXML）通用遍历 / 解包 helper。
 *
 * 从 `office-content.ts` 下沉：均为纯字符串遍历或静态解包，不依赖正文/批注入口，
 * 供正文读取、局部替换、批注子系统复用；本模块不反向引用 `office-content.js`，避免环依赖。
 */
import { unzipSync } from 'fflate'
import { decodeXmlText, encodeXmlText } from './office-xml.js'

/** docx 主命名空间 URI。 */
export const DOCX_MAIN_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'

export interface XmlSegment {
  start: number
  end: number
  xml: string
}

export interface RunSegment {
  start: number
  end: number
  xml: string
  attrs: string
  rPr: string
  text: string
  textStart: number
  textEnd: number
}

/** 只保留 `<w:t>` 文本并按文档顺序拼接；换行/制表符单独映射。 */
export function textOfXml(xml: string): string {
  const parts: string[] = []
  const tokenRe = /<w:(t|br|tab)\b[^>]*\/?>(?:([\s\S]*?)<\/w:\1>)?/gi
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(xml))) {
    if (match[1] === 'br') parts.push('\n')
    else if (match[1] === 'tab') parts.push('\t')
    else if (match[2]) parts.push(decodeXmlText(match[2]))
  }
  return parts.join('')
}

/** 找真正的 `<tag ...>`，避免 `<w:p` 误命中 `<w:pPr>`。 */
export function findOpen(xml: string, tag: string, from: number): number {
  let pos = from
  const needle = `<${tag}`
  while (pos < xml.length) {
    const found = xml.indexOf(needle, pos)
    if (found < 0) return -1
    const after = xml.charAt(found + needle.length)
    if (after === '>' || after === '/' || /\s/.test(after)) return found
    pos = found + needle.length
  }
  return -1
}

/** 判断 `index`（一个真实开标签的 `<` 位置）是否是自闭合 `<w:p/>`。 */
function isSelfClosingAt(xml: string, index: number): boolean {
  const gt = xml.indexOf('>', index)
  if (gt < 0) return false
  return xml.charAt(gt - 1) === '/'
}

/** 在指定起始位置找同名开闭标签的结束位置，支持嵌套；自闭合 `<w:p/>` 不算容器。 */
export function matchingClose(xml: string, start: number, tag: string): number {
  const close = `</${tag}>`
  if (isSelfClosingAt(xml, start)) return xml.indexOf('>', start) + 1
  let depth = 0
  let pos = start
  while (pos < xml.length) {
    const nextOpen = findOpen(xml, tag, pos)
    const nextClose = xml.indexOf(close, pos)
    if (nextClose < 0) return xml.length
    if (nextOpen >= 0 && nextOpen < nextClose) {
      // `<w:p/>` 没有闭合标签，若按容器计数会把后面几个段落一起吞掉。
      if (isSelfClosingAt(xml, nextOpen)) {
        pos = xml.indexOf('>', nextOpen) + 1
        continue
      }
      depth += 1
      pos = nextOpen + tag.length + 1
      continue
    }
    depth -= 1
    if (depth === 0) return nextClose + close.length
    pos = nextClose + close.length
  }
  return xml.length
}

export function readDocxFiles(buffer: Buffer): Record<string, Uint8Array> {
  try {
    return unzipSync(new Uint8Array(buffer))
  } catch {
    throw new Error('docx 文件不是有效的 Office Open XML 压缩包')
  }
}

export function readDocumentXml(files: Record<string, Uint8Array>): string {
  const documentBytes = files['word/document.xml']
  if (!documentBytes) throw new Error('docx 缺少 word/document.xml')
  return new TextDecoder().decode(documentBytes)
}

export function runSegmentsOf(xml: string): RunSegment[] {
  const result: RunSegment[] = []
  let pos = 0
  let textOffset = 0
  while (pos < xml.length) {
    const start = findOpen(xml, 'w:r', pos)
    if (start < 0) break
    const openEnd = xml.indexOf('>', start)
    if (openEnd < 0) break
    if (xml.slice(start, openEnd + 1).trimEnd().endsWith('/>')) {
      pos = openEnd + 1
      continue
    }
    const end = matchingClose(xml, start, 'w:r')
    const runXml = xml.slice(start, end)
    const attrs = runXml.slice('<w:r'.length, openEnd - start).replace(/\/$/, '')
    const rPrMatch = /<w:rPr\b[^>]*>[\s\S]*?<\/w:rPr>|<w:rPr\b[^>]*\/>/.exec(runXml)
    const text = textOfXml(runXml)
    result.push({
      start,
      end,
      xml: runXml,
      attrs,
      rPr: rPrMatch?.[0] ?? '',
      text,
      textStart: textOffset,
      textEnd: textOffset + text.length,
    })
    textOffset += text.length
    pos = end
  }
  return result
}

export function runXmlWithText(run: RunSegment, text: string): string {
  if (!text) return ''
  const preserve = /^\s/.test(text) || /\s$/.test(text) ? ' xml:space="preserve"' : ''
  return `<w:r${run.attrs}>${run.rPr}<w:t${preserve}>${encodeXmlText(text)}</w:t></w:r>`
}

/** 从一段开标签属性串中读取指定属性值；未命中返回空串。 */
export function xmlAttribute(attrs: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`${escaped}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs)
  return match ? decodeXmlText(match[1]) : ''
}

/** 把 docx 包内目标路径规整到 `word/` 前缀下，处理 `..` 与 `.`。 */
export function docxPartPath(target: string): string {
  const clean = target.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!clean) return ''
  if (clean.startsWith('word/')) return clean
  const parts = clean.split('/').filter(Boolean)
  const out = ['word']
  for (const part of parts) {
    if (part === '..') out.pop()
    else if (part !== '.') out.push(part)
  }
  return out.join('/')
}

export function bodyChildSegments(documentXml: string): Array<{ kind: 'paragraph' | 'table'; segment: XmlSegment }> {
  const result: Array<{ kind: 'paragraph' | 'table'; segment: XmlSegment }> = []
  const bodyStart = documentXml.indexOf('<w:body')
  if (bodyStart < 0) return result
  const bodyOpenEnd = documentXml.indexOf('>', bodyStart)
  if (bodyOpenEnd < 0) return result
  let pos = bodyOpenEnd + 1
  while (pos < documentXml.length) {
    const nextP = findOpen(documentXml, 'w:p', pos)
    const nextTable = findOpen(documentXml, 'w:tbl', pos)
    const nextBodyEnd = documentXml.indexOf('</w:body>', pos)
    const candidates = [nextP, nextTable, nextBodyEnd].filter((value) => value >= 0)
    if (candidates.length === 0) break
    const next = Math.min(...candidates)
    if (next === nextBodyEnd) break
    if (next === nextTable) {
      const end = matchingClose(documentXml, next, 'w:tbl')
      result.push({ kind: 'table', segment: { start: next, end, xml: documentXml.slice(next, end) } })
      pos = end
      continue
    }
    if (next === nextP) {
      const end = matchingClose(documentXml, next, 'w:p')
      result.push({ kind: 'paragraph', segment: { start: next, end, xml: documentXml.slice(next, end) } })
      pos = end
      continue
    }
    break
  }
  return result
}

export function nthNestedSegment(xml: string, tag: string, ordinal: number): XmlSegment | null {
  if (ordinal < 1) return null
  let pos = 0
  let index = 0
  while (pos < xml.length) {
    const start = findOpen(xml, tag, pos)
    if (start < 0) return null
    const end = matchingClose(xml, start, tag)
    index += 1
    if (index === ordinal) return { start, end, xml: xml.slice(start, end) }
    pos = end
  }
  return null
}

/** 按 `pN` 或 `tN-rN-cN` 定位正文段落 / 单元格 XML 段。 */
export function locateElementSegment(
  documentXml: string,
  elementId: string,
): { segment: XmlSegment; kind: 'paragraph' | 'table_cell' } {
  const paragraph = /^p(\d+)$/.exec(elementId)
  if (paragraph) {
    const ordinal = Number.parseInt(paragraph[1], 10)
    const segment = bodyChildSegments(documentXml).filter((item) => item.kind === 'paragraph')[ordinal - 1]?.segment
    if (!segment) throw new Error(`文档中没有段落 ${elementId}`)
    return { segment, kind: 'paragraph' }
  }
  const cell = /^t(\d+)-r(\d+)-c(\d+)$/.exec(elementId)
  if (cell) {
    const tableOrdinal = Number.parseInt(cell[1], 10)
    const rowOrdinal = Number.parseInt(cell[2], 10)
    const columnOrdinal = Number.parseInt(cell[3], 10)
    const table = bodyChildSegments(documentXml).filter((item) => item.kind === 'table')[tableOrdinal - 1]?.segment
    if (!table) throw new Error(`文档中没有表格 t${tableOrdinal}`)
    const row = nthNestedSegment(table.xml, 'w:tr', rowOrdinal)
    if (!row) throw new Error(`表格 t${tableOrdinal} 没有第 ${rowOrdinal} 行`)
    const target = nthNestedSegment(row.xml, 'w:tc', columnOrdinal)
    if (!target) throw new Error(`表格 t${tableOrdinal} 第 ${rowOrdinal} 行没有第 ${columnOrdinal} 列`)
    const start = table.start + row.start + target.start
    return { segment: { start, end: start + target.xml.length, xml: target.xml }, kind: 'table_cell' }
  }
  throw new Error(`无法识别的元素 ID: ${elementId}`)
}
