/**
 * XLSX（.xlsx）工作表 / 单元格级读取、查找、插入、格式与批注。
 * 只改指定单元格 / 行列的文本与样式节点，保留其余 XML 与其他内容不动。
 */
import { unzipSync, zipSync } from 'fflate'
import { decodeXmlText, encodeXmlText, xmlAttr as xlsxAttr } from './office-xml.js'

/* ---------------- xlsx：工作表 / 单元格级读取与局部修改 ---------------- */

export interface OfficeXlsxCell {
  id: string
  address: string
  row: number
  column: number
  text: string
  /** true 表示单元格是公式；text 是缓存结果，公式内容需从 newText 以 = 开头改写。 */
  formula?: boolean
}

export interface OfficeXlsxSheet {
  id: string
  name: string
  rows: number
  columns: number
  cellCount: number
  cells: OfficeXlsxCell[]
  truncated: boolean
}

export interface OfficeXlsxOutline {
  fileName: string
  sheetCount: number
  sheets: OfficeXlsxSheet[]
  truncated: boolean
}

export interface OfficeXlsxMatch {
  elementId: string
  sheetId: string
  sheetName: string
  address: string
  row: number
  column: number
  text: string
  formula?: boolean
  start: number
  end: number
  context: string
}

export interface OfficeXlsxReplaceOptions {
  /** `sN-rN-cN`，来自 office.find；N 是工作表序号、行号、列号（均从 1 开始）。 */
  elementId: string
  oldText?: string
  newText: string
  occurrence?: number
}

export interface OfficeXlsxReplaceResult {
  buffer: Buffer
  elementId: string
  kind: 'sheet_cell'
  previousText: string
  nextText: string
  replacements: number
}

interface XlsxSheetRef {
  id: string
  name: string
  path: string
}

interface XlsxCellRef extends OfficeXlsxCell {
  /** 单元格在工作表 XML 中的原始片段和位置，仅替换时使用。 */
  xml: string
  attrs: string
  type: string
  formula: boolean
  start: number
  end: number
}

interface XlsxPackage {
  files: Record<string, Uint8Array>
  sheets: XlsxSheetRef[]
  sharedStrings: string[]
}

function xlsxTextFragment(xml: string): string {
  const parts: string[] = []
  const re = /<t\b[^>]*>([\s\S]*?)<\/t>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) parts.push(decodeXmlText(match[1]))
  return parts.join('')
}

function xlsxInnerTag(xml: string, tag: string): string {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i')
  const match = re.exec(xml)
  return match ? decodeXmlText(match[1]) : ''
}

/** workbook.xml.rels 里的 Target 是相对 xl/ 的路径；统一成 zip 内路径。 */
function xlsxTargetPath(target: string): string {
  const clean = target.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!clean) return ''
  if (clean.startsWith('xl/')) return clean
  const parts = clean.split('/').filter(Boolean)
  const out = ['xl']
  for (const part of parts) {
    if (part === '..') out.pop()
    else if (part !== '.') out.push(part)
  }
  return out.join('/')
}

function xlsxColumnNumber(letters: string): number {
  let result = 0
  for (const char of letters.toUpperCase()) result = result * 26 + (char.charCodeAt(0) - 64)
  return result
}

function xlsxRefOfCell(address: string): { row: number; column: number } | null {
  const match = /^([A-Z]+)(\d+)$/i.exec(address.trim())
  if (!match) return null
  return { row: Number.parseInt(match[2], 10), column: xlsxColumnNumber(match[1]) }
}

function xlsxParseSharedStrings(files: Record<string, Uint8Array>): string[] {
  const bytes = files['xl/sharedStrings.xml']
  if (!bytes) return []
  const xml = new TextDecoder().decode(bytes)
  const result: string[] = []
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) result.push(xlsxTextFragment(match[1]))
  return result
}

function xlsxParseSheets(files: Record<string, Uint8Array>, workbookXml: string): XlsxSheetRef[] {
  const relsXml = files['xl/_rels/workbook.xml.rels']
    ? new TextDecoder().decode(files['xl/_rels/workbook.xml.rels'])
    : ''
  const relTargets = new Map<string, string>()
  const relRe = /<Relationship\b([^>]*)\/?>/gi
  let relMatch: RegExpExecArray | null
  while ((relMatch = relRe.exec(relsXml))) {
    const id = xlsxAttr(relMatch[1], 'Id')
    const target = xlsxAttr(relMatch[1], 'Target')
    if (id && target) relTargets.set(id, xlsxTargetPath(target))
  }

  const sheets: XlsxSheetRef[] = []
  const sheetRe = /<sheet\b([^>]*)\/?>/gi
  let sheetMatch: RegExpExecArray | null
  while ((sheetMatch = sheetRe.exec(workbookXml))) {
    const name = xlsxAttr(sheetMatch[1], 'name') || `Sheet${sheets.length + 1}`
    const rid = xlsxAttr(sheetMatch[1], 'r:id')
    const fallback = `xl/worksheets/sheet${sheets.length + 1}.xml`
    const path = (rid && relTargets.get(rid)) || fallback
    sheets.push({ id: `s${sheets.length + 1}`, name, path })
  }
  return sheets
}

function xlsxOpenPackage(buffer: Buffer): XlsxPackage {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(new Uint8Array(buffer))
  } catch {
    throw new Error('xlsx 文件不是有效的 Office Open XML 压缩包')
  }
  const workbookBytes = files['xl/workbook.xml']
  if (!workbookBytes) throw new Error('xlsx 缺少 xl/workbook.xml')
  const workbookXml = new TextDecoder().decode(workbookBytes)
  const sheets = xlsxParseSheets(files, workbookXml)
  if (sheets.length === 0) throw new Error('xlsx 中没有工作表')
  return {
    files,
    sheets,
    sharedStrings: xlsxParseSharedStrings(files),
  }
}

function xlsxCellText(type: string, innerXml: string, sharedStrings: string[]): string {
  if (type === 's') {
    const index = Number.parseInt(xlsxInnerTag(innerXml, 'v'), 10)
    return Number.isFinite(index) ? (sharedStrings[index] ?? '') : ''
  }
  if (type === 'inlineStr') return xlsxTextFragment(innerXml)
  return xlsxInnerTag(innerXml, 'v')
}

function xlsxParseCells(
  sheetXml: string,
  sheetIndex: number,
  sharedStrings: string[],
): XlsxCellRef[] {
  const cells: XlsxCellRef[] = []
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi
  let match: RegExpExecArray | null
  while ((match = cellRe.exec(sheetXml))) {
    const attrs = match[1] ?? ''
    const address = xlsxAttr(attrs, 'r')
    const position = xlsxRefOfCell(address)
    if (!position) continue
    const innerXml = match[2] ?? ''
    const type = xlsxAttr(attrs, 't')
    cells.push({
      id: `s${sheetIndex}-r${position.row}-c${position.column}`,
      address,
      row: position.row,
      column: position.column,
      text: xlsxCellText(type, innerXml, sharedStrings),
      xml: match[0],
      attrs,
      type,
      formula: /<f\b/i.test(innerXml),
      start: match.index,
      end: match.index + match[0].length,
    })
  }
  return cells
}

function xlsxLoadSheets(
  pkg: XlsxPackage,
): Array<{ ref: XlsxSheetRef; cells: XlsxCellRef[] }> {
  return pkg.sheets.map((ref, index) => {
    const bytes = pkg.files[ref.path]
    const sheetXml = bytes ? new TextDecoder().decode(bytes) : ''
    return { ref, cells: xlsxParseCells(sheetXml, index + 1, pkg.sharedStrings) }
  })
}

export function readXlsxOutline(buffer: Buffer, maxCells = 200): OfficeXlsxOutline {
  const pkg = xlsxOpenPackage(buffer)
  const limit = Math.max(1, Math.min(1000, maxCells))
  const sheetsData = xlsxLoadSheets(pkg)
  const totalCells = sheetsData.reduce((sum, item) => sum + item.cells.length, 0)
  let remaining = limit
  const sheets = sheetsData.map(({ ref, cells }) => {
    const shown = cells.slice(0, Math.max(0, remaining))
    remaining -= shown.length
    return {
      id: ref.id,
      name: ref.name,
      rows: cells.reduce((max, cell) => Math.max(max, cell.row), 0),
      columns: cells.reduce((max, cell) => Math.max(max, cell.column), 0),
      cellCount: cells.length,
      cells: shown.map((cell) => ({
        id: cell.id,
        address: cell.address,
        row: cell.row,
        column: cell.column,
        text: cell.text,
        formula: cell.formula,
      })),
      truncated: shown.length < cells.length,
    }
  })
  return {
    fileName: '',
    sheetCount: sheets.length,
    sheets,
    truncated: totalCells > limit,
  }
}

export function findInXlsx(
  buffer: Buffer,
  query: string,
  options: { regex?: boolean; limit?: number } = {},
): OfficeXlsxMatch[] {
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

  const pkg = xlsxOpenPackage(buffer)
  const matches: OfficeXlsxMatch[] = []
  for (const { ref, cells } of xlsxLoadSheets(pkg)) {
    for (const cell of cells) {
      matcher.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = matcher.exec(cell.text))) {
        const start = match.index
        const end = start + match[0].length
        matches.push({
          elementId: cell.id,
          sheetId: ref.id,
          sheetName: ref.name,
          address: cell.address,
          row: cell.row,
          column: cell.column,
          text: cell.text,
          formula: cell.formula,
          start,
          end,
          context: cell.text.slice(Math.max(0, start - 40), Math.min(cell.text.length, end + 40)),
        })
        if (matches.length >= limit) return matches
        if (match[0].length === 0) matcher.lastIndex += 1
      }
    }
  }
  return matches
}

function xlsxReplaceValue(
  text: string,
  oldText: string | undefined,
  newText: string,
  occurrence: number | undefined,
): { nextText: string; replacements: number } {
  if (oldText === undefined) return { nextText: newText, replacements: 1 }
  if (!oldText) throw new Error('oldText 不能为空；要替换整个单元格请省略 oldText')
  const matches: number[] = []
  let from = 0
  while (from <= text.length) {
    const found = text.indexOf(oldText, from)
    if (found < 0) break
    matches.push(found)
    from = found + Math.max(1, oldText.length)
  }
  if (matches.length === 0) throw new Error(`目标单元格中没有找到 oldText: ${oldText}`)
  const selected = occurrence ?? 1
  if (selected === 0) {
    return { nextText: text.split(oldText).join(newText), replacements: matches.length }
  }
  if (selected < 1 || selected > matches.length) {
    throw new Error(`目标单元格中 oldText 命中 ${matches.length} 次，occurrence=${selected} 超出范围`)
  }
  if (matches.length > 1 && occurrence === undefined) {
    throw new Error(`目标单元格中 oldText 命中 ${matches.length} 次，请指定 occurrence（1 起，0 表示全部）`)
  }
  const start = matches[selected - 1]
  return {
    nextText: `${text.slice(0, start)}${newText}${text.slice(start + oldText.length)}`,
    replacements: 1,
  }
}

function xlsxColumnLetters(column: number): string {
  let value = Math.max(1, Math.floor(column))
  let letters = ''
  while (value > 0) {
    const remainder = (value - 1) % 26
    letters = String.fromCharCode(65 + remainder) + letters
    value = Math.floor((value - 1) / 26)
  }
  return letters
}

function xlsxNumericText(text: string): boolean {
  const trimmed = text.trim()
  return trimmed !== '' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)
}

function xlsxCellXmlForAddress(address: string, text: string): string {
  if (xlsxNumericText(text)) {
    return `<c r="${address}"><v>${encodeXmlText(text.trim())}</v></c>`
  }
  const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : ''
  return `<c r="${address}" t="inlineStr"><is><t${preserve}>${encodeXmlText(text)}</t></is></c>`
}

