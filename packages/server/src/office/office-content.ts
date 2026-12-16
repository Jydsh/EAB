/**
 * 服务端 Office 内容读写。
 *
 * `office.read_outline` / `office.find` 用同一套 OOXML 解析；`office.replace`
 * 只改指定段落或单元格的文本节点，保留其余 XML、样式和其他内容不动。
 * xlsx/pptx 已支持文本级局部编辑；结构插入和格式能力按类型分别限制，遇到未覆盖的边界必须明确报错。
 */
import { unzipSync, zipSync } from 'fflate'
import { decodeXmlText, encodeXmlText } from './office-xml.js'
import {
  textOfXml,
  findOpen,
  matchingClose,
  readDocxFiles,
  readDocumentXml,
  runSegmentsOf,
  runXmlWithText,
  xmlAttribute,
  docxPartPath,
  bodyChildSegments,
  nthNestedSegment,
  locateElementSegment,
  DOCX_MAIN_NS,
} from './office-docx-helper.js'
import type { XmlSegment } from './office-docx-helper.js'

export {
  readDocxComments,
  addDocxComment,
  replyDocxComment,
  resolveDocxComment,
  deleteDocxComment,
} from './office-comment.js'
export type {
  OfficeCommentAction,
  OfficeCommentOptions,
  DocxCommentSummary,
  DocxCommentReport,
  OfficeCommentResult,
  OfficeCommentAddResult,
  OfficeCommentReplyResult,
  OfficeCommentDeleteResult,
} from './office-comment.js'

export { readPptxOutline, findInPptx, replacePptxText } from './office-pptx.js'
export type {
  OfficePptxParagraph,
  OfficePptxSlide,
  OfficePptxOutline,
  OfficePptxMatch,
  OfficePptxReplaceOptions,
  OfficePptxReplaceResult,
} from './office-pptx.js'

export {
  readXlsxOutline,
  findInXlsx,
  replaceXlsxCellText,
  insertXlsxRow,
  insertXlsxColumn,
  appendXlsxSheet,
  deleteXlsxSheet,
  formatXlsxDimension,
  readXlsxComments,
  addXlsxCellComment,
  deleteXlsxCellComment,
  formatXlsxCell,
} from './office-xlsx.js'
export type {
  OfficeXlsxCell,
  OfficeXlsxSheet,
  OfficeXlsxOutline,
  OfficeXlsxMatch,
  OfficeXlsxReplaceOptions,
  OfficeXlsxReplaceResult,
  OfficeXlsxInsertOptions,
  OfficeXlsxInsertResult,
  OfficeXlsxInsertColumnOptions,
  OfficeXlsxInsertColumnResult,
  OfficeXlsxSheetAppendResult,
  OfficeXlsxSheetDeleteResult,
  OfficeXlsxFormatOptions,
  OfficeXlsxFormatResult,
  OfficeXlsxDimensionFormatOptions,
  OfficeXlsxDimensionFormatResult,
  OfficeXlsxCommentSummary,
  OfficeXlsxCommentReport,
  OfficeXlsxCommentAddOptions,
  OfficeXlsxCommentAddResult,
  OfficeXlsxCommentDeleteOptions,
  OfficeXlsxCommentDeleteResult,
} from './office-xlsx.js'

export type OfficeElementKind = 'paragraph' | 'table'

export interface OfficeParagraph {
  id: string
  kind: 'paragraph'
  index: number
  text: string
  style: string
  headingLevel?: number
}

export interface OfficeTableCell {
  id: string
  text: string
}

export interface OfficeTableRow {
  index: number
  cells: OfficeTableCell[]
}

export interface OfficeTable {
  id: string
  kind: 'table'
  index: number
  rows: number
  columns: number
  preview: OfficeTableRow[]
  /** 仅内部查找时填充；`office.read_outline` 不返回整张表，避免大文档输出膨胀。 */
  rowsData?: OfficeTableRow[]
}

export type OfficeElement = OfficeParagraph | OfficeTable

export interface OfficeOutline {
  fileName: string
  elementCount: number
  elements: OfficeElement[]
  truncated: boolean
}

export interface OfficeRunFormat {
  bold: boolean
  italic: boolean
  underline?: string
  color?: string
  fontSize?: number
  fontFamily?: string
  style?: string
}

export interface OfficeReadRangeRun {
  text: string
  start: number
  end: number
  format: OfficeRunFormat
}

export interface OfficeParagraphFormat {
  style: string
  align?: string
  lineSpacing?: number
  spaceBefore?: number
  spaceAfter?: number
}

export interface OfficeReadRangeTable {
  id: string
  rows: number
  columns: number
  data: OfficeTableRow[]
}

export interface OfficeReadRangeOptions {
  /** `pN`、`tN`、`tN-rN`、`tN-cN` 或 `tN-rN-cN`。 */
  elementId: string
  /** 目标元素完整文本内的起始偏移，默认 0；仅支持段落和单元格。 */
  start?: number
  /** 目标元素完整文本内的结束偏移，默认文本长度；仅支持段落和单元格。 */
  end?: number
}

export interface OfficeReadRangeResult {
  kind: 'docx'
  elementId: string
  elementKind: 'paragraph' | 'table' | 'table_row' | 'table_column' | 'table_cell'
  text: string
  start: number
  end: number
  totalLength: number
  runs: OfficeReadRangeRun[]
  paragraph?: OfficeParagraphFormat
  table?: OfficeReadRangeTable
}

export interface OfficeTextMatch {
  elementId: string
  elementIndex: number
  kind: 'paragraph' | 'table_cell'
  text: string
  start: number
  end: number
  context: string
  row?: number
  column?: number
}

export interface OfficeReplaceOptions {
  /** `pN` 或 `tN-rN-cN`，来自 office.read_outline / office.find。 */
  elementId: string
  /** 省略时替换目标元素的整段文本；提供时必须与文本完全一致。 */
  oldText?: string
  newText: string
  /** 第几次命中，1 起；0 表示替换全部，默认 1。 */
  occurrence?: number
  /** 为 true 时把删除文本写入 w:del、新文本写入 w:ins，保留修订标记。 */
  trackChanges?: boolean
  /** 修订作者，默认 EAB Agent。 */
  author?: string
}

export interface OfficeReplaceResult {
  buffer: Buffer
  elementId: string
  kind: 'paragraph' | 'table_cell'
  previousText: string
  nextText: string
  replacements: number
  /** 本次是否写入了 w:ins/w:del 修订。 */
  tracked?: boolean
}

function styleOfParagraph(xml: string): { style: string; headingLevel?: number } {
  const styleMatch = /<w:pStyle\b[^>]*w:val="([^"]+)"/i.exec(xml)
  const raw = styleMatch?.[1] ?? ''
  const heading = /^Heading\s*(\d+)$/i.exec(raw)
  return {
    style: raw,
    ...(heading ? { headingLevel: Number.parseInt(heading[1], 10) } : {}),
  }
}

function tableOfXml(xml: string, index: number, includeRows: boolean): OfficeTable {
  const rows: string[] = []
  let pos = 0
  while (pos < xml.length) {
    const start = findOpen(xml, 'w:tr', pos)
    if (start < 0) break
    const end = matchingClose(xml, start, 'w:tr')
    rows.push(xml.slice(start, end))
    pos = end
  }
  const parsedRows: OfficeTableRow[] = rows.map((rowXml, rowIndex) => {
    const cells: OfficeTableCell[] = []
    let pos = 0
    while (pos < rowXml.length) {
      const start = findOpen(rowXml, 'w:tc', pos)
      if (start < 0) break
      const end = matchingClose(rowXml, start, 'w:tc')
      cells.push({
        id: `t${index + 1}-r${rowIndex + 1}-c${cells.length + 1}`,
        text: textOfXml(rowXml.slice(start, end)).trim(),
      })
      pos = end
    }
    return { index: rowIndex + 1, cells }
  })
  const columns = parsedRows.reduce((max, row) => Math.max(max, row.cells.length), 0)
  return {
    id: `t${index + 1}`,
    kind: 'table',
    index,
    rows: parsedRows.length,
    columns,
    preview: parsedRows.slice(0, 5),
    ...(includeRows ? { rowsData: parsedRows } : {}),
  }
}

function bodyElements(documentXml: string, includeTableRows: boolean): OfficeElement[] {
  const bodyStart = documentXml.indexOf('<w:body')
  if (bodyStart < 0) return []
  const bodyOpenEnd = documentXml.indexOf('>', bodyStart)
  if (bodyOpenEnd < 0) return []
  let pos = bodyOpenEnd + 1
  const elements: OfficeElement[] = []
  let paragraphIndex = 0
  let tableIndex = 0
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
      elements.push(tableOfXml(documentXml.slice(next, end), tableIndex, includeTableRows))
      tableIndex += 1
      pos = end
      continue
    }
    if (next === nextP) {
      const end = matchingClose(documentXml, next, 'w:p')
      const xml = documentXml.slice(next, end)
      const { style, headingLevel } = styleOfParagraph(xml)
      elements.push({
        id: `p${paragraphIndex + 1}`,
        kind: 'paragraph',
        index: paragraphIndex,
        text: textOfXml(xml).trim(),
        style,
        ...(headingLevel ? { headingLevel } : {}),
      })
      paragraphIndex += 1
      pos = end
      continue
    }
    break
  }
  return elements
}

export function readDocxOutline(
  buffer: Buffer,
  maxElements = 200,
  options: { includeTableRows?: boolean } = {},
): OfficeOutline {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(new Uint8Array(buffer))
  } catch {
    throw new Error('docx 文件不是有效的 Office Open XML 压缩包')
  }
  const documentXmlBytes = files['word/document.xml']
  if (!documentXmlBytes) throw new Error('docx 缺少 word/document.xml')
  const elements = bodyElements(new TextDecoder().decode(documentXmlBytes), options.includeTableRows === true)
  const limit = Math.max(1, Math.min(500, maxElements))
  return {
    fileName: '',
    elementCount: elements.length,
    elements: elements.slice(0, limit),
    truncated: elements.length > limit,
  }
}

export type OfficeRevisionKind = 'insert' | 'delete'

export interface OfficeRevision {
  id: string
  kind: OfficeRevisionKind
  author: string
  date: string
  text: string
  elementId: string
  elementKind: 'paragraph' | 'table_cell'
  elementIndex: number
  /** 在目标段落 XML 中按 w:t / w:delText 累计的字符偏移。 */
  start: number
  end: number
}

export interface OfficeRevisionAuthor {
  author: string
  count: number
  insertions: number
  deletions: number
}

export interface OfficeRevisionReport {
  revisionCount: number
  insertions: number
  deletions: number
  authors: OfficeRevisionAuthor[]
  revisions: OfficeRevision[]
  truncated: boolean
}

export interface OfficeTrackChangesResult {
  buffer: Buffer
  enabled: boolean
  changed: boolean
}

export interface OfficeRevisionApplyOptions {
  action: 'accept' | 'reject'
  revisionId?: string
  all?: boolean
}

export interface OfficeRevisionApplyResult {
  buffer: Buffer
  action: 'accept' | 'reject'
  processed: number
  revisionIds: string[]
  remaining: number
  trackChanges: boolean
}

interface RevisionParagraphSegment {
  elementId: string
  elementKind: 'paragraph' | 'table_cell'
  elementIndex: number
  xml: string
}

function paragraphSegmentsWithIds(documentXml: string): RevisionParagraphSegment[] {
  const result: RevisionParagraphSegment[] = []
  let paragraphIndex = 0
  let tableIndex = 0
  for (const child of bodyChildSegments(documentXml)) {
    if (child.kind === 'paragraph') {
      result.push({
        elementId: `p${paragraphIndex + 1}`,
        elementKind: 'paragraph',
        elementIndex: paragraphIndex,
        xml: child.segment.xml,
      })
      paragraphIndex += 1
      continue
    }
    const rowSegments: string[] = []
    let rowPos = 0
    while (rowPos < child.segment.xml.length) {
      const start = findOpen(child.segment.xml, 'w:tr', rowPos)
      if (start < 0) break
      const end = matchingClose(child.segment.xml, start, 'w:tr')
      rowSegments.push(child.segment.xml.slice(start, end))
      rowPos = end
    }
    rowSegments.forEach((rowXml, rowIndex) => {
      const cells: string[] = []
      let cellPos = 0
      while (cellPos < rowXml.length) {
        const start = findOpen(rowXml, 'w:tc', cellPos)
        if (start < 0) break
        const end = matchingClose(rowXml, start, 'w:tc')
        cells.push(rowXml.slice(start, end))
        cellPos = end
      }
      cells.forEach((cellXml, columnIndex) => {
        let cellParagraphIndex = 0
        let pos = 0
        while (pos < cellXml.length) {
          const start = findOpen(cellXml, 'w:p', pos)
          if (start < 0) break
          const end = matchingClose(cellXml, start, 'w:p')
          if (end <= start) break
          result.push({
            elementId: `t${tableIndex + 1}-r${rowIndex + 1}-c${columnIndex + 1}`,
            elementKind: 'table_cell',
            elementIndex: cellParagraphIndex,
            xml: cellXml.slice(start, end),
          })
          cellParagraphIndex += 1
          pos = end
        }
      })
    })
    tableIndex += 1
  }
  return result
}

function revisionText(xml: string): string {
  const parts: string[] = []
  const re = /<w:(t|delText)\b[^>]*\/?>(?:([\s\S]*?)<\/w:\1>)?/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) {
    if (match[2]) parts.push(decodeXmlText(match[2]))
  }
  return parts.join('')
}

