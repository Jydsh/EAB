/**
 * Office 内嵌预览的归一化结果：界面拿到的形状必须稳定，
 * 表格行数列数要如实带出「原表多大」，截断了也得说明白。
 */
import { describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { buildOfficePreview, isOfficePreviewExt, type OfficeDocxView, type OfficePptxView, type OfficeXlsxView } from '../src/office/office-preview.js'

function makeDocx(documentXml: string): Buffer {
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
      ),
      'word/_rels/document.xml.rels': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`,
      ),
      'word/document.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${documentXml}</w:body>
</w:document>`,
      ),
    }),
  )
}

const DOCX_SAMPLE = `
  <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>文件浏览器验证</w:t></w:r></w:p>
  <w:p><w:r><w:t>第一段：</w:t></w:r><w:r><w:t>人机双写 &amp; 冲突</w:t></w:r></w:p>
  <w:p></w:p>
  <w:tbl>
    <w:tr><w:tc><w:p><w:r><w:t>隐患</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>等级</w:t></w:r></w:p></w:tc></w:tr>
    <w:tr><w:tc><w:p><w:r><w:t>闸机</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>高</w:t></w:r></w:p></w:tc></w:tr>
  </w:tbl>
  <w:p><w:r><w:t>结束</w:t></w:r></w:p>
`

function makeXlsx(sheetXml: string, sheetName = '隐患台账'): Buffer {
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
      'xl/workbook.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
      ),
      'xl/_rels/workbook.xml.rels': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`,
      ),
      'xl/styles.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
  <borders count="1"><border/></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
</styleSheet>`,
      ),
      'xl/worksheets/sheet1.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${sheetXml}</sheetData>
</worksheet>`,
      ),
    }),
  )
}

function makePptx(): Buffer {
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
      'ppt/presentation.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>
</p:presentation>`,
      ),
      'ppt/slides/slide1.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody>
      <a:p><a:r><a:t>M5b 进度</a:t></a:r></a:p>
      <a:p><a:r><a:t>文件浏览器可以改文件了</a:t></a:r></a:p>
    </p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`,
      ),
    }),
  )
}

describe('office-preview', () => {
  it('只认 docx / xlsx / pptx 三种扩展名', () => {
    expect(isOfficePreviewExt('DOCX')).toBe(true)
    expect(isOfficePreviewExt('xlsx')).toBe(true)
    expect(isOfficePreviewExt('pptx')).toBe(true)
    expect(isOfficePreviewExt('pdf')).toBe(false)
    expect(isOfficePreviewExt('doc')).toBe(false)
    expect(() => buildOfficePreview(Buffer.from('x'), 'png')).toThrow('只支持 docx / xlsx / pptx')
  })

  it('docx：标题按级别、空段落保留成间距、表格带原表尺寸', () => {
    const view = buildOfficePreview(makeDocx(DOCX_SAMPLE), 'docx') as OfficeDocxView
    expect(view.kind).toBe('docx')
    expect(view.elementCount).toBe(5)
    expect(view.paragraphs).toBe(4)
    expect(view.tables).toBe(1)
    expect(view.truncated).toBe(false)
    const heading = view.blocks[0]
    expect(heading).toMatchObject({ type: 'heading', level: 1, text: '文件浏览器验证' })
    const paragraph = view.blocks[1]
    expect(paragraph.type).toBe('paragraph')
    if (paragraph.type === 'paragraph') expect(paragraph.text).toBe('第一段：人机双写 & 冲突')
    expect(view.blocks[2]).toMatchObject({ type: 'paragraph', text: '' })
    const table = view.blocks[3]
    expect(table.type).toBe('table')
    if (table.type === 'table') {
      expect(table.rows).toBe(2)
      expect(table.columns).toBe(2)
      expect(table.cells).toEqual([['隐患', '等级'], ['闸机', '高']])
      expect(table.truncated).toBe(false)
    }
    expect(view.blocks[4]).toMatchObject({ type: 'paragraph', text: '结束' })
  })

  it('docx：坏文件给中文原因，不把 zip 报错原样抛给界面', () => {
    expect(() => buildOfficePreview(Buffer.from('not a zip'), 'docx')).toThrow(/这个 Word 文档打不开/)
  })

  it('docx：大表格截断到 80 行 × 30 列，并标明原表多大', () => {
    const rows = Array.from({ length: 90 }, (_, r) =>
      `<w:tr>${Array.from({ length: 32 }, (_, c) => `<w:tc><w:p><w:r><w:t>${r + 1}-${c + 1}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`,
    ).join('')
    const view = buildOfficePreview(makeDocx(`<w:tbl>${rows}</w:tbl>`), 'docx') as OfficeDocxView
    const table = view.blocks[0]
    expect(table.type).toBe('table')
    if (table.type === 'table') {
      expect(table.rows).toBe(90)
      expect(table.columns).toBe(32)
      expect(table.cells.length).toBe(80)
      expect(table.cells[0].length).toBe(30)
      expect(table.truncated).toBe(true)
    }
  })

  it('xlsx：工作表名、行列坐标、公式标记都带出来', () => {
    const view = buildOfficePreview(
      makeXlsx(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>闸机</t></is></c><c r="B1" t="inlineStr"><is><t>等级</t></is></c></row>` +
          `<row r="2"><c r="A2" t="inlineStr"><is><t>东口</t></is></c><c r="B2"><v>3</v></c></row>` +
          `<row r="3"><c r="A3" t="inlineStr"><is><t>合计</t></is></c><c r="B3"><f>SUM(B2:B2)</f><v>3</v></c></row>`,
      ),
      'xlsx',
    ) as OfficeXlsxView
    expect(view.kind).toBe('xlsx')
    expect(view.sheetCount).toBe(1)
    expect(view.sheets[0].name).toBe('隐患台账')
    expect(view.sheets[0].rows).toBe(3)
    expect(view.sheets[0].columns).toBe(2)
    expect(view.sheets[0].cells.find((cell) => cell.row === 1 && cell.column === 1)?.text).toBe('闸机')
    expect(view.sheets[0].cells.find((cell) => cell.row === 2 && cell.column === 2)?.text).toBe('3')
    expect(view.sheets[0].cells.find((cell) => cell.row === 3 && cell.column === 2)?.formula).toBe(true)
  })

  it('xlsx：坏文件给中文原因', () => {
    expect(() => buildOfficePreview(Buffer.from('not a zip'), 'xlsx')).toThrow(/这个 Excel 打不开/)
  })

  it('pptx：按页给文字段落，空段被丢掉', () => {
    const view = buildOfficePreview(makePptx(), 'pptx') as OfficePptxView
    expect(view.kind).toBe('pptx')
    expect(view.slideCount).toBe(1)
    expect(view.slides[0].index).toBe(1)
    expect(view.slides[0].paragraphs).toEqual(['M5b 进度', '文件浏览器可以改文件了'])
  })

  it('pptx：坏文件给中文原因', () => {
    expect(() => buildOfficePreview(Buffer.from('not a zip'), 'pptx')).toThrow(/这个 PPT 打不开/)
  })
})