/** 把空单元格插到目标行；行按列号有序，缺失行按行号插入，保持工作表行顺序。 */
function xlsxInsertCellXml(
  sheetXml: string,
  sheetIndex: number,
  row: number,
  column: number,
  cellXml: string,
  sharedStrings: string[],
): string {
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/gi
  let rowMatch: RegExpExecArray | null
  let insertAt = -1
  while ((rowMatch = rowRe.exec(sheetXml))) {
    const rowNumber = Number.parseInt(xlsxAttr(rowMatch[1] ?? '', 'r'), 10)
    if (rowNumber !== row) {
      // 目标行不存在时，必须插到第一个更大行号之前，不能一律追加到 sheetData 末尾。
      if (Number.isFinite(rowNumber) && rowNumber > row) insertAt = rowMatch.index
      if (insertAt >= 0) break
      continue
    }
    const rowXml = rowMatch[0]
    if (/\/\s*>$/.test(rowXml.trim())) {
      const openTag = rowXml.replace(/\/\s*>$/, '>')
      const replacement = `${openTag}${cellXml}</row>`
      return `${sheetXml.slice(0, rowMatch.index)}${replacement}${sheetXml.slice(rowMatch.index + rowXml.length)}`
    }
    const inner = rowMatch[2] ?? ''
    const existing = xlsxParseCells(inner, sheetIndex, sharedStrings)
    const next = existing.find((item) => item.column > column)
    const offset = next ? next.start : inner.length
    const nextInner = `${inner.slice(0, offset)}${cellXml}${inner.slice(offset)}`
    const openEnd = rowXml.indexOf('>') + 1
    const closeStart = rowXml.lastIndexOf('</row>')
    const replacement = `${rowXml.slice(0, openEnd)}${nextInner}${rowXml.slice(closeStart)}`
    return `${sheetXml.slice(0, rowMatch.index)}${replacement}${sheetXml.slice(rowMatch.index + rowXml.length)}`
  }

  const sheetEnd = sheetXml.lastIndexOf('</sheetData>')
  if (sheetEnd < 0) throw new Error('xlsx 工作表缺少 sheetData，无法写入空单元格')
  const rowXml = `<row r="${row}">${cellXml}</row>`
  const offset = insertAt >= 0 ? insertAt : sheetEnd
  return `${sheetXml.slice(0, offset)}${rowXml}${sheetXml.slice(offset)}`
}

function xlsxCellXmlWithText(cell: XlsxCellRef, text: string): string {
  if (cell.formula) {
    const formula = text.trim()
    if (!formula.startsWith('=')) {
      throw new Error(`目标单元格 ${cell.address} 含公式；如要改公式请让 newText 以 = 开头，避免把公式静默改成静态值`)
    }
    const attrs = cell.attrs.replace(/\s*\/$/, '')
    return `<c${attrs}><f>${encodeXmlText(formula.slice(1))}</f></c>`
  }
  const attrs = cell.attrs
    .replace(/\s+t\s*=\s*"[^"]*"/i, '')
    .replace(/\s*\/$/, '')
  if (xlsxNumericText(text) && cell.type !== 's' && cell.type !== 'inlineStr' && cell.type !== 'str') {
    return `<c${attrs}><v>${encodeXmlText(text.trim())}</v></c>`
  }
  const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : ''
  if (cell.type === 'str') {
    return `<c${attrs} t="str"><v>${encodeXmlText(text)}</v></c>`
  }
  return `<c${attrs} t="inlineStr"><is><t${preserve}>${encodeXmlText(text)}</t></is></c>`
}

export function replaceXlsxCellText(
  buffer: Buffer,
  options: OfficeXlsxReplaceOptions,
): OfficeXlsxReplaceResult {
  const refMatch = /^s(\d+)-r(\d+)-c(\d+)$/i.exec(options.elementId)
  if (!refMatch) throw new Error(`无法识别的 xlsx 单元格 ID: ${options.elementId}`)
  const sheetIndex = Number.parseInt(refMatch[1], 10)
  const row = Number.parseInt(refMatch[2], 10)
  const column = Number.parseInt(refMatch[3], 10)
  const pkg = xlsxOpenPackage(buffer)
  const sheet = pkg.sheets[sheetIndex - 1]
  if (!sheet) throw new Error(`xlsx 中没有工作表 s${sheetIndex}`)
  const bytes = pkg.files[sheet.path]
  if (!bytes) throw new Error(`xlsx 缺少工作表文件 ${sheet.path}`)
  const sheetXml = new TextDecoder().decode(bytes)
  const cells = xlsxParseCells(sheetXml, sheetIndex, pkg.sharedStrings)
  const cell = cells.find((item) => item.row === row && item.column === column)

  if (!cell) {
    if (options.oldText !== undefined) {
      throw new Error(`工作表 ${sheet.name} 的 ${xlsxColumnLetters(column)}${row} 是空单元格，不能按 oldText 局部替换；请省略 oldText 写入整格`)
    }
    const address = `${xlsxColumnLetters(column)}${row}`
    const nextCellXml = xlsxCellXmlForAddress(address, options.newText)
    const nextSheetXml = xlsxInsertCellXml(
      sheetXml,
      sheetIndex,
      row,
      column,
      nextCellXml,
      pkg.sharedStrings,
    )
    pkg.files[sheet.path] = new TextEncoder().encode(nextSheetXml)
    return {
      buffer: Buffer.from(zipSync(pkg.files, { level: 6 })),
      elementId: options.elementId,
      kind: 'sheet_cell',
      previousText: '',
      nextText: options.newText,
      replacements: 1,
    }
  }

  const { nextText, replacements } = xlsxReplaceValue(
    cell.text,
    options.oldText,
    options.newText,
    options.occurrence,
  )
  if (nextText === cell.text) throw new Error(`目标单元格 ${options.elementId} 没有产生文本变化`)
  const nextCellXml = xlsxCellXmlWithText(cell, nextText)
  const nextSheetXml = `${sheetXml.slice(0, cell.start)}${nextCellXml}${sheetXml.slice(cell.end)}`
  pkg.files[sheet.path] = new TextEncoder().encode(nextSheetXml)
  return {
    buffer: Buffer.from(zipSync(pkg.files, { level: 6 })),
    elementId: options.elementId,
    kind: 'sheet_cell',
    previousText: cell.text,
    nextText,
    replacements,
  }
}

export interface OfficeXlsxInsertOptions {
  /** `sN-rN` 或 `sN-rN-cN`；行号来自 office.read_outline / office.find。 */
  elementId: string
  text: string
  position?: 'before' | 'after'
}

export interface OfficeXlsxInsertResult {
  buffer: Buffer
  elementId: string
  kind: 'sheet_row'
  insertedRow: number
  insertedValues: string[]
}

function xlsxShiftRangeRef(
  ref: string,
  rowInsertAt: number | null,
  columnInsertAt: number | null,
): string {
  const match = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/i.exec(ref.trim())
  if (!match) return ref
  const startColumn = xlsxColumnNumber(match[1])
  const startRow = Number.parseInt(match[2], 10)
  const endColumn = match[3] ? xlsxColumnNumber(match[3]) : startColumn
  const endRow = match[4] ? Number.parseInt(match[4], 10) : startRow
  const nextStartColumn = startColumn + (columnInsertAt !== null && startColumn >= columnInsertAt ? 1 : 0)
  const nextEndColumn = endColumn + (columnInsertAt !== null && endColumn >= columnInsertAt ? 1 : 0)
  const nextStartRow = startRow + (rowInsertAt !== null && startRow >= rowInsertAt ? 1 : 0)
  const nextEndRow = endRow + (rowInsertAt !== null && endRow >= rowInsertAt ? 1 : 0)
  const start = `${xlsxColumnLetters(nextStartColumn)}${nextStartRow}`
  const end = `${xlsxColumnLetters(nextEndColumn)}${nextEndRow}`
  return match[3] || match[4] ? `${start}:${end}` : start
}

function xlsxShiftRowXml(rowXml: string, row: number, insertAt: number): string {
  const openMatch = /^<row\b([^>]*?)(\/?)>/i.exec(rowXml)
  if (!openMatch) return rowXml
  const attrs = openMatch[1].replace(/\br\s*=\s*"\d+"/i, `r="${row + 1}"`)
  if (openMatch[2] === '/') return `<row${attrs}/>`
  const inner = rowXml.slice(openMatch[0].length, rowXml.lastIndexOf('</row>'))
  const shiftedInner = inner.replace(
    /(<c\b[^>]*?\br\s*=\s*")([A-Z]+)(\d+)(")/gi,
    (whole, prefix: string, column: string, cellRow: string, quote: string) => {
      const nextRow = Number.parseInt(cellRow, 10)
      return nextRow >= insertAt ? `${prefix}${column}${nextRow + 1}${quote}` : whole
    },
  )
  return `<row${attrs}>${shiftedInner}</row>`
}

export function insertXlsxRow(
  buffer: Buffer,
  options: OfficeXlsxInsertOptions,
): OfficeXlsxInsertResult {
  const refMatch = /^s(\d+)-r(\d+)(?:-c\d+)?$/i.exec(options.elementId)
  if (!refMatch) throw new Error(`无法识别的 xlsx 行 ID: ${options.elementId}`)
  if (options.position && options.position !== 'before' && options.position !== 'after') {
    throw new Error('position 只能是 before 或 after')
  }
  const sheetIndex = Number.parseInt(refMatch[1], 10)
  const targetRow = Number.parseInt(refMatch[2], 10)
  const pkg = xlsxOpenPackage(buffer)
  const sheet = pkg.sheets[sheetIndex - 1]
  if (!sheet) throw new Error(`xlsx 中没有工作表 s${sheetIndex}`)
  const bytes = pkg.files[sheet.path]
  if (!bytes) throw new Error(`xlsx 缺少工作表文件 ${sheet.path}`)
  const sheetXml = new TextDecoder().decode(bytes)
  if (/<f\b/i.test(sheetXml)) {
    throw new Error('工作表包含公式，结构插入会移动公式引用；请先在 Excel 中处理，或用 office.replace 按行号写入缺失行')
  }
  if (/<(dataValidations|conditionalFormatting|tableParts|hyperlinks)\b/i.test(sheetXml)) {
    throw new Error('工作表包含数据验证、条件格式、表格或超链接，结构插入暂不支持，避免引用失效')
  }

  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/gi
  const rows: Array<{ start: number; end: number; row: number; xml: string }> = []
  let rowMatch: RegExpExecArray | null
  while ((rowMatch = rowRe.exec(sheetXml))) {
    const row = Number.parseInt(xlsxAttr(rowMatch[1] ?? '', 'r'), 10)
    if (!Number.isFinite(row) || row < 1) throw new Error('工作表存在缺少行号的 row，无法安全插入')
    rows.push({
      start: rowMatch.index,
      end: rowMatch.index + rowMatch[0].length,
      row,
      xml: rowMatch[0],
    })
  }
  const exists = rows.some((row) => row.row === targetRow)
  const insertAt = exists && options.position !== 'before' ? targetRow + 1 : targetRow
  if (insertAt < 1) throw new Error('插入行号必须从 1 开始')

  const values = options.text === '' ? [] : options.text.split('\t')
  const cells = values
    .map((value, index) => {
      if (value === '') return ''
      const address = `${xlsxColumnLetters(index + 1)}${insertAt}`
      if (xlsxNumericText(value)) return `<c r="${address}"><v>${encodeXmlText(value.trim())}</v></c>`
      const preserve = /^\s|\s$/.test(value) ? ' xml:space="preserve"' : ''
      return `<c r="${address}" t="inlineStr"><is><t${preserve}>${encodeXmlText(value)}</t></is></c>`
    })
    .join('')
  const newRowXml = cells ? `<row r="${insertAt}">${cells}</row>` : `<row r="${insertAt}"/>`

  let output = ''
  let cursor = 0
  let inserted = false
  for (const row of rows) {
    output += sheetXml.slice(cursor, row.start)
    if (!inserted && row.row >= insertAt) {
      output += newRowXml
      inserted = true
    }
    output += row.row >= insertAt ? xlsxShiftRowXml(row.xml, row.row, insertAt) : row.xml
    cursor = row.end
  }
  if (!inserted) {
    const sheetDataEnd = sheetXml.lastIndexOf('</sheetData>')
    if (sheetDataEnd < 0) throw new Error('xlsx 工作表缺少 sheetData，无法插入行')
    output += sheetXml.slice(cursor, sheetDataEnd) + newRowXml
    cursor = sheetDataEnd
  }
  output += sheetXml.slice(cursor)

  output = output.replace(
    /(<dimension\b[^>]*\bref=")([^"]+)(")/i,
    (_whole, prefix: string, ref: string, suffix: string) => `${prefix}${xlsxShiftRangeRef(ref, insertAt, null)}${suffix}`,
  )
  output = output.replace(
    /(<mergeCell\b[^>]*\bref=")([^"]+)(")/gi,
    (_whole, prefix: string, ref: string, suffix: string) => `${prefix}${xlsxShiftRangeRef(ref, insertAt, null)}${suffix}`,
  )
  output = output.replace(
    /(<autoFilter\b[^>]*\bref=")([^"]+)(")/i,
    (_whole, prefix: string, ref: string, suffix: string) => `${prefix}${xlsxShiftRangeRef(ref, insertAt, null)}${suffix}`,
  )

  pkg.files[sheet.path] = new TextEncoder().encode(output)
  return {
    buffer: Buffer.from(zipSync(pkg.files, { level: 6 })),
    elementId: options.elementId,
    kind: 'sheet_row',
    insertedRow: insertAt,
    insertedValues: values,
  }
}