function textOffsetAt(xml: string, position: number): number {
  let offset = 0
  const re = /<w:(t|delText)\b[^>]*\/?>(?:([\s\S]*?)<\/w:\1>)?/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) {
    if (match.index >= position) break
    if (match[2]) offset += decodeXmlText(match[2]).length
  }
  return offset
}

/**
 * 读取 docx 的修订标记。只识别 w:ins / w:del（含 w:delText），
 * 不猜测移动、格式变更等未覆盖的修订类型。
 */
export function readDocxRevisions(buffer: Buffer, maxRevisions = 200): OfficeRevisionReport {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(new Uint8Array(buffer))
  } catch {
    throw new Error('docx 文件不是有效的 Office Open XML 压缩包')
  }
  const documentBytes = files['word/document.xml']
  if (!documentBytes) throw new Error('docx 缺少 word/document.xml')
  const documentXml = new TextDecoder().decode(documentBytes)
  const revisions: OfficeRevision[] = []
  for (const segment of paragraphSegmentsWithIds(documentXml)) {
    let pos = 0
    while (pos < segment.xml.length) {
      const openRe = /<w:(ins|del)\b[^>]*>/gi
      openRe.lastIndex = pos
      const match = openRe.exec(segment.xml)
      if (!match) break
      const tag = `w:${match[1]}`
      const startAt = match.index
      const endAt = matchingClose(segment.xml, startAt, tag)
      const revisionXml = segment.xml.slice(startAt, endAt)
      const attrs = match[0].slice(0, match[0].lastIndexOf('>'))
      const text = revisionText(revisionXml)
      const start = textOffsetAt(segment.xml, startAt)
      revisions.push({
        id: xmlAttribute(attrs, 'w:id') || String(revisions.length + 1),
        kind: match[1].toLowerCase() === 'ins' ? 'insert' : 'delete',
        author: xmlAttribute(attrs, 'w:author') || '未知作者',
        date: xmlAttribute(attrs, 'w:date'),
        text,
        elementId: segment.elementId,
        elementKind: segment.elementKind,
        elementIndex: segment.elementIndex,
        start,
        end: start + text.length,
      })
      pos = Math.max(endAt, startAt + match[0].length)
    }
  }
  const insertions = revisions.filter((revision) => revision.kind === 'insert').length
  const deletions = revisions.length - insertions
  const authorMap = new Map<string, OfficeRevisionAuthor>()
  for (const revision of revisions) {
    const entry = authorMap.get(revision.author) ?? {
      author: revision.author,
      count: 0,
      insertions: 0,
      deletions: 0,
    }
    entry.count += 1
    if (revision.kind === 'insert') entry.insertions += 1
    else entry.deletions += 1
    authorMap.set(revision.author, entry)
  }
  const limit = Math.max(1, Math.min(500, maxRevisions))
  return {
    revisionCount: revisions.length,
    insertions,
    deletions,
    authors: [...authorMap.values()].sort((a, b) => b.count - a.count),
    revisions: revisions.slice(0, limit),
    truncated: revisions.length > limit,
  }
}

const SETTINGS_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings'
const SETTINGS_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml'

function ensureSettingsPart(files: Record<string, Uint8Array>): string {
  const contentTypesPath = '[Content_Types].xml'
  let contentTypes = files[contentTypesPath]
    ? new TextDecoder().decode(files[contentTypesPath])
    : `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>`
  if (!/<Types\b/i.test(contentTypes)) throw new Error('[Content_Types].xml 结构不完整')

  const relsPath = 'word/_rels/document.xml.rels'
  let rels = files[relsPath]
    ? new TextDecoder().decode(files[relsPath])
    : `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`
  if (!/<Relationships\b/i.test(rels)) throw new Error('word/_rels/document.xml.rels 结构不完整')

  let settingsPath = ''
  const relationships = [...rels.matchAll(/<Relationship\b([^>]*?)\/?>/gi)]
  for (const relationship of relationships) {
    if (xmlAttribute(relationship[1], 'Type') !== SETTINGS_REL_TYPE) continue
    settingsPath = docxPartPath(xmlAttribute(relationship[1], 'Target'))
    break
  }
  if (!settingsPath) {
    let target = 'settings.xml'
    let suffix = 0
    while (files[`word/${target}`]) {
      suffix += 1
      target = `settings${suffix}.xml`
    }
    const ids = new Set(relationships.map((relationship) => xmlAttribute(relationship[1], 'Id')).filter(Boolean))
    let id = 'rIdEabSettings'
    let idSuffix = 0
    while (ids.has(id)) {
      idSuffix += 1
      id = `rIdEabSettings${idSuffix}`
    }
    rels = rels.replace(
      /<\/Relationships>/,
      `<Relationship Id="${id}" Type="${SETTINGS_REL_TYPE}" Target="${target}"/></Relationships>`,
    )
    files[relsPath] = new TextEncoder().encode(rels)
    settingsPath = `word/${target}`
  }
  if (!files[settingsPath]) {
    files[settingsPath] = new TextEncoder().encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:settings xmlns:w="${DOCX_MAIN_NS}"></w:settings>`,
    )
  }
  const partName = `/${settingsPath}`
  if (!new RegExp(`<Override\\b[^>]*PartName="${partName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'i').test(contentTypes)) {
    if (/<\/Types>/.test(contentTypes)) {
      contentTypes = contentTypes.replace(
        /<\/Types>/,
        `<Override PartName="${partName}" ContentType="${SETTINGS_CONTENT_TYPE}"/></Types>`,
      )
    } else {
      throw new Error('[Content_Types].xml 缺少结束标签')
    }
    files[contentTypesPath] = new TextEncoder().encode(contentTypes)
  }
  return settingsPath
}

export function readDocxTrackChanges(buffer: Buffer): boolean {
  const files = readDocxFiles(buffer)
  const settingsBytes = files['word/settings.xml']
  if (!settingsBytes) return false
  return /<w:trackChanges\b/i.test(new TextDecoder().decode(settingsBytes))
}

export function setDocxTrackChanges(buffer: Buffer, enabled: boolean): OfficeTrackChangesResult {
  const files = readDocxFiles(buffer)
  const settingsPath = ensureSettingsPart(files)
  let settingsXml = new TextDecoder().decode(files[settingsPath])
  const currentlyEnabled = /<w:trackChanges\b/i.test(settingsXml)
  if (currentlyEnabled === enabled) {
    return { buffer, enabled, changed: false }
  }
  if (enabled) {
    if (/<\/w:settings>/.test(settingsXml)) {
      settingsXml = settingsXml.replace(/<\/w:settings>/, '<w:trackChanges/></w:settings>')
    } else if (/<w:settings\b([^>]*)\/>/.test(settingsXml)) {
      settingsXml = settingsXml.replace(/<w:settings\b([^>]*)\/>/, '<w:settings$1><w:trackChanges/></w:settings>')
    } else {
      throw new Error('settings.xml 缺少结束标签')
    }
  } else {
    settingsXml = settingsXml
      .replace(/<w:trackChanges\b[^>]*\/>/gi, '')
      .replace(/<w:trackChanges\b[^>]*>[\s\S]*?<\/w:trackChanges>/gi, '')
  }
  files[settingsPath] = new TextEncoder().encode(settingsXml)
  return { buffer: Buffer.from(zipSync(files, { level: 6 })), enabled, changed: true }
}

function applyRevisionTags(
  xml: string,
  tag: 'w:ins' | 'w:del',
  action: 'accept' | 'reject',
  revisionId?: string,
): { xml: string; count: number; ids: string[] } {
  let output = ''
  let last = 0
  let count = 0
  const ids: string[] = []
  while (last < xml.length) {
    const openRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi')
    openRe.lastIndex = last
    const match = openRe.exec(xml)
    if (!match) break
    const startAt = match.index
    const endAt = matchingClose(xml, startAt, tag)
    const attrs = match[0].slice(0, match[0].lastIndexOf('>'))
    const id = xmlAttribute(attrs, 'w:id')
    if (revisionId && id !== revisionId) {
      output += xml.slice(last, endAt)
      last = endAt
      continue
    }
    const innerStart = match[0].length + startAt
    const inner = xml.slice(innerStart, endAt - `</${tag}>`.length)
    output += xml.slice(last, startAt)
    if (tag === 'w:ins') {
      output += action === 'accept' ? inner : ''
    } else {
      output += action === 'accept'
        ? ''
        : inner
            .replace(/<w:delText\b/gi, '<w:t')
            .replace(/<\/w:delText>/gi, '</w:t>')
            .replace(/<w:delInstrText\b/gi, '<w:instrText')
            .replace(/<\/w:delInstrText>/gi, '</w:instrText>')
    }
    count += 1
    if (id) ids.push(id)
    last = endAt
  }
  output += xml.slice(last)
  return { xml: output, count, ids }
}

export function applyDocxRevisions(buffer: Buffer, options: OfficeRevisionApplyOptions): OfficeRevisionApplyResult {
  if (!options.revisionId && !options.all) {
    throw new Error('请指定 revisionId，或 all=true 处理全部修订')
  }
  const files = readDocxFiles(buffer)
  let documentXml = readDocumentXml(files)
  let processed = 0
  const revisionIds: string[] = []
  for (const tag of ['w:ins', 'w:del'] as const) {
    const applied = applyRevisionTags(documentXml, tag, options.action, options.revisionId)
    documentXml = applied.xml
    processed += applied.count
    revisionIds.push(...applied.ids)
  }
  if (options.revisionId && processed === 0) {
    throw new Error(`没有找到修订 id=${options.revisionId}`)
  }
  files['word/document.xml'] = new TextEncoder().encode(documentXml)
  const nextBuffer = Buffer.from(zipSync(files, { level: 6 }))
  return {
    buffer: nextBuffer,
    action: options.action,
    processed,
    revisionIds,
    remaining: readDocxRevisions(nextBuffer).revisionCount,
    trackChanges: readDocxTrackChanges(nextBuffer),
  }
}

/** 段落和表格单元格通用查找；表格需要先以 includeTableRows 读取。 */
export function findInOutline(
  outline: OfficeOutline,
  query: string,
  options: { regex?: boolean; limit?: number } = {},
): OfficeTextMatch[] {
  const limit = Math.max(1, Math.min(100, options.limit ?? 20))
  const matches: OfficeTextMatch[] = []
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
  const pushMatches = (
    text: string,
    base: { elementId: string; elementIndex: number; kind: 'paragraph' | 'table_cell'; row?: number; column?: number },
  ) => {
    matcher.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = matcher.exec(text))) {
      const start = match.index
      const end = start + match[0].length
      matches.push({
        ...base,
        text,
        start,
        end,
        context: text.slice(Math.max(0, start - 80), Math.min(text.length, end + 80)),
      })
      if (matches.length >= limit) return true
      if (match[0].length === 0) matcher.lastIndex += 1
    }
    return false
  }
  for (const element of outline.elements) {
    if (element.kind === 'paragraph') {
      if (pushMatches(element.text, { elementId: element.id, elementIndex: element.index, kind: 'paragraph' })) {
        return matches
      }
      continue
    }
    for (const row of element.rowsData ?? []) {
      for (const cell of row.cells) {
        if (
          pushMatches(cell.text, {
            elementId: cell.id,
            elementIndex: element.index,
            kind: 'table_cell',
            row: row.index,
            column: row.cells.indexOf(cell) + 1,
          })
        ) {
          return matches
        }
      }
    }
  }
  return matches
}

interface TextNode {
  start: number
  end: number
  attrs: string
  selfClosing: boolean
  text: string
  textStart: number
  textEnd: number
}

function textNodesOf(xml: string): TextNode[] {
  const nodes: TextNode[] = []
  let pos = 0
  let textOffset = 0
  while (pos < xml.length) {
    const start = findOpen(xml, 'w:t', pos)
    if (start < 0) break
    const openEnd = xml.indexOf('>', start)
    if (openEnd < 0) break
    const selfClosing = xml.slice(start, openEnd + 1).trimEnd().endsWith('/>')
    const closeStart = selfClosing ? openEnd + 1 : xml.indexOf('</w:t>', openEnd + 1)
    if (closeStart < 0) break
    const end = selfClosing ? openEnd + 1 : closeStart + '</w:t>'.length
    const attrs = xml.slice(start + '<w:t'.length, openEnd).replace(/\/$/, '')
    const text = selfClosing ? '' : decodeXmlText(xml.slice(openEnd + 1, closeStart))
    nodes.push({
      start,
      end,
      attrs,
      selfClosing,
      text,
      textStart: textOffset,
      textEnd: textOffset + text.length,
    })
    textOffset += text.length
    pos = end
  }
  return nodes
}

function serializeTextNode(node: TextNode, text: string): string {
  let attrs = node.attrs
  if (text && (/^\s/.test(text) || /\s$/.test(text)) && !/xml:space=/.test(attrs)) {
    attrs += ' xml:space="preserve"'
  }
  if (!text && node.selfClosing) return `<w:t${attrs}/>`
  return `<w:t${attrs}>${encodeXmlText(text)}</w:t>`
}

