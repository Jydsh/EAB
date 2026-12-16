import { describe, expect, it } from 'vitest'
import { zipSync } from 'fflate'
import { checkOfficeDocument, type OfficeCheckReport } from '../src/office/office-check.js'

function zip(files: Record<string, string>): Buffer {
  const entries: Record<string, Uint8Array> = {}
  for (const [name, content] of Object.entries(files)) {
    entries[name] = new Uint8Array(Buffer.from(content, 'utf8'))
  }
  return Buffer.from(zipSync(entries))
}

const codes = (report: OfficeCheckReport): string[] => report.issues.map((issue) => issue.code)

function docxBody(body: string): Buffer {
  return zip({
    'word/document.xml':
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  })
}

const paragraph = (style: string, text: string): string =>
  `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`

function xlsx(sheets: Array<{ name: string; rows: string }>): Buffer {
  const files: Record<string, string> = {
    'xl/workbook.xml':
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets>` +
      sheets
        .map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
        .join('') +
      `</sheets></workbook>`,
  }
  sheets.forEach((sheet, index) => {
    files[`xl/worksheets/sheet${index + 1}.xml`] = `<worksheet><sheetData>${sheet.rows}</sheetData></worksheet>`
  })
  return zip(files)
}

function pptx(slides: string[]): Buffer {
  const files: Record<string, string> = {
    'ppt/presentation.xml':
      `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
      `<p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
  }
  slides.forEach((xml, index) => {
    files[`ppt/slides/slide${index + 1}.xml`] = xml
  })
  return zip(files)
}

const SHAPE = (offX: number, extCx: number): string =>
  `<p:sp><p:spPr><a:xfrm><a:off x="${offX}" y="0"/><a:ext cx="${extCx}" cy="1000000"/></a:xfrm></p:spPr>` +
  `<p:txBody><a:p><a:r><a:t>内容</a:t></a:r></a:p></p:txBody></p:sp>`

const slide = (shapes: string): string =>
  `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
  `<p:cSld><p:spTree>${shapes}</p:spTree></p:cSld></p:sld>`

describe('office 回读质检 docx', () => {
  it('标题层级跳跃会报 heading_skip', () => {
    const buffer = docxBody(
      paragraph('Heading1', '一级') + paragraph('Heading3', '三级') + paragraph('Normal', '正文'),
    )
    const report = checkOfficeDocument(buffer, 'docx')
    expect(codes(report)).toContain('docx.heading_skip')
    expect(report.verdict).toBe('warn')
    expect(report.facts.headings).toBe(2)
  })

  it('有多个标题却没有目录域和页码域', () => {
    const buffer = docxBody(paragraph('Heading1', '一级') + paragraph('Heading2', '二级'))
    const report = checkOfficeDocument(buffer, 'docx')
    expect(codes(report)).toContain('docx.no_toc')
    expect(codes(report)).toContain('docx.no_page_field')
  })

  it('页脚有 PAGE 域就不再报缺页码', () => {
    const buffer = zip({
      'word/document.xml':
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
        paragraph('Heading1', '一级') +
        paragraph('Heading2', '二级') +
        `</w:body></w:document>`,
      'word/footer1.xml': `<w:ftr><w:p><w:r><w:instrText> PAGE </w:instrText></w:r></w:p></w:ftr>`,
    })
    const report = checkOfficeDocument(buffer, 'docx')
    expect(report.facts.hasPageField).toBe(true)
    expect(codes(report)).not.toContain('docx.no_page_field')
  })

  it('同一张表各行单元格数不一致会报 table_ragged', () => {
    const table =
      `<w:tbl><w:tr><w:tc><w:p/></w:tc></w:tr>` +
      `<w:tr><w:tc><w:p/></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>`
    const report = checkOfficeDocument(docxBody(table), 'docx')
    expect(codes(report)).toContain('docx.table_ragged')
  })

  it('不是压缩包时直接判 broken', () => {
    const report = checkOfficeDocument(Buffer.from('not a zip', 'utf8'), 'docx')
    expect(report.verdict).toBe('broken')
    expect(codes(report)).toEqual(['docx.unreadable'])
  })
})

describe('office 回读质检 xlsx', () => {
  it('工作表重名与空表分别报 fail / warn', () => {
    const buffer = xlsx([
      { name: '汇总', rows: `<row r="1"><c r="A1"><v>1</v></c></row>` },
      { name: '汇总', rows: '' },
    ])
    const report = checkOfficeDocument(buffer, 'xlsx')
    expect(codes(report)).toContain('xlsx.duplicate_sheet_name')
    expect(codes(report)).toContain('xlsx.empty_sheet')
    expect(report.verdict).toBe('broken')
  })

  it('公式引用不存在的工作表会报 formula_missing_sheet', () => {
    const buffer = xlsx([
      { name: '台账', rows: `<row r="1"><c r="A1"><f>SUM(明细!A1:A9)</f><v>12</v></c></row>` },
    ])
    const report = checkOfficeDocument(buffer, 'xlsx')
    expect(codes(report)).toContain('xlsx.formula_missing_sheet')
    expect(report.verdict).toBe('broken')
  })

  it('公式没有缓存值会报 formula_no_cache', () => {
    const buffer = xlsx([
      { name: '台账', rows: `<row r="1"><c r="A1"><f>1+1</f></c></row>` },
    ])
    const report = checkOfficeDocument(buffer, 'xlsx')
    expect(codes(report)).toContain('xlsx.formula_no_cache')
    expect(report.facts.formulasWithoutCache).toBe(1)
    expect(report.verdict).toBe('warn')
  })

  it('引用自身工作表的公式不误报', () => {
    const buffer = xlsx([
      { name: '台账', rows: `<row r="1"><c r="A1"><v>1</v></c></row><row r="2"><c r="A2"><f>台账!A1*2</f><v>2</v></c></row>` },
    ])
    const report = checkOfficeDocument(buffer, 'xlsx')
    expect(codes(report)).not.toContain('xlsx.formula_missing_sheet')
  })
})

describe('office 回读质检 pptx', () => {
  it('形状超出画布与空幻灯片都能报出来', () => {
    const buffer = pptx([
      slide(SHAPE(12_000_000, 1_000_000)),
      slide(''),
    ])
    const report = checkOfficeDocument(buffer, 'pptx')
    expect(codes(report)).toContain('pptx.shape_overflow')
    expect(codes(report)).toContain('pptx.empty_slide')
    expect(report.facts.slideCount).toBe(2)
    expect(report.verdict).toBe('warn')
  })

  it('正常页不误报', () => {
    const report = checkOfficeDocument(pptx([slide(SHAPE(1_000_000, 2_000_000))]), 'pptx')
    expect(report.verdict).toBe('ok')
    expect(report.issueCount).toBe(0)
  })

  it('缺 presentation.xml 判 broken', () => {
    const report = checkOfficeDocument(
      zip({ 'ppt/slides/slide1.xml': slide(SHAPE(0, 100)) }),
      'pptx',
    )
    expect(report.verdict).toBe('broken')
    expect(codes(report)).toEqual(['pptx.missing_slides'])
  })
})