export interface OfficeXlsxInsertColumnOptions {
  /** `sN-rN-cN` 或 `sN-cN`；列号来自 office.read_outline / office.find。 */
  elementId: string
  text: string
  position?: 'before' | 'after'
}

export interface OfficeXlsxInsertColumnResult {
  buffer: Buffer
  elementId: string
  kind: 'sheet_column'
  insertedColumn: number
  insertedValues: string[]
}

function xlsxShiftColumns(
  sheetXml: string,
  insertAt: number,
): string {
  return sheetXml.replace(
    /(<c\b[^>]*?\br\s*=\s*")([A-Z]+)(\d+)(")/gi,
    (whole, prefix: string, column: string, row: string, quote: string) => {
      const columnNumber = xlsxColumnNumber(column)
      return columnNumber >= insertAt
        ? `${prefix}${xlsxColumnLetters(columnNumber + 1)}${row}${quote}`
        : whole
    },
  )
}

function xlsxShiftColWidths(sheetXml: string, insertAt: number): string {
  return sheetXml.replace(/<col\b([^>]*?)(\/?)>/gi, (_whole, attrs: string, closing: string) => {
    let next = attrs
    for (const key of ['min', 'max']) {
      next = next.replace(
        new RegExp(`\\b${key}\\s*=\\s*"(\\d+)"`, 'i'),
        (match, value: string) => {
          const number = Number.parseInt(value, 10)
          return number >= insertAt ? `${key}="${number + 1}"` : match
        },
      )
    }
    return `<col${next}${closing}>`
  })
}

function xlsxShiftRowSpans(sheetXml: string, insertAt: number): string {
  return sheetXml.replace(
    /(<row\b[^>]*?\bspans\s*=\s*")(\d+):(\d+)(")/gi,
    (_whole, prefix: string, min: string, max: string, suffix: string) => {
      const nextMin = Number.parseInt(min, 10) >= insertAt ? Number.parseInt(min, 10) + 1 : Number.parseInt(min, 10)
      const nextMax = Number.parseInt(max, 10) >= insertAt ? Number.parseInt(max, 10) + 1 : Number.parseInt(max, 10)
      return `${prefix}${nextMin}:${nextMax}${suffix}`
    },
  )
}

export function insertXlsxColumn(
  buffer: Buffer,
  options: OfficeXlsxInsertColumnOptions,
): OfficeXlsxInsertColumnResult {
  const refMatch = /^s(\d+)(?:-r\d+)?-c(\d+)$/i.exec(options.elementId)
  if (!refMatch) throw new Error(`无法识别的 xlsx 列 ID: ${options.elementId}`)
  if (options.position && options.position !== 'before' && options.position !== 'after') {
    throw new Error('position 只能是 before 或 after')
  }
  const sheetIndex = Number.parseInt(refMatch[1], 10)
  const targetColumn = Number.parseInt(refMatch[2], 10)
  const pkg = xlsxOpenPackage(buffer)
  const sheet = pkg.sheets[sheetIndex - 1]
  if (!sheet) throw new Error(`xlsx 中没有工作表 s${sheetIndex}`)
  const bytes = pkg.files[sheet.path]
  if (!bytes) throw new Error(`xlsx 缺少工作表文件 ${sheet.path}`)
  const sheetXml = new TextDecoder().decode(bytes)
  if (/<f\b/i.test(sheetXml)) {
    throw new Error('工作表包含公式，结构插入会移动公式引用；请先在 Excel 中处理')
  }
  if (/<(dataValidations|conditionalFormatting|tableParts|hyperlinks)\b/i.test(sheetXml)) {
    throw new Error('工作表包含数据验证、条件格式、表格或超链接，结构插入暂不支持，避免引用失效')
  }
  const cells = xlsxParseCells(sheetXml, sheetIndex, pkg.sharedStrings)
  const rows = cells.reduce((max, cell) => Math.max(max, cell.row), 0)
  const exists = cells.some((cell) => cell.column === targetColumn)
  const insertAt = exists && options.position !== 'before' ? targetColumn + 1 : targetColumn
  if (insertAt < 1) throw new Error('插入列号必须从 1 开始')
  const values = options.text === '' ? [] : options.text.split(/\r?\n/)
  if (values.length > rows) {
    throw new Error(`新列有 ${values.length} 个值，但工作表只有 ${rows} 行；请先在表格末尾补足行`)
  }

  let output = xlsxShiftColumns(sheetXml, insertAt)
  output = xlsxShiftColWidths(output, insertAt)
  output = xlsxShiftRowSpans(output, insertAt)
  const addressPrefix = xlsxColumnLetters(insertAt)
  output = output.replace(
    /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/gi,
    (whole, attrs: string, inner: string | undefined) => {
      const row = Number.parseInt(xlsxAttr(attrs, 'r'), 10)
      const value = values[row - 1]
      if (!value && value !== '0') return whole
      const cellXml = xlsxCellXmlForAddress(`${addressPrefix}${row}`, value)
      const rowInner = inner ?? ''
      const existing = xlsxParseCells(rowInner, sheetIndex, pkg.sharedStrings)
      const next = existing.find((item) => item.column > insertAt)
      const offset = next ? next.start : rowInner.length
      return `<row${attrs}>${rowInner.slice(0, offset)}${cellXml}${rowInner.slice(offset)}</row>`
    },
  )

  output = output.replace(
    /(<dimension\b[^>]*\bref=")([^"]+)(")/i,
    (_whole, prefix: string, ref: string, suffix: string) => `${prefix}${xlsxShiftRangeRef(ref, null, insertAt)}${suffix}`,
  )
  output = output.replace(
    /(<mergeCell\b[^>]*\bref=")([^"]+)(")/gi,
    (_whole, prefix: string, ref: string, suffix: string) => `${prefix}${xlsxShiftRangeRef(ref, null, insertAt)}${suffix}`,
  )
  output = output.replace(
    /(<autoFilter\b[^>]*\bref=")([^"]+)(")/i,
    (_whole, prefix: string, ref: string, suffix: string) => `${prefix}${xlsxShiftRangeRef(ref, null, insertAt)}${suffix}`,
  )

  pkg.files[sheet.path] = new TextEncoder().encode(output)
  return {
    buffer: Buffer.from(zipSync(pkg.files, { level: 6 })),
    elementId: options.elementId,
    kind: 'sheet_column',
    insertedColumn: insertAt,
    insertedValues: values,
  }
}

export interface OfficeXlsxSheetAppendResult {
  buffer: Buffer
  kind: 'sheet'
  sheetId: string
  sheetName: string
  sheetCount: number
}

export interface OfficeXlsxSheetDeleteResult {
  buffer: Buffer
  kind: 'sheet'
  deletedSheetId: string
  deletedSheetName: string
  remainingSheets: number
}

const XLSX_WORKSHEET_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet'
const XLSX_WORKSHEET_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'
const XLSX_CALC_CHAIN_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain'
const XLSX_COMMENTS_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments'
const XLSX_VML_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing'
const XLSX_COMMENTS_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml'
const XLSX_VML_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.vmlDrawing'

function xlsxNormalizeSheetName(value: string): string {
  return value.trim()
}

function xlsxValidateSheetName(name: string): string {
  const normalized = xlsxNormalizeSheetName(name)
  if (!normalized) throw new Error('工作表名称不能为空')
  if (normalized.length > 31) throw new Error('工作表名称不能超过 31 个字符')
  if (/[\\/?*\[\]:]/.test(normalized)) {
    throw new Error('工作表名称不能包含 \\ / ? * [ ] :')
  }
  if (normalized.startsWith("'") || normalized.endsWith("'")) {
    throw new Error('工作表名称不能以单引号开头或结尾')
  }
  return normalized
}

function xlsxAppendXmlChild(xml: string, parentTag: string, childXml: string): string {
  const closeTag = `</${parentTag}>`
  if (xml.includes(closeTag)) {
    return xml.replace(closeTag, `${childXml}${closeTag}`)
  }
  const selfClosing = new RegExp(`<${parentTag}\\b([^>]*?)/>`, 'i').exec(xml)
  if (selfClosing) {
    return xml.replace(selfClosing[0], `<${parentTag}${selfClosing[1]}>${childXml}</${parentTag}>`)
  }
  throw new Error(`xlsx XML 缺少 ${parentTag} 容器`)
}

function xlsxAddContentType(files: Record<string, Uint8Array>, partName: string, contentType: string): void {
  const bytes = files['[Content_Types].xml']
  if (!bytes) throw new Error('xlsx 缺少 [Content_Types].xml')
  let xml = new TextDecoder().decode(bytes)
  const escapedPart = partName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (!new RegExp(`<Override\\b[^>]*\\bPartName\\s*=\\s*"/?${escapedPart}"`, 'i').test(xml)) {
    const override = `<Override PartName="/${partName}" ContentType="${contentType}"/>`
    xml = xlsxAppendXmlChild(xml, 'Types', override)
  }
  files['[Content_Types].xml'] = new TextEncoder().encode(xml)
}

function xlsxEnsureDefaultContentType(
  files: Record<string, Uint8Array>,
  extension: string,
  contentType: string,
): void {
  const bytes = files['[Content_Types].xml']
  if (!bytes) throw new Error('xlsx 缺少 [Content_Types].xml')
  const xml = new TextDecoder().decode(bytes)
  if (new RegExp(`<Default\\b[^>]*\\bExtension\\s*=\\s*"${extension}"`, 'i').test(xml)) return
  files['[Content_Types].xml'] = new TextEncoder().encode(
    xlsxAppendXmlChild(xml, 'Types', `<Default Extension="${extension}" ContentType="${contentType}"/>`),
  )
}