function applyReplacement(nodes: TextNode[], start: number, end: number, replacement: string): boolean {
  if (nodes.length === 0) return false
  if (start === end) {
    let index = nodes.findIndex((node) => start >= node.textStart && start <= node.textEnd)
    if (index < 0) index = nodes.length - 1
    const node = nodes[index]
    const local = Math.max(0, Math.min(node.text.length, start - node.textStart))
    node.text = node.text.slice(0, local) + replacement + node.text.slice(local)
    return true
  }
  const first = nodes.findIndex((node) => end > node.textStart && start < node.textEnd)
  if (first < 0) return false
  let last = nodes.findIndex((node) => end > node.textStart && end <= node.textEnd)
  if (last < first) last = first
  const firstNode = nodes[first]
  const lastNode = nodes[last]
  if (first === last) {
    const localStart = Math.max(0, Math.min(firstNode.text.length, start - firstNode.textStart))
    const localEnd = Math.max(localStart, Math.min(firstNode.text.length, end - firstNode.textStart))
    firstNode.text = firstNode.text.slice(0, localStart) + replacement + firstNode.text.slice(localEnd)
    return true
  }
  const localStart = Math.max(0, Math.min(firstNode.text.length, start - firstNode.textStart))
  const localEnd = Math.max(0, Math.min(lastNode.text.length, end - lastNode.textStart))
  firstNode.text = firstNode.text.slice(0, localStart) + replacement
  for (let index = first + 1; index < last; index += 1) nodes[index].text = ''
  lastNode.text = lastNode.text.slice(localEnd)
  return true
}

/** 返回替换范围覆盖到的不同 run 格式签名；用于阻止跨格式静默继承第一个 run。 */
function runFormatsInRange(segmentXml: string, nodes: TextNode[], start: number, end: number): string[] {
  if (end <= start) return []
  const runs = runSegmentsOf(segmentXml)
  const formats = new Set<string>()
  for (const node of nodes) {
    if (!node.text || node.textEnd <= start || node.textStart >= end) continue
    const run = runs.find((item) => node.start >= item.start && node.start < item.end)
    formats.add(run?.rPr ?? '')
  }
  return [...formats]
}

function assertSingleRunFormat(
  elementId: string,
  segmentXml: string,
  nodes: TextNode[],
  start: number,
  end: number,
): void {
  const formats = runFormatsInRange(segmentXml, nodes, start, end)
  if (formats.length <= 1) return
  throw new Error(
    `目标 ${elementId} 的替换范围跨 ${formats.length} 种 run 格式，整段覆盖会改变部分文本格式；` +
      '请把 oldText 收窄到单个 run 内的正文本段，分处替换',
  )
}

function insertTextRun(xml: string, text: string, kind: 'paragraph' | 'table_cell'): string {
  if (!text) return xml
  const closeTag = kind === 'paragraph' ? '</w:p>' : '</w:tc>'
  const at = xml.lastIndexOf(closeTag)
  if (at < 0) return xml
  const preserve = /^\s/.test(text) || /\s$/.test(text) ? ' xml:space="preserve"' : ''
  return `${xml.slice(0, at)}<w:r><w:t${preserve}>${encodeXmlText(text)}</w:t></w:r>${xml.slice(at)}`
}

function nextRevisionId(xml: string): number {
  let max = 0
  const re = /<w:(?:ins|del)\b[^>]*w:id="(\d+)"/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) max = Math.max(max, Number.parseInt(match[1], 10))
  return max + 1
}

function trackedRunXml(
  kind: 'insert' | 'delete',
  id: number,
  author: string,
  date: string,
  text: string,
  rPr: string,
): string {
  if (!text) return ''
  const tag = kind === 'insert' ? 'w:ins' : 'w:del'
  const textTag = kind === 'insert' ? 'w:t' : 'w:delText'
  const preserve = /^\s/.test(text) || /\s$/.test(text) ? ' xml:space="preserve"' : ''
  return (
    `<${tag} w:id="${id}" w:author="${encodeXmlText(author)}" w:date="${date}">` +
    `<w:r>${rPr}<${textTag}${preserve}>${encodeXmlText(text)}</${textTag}></w:r>` +
    `</${tag}>`
  )
}

function trackedReplaceInSegment(
  xml: string,
  start: number,
  end: number,
  newText: string,
  author: string,
  date: string,
): { xml: string; revisions: number } {
  if (/<w:(ins|del)\b/i.test(xml)) {
    throw new Error('目标元素已包含修订标记；请先接受或拒绝现有修订，再写入新的修订')
  }
  const runs = runSegmentsOf(xml)
  if (runs.length === 0) {
    if (start !== 0 || end !== 0) throw new Error('目标元素的文本偏移异常')
    const id = nextRevisionId(xml)
    const ins = trackedRunXml('insert', id, author, date, newText, '')
    if (!ins) return { xml, revisions: 0 }
    const paragraphClose = xml.lastIndexOf('</w:p>')
    if (paragraphClose >= 0) {
      return { xml: `${xml.slice(0, paragraphClose)}${ins}${xml.slice(paragraphClose)}`, revisions: 1 }
    }
    const cellClose = xml.lastIndexOf('</w:tc>')
    if (cellClose < 0) throw new Error('目标元素缺少段落结束标签')
    return {
      xml: `${xml.slice(0, cellClose)}<w:p>${ins}</w:p>${xml.slice(cellClose)}`,
      revisions: 1,
    }
  }
  if (start < 0 || end < start || end > (runs[runs.length - 1]?.textEnd ?? 0)) {
    throw new Error('目标元素的文本偏移异常')
  }

  const revisionStart = nextRevisionId(xml)
  let revisionId = revisionStart
  let revisionCount = 0
  let out = ''
  let cursor = 0
  let inserted = false
  const insertNew = (rPr: string) => {
    const ins = trackedRunXml('insert', revisionId, author, date, newText, rPr)
    if (ins) {
      revisionId += 1
      revisionCount += 1
      out += ins
      inserted = true
    }
  }

  if (start === end) {
    const index = runs.findIndex((run) => start >= run.textStart && start <= run.textEnd)
    const at = index >= 0 ? index : runs.length
    for (let i = 0; i < runs.length; i += 1) {
      const run = runs[i]
      out += xml.slice(cursor, run.start)
      cursor = run.start
      if (!inserted && (i === at || (at === runs.length && i === runs.length - 1))) {
        const before = start - run.textStart
        const prefix = before > 0 ? run.text.slice(0, before) : ''
        const suffix = before > 0 ? run.text.slice(before) : run.text
        out += runXmlWithText(run, prefix)
        insertNew(run.rPr)
        out += runXmlWithText(run, suffix)
        cursor = run.end
        continue
      }
      out += xml.slice(run.start, run.end)
      cursor = run.end
    }
    out += xml.slice(cursor)
    if (!inserted) throw new Error('插入位置没有落到有效文本 run 上')
    return { xml: out, revisions: revisionCount }
  }

  const firstIndex = runs.findIndex((run) => end > run.textStart && start < run.textEnd)
  if (firstIndex < 0) throw new Error('目标元素的文本偏移异常')
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i]
    out += xml.slice(cursor, run.start)
    cursor = run.start
    const overlapStart = Math.max(start, run.textStart)
    const overlapEnd = Math.min(end, run.textEnd)
    if (overlapStart < overlapEnd) {
      if (/<w:(br|tab)\b/i.test(run.xml)) {
        throw new Error('目标范围包含换行或制表符，暂不支持写入修订')
      }
      const localStart = overlapStart - run.textStart
      const localEnd = overlapEnd - run.textStart
      const prefix = run.text.slice(0, localStart)
      const removed = run.text.slice(localStart, localEnd)
      const suffix = run.text.slice(localEnd)
      out += runXmlWithText(run, prefix)
      if (removed) {
        out += trackedRunXml('delete', revisionId, author, date, removed, run.rPr)
        revisionId += 1
        revisionCount += 1
      }
      if (i === firstIndex) insertNew(run.rPr)
      out += runXmlWithText(run, suffix)
    } else {
      if (!inserted && i > firstIndex) insertNew(runs[firstIndex]?.rPr ?? '')
      out += xml.slice(run.start, run.end)
    }
    cursor = run.end
  }
  out += xml.slice(cursor)
  if (!inserted) insertNew(runs[firstIndex]?.rPr ?? '')
  return { xml: out, revisions: revisionCount }
}

export interface OfficeInsertOptions {
  elementId: string
  position?: 'before' | 'after'
  text: string
}

export interface OfficeInsertResult {
  buffer: Buffer
  elementId: string
  kind: 'paragraph' | 'table' | 'table_cell'
  position: 'before' | 'after'
  insertedText: string
}

function runsXmlForText(text: string): string {
  const paragraphs = text.replace(/\r\n?/g, '\n').split('\n')
  return paragraphs
    .map((line, lineIndex) => {
      const parts = line.split('\t')
      const runs = parts
        .map((part) => {
          if (!part) return ''
          const preserve = /^\s/.test(part) || /\s$/.test(part) ? ' xml:space="preserve"' : ''
          return `<w:r><w:t${preserve}>${encodeXmlText(part)}</w:t></w:r>`
        })
        .join('<w:r><w:tab/></w:r>')
      return `${lineIndex > 0 ? '<w:r><w:br/></w:r>' : ''}${runs}`
    })
    .join('')
}

function locateInsertTarget(
  documentXml: string,
  elementId: string,
): { segment: XmlSegment; kind: 'paragraph' | 'table' | 'table_cell' } {
  const tableOnly = /^t(\d+)$/.exec(elementId)
  if (tableOnly) {
    const ordinal = Number.parseInt(tableOnly[1], 10)
    const segment = bodyChildSegments(documentXml).filter((item) => item.kind === 'table')[ordinal - 1]?.segment
    if (!segment) throw new Error(`文档中没有表格 ${elementId}`)
    return { segment, kind: 'table' }
  }
  const target = locateElementSegment(documentXml, elementId)
  return { segment: target.segment, kind: target.kind === 'table_cell' ? 'table_cell' : 'paragraph' }
}

function cellInsertOffset(cellXml: string, position: 'before' | 'after'): number {
  if (position === 'before') {
    const cellOpenEnd = cellXml.indexOf('>')
    if (cellOpenEnd < 0) return 0
    const tcPr = findOpen(cellXml, 'w:tcPr', cellOpenEnd + 1)
    return tcPr >= 0 ? matchingClose(cellXml, tcPr, 'w:tcPr') : cellOpenEnd + 1
  }
  const close = cellXml.lastIndexOf('</w:tc>')
  return close >= 0 ? close : cellXml.length
}

function firstParagraphInCell(cellXml: string): string | undefined {
  const open = findOpen(cellXml, 'w:p', 0)
  if (open < 0) return undefined
  return cellXml.slice(open, matchingClose(cellXml, open, 'w:p'))
}

function paragraphXmlForInsert(text: string, sourceXml?: string): string {
  const pPr = sourceXml?.match(/<w:pPr(?:\s[^>]*)?>[\s\S]*?<\/w:pPr>/)?.[0] ?? ''
  return `<w:p>${pPr}${runsXmlForText(text)}</w:p>`
}

export function insertDocxText(buffer: Buffer, options: OfficeInsertOptions): OfficeInsertResult {
  if (!options.text.trim()) throw new Error('text 不能为空')
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(new Uint8Array(buffer))
  } catch {
    throw new Error('docx 文件不是有效的 Office Open XML 压缩包')
  }
  const documentBytes = files['word/document.xml']
  if (!documentBytes) throw new Error('docx 缺少 word/document.xml')
  const documentXml = new TextDecoder().decode(documentBytes)
  const target = locateInsertTarget(documentXml, options.elementId)
  const targetKind = target.kind
  const position = options.position ?? 'after'
  const sourceXml =
    targetKind === 'paragraph'
      ? target.segment.xml
      : targetKind === 'table_cell'
        ? firstParagraphInCell(target.segment.xml)
        : undefined
  const paragraph = paragraphXmlForInsert(options.text, sourceXml)
  const localOffset =
    targetKind === 'table_cell'
      ? cellInsertOffset(target.segment.xml, position)
      : position === 'before'
        ? 0
        : target.segment.xml.length
  const at =
    targetKind === 'table_cell' ? target.segment.start + localOffset : position === 'before' ? target.segment.start : target.segment.end
  const nextDocumentXml = documentXml.slice(0, at) + paragraph + documentXml.slice(at)
  files['word/document.xml'] = new TextEncoder().encode(nextDocumentXml)
  return {
    buffer: Buffer.from(zipSync(files, { level: 6 })),
    elementId: options.elementId,
    kind: targetKind,
    position,
    insertedText: options.text,
  }
}

export interface OfficeDocxTableInsertOptions {
  /** `tN-rN` 插入行，或 `tN-cN` 插入列。 */
  elementId: string
  position?: 'before' | 'after'
  /** 行用制表符分隔多列；列用换行分隔各行值。 */
  text: string
}

export interface OfficeDocxTableInsertResult {
  buffer: Buffer
  elementId: string
  kind: 'table_row' | 'table_column'
  position: 'before' | 'after'
  insertedValues: string[]
}

function docxCellXmlWithText(cellXml: string, text: string): string {
  const cellOpenEnd = cellXml.indexOf('>')
  const tcPrStart = findOpen(cellXml, 'w:tcPr', Math.max(0, cellOpenEnd + 1))
  let tcPr = ''
  if (tcPrStart >= 0) {
    const openEnd = cellXml.indexOf('>', tcPrStart)
    const selfClosing = openEnd >= 0 && cellXml.slice(tcPrStart, openEnd + 1).trimEnd().endsWith('/>')
    tcPr = selfClosing ? cellXml.slice(tcPrStart, openEnd + 1) : cellXml.slice(tcPrStart, matchingClose(cellXml, tcPrStart, 'w:tcPr'))
  }
  const paragraph = paragraphXmlForInsert(text, firstParagraphInCell(cellXml))
  return `<w:tc>${tcPr}${paragraph}</w:tc>`
}

