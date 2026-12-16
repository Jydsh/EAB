import {
  readDocxOutline,
  readPptxOutline,
  readXlsxOutline,
  type OfficeElement,
  type OfficeParagraph,
  type OfficeTable,
} from './office-content.js'

/**
 * 不依赖 OnlyOffice / LibreOffice 的 Office 只读预览。
 *
 * 只用 EAB 自己的 OOXML 解析（见 office-content.ts）把 docx / xlsx / pptx 摊成
 * 结构化块，交给前端画成"像文档"的样子。它不追求版式还原（页边距、字体、
 * 分栏一律不管），目标是在单机部署、没装文档服务的情况下，用户点开一个
 * Word 文件至少能读到里面的字、看到表格，而不是只有一句"暂不支持"。
 */

export type NativeOfficeKind = 'docx' | 'xlsx' | 'pptx'

export interface NativeOfficeParagraphBlock {
  readonly t: 'p'
  readonly level: number
  readonly text: string
  readonly style: string
}

export interface NativeOfficeTableBlock {
  readonly t: 'table'
  /** 第几张表（从 1 开始），与 office-content 的元素序一致 */
  readonly index: number
  readonly rows: number
  readonly columns: number
  readonly grid: string[][]
  /** 表格行数被截断时为 true */
  readonly truncated: boolean
}

export type NativeOfficeBlock = NativeOfficeParagraphBlock | NativeOfficeTableBlock

export interface NativeDocxPreview {
  readonly kind: 'docx'
  readonly paragraphs: number
  readonly tables: number
  readonly chars: number
  readonly blocks: NativeOfficeBlock[]
  readonly truncated: boolean
}

export interface NativeXlsxRow {
  readonly index: number
  readonly cells: string[]
  /** 该行的公式单元格序号（0 基），前端给这些格子加个角标 */
  readonly formulas: number[]
}

export interface NativeXlsxSheet {
  readonly id: string
  readonly name: string
  readonly rows: number
  readonly columns: number
  readonly cellCount: number
  readonly colLabels: string[]
  readonly grid: NativeXlsxRow[]
  readonly truncated: boolean
}

export interface NativeXlsxPreview {
  readonly kind: 'xlsx'
  readonly sheets: NativeXlsxSheet[]
  readonly truncated: boolean
}

export interface NativePptxSlide {
  readonly id: string
  readonly name: string
  readonly index: number
  readonly paragraphs: string[]
  readonly truncated: boolean
}

export interface NativePptxPreview {
  readonly kind: 'pptx'
  readonly slides: NativePptxSlide[]
  readonly truncated: boolean
}

export type NativeOfficePreview = NativeDocxPreview | NativeXlsxPreview | NativePptxPreview

/** 前端一次最多画这么多块/格，避免一个几十页的文档把右栏灌爆 */
const DOCX_MAX_ELEMENTS = 400
const DOCX_TABLE_MAX_ROWS = 40
const DOCX_TABLE_MAX_COLUMNS = 12
const XLSX_MAX_CELLS = 800
const XLSX_MAX_ROWS = 60
const XLSX_MAX_COLUMNS = 20
const PPTX_MAX_PARAGRAPHS = 500
const PPTX_MAX_SLIDES = 120

/** 超过这个体积直接不解析：单机预览不值得为 50MB 的 PPT 卡住事件循环 */
export const NATIVE_OFFICE_MAX_BYTES = 30 * 1024 * 1024

/** 只有 OOXML 包能这样拆；老二进制 doc/xls/ppt、rtf、odf 一律不走这条路 */
const NATIVE_EXTENSIONS = new Map<string, NativeOfficeKind>([
  ['docx', 'docx'],
  ['docm', 'docx'],
  ['dotx', 'docx'],
  ['dotm', 'docx'],
  ['xlsx', 'xlsx'],
  ['xlsm', 'xlsx'],
  ['xltx', 'xlsx'],
  ['pptx', 'pptx'],
  ['pptm', 'pptx'],
  ['potx', 'pptx'],
])

export function nativeOfficeKindOf(fileName: string): NativeOfficeKind | null {
  const ext = String(fileName || '')
    .toLowerCase()
    .split('.')
    .pop()
    ?.trim()
  if (!ext) return null
  return NATIVE_EXTENSIONS.get(ext) ?? null
}

/** 路径里已经是 OOXML 的那几种，路由用它决定要不要走原生预览 */
export function isNativeOfficeFile(fileName: string): boolean {
  return nativeOfficeKindOf(fileName) !== null
}

function columnLabel(column: number): string {
  let value = Math.max(1, column)
  let label = ''
  while (value > 0) {
    const rest = (value - 1) % 26
    label = String.fromCharCode(65 + rest) + label
    value = Math.floor((value - 1) / 26)
  }
  return label
}