function xlsxRemoveContentType(files: Record<string, Uint8Array>, partName: string): void {
  const bytes = files['[Content_Types].xml']
  if (!bytes) return
  const xml = new TextDecoder().decode(bytes)
  const escapedPart = partName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const next = xml.replace(
    new RegExp(`<Override\\b[^>]*\\bPartName\\s*=\\s*"/?${escapedPart}"[^>]*/>`, 'gi'),
    '',
  )
  if (next !== xml) files['[Content_Types].xml'] = new TextEncoder().encode(next)
}

function xlsxRemoveRelationship(
  files: Record<string, Uint8Array>,
  relsPath: string,
  predicate: (attrs: string) => boolean,
): void {
  const bytes = files[relsPath]
  if (!bytes) return
  const xml = new TextDecoder().decode(bytes)
  const next = xml.replace(/<Relationship\b([^>]*?)(?:\/>|>)\r?\n?/gi, (whole, attrs: string) =>
    predicate(attrs) ? '' : whole,
  )
  if (next !== xml) files[relsPath] = new TextEncoder().encode(next)
}

function xlsxWorkbookSheetTag(
  workbookXml: string,
  sheetIndex: number,
): { xml: string; attrs: string; start: number; end: number } | null {
  const re = /<sheet\b([^>]*?)(?:\/>|>)/gi
  let match: RegExpExecArray | null
  let count = 0
  while ((match = re.exec(workbookXml))) {
    count += 1
    if (count === sheetIndex) {
      return {
        xml: match[0],
        attrs: match[1] ?? '',
        start: match.index,
        end: match.index + match[0].length,
      }
    }
  }
  return null
}

function xlsxFormulaTexts(xml: string): string[] {
  const formulas: string[] = []
  const re = /<(f|formula|formula1|formula2)\b[^>]*>([\s\S]*?)<\/\1>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) formulas.push(decodeXmlText(match[2]))
  const chartRe = /<c:f\b[^>]*>([\s\S]*?)<\/c:f>/gi
  while ((match = chartRe.exec(xml))) formulas.push(decodeXmlText(match[1]))
  return formulas
}

function xlsxReferencesSheet(text: string, sheetName: string): boolean {
  const normalized = text.replace(/\s+/g, '').toLowerCase()
  const quoted = `'${sheetName.replace(/'/g, "''")}'!`.toLowerCase()
  const plain = `${sheetName}!`.toLowerCase()
  return normalized.includes(quoted) || normalized.includes(plain)
}

function xlsxAssertNoOtherSheetReferences(
  pkg: XlsxPackage,
  target: XlsxSheetRef,
  workbookXml: string,
): void {
  for (const sheet of pkg.sheets) {
    if (sheet.path === target.path) continue
    const bytes = pkg.files[sheet.path]
    if (!bytes) continue
    const sheetXml = new TextDecoder().decode(bytes)
    if (xlsxFormulaTexts(sheetXml).some((formula) => xlsxReferencesSheet(formula, target.name))) {
      throw new Error(`工作表 ${sheet.name} 的公式引用了 ${target.name}，删除会破坏跨表引用；请先修改公式`)
    }
  }
  for (const [path, bytes] of Object.entries(pkg.files)) {
    if (!/^xl\/(?:charts|pivotTables|pivotCache)\//i.test(path)) continue
    if (xlsxFormulaTexts(new TextDecoder().decode(bytes)).some((formula) => xlsxReferencesSheet(formula, target.name))) {
      throw new Error(`图表或数据透视表 ${path} 引用了 ${target.name}，删除会破坏引用；请先调整或移除该部件`)
    }
  }
  const definedNameRe = /<definedName\b[^>]*>([\s\S]*?)<\/definedName>/gi
  let match: RegExpExecArray | null
  while ((match = definedNameRe.exec(workbookXml))) {
    if (xlsxReferencesSheet(decodeXmlText(match[1]), target.name)) {
      throw new Error(`工作簿的命名区域引用了 ${target.name}，删除会破坏定义；请先删除或修改该命名区域`)
    }
  }
}

function xlsxResolvePartPath(ownerPath: string, target: string): string {
  const raw = target.replace(/\\/g, '/')
  if (/^\/+/.test(raw)) return raw.replace(/^\/+/, '')
  const clean = raw.replace(/^\/+/, '')
  if (!clean) return ''
  const base = ownerPath.replace(/\\/g, '/').split('/').filter(Boolean)
  base.pop()
  for (const part of clean.split('/')) {
    if (part === '..') base.pop()
    else if (part !== '.') base.push(part)
  }
  return base.join('/')
}

function xlsxPartRelsPath(partPath: string): string {
  const slash = partPath.lastIndexOf('/')
  return `${partPath.slice(0, slash)}/_rels/${partPath.slice(slash + 1)}.rels`
}

function xlsxRelationshipAttrs(xml: string): string[] {
  const result: string[] = []
  const re = /<Relationship\b([^>]*?)(?:\/>|>)/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) result.push(match[1] ?? '')
  return result
}

function xlsxIsSheetOwnedRelationship(type: string): boolean {
  return /(?:comments|vmlDrawing|drawing|table|pivotTable|printerSettings|threadedComment)$/i.test(type)
}

function xlsxDeleteSheetRelatedParts(pkg: XlsxPackage, sheetPath: string): void {
  const relsPath = xlsxPartRelsPath(sheetPath)
  const relsBytes = pkg.files[relsPath]
  if (!relsBytes) return
  const relsXml = new TextDecoder().decode(relsBytes)

  const referencedByOthers = new Set<string>()
  for (const sheet of pkg.sheets) {
    if (sheet.path === sheetPath) continue
    const otherRels = pkg.files[xlsxPartRelsPath(sheet.path)]
    if (!otherRels) continue
    for (const attrs of xlsxRelationshipAttrs(new TextDecoder().decode(otherRels))) {
      if (xlsxAttr(attrs, 'TargetMode') === 'External') continue
      const related = xlsxResolvePartPath(sheet.path, xlsxAttr(attrs, 'Target'))
      if (related) referencedByOthers.add(related)
    }
  }

  for (const attrs of xlsxRelationshipAttrs(relsXml)) {
    if (xlsxAttr(attrs, 'TargetMode') === 'External') continue
    if (!xlsxIsSheetOwnedRelationship(xlsxAttr(attrs, 'Type'))) continue
    const related = xlsxResolvePartPath(sheetPath, xlsxAttr(attrs, 'Target'))
    if (!related || related === sheetPath || referencedByOthers.has(related)) continue
    delete pkg.files[related]
    delete pkg.files[xlsxPartRelsPath(related)]
    xlsxRemoveContentType(pkg.files, related)
  }
  delete pkg.files[relsPath]
}

const XLSX_MAX_COLUMN = 16_384
const XLSX_MAX_ROW = 1_048_576
const XLSX_MAX_ROW_RANGE = 20_000

function xlsxAssertDimensionBounds(targetType: string, start: number, end: number): void {
  if (targetType === 'c') {
    if (start < 1 || end > XLSX_MAX_COLUMN) {
      throw new Error(`列号必须在 1 到 ${XLSX_MAX_COLUMN} 之间`)
    }
    return
  }
  if (start < 1 || end > XLSX_MAX_ROW) {
    throw new Error(`行号必须在 1 到 ${XLSX_MAX_ROW} 之间`)
  }
  if (end - start + 1 > XLSX_MAX_ROW_RANGE) {
    throw new Error(`单次行高设置最多 ${XLSX_MAX_ROW_RANGE} 行，请拆分范围`)
  }
}

export function appendXlsxSheet(buffer: Buffer, rawName: string): OfficeXlsxSheetAppendResult {
  const name = xlsxValidateSheetName(String(rawName ?? ''))
  const pkg = xlsxOpenPackage(buffer)
  if (pkg.sheets.some((sheet) => sheet.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`工作表 ${name} 已存在，不能重复创建`)
  }
  const workbookBytes = pkg.files['xl/workbook.xml']
  const relsBytes = pkg.files['xl/_rels/workbook.xml.rels']
  if (!workbookBytes) throw new Error('xlsx 缺少 xl/workbook.xml')
  if (!relsBytes) throw new Error('xlsx 缺少 xl/_rels/workbook.xml.rels')
  let workbookXml = new TextDecoder().decode(workbookBytes)
  let relsXml = new TextDecoder().decode(relsBytes)

  const sheetIds = [...workbookXml.matchAll(/<sheet\b[^>]*\bsheetId\s*=\s*"([0-9]+)"/gi)].map(
    (match) => Number.parseInt(match[1], 10),
  )
  const sheetId = (sheetIds.length ? Math.max(...sheetIds) : pkg.sheets.length) + 1

  const usedRelIds = new Set(
    [...relsXml.matchAll(/<Relationship\b[^>]*\bId\s*=\s*"([^"]+)"/gi)].map((match) => match[1]),
  )
  let relationshipSeq = 1
  while (usedRelIds.has(`rId${relationshipSeq}`)) relationshipSeq += 1
  const relationshipId = `rId${relationshipSeq}`

  let sheetSeq = 1
  while (pkg.files[`xl/worksheets/sheet${sheetSeq}.xml`]) sheetSeq += 1
  const sheetPath = `xl/worksheets/sheet${sheetSeq}.xml`

  const sheetTag = `<sheet name="${encodeXmlText(name)}" sheetId="${sheetId}" r:id="${relationshipId}"/>`
  workbookXml = xlsxAppendXmlChild(workbookXml, 'sheets', sheetTag)
  relsXml = xlsxAppendXmlChild(
    relsXml,
    'Relationships',
    `<Relationship Id="${relationshipId}" Type="${XLSX_WORKSHEET_REL_TYPE}" Target="worksheets/sheet${sheetSeq}.xml"/>`,
  )

  pkg.files['xl/workbook.xml'] = new TextEncoder().encode(workbookXml)
  pkg.files['xl/_rels/workbook.xml.rels'] = new TextEncoder().encode(relsXml)
  pkg.files[sheetPath] = new TextEncoder().encode(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<dimension ref="A1"/><sheetViews><sheetView workbookViewId="0"/></sheetViews>' +
      '<sheetFormatPr defaultRowHeight="15"/><sheetData></sheetData></worksheet>',
  )
  xlsxAddContentType(pkg.files, sheetPath, XLSX_WORKSHEET_CONTENT_TYPE)
  return {
    buffer: Buffer.from(zipSync(pkg.files, { level: 6 })),
    kind: 'sheet',
    sheetId: `s${pkg.sheets.length + 1}`,
    sheetName: name,
    sheetCount: pkg.sheets.length + 1,
  }
}