function docxRowXmlWithValues(rowXml: string, values: string[]): string {
  const rowOpenEnd = rowXml.indexOf('>')
  if (rowOpenEnd < 0) throw new Error('表格行 XML 不完整')
  const rowAttrs = rowXml.slice('<w:tr'.length, rowOpenEnd)
  const trPrStart = findOpen(rowXml, 'w:trPr', rowOpenEnd + 1)
  let trPr = ''
  if (trPrStart >= 0) {
    const openEnd = rowXml.indexOf('>', trPrStart)
    const selfClosing = openEnd >= 0 && rowXml.slice(trPrStart, openEnd + 1).trimEnd().endsWith('/>')
    trPr = selfClosing ? rowXml.slice(trPrStart, openEnd + 1) : rowXml.slice(trPrStart, matchingClose(rowXml, trPrStart, 'w:trPr'))
  }
  const cells: XmlSegment[] = []
  let pos = rowOpenEnd + 1
  while (pos < rowXml.length) {
    const start = findOpen(rowXml, 'w:tc', pos)
    if (start < 0) break
    const end = matchingClose(rowXml, start, 'w:tc')
    cells.push({ start, end, xml: rowXml.slice(start, end) })
    pos = end
  }
  if (cells.length === 0) throw new Error('表格行没有单元格')
  if (cells.some((cell) => /<w:(vMerge|hMerge)\b/i.test(cell.xml))) {
    throw new Error('目标行含纵向/旧式横向合并，暂不支持插入行；请先拆分合并单元格')
  }
  if (values.length > cells.length) {
    throw new Error(`新行有 ${values.length} 个值，但目标行只有 ${cells.length} 列`)
  }
  const nextCells = cells
    .map((cell, index) => docxCellXmlWithText(cell.xml, values[index] ?? ''))
    .join('')
  return `<w:tr${rowAttrs}>${trPr}${nextCells}</w:tr>`
}

function tableGridColumnsOf(tableXml: string): XmlSegment[] {
  const gridStart = findOpen(tableXml, 'w:tblGrid', 0)
  if (gridStart < 0) throw new Error('表格缺少 w:tblGrid')
  const gridEnd = matchingClose(tableXml, gridStart, 'w:tblGrid')
  const gridCols: XmlSegment[] = []
  let gridPos = gridStart + '<w:tblGrid'.length
  while (gridPos < gridEnd) {
    const start = findOpen(tableXml, 'w:gridCol', gridPos)
    if (start < 0) break
    const openEnd = tableXml.indexOf('>', start)
    if (openEnd < 0) break
    const selfClosing = tableXml.slice(start, openEnd + 1).trimEnd().endsWith('/>')
    const end = selfClosing ? openEnd + 1 : matchingClose(tableXml, start, 'w:gridCol')
    gridCols.push({ start, end, xml: tableXml.slice(start, end) })
    gridPos = end
    if (!selfClosing && end <= openEnd) break
  }
  if (gridCols.length === 0) throw new Error('表格缺少 w:gridCol')
  return gridCols
}

type TableMergeMode = 'restart' | 'continue' | null

interface TableCellLayout {
  cell: XmlSegment
  startColumn: number
  endColumn: number
  span: number
  vMerge: TableMergeMode
  hMerge: TableMergeMode
}

interface TableRowLayout {
  row: XmlSegment
  cells: TableCellLayout[]
}

function gridSpanOfCell(cellXml: string): number {
  const match = /<w:gridSpan\b[^>]*w:val="(\d+)"/i.exec(cellXml)
  if (!match) return 1
  const span = Number.parseInt(match[1], 10)
  if (!Number.isFinite(span) || span < 1) throw new Error('表格单元格的 gridSpan 无效')
  return span
}

function mergeModeOf(xml: string, tag: 'w:vMerge' | 'w:hMerge'): TableMergeMode {
  const start = findOpen(xml, tag, 0)
  if (start < 0) return null
  const openEnd = xml.indexOf('>', start)
  const openTag = xml.slice(start, openEnd + 1)
  const value = /w:val="([^"]+)"/i.exec(openTag)?.[1]
  return value?.toLowerCase() === 'restart' ? 'restart' : 'continue'
}

function tableRowLayoutsOf(tableXml: string, gridColumnCount: number): TableRowLayout[] {
  const rows = tableRowsOf(tableXml)
  if (rows.length === 0) throw new Error('表格没有数据行')
  return rows.map((row, rowIndex) => {
    const cells = tableCellsOfRow(tableXml, row).map((cell) => {
      const span = gridSpanOfCell(cell.xml)
      return {
        cell,
        startColumn: 1,
        endColumn: 1,
        span,
        vMerge: mergeModeOf(cell.xml, 'w:vMerge'),
        hMerge: mergeModeOf(cell.xml, 'w:hMerge'),
      }
    })
    let column = 1
    for (const cell of cells) {
      cell.startColumn = column
      cell.endColumn = column + cell.span - 1
      if (cell.endColumn > gridColumnCount) {
        throw new Error(`表格第 ${rowIndex + 1} 行单元格跨越了 ${gridColumnCount} 列网格`)
      }
      column = cell.endColumn + 1
    }
    if (column !== gridColumnCount + 1) {
      throw new Error(`表格第 ${rowIndex + 1} 行覆盖 ${column - 1} 列，与 ${gridColumnCount} 列网格不一致`)
    }
    return { row, cells }
  })
}

function removeXmlElement(xml: string, tag: string): string {
  const start = findOpen(xml, tag, 0)
  if (start < 0) return xml
  const openEnd = xml.indexOf('>', start)
  if (openEnd < 0) return xml
  const selfClosing = xml.slice(start, openEnd + 1).trimEnd().endsWith('/>')
  const end = selfClosing ? openEnd + 1 : matchingClose(xml, start, tag)
  return xml.slice(0, start) + xml.slice(end)
}

function upsertTcPrChild(cellXml: string, tag: string, childXml: string): string {
  const existing = findOpen(cellXml, tag, 0)
  if (existing >= 0) {
    const openEnd = cellXml.indexOf('>', existing)
    const selfClosing = openEnd >= 0 && cellXml.slice(existing, openEnd + 1).trimEnd().endsWith('/>')
    const end = selfClosing ? openEnd + 1 : matchingClose(cellXml, existing, tag)
    return cellXml.slice(0, existing) + childXml + cellXml.slice(end)
  }
  const tcPrStart = findOpen(cellXml, 'w:tcPr', 0)
  if (tcPrStart < 0) {
    const cellOpenEnd = cellXml.indexOf('>')
    return cellXml.slice(0, cellOpenEnd + 1) + `<w:tcPr>${childXml}</w:tcPr>` + cellXml.slice(cellOpenEnd + 1)
  }
  const tcPrOpenEnd = cellXml.indexOf('>', tcPrStart)
  if (tcPrOpenEnd < 0) throw new Error('表格单元格 tcPr 不完整')
  if (cellXml.slice(tcPrStart, tcPrOpenEnd + 1).trimEnd().endsWith('/>')) {
    return cellXml.slice(0, tcPrStart) + `<w:tcPr>${childXml}</w:tcPr>` + cellXml.slice(tcPrOpenEnd + 1)
  }
  const tcPrClose = matchingClose(cellXml, tcPrStart, 'w:tcPr') - '</w:tcPr>'.length
  return cellXml.slice(0, tcPrClose) + childXml + cellXml.slice(tcPrClose)
}

function cellXmlWithGridSpan(cellXml: string, span: number): string {
  if (span <= 1) return removeXmlElement(cellXml, 'w:gridSpan')
  return upsertTcPrChild(cellXml, 'w:gridSpan', `<w:gridSpan w:val="${span}"/>`)
}

function cellXmlWithVMerge(cellXml: string, mode: TableMergeMode): string {
  if (mode === null) return removeXmlElement(cellXml, 'w:vMerge')
  return upsertTcPrChild(cellXml, 'w:vMerge', `<w:vMerge w:val="${mode}"/>`)
}

function cellXmlUnmerged(cellXml: string): string {
  return cellXmlWithVMerge(cellXmlWithGridSpan(removeXmlElement(cellXml, 'w:hMerge'), 1), null)
}

function docxRowXmlWithCells(rowXml: string, cellsXml: string): string {
  const rowOpenEnd = rowXml.indexOf('>')
  if (rowOpenEnd < 0) throw new Error('表格行 XML 不完整')
  const rowAttrs = rowXml.slice('<w:tr'.length, rowOpenEnd)
  const trPrStart = findOpen(rowXml, 'w:trPr', rowOpenEnd + 1)
  let trPr = ''
  if (trPrStart >= 0) {
    const openEnd = rowXml.indexOf('>', trPrStart)
    const selfClosing = openEnd >= 0 && rowXml.slice(trPrStart, openEnd + 1).trimEnd().endsWith('/>')
    trPr = selfClosing ? rowXml.slice(trPrStart, openEnd + 1) : rowXml.slice(trPrStart, matchingClose(rowXml, trPrStart, 'w:trPr'))
  }
  return `<w:tr${rowAttrs}>${trPr}${cellsXml}</w:tr>`
}

function splitTableXmlMerged(tableXml: string): { xml: string; splitCells: number } {
  const gridColumnCount = tableGridColumnsOf(tableXml).length
  const layouts = tableRowLayoutsOf(tableXml, gridColumnCount)
  let splitCells = 0
  const edits = layouts.map((layout) => {
    const expanded: string[] = []
    for (const cell of layout.cells) {
      if (cell.span > 1 || cell.vMerge || cell.hMerge) splitCells += 1
      expanded.push(cellXmlUnmerged(cell.cell.xml))
      for (let index = 1; index < cell.span; index += 1) {
        expanded.push(cellXmlUnmerged(docxCellXmlWithText(cell.cell.xml, '')))
      }
    }
    return {
      at: layout.row.start,
      end: layout.row.end,
      xml: docxRowXmlWithCells(layout.row.xml, expanded.join('')),
    }
  })
  let next = tableXml
  for (const edit of edits.sort((a, b) => b.at - a.at)) {
    next = next.slice(0, edit.at) + edit.xml + next.slice(edit.end)
  }
  return { xml: next, splitCells }
}

function mergeTableXmlCells(tableXml: string, range: string): { xml: string; rows: number; columns: number } {
  const match = /^t(\d+)-r(\d+)-c(\d+):t(\d+)-r(\d+)-c(\d+)$/i.exec(range)
  if (!match) throw new Error(`无法识别的合并范围: ${range}；请用 tN-rA-cA:tN-rB-cB`)
  if (match[1] !== match[4]) throw new Error('合并范围必须位于同一张表格')
  const rowStart = Number.parseInt(match[2], 10)
  const columnStart = Number.parseInt(match[3], 10)
  const rowEnd = Number.parseInt(match[5], 10)
  const columnEnd = Number.parseInt(match[6], 10)
  if (rowStart < 1 || columnStart < 1 || rowEnd < rowStart || columnEnd < columnStart) {
    throw new Error('合并范围必须是从左上到右下的有效区域')
  }
  if (rowStart === rowEnd && columnStart === columnEnd) throw new Error('合并范围至少包含 2 个单元格')
  const gridColumnCount = tableGridColumnsOf(tableXml).length
  const layouts = tableRowLayoutsOf(tableXml, gridColumnCount)
  if (rowEnd > layouts.length || columnEnd > gridColumnCount) throw new Error('合并范围超出行列')
  if (layouts.some((layout) => layout.cells.some((cell) => cell.span !== 1 || cell.vMerge || cell.hMerge))) {
    throw new Error('表格包含合并单元格，请先用 action=split 拆分后再合并')
  }

  const span = columnEnd - columnStart + 1
  const height = rowEnd - rowStart + 1
  const targetRows = layouts.slice(rowStart - 1, rowEnd)
  let contentCell: string | null = null
  targetRows.forEach((layout, rowOffset) => {
    layout.cells.slice(columnStart - 1, columnEnd).forEach((cell, columnOffset) => {
      if (textOfXml(cell.cell.xml).trim()) {
        if (rowOffset > 0 || columnOffset > 0) throw new Error('合并区域内除左上角单元格外仍有文本，暂不支持合并')
        contentCell = cell.cell.xml
      }
    })
  })
  const sourceCell = contentCell ?? targetRows[0].cells[columnStart - 1].cell.xml
  const mergedTop = cellXmlWithVMerge(cellXmlWithGridSpan(sourceCell, span), height > 1 ? 'restart' : null)
  const mergedContinuation = cellXmlWithVMerge(
    cellXmlWithGridSpan(docxCellXmlWithText(sourceCell, ''), span),
    'continue',
  )

  const edits = targetRows.map((layout, rowOffset) => {
    const before = layout.cells.slice(0, columnStart - 1).map((cell) => cell.cell.xml).join('')
    const after = layout.cells.slice(columnEnd).map((cell) => cell.cell.xml).join('')
    const merged = rowOffset === 0 ? mergedTop : mergedContinuation
    return {
      at: layout.row.start,
      end: layout.row.end,
      xml: docxRowXmlWithCells(layout.row.xml, before + merged + after),
    }
  })
  let next = tableXml
  for (const edit of edits.sort((a, b) => b.at - a.at)) {
    next = next.slice(0, edit.at) + edit.xml + next.slice(edit.end)
  }
  return { xml: next, rows: height, columns: span }
}

