/**
 * Office 文档的内嵌预览形状。
 *
 * 文件浏览器要「点开就能看」，但桌面端没有 Office 渲染内核；这里把 OOXML 里
 * 人和模型都看得懂的那一层（标题、段落、表格、单元格、幻灯片文字）取出来，
 * 交给界面按文档样式排版。只读、不改文件、不做格式还原：字体、字号、颜色、
 * 图片、页眉页脚一律不出现，界面也不假装自己排得跟 Word 一样。
 */
import { readDocxOutline, readPptxOutline, readXlsxOutline } from './office-content.js'

export type OfficePreviewKind = 'docx' | 'xlsx' | 'pptx'

/** 表格给前 80 行 × 30 列：一屏能看完，又不至于把整张台账塞进页面。 */
const TABLE_MAX_ROWS = 80
const TABLE_MAX_COLUMNS = 30
const DOCX_MAX_ELEMENTS = 400
/** `readXlsxOutline` 自身把上限收在 1000 个单元格，这里直接要满。 */
const XLSX_MAX_CELLS = 1000
const XLSX_MAX_SHEETS = 12
const PPTX_MAX_SLIDES = 60
const PPTX_MAX_PARAGRAPHS = 400

export interface OfficeDocHeading {
  type: 'heading'
  level: number
  text: string
}

export interface OfficeDocParagraph {
  type: 'paragraph'
  text: string
  /** 原文样式名（`Heading 2`、`标题 1`、`Normal`…），界面只留作提示，不据此排版。 */
  style: string
}

export interface OfficeDocTable {
  type: 'table'
  rows: number
  columns: number
  cells: string[][]
  truncated: boolean
}

export type OfficeDocBlock = OfficeDocHeading | OfficeDocParagraph | OfficeDocTable

export interface OfficeDocxView {
  kind: 'docx'
  elementCount: number
  paragraphs: number
  tables: number
  truncated: boolean
  blocks: OfficeDocBlock[]
}

export interface OfficeSheetCell {
  row: number
  column: number
  text: string
  formula?: boolean
}

export interface OfficeSheet {
  name: string
  rows: number
  columns: number
  cellCount: number
  truncated: boolean
  cells: OfficeSheetCell[]
}

export interface OfficeXlsxView {
  kind: 'xlsx'
  sheetCount: number
  truncated: boolean
  sheets: OfficeSheet[]
}

export interface OfficeSlide {
  name: string
  index: number
  paragraphCount: number
  truncated: boolean
  paragraphs: string[]
}

export interface OfficePptxView {
  kind: 'pptx'
  slideCount: number
  truncated: boolean
  slides: OfficeSlide[]
}

export type OfficePreview = OfficeDocxView | OfficeXlsxView | OfficePptxView

export function isOfficePreviewExt(ext: string): boolean {
  const value = String(ext || '').toLowerCase()
  return value === 'docx' || value === 'xlsx' || value === 'pptx'
}

export function buildOfficePreview(buffer: Buffer, ext: string): OfficePreview {
  const value = String(ext || '').toLowerCase()
  if (value === 'docx') return buildDocxView(buffer)
  if (value === 'xlsx') return buildXlsxView(buffer)
  if (value === 'pptx') return buildPptxView(buffer)
  throw new Error('只支持 docx / xlsx / pptx 的内嵌预览')
}

function buildDocxView(buffer: Buffer): OfficeDocxView {
  let outline
  try {
    outline = readDocxOutline(buffer, DOCX_MAX_ELEMENTS, { includeTableRows: true })
  } catch (error) {
    throw new Error(`这个 Word 文档打不开：${(error as Error)?.message || '文件结构不完整'}`)
  }
  const blocks: OfficeDocBlock[] = []
  let paragraphs = 0
  let tables = 0
  for (const element of outline.elements) {
    if (element.kind === 'paragraph') {
      paragraphs += 1
      const level = Number(element.headingLevel) || 0
      if (level > 0 && element.text) {
        blocks.push({ type: 'heading', level: Math.min(6, level), text: element.text })
      } else {
        blocks.push({ type: 'paragraph', text: element.text, style: String(element.style || '') })
      }
      continue
    }
    tables += 1
    const source = element.rowsData ?? element.preview
    const cells = source
      .slice(0, TABLE_MAX_ROWS)
      .map((row) => row.cells.slice(0, TABLE_MAX_COLUMNS).map((cell) => String(cell.text || '')))
    blocks.push({
      type: 'table',
      rows: element.rows,
      columns: element.columns,
      cells,
      truncated: element.rows > cells.length || element.columns > TABLE_MAX_COLUMNS,
    })
  }
  return {
    kind: 'docx',
    elementCount: outline.elementCount,
    paragraphs,
    tables,
    truncated: outline.truncated,
    blocks,
  }
}

function buildXlsxView(buffer: Buffer): OfficeXlsxView {
  let outline
  try {
    outline = readXlsxOutline(buffer, XLSX_MAX_CELLS)
  } catch (error) {
    throw new Error(`这个 Excel 打不开：${(error as Error)?.message || '文件结构不完整'}`)
  }
  const sheets: OfficeSheet[] = outline.sheets.slice(0, XLSX_MAX_SHEETS).map((sheet) => ({
    name: String(sheet.name || '工作表'),
    rows: Number(sheet.rows) || 0,
    columns: Number(sheet.columns) || 0,
    cellCount: Number(sheet.cellCount) || 0,
    truncated: Boolean(sheet.truncated),
    cells: sheet.cells.map((cell) => ({
      row: Number(cell.row) || 0,
      column: Number(cell.column) || 0,
      text: String(cell.text ?? ''),
      ...(cell.formula ? { formula: true } : {}),
    })),
  }))
  return {
    kind: 'xlsx',
    sheetCount: Number(outline.sheetCount) || sheets.length,
    truncated: outline.truncated || outline.sheets.length > XLSX_MAX_SHEETS,
    sheets,
  }
}

function buildPptxView(buffer: Buffer): OfficePptxView {
  let outline
  try {
    outline = readPptxOutline(buffer, PPTX_MAX_PARAGRAPHS)
  } catch (error) {
    throw new Error(`这个 PPT 打不开：${(error as Error)?.message || '文件结构不完整'}`)
  }
  const slides: OfficeSlide[] = outline.slides.slice(0, PPTX_MAX_SLIDES).map((slide, index) => ({
    name: String(slide.name || `第 ${index + 1} 页`),
    index: index + 1,
    paragraphCount: Number(slide.paragraphCount) || 0,
    truncated: Boolean(slide.truncated),
    paragraphs: slide.paragraphs.map((item) => String(item.text || '')).filter((text) => text.trim().length > 0),
  }))
  return {
    kind: 'pptx',
    slideCount: Number(outline.slideCount) || slides.length,
    truncated: outline.truncated || outline.slides.length > PPTX_MAX_SLIDES,
    slides,
  }
}