export function deleteXlsxSheet(buffer: Buffer, elementId: string): OfficeXlsxSheetDeleteResult {
  const refMatch = /^s(\d+)$/i.exec(elementId.trim())
  if (!refMatch) throw new Error(`无法识别的 xlsx 工作表 ID: ${elementId}`)
  const sheetIndex = Number.parseInt(refMatch[1], 10)
  const pkg = xlsxOpenPackage(buffer)
  const target = pkg.sheets[sheetIndex - 1]
  if (!target) throw new Error(`xlsx 中没有工作表 s${sheetIndex}`)
  if (pkg.sheets.length <= 1) throw new Error('xlsx 至少需要保留一个工作表，不能删除唯一工作表')
  const workbookBytes = pkg.files['xl/workbook.xml']
  if (!workbookBytes) throw new Error('xlsx 缺少 xl/workbook.xml')
  let workbookXml = new TextDecoder().decode(workbookBytes)
  const tag = xlsxWorkbookSheetTag(workbookXml, sheetIndex)
  if (!tag) throw new Error(`xlsx 的 workbook.xml 中没有工作表 s${sheetIndex}`)
  xlsxAssertNoOtherSheetReferences(pkg, target, workbookXml)

  const relationshipId = xlsxAttr(tag.attrs, 'r:id')
  workbookXml = `${workbookXml.slice(0, tag.start)}${workbookXml.slice(tag.end)}`

  const relsPath = 'xl/_rels/workbook.xml.rels'
  xlsxRemoveRelationship(
    pkg.files,
    relsPath,
    relationshipId
      ? (attrs) => xlsxAttr(attrs, 'Id') === relationshipId
      : (attrs) => xlsxTargetPath(xlsxAttr(attrs, 'Target')) === target.path,
  )

  delete pkg.files[target.path]
  xlsxDeleteSheetRelatedParts(pkg, target.path)
  xlsxRemoveContentType(pkg.files, target.path)

  const calcChainPath = 'xl/calcChain.xml'
  if (pkg.files[calcChainPath]) {
    delete pkg.files[calcChainPath]
    xlsxRemoveContentType(pkg.files, calcChainPath)
    xlsxRemoveRelationship(
      pkg.files,
      relsPath,
      (attrs) =>
        xlsxAttr(attrs, 'Type') === XLSX_CALC_CHAIN_REL_TYPE ||
        xlsxTargetPath(xlsxAttr(attrs, 'Target')) === calcChainPath,
    )
  }

  pkg.files['xl/workbook.xml'] = new TextEncoder().encode(workbookXml)
  return {
    buffer: Buffer.from(zipSync(pkg.files, { level: 6 })),
    kind: 'sheet',
    deletedSheetId: `s${sheetIndex}`,
    deletedSheetName: target.name,
    remainingSheets: pkg.sheets.length - 1,
  }
}

export interface OfficeXlsxFormatOptions {
  /** `sN-rN-cN`，来自 office.read_outline / office.find。 */
  elementId: string
  bold?: boolean
  italic?: boolean
  underline?: boolean | string
  color?: string
  fill?: string
  fontSize?: number
  numberFormat?: string
}

export interface OfficeXlsxFormatResult {
  buffer: Buffer
  elementId: string
  kind: 'sheet_cell'
  applied: string[]
  styleIndex: number
}

export interface OfficeXlsxDimensionFormatOptions {
  /** `sN-cN` / `sN-rN`，也支持同类型范围 `sN-c2:c4`、`sN-r2:r4`。 */
  elementId: string
  columnWidth?: number
  rowHeight?: number
}

export interface OfficeXlsxDimensionFormatResult {
  buffer: Buffer
  elementId: string
  kind: 'sheet_column' | 'sheet_row'
  applied: string[]
  columns?: number
  rows?: number
}

interface XlsxColRange {
  attrs: string
  min: number
  max: number
}

function xlsxColRanges(xml: string): XlsxColRange[] {
  const ranges: XlsxColRange[] = []
  const re = /<col\b([^>]*?)(?:\/>|>)/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) {
    const attrs = match[1] ?? ''
    const min = Number.parseInt(xlsxAttr(attrs, 'min'), 10)
    const max = Number.parseInt(xlsxAttr(attrs, 'max'), 10)
    if (Number.isFinite(min) && Number.isFinite(max) && min > 0 && max >= min) {
      ranges.push({ attrs: attrs.trim(), min, max })
    }
  }
  return ranges
}

function xlsxColTag(attrs: string, min: number, max: number): string {
  let next = xlsxSetAttr(attrs.trim(), 'min', min)
  next = xlsxSetAttr(next, 'max', max)
  return `<col ${next.trim()}/>`
}

function xlsxSetColumnWidth(sheetXml: string, startColumn: number, endColumn: number, width: number): string {
  const existing = xlsxColRanges(sheetXml)
  let baseAttrs = ''
  const items: XlsxColRange[] = []
  for (const range of existing) {
    if (range.max < startColumn || range.min > endColumn) {
      items.push(range)
      continue
    }
    if (!baseAttrs) baseAttrs = range.attrs
    if (range.min < startColumn) {
      items.push({ attrs: range.attrs, min: range.min, max: startColumn - 1 })
    }
    if (range.max > endColumn) {
      items.push({ attrs: range.attrs, min: endColumn + 1, max: range.max })
    }
  }
  let targetAttrs = xlsxSetAttr(baseAttrs.trim(), 'width', Number(width.toFixed(2)))
  targetAttrs = xlsxSetAttr(targetAttrs, 'customWidth', 1)
  items.push({ attrs: targetAttrs, min: startColumn, max: endColumn })
  items.sort((left, right) => left.min - right.min)
  const colsXml = `<cols>${items.map((item) => xlsxColTag(item.attrs, item.min, item.max)).join('')}</cols>`

  const block = /<cols\b[^>]*?(?:\/>|>[\s\S]*?<\/cols>)/i.exec(sheetXml)
  if (block) return `${sheetXml.slice(0, block.index)}${colsXml}${sheetXml.slice(block.index + block[0].length)}`
  const sheetDataIndex = sheetXml.search(/<sheetData\b/i)
  if (sheetDataIndex < 0) throw new Error('xlsx 工作表缺少 sheetData，暂不支持设置列宽')
  return `${sheetXml.slice(0, sheetDataIndex)}${colsXml}${sheetXml.slice(sheetDataIndex)}`
}

function xlsxSetRowHeights(sheetXml: string, startRow: number, endRow: number, height: number): string {
  const sheetData = /<sheetData\b([^>]*?)(?:\/>|>([\s\S]*?)<\/sheetData>)/i.exec(sheetXml)
  if (!sheetData) throw new Error('xlsx 工作表缺少 sheetData，暂不支持设置行高')
  const inner = sheetData[2] ?? ''
  const missing: number[] = []
  for (let row = startRow; row <= endRow; row += 1) missing.push(row)
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/gi
  const matches: Array<{ attrs: string; inner: string; selfClosing: boolean; row: number; start: number; end: number }> = []
  let match: RegExpExecArray | null
  while ((match = rowRe.exec(inner))) {
    const attrs = match[1] ?? ''
    const row = Number.parseInt(xlsxAttr(attrs, 'r'), 10)
    if (!Number.isFinite(row)) continue
    matches.push({
      attrs,
      inner: match[2] ?? '',
      selfClosing: match[2] === undefined,
      row,
      start: match.index,
      end: match.index + match[0].length,
    })
  }

  const emptyRow = (row: number): string =>
    `<row r="${row}" ht="${Number(height.toFixed(2))}" customHeight="1"/>`
  const updateRow = (item: (typeof matches)[number]): string => {
    let attrs = xlsxSetAttr(item.attrs.trim(), 'ht', Number(height.toFixed(2)))
    attrs = xlsxSetAttr(attrs, 'customHeight', 1)
    return item.selfClosing ? `<row ${attrs.trim()}/>` : `<row ${attrs.trim()}>${item.inner}</row>`
  }

  let output = ''
  let position = 0
  for (const item of matches) {
    output += inner.slice(position, item.start)
    while (missing.length > 0 && missing[0] < item.row) {
      output += emptyRow(missing.shift() as number)
    }
    output += missing[0] === item.row ? (missing.shift(), updateRow(item)) : item.selfClosing ? `<row${item.attrs}/>` : `<row${item.attrs}>${item.inner}</row>`
    position = item.end
  }
  output += inner.slice(position)
  while (missing.length > 0) output += emptyRow(missing.shift() as number)

  const dataTag = `<sheetData${sheetData[1] ?? ''}>${output}</sheetData>`
  return `${sheetXml.slice(0, sheetData.index)}${dataTag}${sheetXml.slice(sheetData.index + sheetData[0].length)}`
}

export function formatXlsxDimension(
  buffer: Buffer,
  options: OfficeXlsxDimensionFormatOptions,
): OfficeXlsxDimensionFormatResult {
  const refMatch = /^s(\d+)-([cr])(\d+)(?::([cr])(\d+))?$/i.exec(options.elementId.trim())
  if (!refMatch) throw new Error(`无法识别的 xlsx 行/列 ID: ${options.elementId}`)
  const targetType = refMatch[2].toLowerCase()
  const rangeType = refMatch[4]?.toLowerCase()
  if (rangeType && rangeType !== targetType) throw new Error('行列范围两端的类型必须一致')
  const sheetIndex = Number.parseInt(refMatch[1], 10)
  const start = Number.parseInt(refMatch[3], 10)
  const end = refMatch[5] ? Number.parseInt(refMatch[5], 10) : start
  if (start > end) throw new Error('行列范围的起始位置不能大于结束位置')
  xlsxAssertDimensionBounds(targetType, start, end)
  if (targetType === 'c') {
    if (options.rowHeight !== undefined) throw new Error('列宽设置请使用 columnWidth，不要传 rowHeight')
    if (options.columnWidth === undefined) throw new Error('设置列宽时 columnWidth 必填')
    if (!Number.isFinite(options.columnWidth) || options.columnWidth <= 0 || options.columnWidth > 255) {
      throw new Error('columnWidth 必须在 0 到 255 之间')
    }
  } else {
    if (options.columnWidth !== undefined) throw new Error('行高设置请使用 rowHeight，不要传 columnWidth')
    if (options.rowHeight === undefined) throw new Error('设置行高时 rowHeight 必填')
    if (!Number.isFinite(options.rowHeight) || options.rowHeight <= 0 || options.rowHeight > 409) {
      throw new Error('rowHeight 必须在 0 到 409 之间')
    }
  }

  const pkg = xlsxOpenPackage(buffer)
  const sheet = pkg.sheets[sheetIndex - 1]
  if (!sheet) throw new Error(`xlsx 中没有工作表 s${sheetIndex}`)
  const bytes = pkg.files[sheet.path]
  if (!bytes) throw new Error(`xlsx 缺少工作表文件 ${sheet.path}`)
  const sheetXml = new TextDecoder().decode(bytes)
  const nextSheetXml =
    targetType === 'c'
      ? xlsxSetColumnWidth(sheetXml, start, end, options.columnWidth as number)
      : xlsxSetRowHeights(sheetXml, start, end, options.rowHeight as number)
  pkg.files[sheet.path] = new TextEncoder().encode(nextSheetXml)
  return {
    buffer: Buffer.from(zipSync(pkg.files, { level: 6 })),
    elementId: options.elementId,
    kind: targetType === 'c' ? 'sheet_column' : 'sheet_row',
    applied: [targetType === 'c' ? 'columnWidth' : 'rowHeight'],
    ...(targetType === 'c' ? { columns: end - start + 1 } : { rows: end - start + 1 }),
  }
}

export interface OfficeXlsxCommentSummary {
  id: number
  elementId: string
  sheetId: string
  sheetName: string
  cell: string
  author: string
  text: string
  resolved: false
  replyCount: 0
}

export interface OfficeXlsxCommentReport {
  comments: OfficeXlsxCommentSummary[]
  total: number
  open: number
  resolvedCount: number
  threads: number
}

export interface OfficeXlsxCommentAddOptions {
  elementId: string
  text: string
  author?: string
}

export interface OfficeXlsxCommentAddResult {
  buffer: Buffer
  kind: 'sheet_cell'
  elementId: string
  sheetId: string
  sheetName: string
  cell: string
  commentId: number
  author: string
  text: string
}

export interface OfficeXlsxCommentDeleteOptions {
  elementId?: string
  commentId?: number
}

export interface OfficeXlsxCommentDeleteResult {
  buffer: Buffer
  kind: 'sheet_cell'
  elementId: string
  sheetId: string
  sheetName: string
  cell: string
  commentId: number
  deleted: true
  remaining: number
}

interface XlsxCommentEntry {
  ref: string
  authorId: number
  text: string
  xml: string
  start: number
  end: number
}