function docxTableXmlWithColumn(
  tableXml: string,
  targetColumn: number,
  position: 'before' | 'after',
  values: string[],
): string {
  const globalStart = 0
  const gridCols = tableGridColumnsOf(tableXml)
  if (targetColumn < 1 || targetColumn > gridCols.length) {
    throw new Error(`表格只有 ${gridCols.length} 列，没有第 ${targetColumn} 列`)
  }

  const rows: XmlSegment[] = []
  let pos = globalStart
  while (pos < tableXml.length) {
    const start = findOpen(tableXml, 'w:tr', pos)
    if (start < 0) break
    const end = matchingClose(tableXml, start, 'w:tr')
    rows.push({ start, end, xml: tableXml.slice(start, end) })
    pos = end
  }
  if (rows.length === 0) throw new Error('表格没有数据行')

  const edits: Array<{ at: number; xml: string }> = []
  const targetGridCol = gridCols[targetColumn - 1]
  edits.push({
    at: position === 'before' ? targetGridCol.start : targetGridCol.end,
    xml: targetGridCol.xml,
  })

  rows.forEach((row, rowIndex) => {
    const cells: XmlSegment[] = []
    let cellPos = row.start
    while (cellPos < row.end) {
      const start = findOpen(tableXml, 'w:tc', cellPos)
      if (start < 0 || start >= row.end) break
      const end = matchingClose(tableXml, start, 'w:tc')
      cells.push({ start, end, xml: tableXml.slice(start, end) })
      cellPos = end
    }
    if (cells.some((cell) => /<w:(gridSpan|vMerge|hMerge)\b/i.test(cell.xml))) {
      throw new Error('表格包含合并单元格，列插入暂不支持；请先用 action=split 拆分合并单元格')
    }
    if (cells.length !== gridCols.length) {
      throw new Error(`表格第 ${rowIndex + 1} 行有 ${cells.length} 个单元格，与 ${gridCols.length} 列不一致`)
    }
    const targetCell = cells[targetColumn - 1]
    const cloned = docxCellXmlWithText(targetCell.xml, values[rowIndex] ?? '')
    edits.push({
      at: position === 'before' ? targetCell.start : targetCell.end,
      xml: cloned,
    })
  })

  let next = tableXml
  for (const edit of edits.sort((a, b) => b.at - a.at)) {
    next = next.slice(0, edit.at) + edit.xml + next.slice(edit.at)
  }
  return next
}

export function insertDocxTable(buffer: Buffer, options: OfficeDocxTableInsertOptions): OfficeDocxTableInsertResult {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(new Uint8Array(buffer))
  } catch {
    throw new Error('docx 文件不是有效的 Office Open XML 压缩包')
  }
  const documentBytes = files['word/document.xml']
  if (!documentBytes) throw new Error('docx 缺少 word/document.xml')
  const documentXml = new TextDecoder().decode(documentBytes)
  const position = options.position ?? 'after'
  const rowMatch = /^t(\d+)-r(\d+)$/i.exec(options.elementId)
  const columnMatch = /^t(\d+)-c(\d+)$/i.exec(options.elementId)
  if (!rowMatch && !columnMatch) throw new Error(`无法识别的 docx 表格 ID: ${options.elementId}`)
  const tableOrdinal = Number.parseInt((rowMatch ?? columnMatch)![1], 10)
  const table = bodyChildSegments(documentXml).filter((item) => item.kind === 'table')[tableOrdinal - 1]?.segment
  if (!table) throw new Error(`文档中没有表格 t${tableOrdinal}`)

  if (rowMatch) {
    const rowOrdinal = Number.parseInt(rowMatch[2], 10)
    const row = nthNestedSegment(table.xml, 'w:tr', rowOrdinal)
    if (!row) throw new Error(`表格 t${tableOrdinal} 没有第 ${rowOrdinal} 行`)
    const values = options.text.split('\t')
    const nextRowXml = docxRowXmlWithValues(row.xml, values)
    const at = table.start + (position === 'before' ? row.start : row.end)
    const nextDocumentXml = documentXml.slice(0, at) + nextRowXml + documentXml.slice(at)
    files['word/document.xml'] = new TextEncoder().encode(nextDocumentXml)
    return {
      buffer: Buffer.from(zipSync(files, { level: 6 })),
      elementId: options.elementId,
      kind: 'table_row',
      position,
      insertedValues: values,
    }
  }

  const targetColumn = Number.parseInt(columnMatch![2], 10)
  const values = options.text === '' ? [] : options.text.replace(/\r\n?/g, '\n').split('\n')
  const nextTableXml = docxTableXmlWithColumn(table.xml, targetColumn, position, values)
  const nextDocumentXml = documentXml.slice(0, table.start) + nextTableXml + documentXml.slice(table.end)
  files['word/document.xml'] = new TextEncoder().encode(nextDocumentXml)
  return {
    buffer: Buffer.from(zipSync(files, { level: 6 })),
    elementId: options.elementId,
    kind: 'table_column',
    position,
    insertedValues: values,
  }
}

export interface OfficeDocxTableDeleteOptions {
  /** `tN-rN` 删除行，或 `tN-cN` 删除列。 */
  elementId: string
}

export interface OfficeDocxTableDeleteResult {
  buffer: Buffer
  elementId: string
  kind: 'table_row' | 'table_column'
  deletedRow?: number
  deletedColumn?: number
  remainingRows: number
  remainingColumns: number
}

export function deleteDocxTable(buffer: Buffer, options: OfficeDocxTableDeleteOptions): OfficeDocxTableDeleteResult {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(new Uint8Array(buffer))
  } catch {
    throw new Error('docx 文件不是有效的 Office Open XML 压缩包')
  }
  const documentBytes = files['word/document.xml']
  if (!documentBytes) throw new Error('docx 缺少 word/document.xml')
  const documentXml = new TextDecoder().decode(documentBytes)
  const rowMatch = /^t(\d+)-r(\d+)$/i.exec(options.elementId)
  const columnMatch = /^t(\d+)-c(\d+)$/i.exec(options.elementId)
  if (!rowMatch && !columnMatch) throw new Error(`无法识别的 docx 表格 ID: ${options.elementId}`)
  const tableOrdinal = Number.parseInt((rowMatch ?? columnMatch)![1], 10)
  const table = bodyChildSegments(documentXml).filter((item) => item.kind === 'table')[tableOrdinal - 1]?.segment
  if (!table) throw new Error(`文档中没有表格 t${tableOrdinal}`)

  const gridCols = tableGridColumnsOf(table.xml)
  const layouts = tableRowLayoutsOf(table.xml, gridCols.length)
  if (rowMatch) {
    const rowOrdinal = Number.parseInt(rowMatch[2], 10)
    if (rowOrdinal < 1 || rowOrdinal > layouts.length) {
      throw new Error(`表格 t${tableOrdinal} 没有第 ${rowOrdinal} 行`)
    }
    if (layouts.length <= 1) throw new Error('表格只有 1 行，不能删除最后一行')
    const target = layouts[rowOrdinal - 1]
    const nextRow = layouts[rowOrdinal]
    const edits: Array<{ at: number; end: number; xml?: string }> = [
      { at: table.start + target.row.start, end: table.start + target.row.end },
    ]
    if (nextRow) {
      target.cells
        .filter((cell) => cell.vMerge === 'restart')
        .forEach((cell) => {
          const continuation = nextRow.cells.find(
            (candidate) =>
              candidate.vMerge === 'continue' &&
              candidate.startColumn === cell.startColumn &&
              candidate.endColumn === cell.endColumn,
          )
          if (!continuation) return
          edits.push({
            at: table.start + continuation.cell.start,
            end: table.start + continuation.cell.end,
            xml: cellXmlWithVMerge(cell.cell.xml, 'restart'),
          })
        })
    }
    let nextDocumentXml = documentXml
    for (const edit of edits.sort((a, b) => b.at - a.at)) {
      nextDocumentXml = nextDocumentXml.slice(0, edit.at) + (edit.xml ?? '') + nextDocumentXml.slice(edit.end)
    }
    files['word/document.xml'] = new TextEncoder().encode(nextDocumentXml)
    return {
      buffer: Buffer.from(zipSync(files, { level: 6 })),
      elementId: options.elementId,
      kind: 'table_row',
      deletedRow: rowOrdinal,
      remainingRows: layouts.length - 1,
      remainingColumns: gridCols.length,
    }
  }

  const targetColumn = Number.parseInt(columnMatch![2], 10)
  if (targetColumn < 1 || targetColumn > gridCols.length) {
    throw new Error(`表格 t${tableOrdinal} 只有 ${gridCols.length} 列，没有第 ${targetColumn} 列`)
  }
  if (gridCols.length <= 1) throw new Error('表格只有 1 列，不能删除最后一列')
  if (layouts.some((layout) => layout.cells.some((cell) => cell.hMerge))) {
    throw new Error('表格包含旧式 hMerge 横向合并，列删除暂不支持；请先在 Word 中转换为 gridSpan')
  }
  const edits: Array<{ at: number; end: number; xml?: string }> = [
    { at: table.start + gridCols[targetColumn - 1].start, end: table.start + gridCols[targetColumn - 1].end },
  ]
  layouts.forEach((layout, rowIndex) => {
    const cell = layout.cells.find((candidate) => candidate.startColumn <= targetColumn && candidate.endColumn >= targetColumn)
    if (!cell) throw new Error(`表格第 ${rowIndex + 1} 行没有覆盖第 ${targetColumn} 个网格列`)
    const edit = {
      at: table.start + cell.cell.start,
      end: table.start + cell.cell.end,
      xml: cell.span > 1 ? cellXmlWithGridSpan(cell.cell.xml, cell.span - 1) : undefined,
    }
    edits.push(edit)
  })
  let nextDocumentXml = documentXml
  for (const edit of edits.sort((a, b) => b.at - a.at)) {
    nextDocumentXml = nextDocumentXml.slice(0, edit.at) + (edit.xml ?? '') + nextDocumentXml.slice(edit.end)
  }
  files['word/document.xml'] = new TextEncoder().encode(nextDocumentXml)
  return {
    buffer: Buffer.from(zipSync(files, { level: 6 })),
    elementId: options.elementId,
    kind: 'table_column',
    deletedColumn: targetColumn,
    remainingRows: layouts.length,
    remainingColumns: gridCols.length - 1,
  }
}

export interface OfficeDocxTableSplitOptions {
  /** 目标表格 `tN`。 */
  elementId: string
}

export interface OfficeDocxTableSplitResult {
  buffer: Buffer
  elementId: string
  kind: 'table_split'
  splitCells: number
  remainingRows: number
  remainingColumns: number
}

export function splitDocxTableMergedCells(
  buffer: Buffer,
  options: OfficeDocxTableSplitOptions,
): OfficeDocxTableSplitResult {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(new Uint8Array(buffer))
  } catch {
    throw new Error('docx 文件不是有效的 Office Open XML 压缩包')
  }
  const documentBytes = files['word/document.xml']
  if (!documentBytes) throw new Error('docx 缺少 word/document.xml')
  const documentXml = new TextDecoder().decode(documentBytes)
  const match = /^t(\d+)$/i.exec(options.elementId.trim())
  if (!match) throw new Error(`无法识别的表格 ID: ${options.elementId}；拆分合并单元格请用 tN`)
  const tableOrdinal = Number.parseInt(match[1], 10)
  const table = bodyChildSegments(documentXml).filter((item) => item.kind === 'table')[tableOrdinal - 1]?.segment
  if (!table) throw new Error(`文档中没有表格 t${tableOrdinal}`)
  const result = splitTableXmlMerged(table.xml)
  const nextDocumentXml = documentXml.slice(0, table.start) + result.xml + documentXml.slice(table.end)
  files['word/document.xml'] = new TextEncoder().encode(nextDocumentXml)
  return {
    buffer: Buffer.from(zipSync(files, { level: 6 })),
    elementId: options.elementId,
    kind: 'table_split',
    splitCells: result.splitCells,
    remainingRows: tableRowsOf(result.xml).length,
    remainingColumns: tableGridColumnsOf(result.xml).length,
  }
}

export interface OfficeDocxTableMergeOptions {
  /** 合并范围 `tN-rA-cA:tN-rB-cB`。 */
  range: string
}

export interface OfficeDocxTableMergeResult {
  buffer: Buffer
  elementId: string
  kind: 'table_merge'
  mergedRows: number
  mergedColumns: number
  remainingRows: number
  remainingColumns: number
}

export function mergeDocxTableCells(buffer: Buffer, options: OfficeDocxTableMergeOptions): OfficeDocxTableMergeResult {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(new Uint8Array(buffer))
  } catch {
    throw new Error('docx 文件不是有效的 Office Open XML 压缩包')
  }
  const documentBytes = files['word/document.xml']
  if (!documentBytes) throw new Error('docx 缺少 word/document.xml')
  const documentXml = new TextDecoder().decode(documentBytes)
  const range = options.range.trim()
  const match = /^t(\d+)-r(\d+)-c(\d+):t(\d+)-r(\d+)-c(\d+)$/i.exec(range)
  if (!match) throw new Error(`无法识别的合并范围: ${range}；请用 tN-rA-cA:tN-rB-cB`)
  if (match[1] !== match[4]) throw new Error('合并范围必须位于同一张表格')
  const tableOrdinal = Number.parseInt(match[1], 10)
  const table = bodyChildSegments(documentXml).filter((item) => item.kind === 'table')[tableOrdinal - 1]?.segment
  if (!table) throw new Error(`文档中没有表格 t${tableOrdinal}`)
  const result = mergeTableXmlCells(table.xml, range)
  const nextDocumentXml = documentXml.slice(0, table.start) + result.xml + documentXml.slice(table.end)
  files['word/document.xml'] = new TextEncoder().encode(nextDocumentXml)
  return {
    buffer: Buffer.from(zipSync(files, { level: 6 })),
    elementId: range,
    kind: 'table_merge',
    mergedRows: result.rows,
    mergedColumns: result.columns,
    remainingRows: tableRowsOf(result.xml).length,
    remainingColumns: tableGridColumnsOf(result.xml).length,
  }
}