function docxBlocks(elements: readonly OfficeElement[]): { blocks: NativeOfficeBlock[]; tables: number } {
  const blocks: NativeOfficeBlock[] = []
  let tables = 0
  for (const element of elements) {
    if (element.kind === 'paragraph') {
      const paragraph = element as OfficeParagraph
      const text = String(paragraph.text ?? '').trim()
      if (!text) continue
      blocks.push({
        t: 'p',
        level: paragraph.headingLevel ?? 0,
        text,
        style: String(paragraph.style ?? ''),
      })
      continue
    }
    const table = element as OfficeTable
    tables += 1
    const rows = (table.preview ?? []).slice(0, DOCX_TABLE_MAX_ROWS)
    const grid = rows.map((row) =>
      (row.cells ?? []).slice(0, DOCX_TABLE_MAX_COLUMNS).map((cell) => String(cell.text ?? '')),
    )
    blocks.push({
      t: 'table',
      index: tables,
      rows: table.rows ?? grid.length,
      columns: table.columns ?? (grid[0]?.length ?? 0),
      grid,
      truncated: (table.rows ?? grid.length) > grid.length || (table.columns ?? 0) > DOCX_TABLE_MAX_COLUMNS,
    })
  }
  return { blocks, tables }
}

function previewDocx(buffer: Buffer): NativeDocxPreview {
  const outline = readDocxOutline(buffer, DOCX_MAX_ELEMENTS, { includeTableRows: true })
  const { blocks, tables } = docxBlocks(outline.elements)
  const paragraphs = outline.elements.filter((element) => element.kind === 'paragraph').length
  const chars = blocks.reduce(
    (sum, block) => sum + (block.t === 'p' ? block.text.length : block.grid.reduce((s, row) => s + row.join('').length, 0)),
    0,
  )
  return {
    kind: 'docx',
    paragraphs,
    tables,
    chars,
    blocks,
    truncated: outline.truncated || outline.elementCount > DOCX_MAX_ELEMENTS,
  }
}

function previewXlsx(buffer: Buffer): NativeXlsxPreview {
  const outline = readXlsxOutline(buffer, XLSX_MAX_CELLS)
  const sheets: NativeXlsxSheet[] = outline.sheets.map((sheet) => {
    const byRow = new Map<number, { cells: (string | undefined)[]; formulas: number[] }>()
    for (const cell of sheet.cells) {
      const rowIndex = Math.max(1, Number(cell.row) || 1)
      const colIndex = Math.max(1, Number(cell.column) || 1)
      if (rowIndex > XLSX_MAX_ROWS || colIndex > XLSX_MAX_COLUMNS) continue
      let row = byRow.get(rowIndex)
      if (!row) {
        row = { cells: [], formulas: [] }
        byRow.set(rowIndex, row)
      }
      row.cells[colIndex - 1] = String(cell.text ?? '')
      if (cell.formula) row.formulas.push(colIndex - 1)
    }
    const maxColumn = Math.min(XLSX_MAX_COLUMNS, Math.max(1, sheet.columns))
    const grid: NativeXlsxRow[] = [...byRow.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, row]) => ({
        index,
        cells: Array.from({ length: maxColumn }, (_, i) => row.cells[i] ?? ''),
        formulas: row.formulas,
      }))
    return {
      id: sheet.id,
      name: sheet.name,
      rows: sheet.rows,
      columns: sheet.columns,
      cellCount: sheet.cellCount,
      colLabels: Array.from({ length: maxColumn }, (_, i) => columnLabel(i + 1)),
      grid,
      truncated: sheet.truncated || sheet.rows > XLSX_MAX_ROWS || sheet.columns > XLSX_MAX_COLUMNS,
    }
  })
  return { kind: 'xlsx', sheets, truncated: outline.truncated }
}

function previewPptx(buffer: Buffer): NativePptxPreview {
  const outline = readPptxOutline(buffer, PPTX_MAX_PARAGRAPHS)
  const slides: NativePptxSlide[] = outline.slides.slice(0, PPTX_MAX_SLIDES).map((slide, index) => ({
    id: slide.id,
    name: slide.name,
    index: index + 1,
    paragraphs: slide.paragraphs
      .map((paragraph) => String(paragraph.text ?? '').trim())
      .filter(Boolean),
    truncated: slide.truncated || slide.paragraphCount > slide.paragraphs.length,
  }))
  return { kind: 'pptx', slides, truncated: outline.truncated || outline.slideCount > PPTX_MAX_SLIDES }
}

/**
 * 把一份 Office 文件摊成只读预览数据；不认识的扩展名抛 null 由路由转成 415。
 * 解析失败（加密、损坏、伪后缀）抛原始错误，路由统一翻成"这个文件读不出来"。
 */
export function buildNativeOfficePreview(fileName: string, buffer: Buffer): NativeOfficePreview | null {
  const kind = nativeOfficeKindOf(fileName)
  if (!kind) return null
  if (buffer.length === 0) throw new Error('文件内容为空')
  if (kind === 'docx') return previewDocx(buffer)
  if (kind === 'xlsx') return previewXlsx(buffer)
  return previewPptx(buffer)
}