interface XlsxCommentParts {
  relsPath: string
  commentsPath?: string
  commentsRelId?: string
  vmlPath?: string
  vmlRelId?: string
}

function xlsxCommentEntries(xml: string): XlsxCommentEntry[] {
  const entries: XlsxCommentEntry[] = []
  const re = /<((?:[A-Za-z_][\w.-]*:)?)comment\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1comment>)/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) {
    const attrs = match[2] ?? ''
    const inner = match[3] ?? ''
    const textMatch = /<((?:[A-Za-z_][\w.-]*:)?)text\b[^>]*>([\s\S]*?)<\/\1text>/i.exec(inner)
    entries.push({
      ref: xlsxAttr(attrs, 'ref'),
      authorId: Number.parseInt(xlsxAttr(attrs, 'authorId'), 10) || 0,
      text: xlsxTextFragment(textMatch?.[2] ?? inner),
      xml: match[0],
      start: match.index,
      end: match.index + match[0].length,
    })
  }
  return entries
}

function xlsxCommentAuthors(xml: string): string[] {
  const block = /<((?:[A-Za-z_][\w.-]*:)?)authors\b[^>]*?(?:\/>|>([\s\S]*?)<\/\1authors>)/i.exec(xml)
  if (!block || block[2] === undefined) return []
  const authors: string[] = []
  const re = /<((?:[A-Za-z_][\w.-]*:)?)author\b[^>]*>([\s\S]*?)<\/\1author>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(block[2]))) authors.push(decodeXmlText(match[2]))
  return authors
}

function xlsxEnsureCommentAuthor(xml: string, rawAuthor: string): { xml: string; authorId: number } {
  const author = rawAuthor.trim() || 'EAB Agent'
  const authors = xlsxCommentAuthors(xml)
  const existing = authors.findIndex((item) => item === author)
  if (existing >= 0) return { xml, authorId: existing }

  const block = /<((?:[A-Za-z_][\w.-]*:)?)authors\b[^>]*?(?:\/>|>([\s\S]*?)<\/\1authors>)/i.exec(xml)
  if (block) {
    const prefix = block[1] ?? ''
    const inner = block[2]
    const authorTag = `<${prefix}author>${encodeXmlText(author)}</${prefix}author>`
    const replacement =
      inner === undefined
        ? `<${prefix}authors>${authorTag}</${prefix}authors>`
        : `<${prefix}authors>${inner}${authorTag}</${prefix}authors>`
    return { xml: `${xml.slice(0, block.index)}${replacement}${xml.slice(block.index + block[0].length)}`, authorId: authors.length }
  }

  const list = /<((?:[A-Za-z_][\w.-]*:)?)commentList\b/i.exec(xml)
  if (!list) throw new Error('xlsx 批注 XML 缺少 commentList 容器')
  const prefix = list[1] ?? ''
  const blockXml = `<${prefix}authors><${prefix}author>${encodeXmlText(author)}</${prefix}author></${prefix}authors>`
  return { xml: `${xml.slice(0, list.index)}${blockXml}${xml.slice(list.index)}`, authorId: 0 }
}

function xlsxCommentParts(pkg: XlsxPackage, sheet: XlsxSheetRef): XlsxCommentParts {
  const relsPath = xlsxPartRelsPath(sheet.path)
  const parts: XlsxCommentParts = { relsPath }
  const bytes = pkg.files[relsPath]
  if (!bytes) return parts
  for (const attrs of xlsxRelationshipAttrs(new TextDecoder().decode(bytes))) {
    const id = xlsxAttr(attrs, 'Id')
    const type = xlsxAttr(attrs, 'Type')
    const target = xlsxAttr(attrs, 'Target')
    if (!id || !target) continue
    const path = xlsxResolvePartPath(sheet.path, target)
    if (type === XLSX_COMMENTS_REL_TYPE) {
      parts.commentsPath = path
      parts.commentsRelId = id
    } else if (type === XLSX_VML_REL_TYPE) {
      parts.vmlPath = path
      parts.vmlRelId = id
    }
  }
  return parts
}

function xlsxUnusedPartPath(
  files: Record<string, Uint8Array>,
  dir: string,
  base: string,
  extension: string,
): string {
  let seq = 1
  while (files[`${dir}/${base}${seq}.${extension}`]) seq += 1
  return `${dir}/${base}${seq}.${extension}`
}

function xlsxAddPartRelationship(
  files: Record<string, Uint8Array>,
  relsPath: string,
  type: string,
  target: string,
): string {
  let xml = files[relsPath]
    ? new TextDecoder().decode(files[relsPath])
    : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>'
  const used = new Set(
    [...xml.matchAll(/<Relationship\b[^>]*\bId\s*=\s*"([^"]+)"/gi)].map((match) => match[1]),
  )
  let seq = 1
  while (used.has(`rId${seq}`)) seq += 1
  const id = `rId${seq}`
  xml = xlsxAppendXmlChild(
    xml,
    'Relationships',
    `<Relationship Id="${id}" Type="${type}" Target="${encodeXmlText(target)}"/>`,
  )
  files[relsPath] = new TextEncoder().encode(xml)
  return id
}

function xlsxCommentListXml(ref: string, authorId: number, text: string): string {
  return `<comment ref="${ref}" authorId="${authorId}" shapeId="0"><text><t xml:space="preserve">${encodeXmlText(text)}</t></text></comment>`
}