/* ---------------- docx 范围读取：完整文本、run 级格式和表格结构 ---------------- */

function runBooleanProperty(rprXml: string, tag: string): boolean {
  const match = new RegExp(`<w:${tag}\\b([^>]*?)(?:/>|>)`, 'i').exec(rprXml)
  if (!match) return false
  const value = /w:val="([^"]*)"/i.exec(match[1])?.[1]?.toLowerCase()
  if (value === undefined) return true
  return value === '1' || value === 'true' || value === 'on'
}

function runFormatOf(runXml: string): OfficeRunFormat {
  const rprMatch = /<w:rPr\b[^>]*>[\s\S]*?<\/w:rPr>/i.exec(runXml)
  const rpr = rprMatch?.[0] ?? ''
  const underlineMatch = /<w:u\b([^>]*?)(?:\/>|>)/i.exec(rpr)
  const underlineValue = underlineMatch ? /w:val="([^"]*)"/i.exec(underlineMatch[1])?.[1] ?? 'single' : undefined
  const color = /<w:color\b[^>]*w:val="([^"]*)"/i.exec(rpr)?.[1]
  const size = /<w:sz\b[^>]*w:val="([^"]*)"/i.exec(rpr)?.[1]
  const fontMatch = /<w:rFonts\b([^>]*?)\/?>/i.exec(rpr)
  const fontAttributes = fontMatch?.[1] ?? ''
  const fontFamily =
    /w:eastAsia="([^"]*)"/i.exec(fontAttributes)?.[1] ??
    /w:ascii="([^"]*)"/i.exec(fontAttributes)?.[1] ??
    /w:hAnsi="([^"]*)"/i.exec(fontAttributes)?.[1]
  const style = /<w:rStyle\b[^>]*w:val="([^"]*)"/i.exec(rpr)?.[1]
  return {
    bold: runBooleanProperty(rpr, 'b'),
    italic: runBooleanProperty(rpr, 'i'),
    ...(underlineValue && underlineValue !== 'none' ? { underline: underlineValue } : {}),
    ...(color ? { color: color.toUpperCase() } : {}),
    ...(size && Number.isFinite(Number(size)) ? { fontSize: Number(size) / 2 } : {}),
    ...(fontFamily ? { fontFamily } : {}),
    ...(style ? { style } : {}),
  }
}

function runRangesOf(xml: string): OfficeReadRangeRun[] {
  const runs: OfficeReadRangeRun[] = []
  let pos = 0
  let offset = 0
  while (pos < xml.length) {
    const start = findOpen(xml, 'w:r', pos)
    if (start < 0) break
    const end = matchingClose(xml, start, 'w:r')
    const runXml = xml.slice(start, end)
    if (/<w:(t|br|tab)\b/i.test(runXml)) {
      const text = textOfXml(runXml)
      runs.push({ text, start: offset, end: offset + text.length, format: runFormatOf(runXml) })
      offset += text.length
    }
    pos = end
  }
  return runs
}

function sliceRuns(runs: OfficeReadRangeRun[], start: number, end: number): OfficeReadRangeRun[] {
  const result: OfficeReadRangeRun[] = []
  for (const run of runs) {
    const from = Math.max(start, run.start)
    const to = Math.min(end, run.end)
    if (to <= from) continue
    result.push({
      text: run.text.slice(from - run.start, to - run.start),
      start: from,
      end: to,
      format: { ...run.format },
    })
  }
  return result
}

function paragraphFormatOf(paragraphXml: string): OfficeParagraphFormat {
  const pprMatch = /<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>/i.exec(paragraphXml)
  const ppr = pprMatch?.[0] ?? ''
  const style = /<w:pStyle\b[^>]*w:val="([^"]*)"/i.exec(ppr)?.[1] ?? ''
  const align = /<w:jc\b[^>]*w:val="([^"]*)"/i.exec(ppr)?.[1]
  const spacingMatch = /<w:spacing\b([^>]*?)\/?>/i.exec(ppr)
  const spacingAttributes = spacingMatch?.[1] ?? ''
  const line = /w:line="([^"]*)"/i.exec(spacingAttributes)?.[1]
  const lineRule = /w:lineRule="([^"]*)"/i.exec(spacingAttributes)?.[1]
  const before = /w:before="([^"]*)"/i.exec(spacingAttributes)?.[1]
  const after = /w:after="([^"]*)"/i.exec(spacingAttributes)?.[1]
  return {
    style,
    ...(align ? { align } : {}),
    ...(line && Number.isFinite(Number(line)) && (lineRule === undefined || lineRule === 'auto')
      ? { lineSpacing: Number(line) / 240 }
      : {}),
    ...(before && Number.isFinite(Number(before)) ? { spaceBefore: Number(before) / 20 } : {}),
    ...(after && Number.isFinite(Number(after)) ? { spaceAfter: Number(after) / 20 } : {}),
  }
}

function normalizeRangeOffsets(options: OfficeReadRangeOptions, totalLength: number): { start: number; end: number } {
  const rawStart = options.start ?? 0
  const rawEnd = options.end ?? totalLength
  if (!Number.isInteger(rawStart) || !Number.isInteger(rawEnd)) {
    throw new Error('start/end 必须是整数偏移')
  }
  if (rawStart < 0 || rawEnd < rawStart || rawEnd > totalLength) {
    throw new Error(`文本范围必须在 0 到 ${totalLength} 之间，且 start 不能大于 end`)
  }
  return { start: rawStart, end: rawEnd }
}

function textOfCells(cells: XmlSegment[], separator: string): { text: string; runs: OfficeReadRangeRun[] } {
  let text = ''
  const runs: OfficeReadRangeRun[] = []
  cells.forEach((cell, index) => {
    if (index > 0) text += separator
    const cellText = textOfXml(cell.xml)
    const base = text.length
    for (const run of runRangesOf(cell.xml)) {
      runs.push({ ...run, start: base + run.start, end: base + run.end })
    }
    text += cellText
  })
  return { text, runs }
}

function tableCellsOfRow(tableXml: string, row: XmlSegment): XmlSegment[] {
  const cells: XmlSegment[] = []
  let pos = row.start
  while (pos < row.end) {
    const start = findOpen(tableXml, 'w:tc', pos)
    if (start < 0 || start >= row.end) break
    const end = matchingClose(tableXml, start, 'w:tc')
    cells.push({ start, end, xml: tableXml.slice(start, end) })
    pos = end
  }
  return cells
}

function tableRowsOf(tableXml: string): XmlSegment[] {
  const rows: XmlSegment[] = []
  let pos = 0
  while (pos < tableXml.length) {
    const start = findOpen(tableXml, 'w:tr', pos)
    if (start < 0) break
    const end = matchingClose(tableXml, start, 'w:tr')
    rows.push({ start, end, xml: tableXml.slice(start, end) })
    pos = end
  }
  return rows
}

export function readDocxRange(buffer: Buffer, options: OfficeReadRangeOptions): OfficeReadRangeResult {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(new Uint8Array(buffer))
  } catch {
    throw new Error('docx 文件不是有效的 Office Open XML 压缩包')
  }
  const documentBytes = files['word/document.xml']
  if (!documentBytes) throw new Error('docx 缺少 word/document.xml')
  const documentXml = new TextDecoder().decode(documentBytes)
  const elementId = options.elementId.trim()
  const paragraphMatch = /^p(\d+)$/i.exec(elementId)
  if (paragraphMatch) {
    const segment = bodyChildSegments(documentXml).filter((item) => item.kind === 'paragraph')[Number.parseInt(paragraphMatch[1], 10) - 1]?.segment
    if (!segment) throw new Error(`文档中没有段落 ${elementId}`)
    const totalText = textOfXml(segment.xml)
    const range = normalizeRangeOffsets(options, totalText.length)
    return {
      kind: 'docx',
      elementId,
      elementKind: 'paragraph',
      text: totalText.slice(range.start, range.end),
      start: range.start,
      end: range.end,
      totalLength: totalText.length,
      runs: sliceRuns(runRangesOf(segment.xml), range.start, range.end),
      paragraph: paragraphFormatOf(segment.xml),
    }
  }

  const tableMatch = /^t(\d+)(?:-r(\d+)|-c(\d+)|-r(\d+)-c(\d+))?$/i.exec(elementId)
  if (!tableMatch) throw new Error(`无法识别的元素 ID: ${elementId}；支持 pN、tN、tN-rN、tN-cN、tN-rN-cN`)
  const tableOrdinal = Number.parseInt(tableMatch[1], 10)
  const tableSegment = bodyChildSegments(documentXml).filter((item) => item.kind === 'table')[tableOrdinal - 1]?.segment
  if (!tableSegment) throw new Error(`文档中没有表格 t${tableOrdinal}`)
  const tableId = `t${tableOrdinal}`

  if (tableMatch[4] && tableMatch[5]) {
    const rowOrdinal = Number.parseInt(tableMatch[4], 10)
    const columnOrdinal = Number.parseInt(tableMatch[5], 10)
    const target = locateElementSegment(documentXml, `t${tableOrdinal}-r${rowOrdinal}-c${columnOrdinal}`)
    const totalText = textOfXml(target.segment.xml)
    const range = normalizeRangeOffsets(options, totalText.length)
    return {
      kind: 'docx',
      elementId,
      elementKind: 'table_cell',
      text: totalText.slice(range.start, range.end),
      start: range.start,
      end: range.end,
      totalLength: totalText.length,
      runs: sliceRuns(runRangesOf(target.segment.xml), range.start, range.end),
    }
  }

  if (options.start !== undefined || options.end !== undefined) {
    throw new Error('start/end 只支持 pN 或 tN-rN-cN；读取整张表/行/列时请省略')
  }

  if (tableMatch[2]) {
    const rowOrdinal = Number.parseInt(tableMatch[2], 10)
    const row = nthNestedSegment(tableSegment.xml, 'w:tr', rowOrdinal)
    if (!row) throw new Error(`表格 ${tableId} 没有第 ${rowOrdinal} 行`)
    const cells = tableCellsOfRow(tableSegment.xml, row)
    const { text, runs } = textOfCells(cells, '\t')
    const data: OfficeTableRow[] = [
      {
        index: rowOrdinal,
        cells: cells.map((cell, index) => ({
          id: `${tableId}-r${rowOrdinal}-c${index + 1}`,
          text: textOfXml(cell.xml).trim(),
        })),
      },
    ]
    return {
      kind: 'docx',
      elementId,
      elementKind: 'table_row',
      text,
      start: 0,
      end: text.length,
      totalLength: text.length,
      runs,
      table: { id: tableId, rows: 1, columns: cells.length, data },
    }
  }

  if (tableMatch[3]) {
    const columnOrdinal = Number.parseInt(tableMatch[3], 10)
    const rows = tableRowsOf(tableSegment.xml)
    const cells: XmlSegment[] = []
    const data: OfficeTableRow[] = []
    rows.forEach((row, rowIndex) => {
      const rowCells = tableCellsOfRow(tableSegment.xml, row)
      const target = rowCells[columnOrdinal - 1]
      if (!target) throw new Error(`表格 ${tableId} 第 ${rowIndex + 1} 行没有第 ${columnOrdinal} 列`)
      cells.push(target)
      data.push({
        index: rowIndex + 1,
        cells: [{ id: `${tableId}-r${rowIndex + 1}-c${columnOrdinal}`, text: textOfXml(target.xml).trim() }],
      })
    })
    const { text, runs } = textOfCells(cells, '\n')
    return {
      kind: 'docx',
      elementId,
      elementKind: 'table_column',
      text,
      start: 0,
      end: text.length,
      totalLength: text.length,
      runs,
      table: { id: tableId, rows: data.length, columns: 1, data },
    }
  }

  const parsed = tableOfXml(tableSegment.xml, tableOrdinal - 1, true)
  const data = parsed.rowsData ?? parsed.preview
  const rows = tableRowsOf(tableSegment.xml)
  let text = ''
  const runs: OfficeReadRangeRun[] = []
  rows.forEach((row, rowIndex) => {
    if (rowIndex > 0) text += '\n'
    const rowText = textOfCells(tableCellsOfRow(tableSegment.xml, row), '\t')
    const base = text.length
    runs.push(...rowText.runs.map((run) => ({ ...run, start: base + run.start, end: base + run.end })))
    text += rowText.text
  })
  return {
    kind: 'docx',
    elementId,
    elementKind: 'table',
    text,
    start: 0,
    end: text.length,
    totalLength: text.length,
    runs,
    table: { id: tableId, rows: parsed.rows, columns: parsed.columns, data },
  }
}

/* ---------------- docx 格式、批注：只改目标元素，保留其余 XML ---------------- */

const UNDERLINE_VALUES = new Set([
  'single',
  'double',
  'thick',
  'dotted',
  'dottedHeavy',
  'dash',
  'dashedHeavy',
  'dashLong',
  'dashLongHeavy',
  'dotDash',
  'dotDashHeavy',
  'dotDotDash',
  'dotDotDashHeavy',
  'wave',
  'wavyHeavy',
  'wavyDouble',
  'none',
])

const HIGHLIGHT_VALUES = new Set([
  'yellow',
  'green',
  'cyan',
  'magenta',
  'blue',
  'red',
  'darkBlue',
  'darkCyan',
  'darkGreen',
  'darkMagenta',
  'darkRed',
  'darkYellow',
  'gray',
  'lightGray',
  'black',
  'white',
  'none',
])