function xlsxNewCommentsXml(ref: string, author: string, text: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<authors><author>${encodeXmlText(author)}</author></authors>` +
    `<commentList>${xlsxCommentListXml(ref, 0, text)}</commentList></comments>`
  )
}

function xlsxVmlShapeType(): string {
  return (
    '<v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe">' +
    '<v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>'
  )
}

function xlsxVmlShapeXml(row: number, column: number, shapeId: number): string {
  return (
    `<v:shape type="#_x0000_t202" style="position:absolute;margin-left:59.25pt;margin-top:1.5pt;width:144px;height:79px;z-index:1;visibility:hidden"` +
    ` fillcolor="#ffffe1" o:insetmode="auto" id="_x0000_s${shapeId}">` +
    '<v:fill color2="#ffffe1"/><v:shadow color="black" obscured="t"/><v:path o:connecttype="none"/>' +
    '<v:textbox style="mso-direction-alt:auto"><div style="text-align:left"/></v:textbox>' +
    `<x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/><x:AutoFill>False</x:AutoFill>` +
    `<x:Row>${row - 1}</x:Row><x:Column>${column - 1}</x:Column></x:ClientData></v:shape>`
  )
}

function xlsxNextVmlShapeId(vmlXml: string): number {
  let max = 1025
  for (const match of vmlXml.matchAll(/_x0000_s(\d+)/g)) {
    const value = Number.parseInt(match[1], 10)
    if (Number.isFinite(value) && value > max) max = value
  }
  return max + 1
}

function xlsxNewVmlXml(row: number, column: number): string {
  return (
    '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">' +
    xlsxVmlShapeType() +
    xlsxVmlShapeXml(row, column, 1026) +
    '</xml>'
  )
}

function xlsxAppendVmlShape(vmlXml: string, row: number, column: number): string {
  const shapeId = xlsxNextVmlShapeId(vmlXml)
  const needsShapeType = !vmlXml.includes('_x0000_t202')
  const block = `${needsShapeType ? xlsxVmlShapeType() : ''}${xlsxVmlShapeXml(row, column, shapeId)}`
  if (vmlXml.includes('</xml>')) return vmlXml.replace('</xml>', `${block}</xml>`)
  const selfClosing = /<xml\b([^>]*?)\/>/i.exec(vmlXml)
  if (selfClosing) return vmlXml.replace(selfClosing[0], `<xml${selfClosing[1]}>${block}</xml>`)
  throw new Error('xlsx VML 批注文件缺少 xml 根节点')
}

function xlsxRemoveVmlShape(vmlXml: string, row: number, column: number): { xml: string; removed: boolean } {
  const re = /<((?:[A-Za-z_][\w.-]*:)?)shape\b[^>]*>[\s\S]*?<\/\1shape>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(vmlXml))) {
    const block = match[0]
    if (!/ObjectType\s*=\s*"Note"/i.test(block)) continue
    const rowRe = /<((?:[A-Za-z_][\w.-]*:)?)Row>\s*([0-9]+)\s*<\/\1Row>/i.exec(block)
    const colRe = /<((?:[A-Za-z_][\w.-]*:)?)Column>\s*([0-9]+)\s*<\/\1Column>/i.exec(block)
    if (Number.parseInt(rowRe?.[2] ?? '', 10) !== row - 1) continue
    if (Number.parseInt(colRe?.[2] ?? '', 10) !== column - 1) continue
    return {
      xml: `${vmlXml.slice(0, match.index)}${vmlXml.slice(match.index + block.length)}`,
      removed: true,
    }
  }
  return { xml: vmlXml, removed: false }
}

function xlsxVmlHasNonCommentShapes(vmlXml: string): boolean {
  const re = /<((?:[A-Za-z_][\w.-]*:)?)shape\b[^>]*>[\s\S]*?<\/\1shape>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(vmlXml))) {
    const block = match[0]
    if (!/ObjectType\s*=\s*"Note"/i.test(block)) return true
    if (!/<((?:[A-Za-z_][\w.-]*:)?)Row>\s*[0-9]+\s*<\/\1Row>/i.test(block)) return true
    if (!/<((?:[A-Za-z_][\w.-]*:)?)Column>\s*[0-9]+\s*<\/\1Column>/i.test(block)) return true
  }
  return false
}

function xlsxParseCellElementId(
  value: string,
): { sheetIndex: number; row: number; column: number; elementId: string; cell: string } | null {
  const match = /^s(\d+)-r(\d+)-c(\d+)$/i.exec(value.trim())
  if (!match) return null
  const sheetIndex = Number.parseInt(match[1], 10)
  const row = Number.parseInt(match[2], 10)
  const column = Number.parseInt(match[3], 10)
  if (sheetIndex < 1 || row < 1 || column < 1) return null
  if (row > XLSX_MAX_ROW || column > XLSX_MAX_COLUMN) return null
  return {
    sheetIndex,
    row,
    column,
    elementId: `s${sheetIndex}-r${row}-c${column}`,
    cell: `${xlsxColumnLetters(column)}${row}`,
  }
}

function xlsxCommentElementTarget(
  buffer: Buffer,
  options: { elementId?: string; commentId?: number },
): { sheetIndex: number; row: number; column: number; elementId: string; cell: string; commentId: number } {
  if (options.elementId !== undefined) {
    const parsed = xlsxParseCellElementId(options.elementId)
    if (!parsed) throw new Error(`无法识别的 xlsx 单元格 ID: ${options.elementId}`)
    return { ...parsed, commentId: 0 }
  }
  if (options.commentId !== undefined) {
    if (!Number.isInteger(options.commentId) || options.commentId < 1) {
      throw new Error('commentId 必须是正整数')
    }
    const report = readXlsxComments(buffer)
    const comment = report.comments.find((item) => item.id === options.commentId)
    if (!comment) throw new Error(`xlsx 中没有批注 ${options.commentId}`)
    const parsed = xlsxParseCellElementId(comment.elementId)
    if (!parsed) throw new Error(`xlsx 批注 ${options.commentId} 的单元格引用无效`)
    return { ...parsed, commentId: comment.id }
  }
  throw new Error('elementId 和 commentId 至少传一个')
}

export function readXlsxComments(buffer: Buffer): OfficeXlsxCommentReport {
  const pkg = xlsxOpenPackage(buffer)
  const comments: OfficeXlsxCommentSummary[] = []
  pkg.sheets.forEach((sheet, index) => {
    const parts = xlsxCommentParts(pkg, sheet)
    if (!parts.commentsPath) return
    const bytes = pkg.files[parts.commentsPath]
    if (!bytes) return
    const xml = new TextDecoder().decode(bytes)
    const authors = xlsxCommentAuthors(xml)
    for (const entry of xlsxCommentEntries(xml)) {
      const position = xlsxRefOfCell(entry.ref)
      if (!position) continue
      comments.push({
        id: comments.length + 1,
        elementId: `s${index + 1}-r${position.row}-c${position.column}`,
        sheetId: `s${index + 1}`,
        sheetName: sheet.name,
        cell: `${xlsxColumnLetters(position.column)}${position.row}`,
        author: authors[entry.authorId] ?? 'EAB Agent',
        text: entry.text,
        resolved: false,
        replyCount: 0,
      })
    }
  })
  return {
    comments,
    total: comments.length,
    open: comments.length,
    resolvedCount: 0,
    threads: 0,
  }
}

export function addXlsxCellComment(
  buffer: Buffer,
  options: OfficeXlsxCommentAddOptions,
): OfficeXlsxCommentAddResult {
  if (typeof options.text !== 'string' || !options.text.trim()) throw new Error('批注正文不能为空')
  const target = xlsxParseCellElementId(options.elementId)
  if (!target) throw new Error(`无法识别的 xlsx 单元格 ID: ${options.elementId}`)
  const author = (options.author ?? 'EAB Agent').trim() || 'EAB Agent'
  const pkg = xlsxOpenPackage(buffer)
  const sheet = pkg.sheets[target.sheetIndex - 1]
  if (!sheet) throw new Error(`xlsx 中没有工作表 s${target.sheetIndex}`)
  const parts = xlsxCommentParts(pkg, sheet)
  if (parts.commentsPath) {
    const bytes = pkg.files[parts.commentsPath]
    if (bytes) {
      const xml = new TextDecoder().decode(bytes)
      if (xlsxCommentEntries(xml).some((entry) => entry.ref.toUpperCase() === target.cell.toUpperCase())) {
        throw new Error(`单元格 ${target.cell} 已有批注，请先删除该批注`)
      }
    }
  }

  let commentsPath = parts.commentsPath
  let commentId: number
  if (commentsPath) {
    const bytes = pkg.files[commentsPath]
    if (!bytes) throw new Error(`xlsx 缺少批注文件 ${commentsPath}`)
    let commentsXml = new TextDecoder().decode(bytes)
    const ensured = xlsxEnsureCommentAuthor(commentsXml, author)
    commentsXml = ensured.xml
    commentId = xlsxCommentEntries(commentsXml).length + 1
    commentsXml = xlsxAppendXmlChild(
      commentsXml,
      'commentList',
      xlsxCommentListXml(target.cell, ensured.authorId, options.text),
    )
    pkg.files[commentsPath] = new TextEncoder().encode(commentsXml)
    xlsxAddContentType(pkg.files, commentsPath, XLSX_COMMENTS_CONTENT_TYPE)
    if (!parts.commentsRelId) {
      xlsxAddPartRelationship(pkg.files, parts.relsPath, XLSX_COMMENTS_REL_TYPE, `/${commentsPath}`)
    }
  } else {
    commentsPath = xlsxUnusedPartPath(pkg.files, 'xl/comments', 'comment', 'xml')
    pkg.files[commentsPath] = new TextEncoder().encode(
      xlsxNewCommentsXml(target.cell, author, options.text),
    )
    xlsxAddContentType(pkg.files, commentsPath, XLSX_COMMENTS_CONTENT_TYPE)
    xlsxAddPartRelationship(pkg.files, parts.relsPath, XLSX_COMMENTS_REL_TYPE, `/${commentsPath}`)
    commentId = 1
  }

  if (parts.vmlPath) {
    const bytes = pkg.files[parts.vmlPath]
    if (bytes) {
      pkg.files[parts.vmlPath] = new TextEncoder().encode(
        xlsxAppendVmlShape(new TextDecoder().decode(bytes), target.row, target.column),
      )
      if (!parts.vmlRelId) {
        xlsxAddPartRelationship(pkg.files, parts.relsPath, XLSX_VML_REL_TYPE, `/${parts.vmlPath}`)
      }
    }
  } else {
    const vmlPath = xlsxUnusedPartPath(pkg.files, 'xl/drawings', 'vmlDrawing', 'vml')
    pkg.files[vmlPath] = new TextEncoder().encode(xlsxNewVmlXml(target.row, target.column))
    xlsxEnsureDefaultContentType(pkg.files, 'vml', XLSX_VML_CONTENT_TYPE)
    xlsxAddPartRelationship(pkg.files, parts.relsPath, XLSX_VML_REL_TYPE, `/${vmlPath}`)
  }
  return finishXlsxCommentAdd(pkg, target, sheet, commentId, author, options.text)
}

function finishXlsxCommentAdd(
  pkg: XlsxPackage,
  target: { sheetIndex: number; row: number; column: number; elementId: string; cell: string },
  sheet: XlsxSheetRef,
  commentId: number,
  author: string,
  text: string,
): OfficeXlsxCommentAddResult {
  return {
    buffer: Buffer.from(zipSync(pkg.files, { level: 6 })),
    kind: 'sheet_cell',
    elementId: target.elementId,
    sheetId: `s${target.sheetIndex}`,
    sheetName: sheet.name,
    cell: target.cell,
    commentId,
    author,
    text,
  }
}

export function deleteXlsxCellComment(
  buffer: Buffer,
  options: OfficeXlsxCommentDeleteOptions,
): OfficeXlsxCommentDeleteResult {
  const target = xlsxCommentElementTarget(buffer, options)
  const pkg = xlsxOpenPackage(buffer)
  const sheet = pkg.sheets[target.sheetIndex - 1]
  if (!sheet) throw new Error(`xlsx 中没有工作表 s${target.sheetIndex}`)
  const parts = xlsxCommentParts(pkg, sheet)
  if (!parts.commentsPath || !pkg.files[parts.commentsPath]) {
    throw new Error(`工作表 ${sheet.name} 没有批注文件`)
  }
  const commentsXml = new TextDecoder().decode(pkg.files[parts.commentsPath])
  const entries = xlsxCommentEntries(commentsXml)
  const entry = entries.find((item) => item.ref.toUpperCase() === target.cell.toUpperCase())
  if (!entry) throw new Error(`单元格 ${target.cell} 没有批注`)
  const nextCommentsXml = `${commentsXml.slice(0, entry.start)}${commentsXml.slice(entry.end)}`
  const remainingEntries = entries.length - 1
  const commentId =
    target.commentId ||
    readXlsxComments(buffer).comments.find((item) => item.elementId === target.elementId)?.id ||
    1
  let nextVmlXml: string | undefined
  if (parts.vmlPath && pkg.files[parts.vmlPath]) {
    const vml = new TextDecoder().decode(pkg.files[parts.vmlPath])
    nextVmlXml = xlsxRemoveVmlShape(vml, target.row, target.column).xml
  }

  if (remainingEntries > 0) {
    pkg.files[parts.commentsPath] = new TextEncoder().encode(nextCommentsXml)
    if (parts.vmlPath && nextVmlXml !== undefined) {
      pkg.files[parts.vmlPath] = new TextEncoder().encode(nextVmlXml)
    }
  } else {
    delete pkg.files[parts.commentsPath]
    xlsxRemoveContentType(pkg.files, parts.commentsPath)
    xlsxRemoveRelationship(
      pkg.files,
      parts.relsPath,
      (attrs) => xlsxAttr(attrs, 'Type') === XLSX_COMMENTS_REL_TYPE,
    )
    if (parts.vmlPath) {
      if (pkg.files[parts.vmlPath] && nextVmlXml !== undefined && xlsxVmlHasNonCommentShapes(nextVmlXml)) {
        pkg.files[parts.vmlPath] = new TextEncoder().encode(nextVmlXml)
      } else {
        delete pkg.files[parts.vmlPath]
        delete pkg.files[xlsxPartRelsPath(parts.vmlPath)]
        xlsxRemoveContentType(pkg.files, parts.vmlPath)
        xlsxRemoveRelationship(
          pkg.files,
          parts.relsPath,
          (attrs) => xlsxAttr(attrs, 'Type') === XLSX_VML_REL_TYPE,
        )
      }
    }
  }

  return {
    buffer: Buffer.from(zipSync(pkg.files, { level: 6 })),
    kind: 'sheet_cell',
    elementId: target.elementId,
    sheetId: `s${target.sheetIndex}`,
    sheetName: sheet.name,
    cell: target.cell,
    commentId,
    deleted: true,
    remaining: remainingEntries,
  }
}

const XLSX_BUILTIN_NUM_FMTS: Array<[string, number]> = [
  ['General', 0],
  ['0', 1],
  ['0.00', 2],
  ['#,##0', 3],
  ['#,##0.00', 4],
  ['0%', 9],
  ['0.00%', 10],
  ['0.00E+00', 11],
  ['@', 49],
]

const XLSX_NAMED_COLORS: Record<string, string> = {
  black: 'FF000000',
  white: 'FFFFFFFF',
  red: 'FFFF0000',
  green: 'FF00B050',
  blue: 'FF0070C0',
  yellow: 'FFFFFF00',
  cyan: 'FF00FFFF',
  magenta: 'FFFF00FF',
}

function xlsxStyleColor(value: string, label: string): string | null {
  const trimmed = value.trim()
  if (!trimmed || /^(none|transparent)$/i.test(trimmed)) return null
  const named = XLSX_NAMED_COLORS[trimmed.toLowerCase()]
  const candidate = (named || trimmed).replace(/^#/, '').toUpperCase()
  if (/^[0-9A-F]{6}$/.test(candidate)) return `FF${candidate}`
  if (/^[0-9A-F]{8}$/.test(candidate)) return candidate
  throw new Error(`${label}颜色必须是 6 位十六进制（如 FF0000）或 black/red/green/blue/yellow/cyan/magenta/white`)
}

interface XlsxXmlBlock {
  start: number
  end: number
  attrs: string
  inner: string
  selfClosing: boolean
}

function xlsxXmlBlock(xml: string, tag: string): XlsxXmlBlock | null {
  const re = new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, 'i')
  const match = re.exec(xml)
  if (!match) return null
  return {
    start: match.index,
    end: match.index + match[0].length,
    attrs: match[1] ?? '',
    inner: match[2] ?? '',
    selfClosing: /\/\s*>$/i.test(match[0]) && match[2] === undefined,
  }
}

function xlsxNormalizeXml(value: string): string {
  return value.replace(/>\s*</g, '><').trim()
}

function xlsxSetCount(attrs: string, count: number): string {
  if (/\bcount\s*=\s*"[^"]*"/i.test(attrs)) {
    return attrs.replace(/\bcount\s*=\s*"[^"]*"/i, `count="${count}"`)
  }
  return `${attrs} count="${count}"`
}

function xlsxSetAttr(attrs: string, name: string, value: string | number): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`\\b${escaped}\\s*=\\s*"[^"]*"`, 'i')
  if (re.test(attrs)) return attrs.replace(re, `${name}="${value}"`)
  return `${attrs} ${name}="${value}"`
}

function xlsxBlockItems(xml: string, parentTag: string, childTag: string): string[] {
  const block = xlsxXmlBlock(xml, parentTag)
  if (!block) return []
  const items: string[] = []
  const re = new RegExp(`<${childTag}\\b[^>]*?(?:/>|>[\\s\\S]*?</${childTag}>)`, 'gi')
  let match: RegExpExecArray | null
  while ((match = re.exec(block.inner))) items.push(match[0])
  return items
}