const RPR_ORDER: Record<string, number> = {
  rStyle: 1,
  rFonts: 2,
  b: 3,
  bCs: 4,
  i: 5,
  iCs: 6,
  caps: 7,
  smallCaps: 8,
  strike: 9,
  dstrike: 10,
  outline: 11,
  shadow: 12,
  emboss: 13,
  imprint: 14,
  noProof: 15,
  snapToGrid: 16,
  vanish: 17,
  webHidden: 18,
  color: 19,
  spacing: 20,
  w: 21,
  kern: 22,
  position: 23,
  sz: 24,
  szCs: 25,
  highlight: 26,
  u: 27,
  effect: 28,
  bdr: 29,
  shd: 30,
  fitText: 31,
  vertAlign: 32,
  rtl: 33,
  cs: 34,
  em: 35,
  lang: 36,
  eastAsianLayout: 37,
  specVanish: 38,
  oMath: 39,
}

const PPR_ORDER: Record<string, number> = {
  pStyle: 1,
  keepNext: 2,
  keepLines: 3,
  pageBreakBefore: 4,
  framePr: 5,
  widowControl: 6,
  numPr: 7,
  suppressLineNumbers: 8,
  pBdr: 9,
  shd: 10,
  tabs: 11,
  suppressAutoHyphens: 12,
  kinsoku: 13,
  wordWrap: 14,
  overflowPunct: 15,
  topLinePunct: 16,
  autoSpaceDE: 17,
  autoSpaceDN: 18,
  bidi: 19,
  adjustRightInd: 20,
  snapToGrid: 21,
  spacing: 22,
  ind: 23,
  contextualSpacing: 24,
  mirrorIndents: 25,
  suppressOverlap: 26,
  jc: 27,
  textDirection: 28,
  textAlignment: 29,
  textboxTightWrap: 30,
  outlineLvl: 31,
  divId: 32,
  cnfStyle: 33,
  rPr: 34,
  sectPr: 35,
  pPrChange: 36,
}

export interface OfficeFormatOptions {
  /** `pN` 或 `tN-rN-cN`。 */
  elementId: string
  bold?: boolean
  italic?: boolean
  underline?: boolean | string
  /** 6 位十六进制，例如 FF0000。 */
  color?: string
  /** OnlyOffice/Word 高亮色名，例如 yellow；none 表示清除。 */
  highlight?: string
  /** 字号（磅），内部转换为 OOXML 的半磅值。 */
  fontSize?: number
  /** 字体族名称，例如 宋体、Arial。 */
  fontFamily?: string
  /** 段落对齐：left / center / right / justify。 */
  align?: string
  /** 行距倍数，1 到 3，例如 1.5。 */
  lineSpacing?: number
  /** 段前间距（磅）。 */
  spaceBefore?: number
  /** 段后间距（磅）。 */
  spaceAfter?: number
}

export interface OfficeFormatResult {
  buffer: Buffer
  elementId: string
  kind: 'paragraph' | 'table_cell'
  applied: string[]
  runCount: number
}

function removeXmlTag(xml: string, tag: string): string {
  const selfClosing = new RegExp(`<${tag}\\b[^>]*/>`, 'gi')
  const paired = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi')
  return xml.replace(paired, '').replace(selfClosing, '')
}

function formatProperties(options: OfficeFormatOptions): Array<{ tag: string; xml: string }> {
  const result: Array<{ tag: string; xml: string }> = []
  if (options.bold === true) result.push({ tag: 'b', xml: '<w:b/><w:bCs/>' })
  if (options.italic === true) result.push({ tag: 'i', xml: '<w:i/><w:iCs/>' })
  if (options.underline !== undefined && options.underline !== false) {
    const value = options.underline === true ? 'single' : String(options.underline)
    if (!UNDERLINE_VALUES.has(value)) throw new Error(`不支持的 underline: ${value}`)
    result.push({ tag: 'u', xml: `<w:u w:val="${encodeXmlText(value)}"/>` })
  }
  if (options.color !== undefined) {
    const color = options.color.trim().replace(/^#/, '')
    if (!/^[0-9a-f]{6}$/i.test(color)) throw new Error('color 必须是 6 位十六进制，例如 FF0000')
    result.push({ tag: 'color', xml: `<w:color w:val="${color.toUpperCase()}"/>` })
  }
  if (options.highlight !== undefined) {
    const highlight = options.highlight.trim()
    if (!HIGHLIGHT_VALUES.has(highlight)) {
      throw new Error(`不支持的 highlight: ${highlight}`)
    }
    if (highlight !== 'none') result.push({ tag: 'highlight', xml: `<w:highlight w:val="${highlight}"/>` })
  }
  if (options.fontSize !== undefined) {
    if (!Number.isFinite(options.fontSize) || options.fontSize < 1 || options.fontSize > 300) {
      throw new Error('fontSize 必须在 1 到 300 磅之间')
    }
    const halfPoints = Math.round(options.fontSize * 2)
    result.push({ tag: 'sz', xml: `<w:sz w:val="${halfPoints}"/><w:szCs w:val="${halfPoints}"/>` })
  }
  if (options.fontFamily !== undefined) {
    const fontFamily = options.fontFamily.trim()
    if (!fontFamily) throw new Error('fontFamily 不能为空')
    if (fontFamily.length > 200 || /[<>"]/.test(fontFamily)) throw new Error('fontFamily 含非法字符')
    const escaped = encodeXmlText(fontFamily)
    result.push({
      tag: 'rFonts',
      xml: `<w:rFonts w:ascii="${escaped}" w:hAnsi="${escaped}" w:eastAsia="${escaped}" w:cs="${escaped}"/>`,
    })
  }
  return result
}

function rprTokens(xml: string): Array<{ tag: string; start: number; end: number }> {
  const tokens: Array<{ tag: string; start: number; end: number }> = []
  const re = /<w:([A-Za-z0-9]+)\b[^>]*?(?:\/>|>[\s\S]*?<\/w:\1>)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) {
    tokens.push({ tag: match[1], start: match.index, end: match.index + match[0].length })
  }
  return tokens
}

function insertRprProperty(inner: string, tag: string, xml: string): string {
  const rank = RPR_ORDER[tag] ?? 100
  const tokens = rprTokens(inner)
  const before = tokens.find((token) => (RPR_ORDER[token.tag] ?? 100) > rank)
  if (before) return `${inner.slice(0, before.start)}${xml}${inner.slice(before.start)}`
  return inner + xml
}

function insertPprProperty(inner: string, tag: string, xml: string): string {
  const rank = PPR_ORDER[tag] ?? 100
  const tokens = rprTokens(inner)
  const before = tokens.find((token) => (PPR_ORDER[token.tag] ?? 100) > rank)
  if (before) return `${inner.slice(0, before.start)}${xml}${inner.slice(before.start)}`
  return inner + xml
}

const ALIGN_VALUES = new Set(['left', 'center', 'right', 'both', 'justify', 'distribute'])

function paragraphSpacingXml(inner: string, options: OfficeFormatOptions): string | undefined {
  if (options.lineSpacing === undefined && options.spaceBefore === undefined && options.spaceAfter === undefined) {
    return undefined
  }
  if (options.lineSpacing !== undefined && (!Number.isFinite(options.lineSpacing) || options.lineSpacing < 1 || options.lineSpacing > 3)) {
    throw new Error('lineSpacing 必须在 1 到 3 之间')
  }
  for (const [name, value] of [
    ['spaceBefore', options.spaceBefore],
    ['spaceAfter', options.spaceAfter],
  ] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 300)) {
      throw new Error(`${name} 必须在 0 到 300 磅之间`)
    }
  }
  const existing = /<w:spacing\b([^>]*)\/>/i.exec(inner) ?? /<w:spacing\b([^>]*)>[\s\S]*?<\/w:spacing>/i.exec(inner)
  const attrs = new Map<string, string>()
  if (existing) {
    for (const match of existing[1].matchAll(/([A-Za-z0-9:]+)="([^"]*)"/g)) attrs.set(match[1], match[2])
  }
  if (options.lineSpacing !== undefined) {
    attrs.set('w:line', String(Math.round(options.lineSpacing * 240)))
    attrs.set('w:lineRule', 'auto')
  }
  if (options.spaceBefore !== undefined) attrs.set('w:before', String(Math.round(options.spaceBefore * 20)))
  if (options.spaceAfter !== undefined) attrs.set('w:after', String(Math.round(options.spaceAfter * 20)))
  return `<w:spacing ${[...attrs].map(([name, value]) => `${name}="${encodeXmlText(value)}"`).join(' ')}/>`
}

function applyParagraphProperties(paragraphXml: string, options: OfficeFormatOptions): string {
  const hasSpacing =
    options.lineSpacing !== undefined || options.spaceBefore !== undefined || options.spaceAfter !== undefined
  const align = options.align?.trim().toLowerCase()
  if (align !== undefined && !ALIGN_VALUES.has(align)) {
    throw new Error(`不支持的 align: ${options.align}`)
  }
  if (!hasSpacing && align === undefined) return paragraphXml
  const build = (inner: string): string => {
    let next = inner
    if (hasSpacing) {
      const spacing = paragraphSpacingXml(next, options)!
      next = removeXmlTag(next, 'w:spacing')
      next = insertPprProperty(next, 'spacing', spacing)
    }
    if (align !== undefined) {
      next = removeXmlTag(next, 'w:jc')
      next = insertPprProperty(next, 'jc', `<w:jc w:val="${align === 'justify' ? 'both' : align}"/>`)
    }
    return next
  }
  const pPrOpen = findOpen(paragraphXml, 'w:pPr', 0)
  if (pPrOpen < 0) {
    const pOpen = findOpen(paragraphXml, 'w:p', 0)
    if (pOpen < 0) return paragraphXml
    const at = paragraphXml.indexOf('>', pOpen) + 1
    return paragraphXml.slice(0, at) + `<w:pPr>${build('')}</w:pPr>` + paragraphXml.slice(at)
  }
  const pPrOpenEnd = paragraphXml.indexOf('>', pPrOpen) + 1
  if (paragraphXml.slice(pPrOpen, pPrOpenEnd).trimEnd().endsWith('/>')) {
    return (
      paragraphXml.slice(0, pPrOpen) +
      paragraphXml.slice(pPrOpen, pPrOpenEnd).replace(/\/>$/, '>') +
      build('') +
      '</w:pPr>' +
      paragraphXml.slice(pPrOpenEnd)
    )
  }
  const pPrEnd = matchingClose(paragraphXml, pPrOpen, 'w:pPr')
  return paragraphXml.slice(0, pPrOpenEnd) + build(paragraphXml.slice(pPrOpenEnd, pPrEnd - '</w:pPr>'.length)) + paragraphXml.slice(pPrEnd - '</w:pPr>'.length)
}

function applyParagraphPropertiesToXml(xml: string, options: OfficeFormatOptions): string {
  let result = xml
  const segments: Array<{ start: number; end: number }> = []
  let pos = 0
  while (pos < result.length) {
    const start = findOpen(result, 'w:p', pos)
    if (start < 0) break
    const end = matchingClose(result, start, 'w:p')
    segments.push({ start, end })
    pos = end
  }
  for (const segment of segments.reverse()) {
    result = result.slice(0, segment.start) + applyParagraphProperties(result.slice(segment.start, segment.end), options) + result.slice(segment.end)
  }
  return result
}

function formatRprInner(inner: string, options: OfficeFormatOptions, fragments: Array<{ tag: string; xml: string }>): string {
  let result = inner
  if (options.bold !== undefined) {
    result = removeXmlTag(result, 'w:b')
    result = removeXmlTag(result, 'w:bCs')
  }
  if (options.italic !== undefined) {
    result = removeXmlTag(result, 'w:i')
    result = removeXmlTag(result, 'w:iCs')
  }
  if (options.underline !== undefined) result = removeXmlTag(result, 'w:u')
  if (options.color !== undefined) result = removeXmlTag(result, 'w:color')
  if (options.highlight !== undefined) result = removeXmlTag(result, 'w:highlight')
  if (options.fontSize !== undefined) {
    result = removeXmlTag(result, 'w:sz')
    result = removeXmlTag(result, 'w:szCs')
  }
  if (options.fontFamily !== undefined) result = removeXmlTag(result, 'w:rFonts')
  for (const fragment of fragments) result = insertRprProperty(result, fragment.tag, fragment.xml)
  return result
}

function rprXml(fragments: Array<{ tag: string; xml: string }>, options: OfficeFormatOptions): string {
  return `<w:rPr>${formatRprInner('', options, fragments)}</w:rPr>`
}

function applyRunFormatting(runXml: string, options: OfficeFormatOptions, fragments: Array<{ tag: string; xml: string }>): string {
  const selfClosing = /<w:rPr\b[^>]*\/>/i.exec(runXml)
  if (selfClosing) {
    const open = selfClosing[0].replace(/\/>$/, '>')
    return runXml.slice(0, selfClosing.index) + open + formatRprInner('', options, fragments) + '</w:rPr>' + runXml.slice(selfClosing.index + selfClosing[0].length)
  }
  const open = /<w:rPr\b[^>]*>/i.exec(runXml)
  if (open) {
    const start = open.index + open[0].length
    const close = runXml.indexOf('</w:rPr>', start)
    if (close < 0) throw new Error('docx run 的 rPr 结构不完整')
    return runXml.slice(0, start) + formatRprInner(runXml.slice(start, close), options, fragments) + runXml.slice(close)
  }
  const runOpen = findOpen(runXml, 'w:r', 0)
  if (runOpen < 0) return runXml
  const at = runXml.indexOf('>', runOpen) + 1
  return runXml.slice(0, at) + rprXml(fragments, options) + runXml.slice(at)
}