function xlsxAppendBlockItem(
  xml: string,
  parentTag: string,
  childTag: string,
  item: string,
): { xml: string; index: number } {
  const block = xlsxXmlBlock(xml, parentTag)
  if (!block) throw new Error(`xlsx styles.xml 缺少 ${parentTag}`)
  const items = xlsxBlockItems(xml, parentTag, childTag)
  const inner = block.selfClosing ? item : `${block.inner}${item}`
  const nextAttrs = xlsxSetCount(block.attrs, items.length + 1)
  const next = `<${parentTag}${nextAttrs}>${inner}</${parentTag}>`
  return {
    xml: `${xml.slice(0, block.start)}${next}${xml.slice(block.end)}`,
    index: items.length,
  }
}

function xlsxUnderlineValue(value: boolean | string): string | null {
  if (value === false) return null
  if (value === true) return 'single'
  const normalized = String(value).trim().toLowerCase()
  if (!normalized || normalized === 'false' || normalized === 'none') return null
  return normalized
}

function xlsxFontInner(base: string, options: OfficeXlsxFormatOptions): string {
  let body = base.trim() || '<sz val="11"/><name val="Calibri"/><family val="2"/>'
  const remove = (tag: string): void => {
    body = body
      .replace(new RegExp(`<${tag}\\b[^>]*/>`, 'gi'), '')
      .replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'gi'), '')
  }
  if (options.bold !== undefined) {
    remove('b')
    if (options.bold) body = `<b/>${body}`
  }
  if (options.italic !== undefined) {
    remove('i')
    if (options.italic) body = `<i/>${body}`
  }
  if (options.underline !== undefined) {
    remove('u')
    const underline = xlsxUnderlineValue(options.underline)
    if (underline) body = `<u val="${encodeXmlText(underline)}"/>${body}`
  }
  if (options.color !== undefined) {
    remove('color')
    const color = xlsxStyleColor(options.color, '字体')
    if (color) body = `<color rgb="${color}"/>${body}`
  }
  if (options.fontSize !== undefined) {
    remove('sz')
    body = `<sz val="${options.fontSize}"/>${body}`
  }
  return body
}

function xlsxFillXml(color: string): string {
  return `<fill><patternFill patternType="solid"><fgColor rgb="${color}"/><bgColor indexed="64"/></patternFill></fill>`
}

function xlsxNumberFormat(
  stylesXml: string,
  formatCode: string,
): { xml: string; numFmtId: number; applied: boolean } {
  const code = formatCode.trim()
  if (!code) throw new Error('numberFormat 不能为空')
  const builtinId = /^builtin:(\d+)$/i.exec(code)
    ? Number.parseInt(code.slice('builtin:'.length), 10)
    : XLSX_BUILTIN_NUM_FMTS.find(([name]) => name === code)?.[1]
  if (builtinId !== undefined) return { xml: stylesXml, numFmtId: builtinId, applied: true }

  const block = xlsxXmlBlock(stylesXml, 'numFmts')
  const existing = block
    ? xlsxBlockItems(stylesXml, 'numFmts', 'numFmt').find((item) =>
        new RegExp(`formatCode\\s*=\\s*"${encodeXmlText(code).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'i').test(item),
      )
    : undefined
  if (existing) {
    const id = Number.parseInt(xlsxAttr(existing, 'numFmtId'), 10)
    if (Number.isFinite(id)) return { xml: stylesXml, numFmtId: id, applied: true }
  }

  const ids = block
    ? xlsxBlockItems(stylesXml, 'numFmts', 'numFmt')
        .map((item) => Number.parseInt(xlsxAttr(item, 'numFmtId'), 10))
        .filter((id) => Number.isFinite(id))
    : []
  const numFmtId = Math.max(163, ...ids) + 1
  const item = `<numFmt numFmtId="${numFmtId}" formatCode="${encodeXmlText(code)}"/>`
  if (block) {
    const appended = xlsxAppendBlockItem(stylesXml, 'numFmts', 'numFmt', item)
    return { xml: appended.xml, numFmtId, applied: true }
  }
  const sheetTag = /<styleSheet\b[^>]*>/i.exec(stylesXml)
  if (!sheetTag) throw new Error('xlsx styles.xml 缺少 styleSheet')
  const insertion = `${sheetTag[0]}<numFmts count="1">${item}</numFmts>`
  return {
    xml: `${stylesXml.slice(0, sheetTag.index)}${insertion}${stylesXml.slice(sheetTag.index + sheetTag[0].length)}`,
    numFmtId,
    applied: true,
  }
}

function xlsxCellWithStyle(cell: XlsxCellRef, styleIndex: number): string {
  let attrs = cell.attrs
  if (/\bs\s*=\s*"[^"]*"/i.test(attrs)) attrs = attrs.replace(/\bs\s*=\s*"[^"]*"/i, `s="${styleIndex}"`)
  else attrs = `${attrs} s="${styleIndex}"`
  if (/\/\s*>$/.test(cell.xml.trim())) return `<c${attrs}/>`
  return `<c${attrs}>${cell.xml.slice(cell.xml.indexOf('>') + 1, cell.xml.lastIndexOf('</c>'))}</c>`
}

export function formatXlsxCell(buffer: Buffer, options: OfficeXlsxFormatOptions): OfficeXlsxFormatResult {
  const refMatch = /^s(\d+)-r(\d+)-c(\d+)$/i.exec(options.elementId)
  if (!refMatch) throw new Error(`无法识别的 xlsx 单元格 ID: ${options.elementId}`)
  const sheetIndex = Number.parseInt(refMatch[1], 10)
  const row = Number.parseInt(refMatch[2], 10)
  const column = Number.parseInt(refMatch[3], 10)
  const pkg = xlsxOpenPackage(buffer)
  const sheet = pkg.sheets[sheetIndex - 1]
  if (!sheet) throw new Error(`xlsx 中没有工作表 s${sheetIndex}`)
  const sheetBytes = pkg.files[sheet.path]
  const stylesBytes = pkg.files['xl/styles.xml']
  if (!sheetBytes) throw new Error(`xlsx 缺少工作表文件 ${sheet.path}`)
  if (!stylesBytes) throw new Error('xlsx 缺少 xl/styles.xml，暂不支持创建单元格样式')
  let stylesXml = new TextDecoder().decode(stylesBytes)
  const sheetXml = new TextDecoder().decode(sheetBytes)
  const cell = xlsxParseCells(sheetXml, sheetIndex, pkg.sharedStrings).find(
    (item) => item.row === row && item.column === column,
  )
  if (!cell) throw new Error(`工作表 ${sheet.name} 的 ${xlsxColumnLetters(column)}${row} 是空单元格，请先写入内容再设置格式`)

  const applyParts: string[] = []
  if (options.bold !== undefined) applyParts.push(options.bold ? 'bold' : 'bold-clear')
  if (options.italic !== undefined) applyParts.push(options.italic ? 'italic' : 'italic-clear')
  if (options.underline !== undefined) applyParts.push(xlsxUnderlineValue(options.underline) ? 'underline' : 'underline-clear')
  if (options.color !== undefined) applyParts.push(xlsxStyleColor(options.color, '字体') ? 'color' : 'color-clear')
  if (options.fill !== undefined) applyParts.push(xlsxStyleColor(options.fill, '填充') ? 'fill' : 'fill-clear')
  if (options.fontSize !== undefined) applyParts.push('fontSize')
  if (options.numberFormat !== undefined) applyParts.push('numberFormat')
  if (applyParts.length === 0) throw new Error('至少指定一个 xlsx 格式属性')

  const fonts = xlsxBlockItems(stylesXml, 'fonts', 'font')
  const xfs = xlsxBlockItems(stylesXml, 'cellXfs', 'xf')
  const styleIndex = Number.parseInt(xlsxAttr(cell.attrs, 's'), 10)
  const baseXf = xfs[Number.isFinite(styleIndex) ? styleIndex : 0] ?? `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`
  const baseXfAttrs = /<xf\b([^>]*?)(?:\/>|>)/i.exec(baseXf)?.[1] ?? ''
  const baseFontId = Number.parseInt(xlsxAttr(baseXfAttrs, 'fontId'), 10) || 0
  const baseFillId = Number.parseInt(xlsxAttr(baseXfAttrs, 'fillId'), 10) || 0
  const baseFont = fonts[baseFontId] ?? ''
  const fontInner = xlsxFontInner(
    /<font\b[^>]*>([\s\S]*?)<\/font>/i.exec(baseFont)?.[1] ?? '',
    options,
  )
  let fontId = fonts.findIndex((item) => xlsxNormalizeXml(item) === xlsxNormalizeXml(`<font>${fontInner}</font>`))
  if (fontId < 0) {
    const appended = xlsxAppendBlockItem(stylesXml, 'fonts', 'font', `<font>${fontInner}</font>`)
    stylesXml = appended.xml
    fontId = appended.index
  }

  let fillId = baseFillId
  const fillColor = options.fill === undefined ? undefined : xlsxStyleColor(options.fill, '填充')
  if (options.fill !== undefined) {
    if (!fillColor) {
      fillId = 0
    } else {
      const fill = xlsxFillXml(fillColor)
      const existing = xlsxBlockItems(stylesXml, 'fills', 'fill').findIndex(
        (item) => xlsxNormalizeXml(item) === xlsxNormalizeXml(fill),
      )
      if (existing >= 0) fillId = existing
      else {
        const appended = xlsxAppendBlockItem(stylesXml, 'fills', 'fill', fill)
        stylesXml = appended.xml
        fillId = appended.index
      }
    }
  }

  let numFmtId = Number.parseInt(xlsxAttr(baseXfAttrs, 'numFmtId'), 10) || 0
  if (options.numberFormat !== undefined) {
    const format = xlsxNumberFormat(stylesXml, options.numberFormat)
    stylesXml = format.xml
    numFmtId = format.numFmtId
  }

  let nextXfAttrs = xlsxSetAttr(baseXfAttrs, 'fontId', fontId)
  nextXfAttrs = xlsxSetAttr(nextXfAttrs, 'fillId', fillId)
  nextXfAttrs = xlsxSetAttr(nextXfAttrs, 'numFmtId', numFmtId)
  nextXfAttrs = xlsxSetAttr(nextXfAttrs, 'applyFont', 1)
  if (fillId !== baseFillId) nextXfAttrs = xlsxSetAttr(nextXfAttrs, 'applyFill', 1)
  if (options.numberFormat !== undefined) nextXfAttrs = xlsxSetAttr(nextXfAttrs, 'applyNumberFormat', 1)
  const baseXfInner = /<xf\b[^>]*?(?:\/>|>([\s\S]*?)<\/xf>)/i.exec(baseXf)?.[1] ?? ''
  const nextXf = baseXfInner ? `<xf${nextXfAttrs}>${baseXfInner}</xf>` : `<xf${nextXfAttrs}/>`
  let nextStyleIndex = xlsxBlockItems(stylesXml, 'cellXfs', 'xf').findIndex(
    (item) => xlsxNormalizeXml(item) === xlsxNormalizeXml(nextXf),
  )
  if (nextStyleIndex < 0) {
    const appended = xlsxAppendBlockItem(stylesXml, 'cellXfs', 'xf', nextXf)
    stylesXml = appended.xml
    nextStyleIndex = appended.index
  }

  const nextSheetXml = `${sheetXml.slice(0, cell.start)}${xlsxCellWithStyle(cell, nextStyleIndex)}${sheetXml.slice(cell.end)}`
  pkg.files[sheet.path] = new TextEncoder().encode(nextSheetXml)
  pkg.files['xl/styles.xml'] = new TextEncoder().encode(stylesXml)
  return {
    buffer: Buffer.from(zipSync(pkg.files, { level: 6 })),
    elementId: options.elementId,
    kind: 'sheet_cell',
    applied: applyParts,
    styleIndex: nextStyleIndex,
  }
}