function applyParagraphMarkFormatting(paragraphXml: string, options: OfficeFormatOptions, fragments: Array<{ tag: string; xml: string }>): string {
  const pPrOpen = findOpen(paragraphXml, 'w:pPr', 0)
  const markRpr = rprXml(fragments, options)
  if (pPrOpen < 0) {
    const pOpen = findOpen(paragraphXml, 'w:p', 0)
    if (pOpen < 0) return paragraphXml
    const at = paragraphXml.indexOf('>', pOpen) + 1
    return paragraphXml.slice(0, at) + `<w:pPr>${markRpr}</w:pPr>` + paragraphXml.slice(at)
  }
  const pPrOpenEnd = paragraphXml.indexOf('>', pPrOpen) + 1
  const pPrOpenTag = paragraphXml.slice(pPrOpen, pPrOpenEnd)
  if (pPrOpenTag.trimEnd().endsWith('/>')) {
    return paragraphXml.slice(0, pPrOpen) + pPrOpenTag.replace(/\/>$/, '>') + markRpr + '</w:pPr>' + paragraphXml.slice(pPrOpenEnd)
  }
  const pPrEnd = matchingClose(paragraphXml, pPrOpen, 'w:pPr')
  const pPrXml = paragraphXml.slice(pPrOpen, pPrEnd)
  const selfClosingRpr = /<w:rPr\b[^>]*\/>/i.exec(pPrXml)
  if (selfClosingRpr) {
    const start = pPrOpen + selfClosingRpr.index
    return (
      paragraphXml.slice(0, start) +
      `<w:rPr>${formatRprInner('', options, fragments)}</w:rPr>` +
      paragraphXml.slice(start + selfClosingRpr[0].length)
    )
  }
  const runRprOpen = /<w:rPr\b[^>]*>/i.exec(pPrXml)
  if (runRprOpen) {
    const start = pPrOpen + runRprOpen.index + runRprOpen[0].length
    const close = paragraphXml.indexOf('</w:rPr>', start)
    if (close < 0 || close > pPrEnd) throw new Error('docx 段落标记的 rPr 结构不完整')
    return (
      paragraphXml.slice(0, start) +
      formatRprInner(paragraphXml.slice(start, close), options, fragments) +
      paragraphXml.slice(close)
    )
  }
  return paragraphXml.slice(0, pPrEnd - '</w:pPr>'.length) + markRpr + paragraphXml.slice(pPrEnd - '</w:pPr>'.length)
}

function textRunSegments(xml: string): Array<{ start: number; end: number }> {
  const result: Array<{ start: number; end: number }> = []
  let pos = 0
  while (pos < xml.length) {
    const start = findOpen(xml, 'w:r', pos)
    if (start < 0) break
    const end = matchingClose(xml, start, 'w:r')
    if (end <= start) break
    const runXml = xml.slice(start, end)
    if (/<w:(t|br|tab)\b/i.test(runXml)) result.push({ start, end })
    pos = end
  }
  return result
}

function validateFormatOptions(options: OfficeFormatOptions): string[] {
  const applied: string[] = []
  if (options.bold !== undefined) applied.push(options.bold ? 'bold' : 'bold-off')
  if (options.italic !== undefined) applied.push(options.italic ? 'italic' : 'italic-off')
  if (options.underline !== undefined) applied.push(options.underline === false ? 'underline-off' : 'underline')
  if (options.color !== undefined) applied.push('color')
  if (options.highlight !== undefined) applied.push(options.highlight === 'none' ? 'highlight-off' : 'highlight')
  if (options.fontSize !== undefined) applied.push('fontSize')
  if (options.fontFamily !== undefined) applied.push('fontFamily')
  if (options.align !== undefined) applied.push('align')
  if (options.lineSpacing !== undefined) applied.push('lineSpacing')
  if (options.spaceBefore !== undefined) applied.push('spaceBefore')
  if (options.spaceAfter !== undefined) applied.push('spaceAfter')
  if (applied.length === 0) throw new Error('至少指定一个格式属性')
  return applied
}

export function formatDocxText(buffer: Buffer, options: OfficeFormatOptions): OfficeFormatResult {
  const applied = validateFormatOptions(options)
  const fragments = formatProperties(options)
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(new Uint8Array(buffer))
  } catch {
    throw new Error('docx 文件不是有效的 Office Open XML 压缩包')
  }
  const documentBytes = files['word/document.xml']
  if (!documentBytes) throw new Error('docx 缺少 word/document.xml')
  const documentXml = new TextDecoder().decode(documentBytes)
  const { segment, kind } = locateElementSegment(documentXml, options.elementId)
  let segmentXml = segment.xml
  if (kind === 'paragraph') {
    segmentXml = applyParagraphProperties(segmentXml, options)
    segmentXml = applyParagraphMarkFormatting(segmentXml, options, fragments)
  } else {
    segmentXml = applyParagraphPropertiesToXml(segmentXml, options)
  }
  let runCount = 0
  for (const run of textRunSegments(segmentXml).reverse()) {
    const nextRun = applyRunFormatting(segmentXml.slice(run.start, run.end), options, fragments)
    if (nextRun !== segmentXml.slice(run.start, run.end)) runCount += 1
    segmentXml = segmentXml.slice(0, run.start) + nextRun + segmentXml.slice(run.end)
  }
  const nextDocumentXml = documentXml.slice(0, segment.start) + segmentXml + documentXml.slice(segment.end)
  files['word/document.xml'] = new TextEncoder().encode(nextDocumentXml)
  return {
    buffer: Buffer.from(zipSync(files, { level: 6 })),
    elementId: options.elementId,
    kind,
    applied,
    runCount,
  }
}

/* ---------------- docx 批注：comments.xml + document.xml 范围标记 ---------------- */

export interface OfficeDocxRewriteOptions extends OfficeFormatOptions {
  /** 新的整段文本；会覆盖目标元素当前全部可见文本。 */
  newText: string
}

export interface OfficeDocxRewriteResult extends OfficeReplaceResult {
  /** 本次实际写入的格式属性。 */
  applied: string[]
  /** 受统一格式影响的 run 数量。 */
  runCount: number
}

export function replaceDocxText(buffer: Buffer, options: OfficeReplaceOptions): OfficeReplaceResult {
  return replaceDocxTextCore(buffer, options, false)
}

function replaceDocxTextCore(
  buffer: Buffer,
  options: OfficeReplaceOptions,
  allowCrossRun: boolean,
): OfficeReplaceResult {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(new Uint8Array(buffer))
  } catch {
    throw new Error('docx 文件不是有效的 Office Open XML 压缩包')
  }
  const documentBytes = files['word/document.xml']
  if (!documentBytes) throw new Error('docx 缺少 word/document.xml')
  const documentXml = new TextDecoder().decode(documentBytes)
  const { segment, kind } = locateElementSegment(documentXml, options.elementId)
  const nodes = textNodesOf(segment.xml)
  const nodeText = nodes.map((node) => node.text).join('')
  const visibleText = nodeText.trim()
  const baseOffset = nodeText.indexOf(visibleText)
  let start = 0
  let end = visibleText.length
  let replacements = 1
  let replacementText = options.newText

  if (options.oldText !== undefined) {
    const oldText = options.oldText
    if (!oldText) throw new Error('oldText 不能为空；要替换整段请省略 oldText')
    const matches: number[] = []
    let from = 0
    while (from <= visibleText.length) {
      const found = visibleText.indexOf(oldText, from)
      if (found < 0) break
      matches.push(found)
      from = found + Math.max(1, oldText.length)
    }
    if (matches.length === 0) {
      throw new Error(`目标 ${options.elementId} 中没有找到 oldText: ${oldText}`)
    }
    const occurrence = options.occurrence ?? 1
    if (occurrence === 0) {
      replacements = matches.length
    } else {
      if (occurrence < 1 || occurrence > matches.length) {
        throw new Error(`目标 ${options.elementId} 中 oldText 命中 ${matches.length} 次，occurrence=${occurrence} 超出范围`)
      }
      if (matches.length > 1 && options.occurrence === undefined) {
        throw new Error(`目标 ${options.elementId} 中 oldText 命中 ${matches.length} 次，请指定 occurrence（1 起，0 表示全部）`)
      }
      start = matches[occurrence - 1]
      end = start + oldText.length
    }
    if (occurrence === 0) {
      start = matches[matches.length - 1]
      end = start + oldText.length
    }
  } else if (visibleText.length === 0) {
    start = 0
    end = 0
  } else {
    // 省略 oldText 时保留新旧文本的公共前缀和后缀，只替换真正变化的中段，
    // 避免把多 run 段落整段塞进第一个 run、误把正文继承成标题/加粗格式。
    let prefix = 0
    const maxPrefix = Math.min(visibleText.length, options.newText.length)
    while (prefix < maxPrefix && visibleText[prefix] === options.newText[prefix]) prefix += 1
    let suffix = 0
    const maxSuffix = Math.min(visibleText.length - prefix, options.newText.length - prefix)
    while (
      suffix < maxSuffix &&
      visibleText[visibleText.length - 1 - suffix] === options.newText[options.newText.length - 1 - suffix]
    ) {
      suffix += 1
    }
    start = prefix
    end = visibleText.length - suffix
    replacementText = options.newText.slice(prefix, options.newText.length - suffix)
  }

  if (baseOffset < 0) throw new Error(`目标 ${options.elementId} 的文本偏移异常`)
  if (options.occurrence !== 0 && !allowCrossRun) {
    assertSingleRunFormat(
      options.elementId,
      segment.xml,
      nodes,
      baseOffset + start,
      baseOffset + end,
    )
  }
  let changed = false
  if (options.trackChanges) {
    if (options.occurrence === 0) throw new Error('修订写入暂不支持 occurrence=0；请逐处替换')
    const author = (options.author ?? 'EAB Agent').trim() || 'EAB Agent'
    const tracked = trackedReplaceInSegment(
      segment.xml,
      baseOffset + start,
      baseOffset + end,
      replacementText,
      author,
      new Date().toISOString(),
    )
    segment.xml = tracked.xml
    changed = tracked.revisions > 0
  } else if (options.oldText !== undefined && options.occurrence === 0) {
    const matches: number[] = []
    let from = 0
    while (from <= visibleText.length) {
      const found = visibleText.indexOf(options.oldText, from)
      if (found < 0) break
      matches.push(found)
      from = found + Math.max(1, options.oldText.length)
    }
    // 从后往前替换，避免前面的长度变化影响后面的偏移。
    for (const match of [...matches].reverse()) {
      if (!allowCrossRun) {
        assertSingleRunFormat(
          options.elementId,
          segment.xml,
          nodes,
          baseOffset + match,
          baseOffset + match + options.oldText.length,
        )
      }
      changed = applyReplacement(nodes, baseOffset + match, baseOffset + match + options.oldText.length, options.newText) || changed
    }
  } else if (visibleText.length === 0 && nodes.length === 0) {
    segment.xml = insertTextRun(segment.xml, options.newText, kind)
    changed = options.newText.length > 0
  } else {
    changed = applyReplacement(nodes, baseOffset + start, baseOffset + end, replacementText)
  }

  if (!changed) throw new Error(`目标 ${options.elementId} 没有产生文本变化`)
  let replacedXml = ''
  if (options.trackChanges) {
    replacedXml = segment.xml
  } else {
    let cursor = 0
    for (const node of nodes) {
      replacedXml += segment.xml.slice(cursor, node.start)
      replacedXml += serializeTextNode(node, node.text)
      cursor = node.end
    }
    replacedXml += segment.xml.slice(cursor)
  }
  const nextDocumentXml = documentXml.slice(0, segment.start) + replacedXml + documentXml.slice(segment.end)
  files['word/document.xml'] = new TextEncoder().encode(nextDocumentXml)
  const nextText = textOfXml(replacedXml).trim()
  return {
    buffer: Buffer.from(zipSync(files, { level: 6 })),
    elementId: options.elementId,
    kind,
    previousText: visibleText,
    nextText,
    replacements,
    ...(options.trackChanges ? { tracked: true } : {}),
  }
}

/**
 * 整段重写并统一格式。仅供显式要求“整段重写 + 统一格式”的专用工具调用；
 * 普通局部替换仍走 replaceDocxText，跨多种 run 格式时继续拒绝。
 */
export function rewriteDocxElementText(
  buffer: Buffer,
  options: OfficeDocxRewriteOptions,
): OfficeDocxRewriteResult {
  const read = readDocxRange(buffer, { elementId: options.elementId })
  if (read.elementKind !== 'paragraph' && read.elementKind !== 'table_cell') {
    throw new Error('整段重写只支持段落或表格单元格，不支持整表/整行/整列')
  }
  let nextBuffer = buffer
  let replacements = 0
  if (read.text !== options.newText) {
    const replaced = replaceDocxTextCore(
      buffer,
      { elementId: options.elementId, newText: options.newText },
      true,
    )
    nextBuffer = replaced.buffer
    replacements = 1
  }
  const formatted = formatDocxText(nextBuffer, options)
  return {
    buffer: formatted.buffer,
    elementId: options.elementId,
    kind: read.elementKind,
    previousText: read.text,
    nextText: options.newText,
    replacements,
    applied: formatted.applied,
    runCount: formatted.runCount,
  }
}

