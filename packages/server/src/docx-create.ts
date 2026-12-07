import { zipSync } from 'fflate'

/**
 * 从 Markdown 文本生成 docx。
 *
 * 只做「办公够用」的那一档：标题 1–3、正文段落、无序/有序列表、表格、**加粗**、引用。
 * 刻意不引第三方 docx 库：这里的输出要和服务端既有的 OOXML 编辑内核（office.* 那套
 * XML 直改）保持同一代际，少一层依赖就少一处“Word 提示修复”的风险。
 *
 * 列表用字面量「•」「1.」+ 缩进，而不是 numbering.xml：numbering 部件写错一个字段，
 * Word 就会弹“文档有问题需修复”，而字面量在 Word / WPS / OnlyOffice / 网页预览里都稳。
 */

export interface DocxBuildOptions {
  /** 写进 docProps 的标题；不影响正文。 */
  title?: string
  /** 正文字号（磅），默认 10.5（Word 中文正文常规值）。 */
  fontSize?: number
  /** 页脚写「第 N 页 / 共 M 页」（PAGE / NUMPAGES 域）。默认 false。 */
  pageNumbers?: boolean
  /** 第一个标题后插目录域（TOC），正文另起一页。默认 false。 */
  toc?: boolean
}

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
/** A4 去掉左右页边距后的可用宽度（twips）。 */
const BODY_WIDTH = 9070

function xmlEscape(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 把一段文本按 `**粗体**` 切开，返回可直接拼进 <w:p> 的 run 串。 */
function runsXml(text: string): string {
  const parts = text.split(/(\*\*[^*]+\*\*)/g)
  return parts.map((part) => {
    if (!part) return ''
    const bold = part.length > 4 && part.startsWith('**') && part.endsWith('**')
    const body = bold ? part.slice(2, -2) : part
    const rPr = bold ? '<w:rPr><w:b/><w:bCs/></w:rPr>' : ''
    return `<w:r>${rPr}<w:t xml:space="preserve">${xmlEscape(body)}</w:t></w:r>`
  }).join('')
}

function paragraphXml(text: string, options: { style?: string; indentLeft?: number; hanging?: number; italic?: boolean } = {}): string {
  const pPr: string[] = []
  if (options.style) pPr.push(`<w:pStyle w:val="${options.style}"/>`)
  if (options.indentLeft || options.hanging) {
    pPr.push(`<w:ind w:left="${options.indentLeft ?? 0}"${options.hanging ? ` w:hanging="${options.hanging}"` : ''}/>`)
  }
  if (options.italic) pPr.push('<w:rPr><w:i/><w:iCs/></w:rPr>')
  const pPrXml = pPr.length > 0 ? `<w:pPr>${pPr.join('')}</w:pPr>` : ''
  return `<w:p>${pPrXml}${runsXml(text)}</w:p>`
}

function emptyParagraph(): string {
  return '<w:p/>'
}

function splitRow(line: string): string[] {
  const body = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let current = ''
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]
    if (char === '\\' && body[index + 1] === '|') {
      current += '|'
      index += 1
      continue
    }
    if (char === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  cells.push(current.trim())
  return cells
}

function isTableSeparator(line: string): boolean {
  return /^\|?[\s:-]*-{2,}[\s:|-]*\|?\s*$/.test(line) && line.includes('-') && !/[^\s|:-]/.test(line)
}

function tableXml(rows: string[][]): string {
  const columns = Math.max(1, ...rows.map((row) => row.length))
  const cellWidth = Math.floor(BODY_WIDTH / columns)
  const border = (side: string): string => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="C9CDD4"/>`
  const grid = Array.from({ length: columns }, () => `<w:gridCol w:w="${cellWidth}"/>`).join('')
  const body = rows.map((row, rowIndex) => {
    const header = rowIndex === 0
    const cells = Array.from({ length: columns }, (_, columnIndex) => {
      const text = row[columnIndex] ?? ''
      const shade = header ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F3F5"/>' : ''
      const content = header ? paragraphXml(`**${text || ' '}**`) : paragraphXml(text)
      return `<w:tc><w:tcPr><w:tcW w:w="${cellWidth}" w:type="dxa"/>${shade}<w:vAlign w:val="center"/></w:tcPr>${content}</w:tc>`
    }).join('')
    const headerFlag = header ? '<w:trPr><w:tblHeader/></w:trPr>' : ''
    return `<w:tr>${headerFlag}${cells}</w:tr>`
  }).join('')
  return '<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>' +
    `${border('top')}${border('left')}${border('bottom')}${border('right')}${border('insideH')}${border('insideV')}` +
    `</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="108" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
    `<w:tblGrid>${grid}</w:tblGrid>${body}</w:tbl>`
}

/** 目录域：Word / WPS 打开后按 F9（或右键「更新域」）才出条目，但在包里是真实存在的域。 */
function tocFieldXml(): string {
  const run = (inner: string): string => `<w:r>${inner}</w:r>`
  const fieldChar = (type: 'begin' | 'separate' | 'end'): string =>
    `<w:fldChar w:fldCharType="${type}"${type === 'begin' ? ' w:dirty="true"' : ''}/>`
  return '<w:p><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr>' +
    run(fieldChar('begin')) +
    run('<w:instrText xml:space="preserve"> TOC \\o "1-3" \\h \\z \\u </w:instrText>') +
    run(fieldChar('separate')) +
    run('<w:t>（目录，右键「更新域」生成）</w:t>') +
    run(fieldChar('end')) +
    '</w:p>' +
    '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
}

/** 页脚：第 N 页 / 共 M 页。 */
function footerXml(): string {
  const run = (inner: string): string => `<w:r>${inner}</w:r>`
  const field = (instr: string, cached: string): string =>
    run('<w:fldChar w:fldCharType="begin"/>') +
    run(`<w:instrText xml:space="preserve"> ${instr} </w:instrText>`) +
    run('<w:fldChar w:fldCharType="separate"/>') +
    run(`<w:t>${cached}</w:t>`) +
    run('<w:fldChar w:fldCharType="end"/>')
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<w:ftr xmlns:w="${W_NS}" xmlns:r="${R_NS}">` +
    '<w:p><w:pPr><w:pStyle w:val="Footer"/><w:jc w:val="center"/></w:pPr>' +
    run('<w:t xml:space="preserve">第 </w:t>') +
    field('PAGE', '1') +
    run('<w:t xml:space="preserve"> 页 / 共 </w:t>') +
    field('NUMPAGES', '1') +
    run('<w:t xml:space="preserve"> 页</w:t>') +
    '</w:p></w:ftr>'
}

/** Markdown → document.xml 的 body 部分（不含 sectPr）。 */
function bodyXml(markdown: string, options: { toc?: boolean } = {}): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let tocPlaced = false
  let index = 0
  while (index < lines.length) {
    const raw = lines[index]
    const line = raw.replace(/\t/g, '    ')
    const trimmed = line.trim()

    if (!trimmed) {
      index += 1
      continue
    }

    // 表格：首行以 | 开头，第二行是分隔行
    if (trimmed.startsWith('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1].trim())) {
      const rows: string[][] = [splitRow(trimmed)]
      index += 2
      while (index < lines.length && lines[index].trim().startsWith('|')) {
        rows.push(splitRow(lines[index].trim()))
        index += 1
      }
      out.push(tableXml(rows))
      // 表格后面补一个空段落：Word 里连续表格贴在一起会看起来像一张表
      out.push(emptyParagraph())
      continue
    }

    if (/^#{1,6}\s+/.test(trimmed)) {
      const level = Math.min(3, (trimmed.match(/^#+/) as RegExpMatchArray)[0].length)
      const text = trimmed.replace(/^#+\s+/, '')
      out.push(paragraphXml(text, { style: `Heading${level}` }))
      if (options.toc && !tocPlaced) {
        out.push(tocFieldXml())
        tocPlaced = true
      }
      index += 1
      continue
    }

    if (/^([-*+])\s+/.test(trimmed)) {
      const text = trimmed.replace(/^([-*+])\s+/, '')
      out.push(paragraphXml(`• ${text}`, { indentLeft: 420, hanging: 210 }))
      index += 1
      continue
    }

    if (/^\d+[.)]\s+/.test(trimmed)) {
      out.push(paragraphXml(trimmed, { indentLeft: 420, hanging: 210 }))
      index += 1
      continue
    }

    if (/^>\s?/.test(trimmed)) {
      out.push(paragraphXml(trimmed.replace(/^>\s?/, ''), { indentLeft: 420, italic: true }))
      index += 1
      continue
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push(emptyParagraph())
      index += 1
      continue
    }

    out.push(paragraphXml(trimmed))
    index += 1
  }
  if (out.length === 0) out.push(emptyParagraph())
  return out.join('')
}

function stylesXml(fontSizeHalfPoints: number): string {
  const heading = (level: number, size: number, before: number, after: number): string =>
    `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/>` +
    '<w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>' +
    `<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="${before}" w:after="${after}" w:line="300" w:lineRule="auto"/><w:outlineLvl w:val="${level - 1}"/></w:pPr>` +
    `<w:rPr><w:b/><w:bCs/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<w:styles xmlns:w="${W_NS}">` +
    '<w:docDefaults><w:rPrDefault><w:rPr>' +
    '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="宋体" w:cs="Calibri"/>' +
    `<w:sz w:val="${fontSizeHalfPoints}"/><w:szCs w:val="${fontSizeHalfPoints}"/>` +
    '<w:lang w:val="en-US" w:eastAsia="zh-CN"/>' +
    '</w:rPr></w:rPrDefault>' +
    '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault>' +
    '</w:docDefaults>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/>' +
    `<w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="${fontSizeHalfPoints}"/></w:rPr></w:style>` +
    heading(1, 32, 240, 120) +
    heading(2, 28, 200, 100) +
    heading(3, 24, 160, 80) +
    '<w:style w:type="paragraph" w:styleId="Footer"><w:name w:val="footer"/><w:basedOn w:val="Normal"/>' +
    `<w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="${Math.max(14, fontSizeHalfPoints - 3)}"/></w:rPr></w:style>` +
    '</w:styles>'
}

/**
 * 生成一个 Word / WPS / OnlyOffice 都能直接打开的 docx。
 * 文本里的换行由调用方拆成段落，这里不猜测换行语义。
 */
export function buildDocxFromMarkdown(markdown: string, options: DocxBuildOptions = {}): Buffer {
  const fontSize = Math.min(72, Math.max(6, options.fontSize ?? 10.5))
  const halfPoints = Math.round(fontSize * 2)
  const encoder = new TextEncoder()
  const files: Record<string, Uint8Array> = {}
  const put = (path: string, xml: string): void => {
    files[path] = encoder.encode(xml)
  }

  const pageNumbers = options.pageNumbers === true
  const toc = options.toc === true
  put('[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    (pageNumbers
      ? '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
      : '') +
    (toc
      ? '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>'
      : '') +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '</Types>',
  )
  put('_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `<Relationship Id="rId1" Type="${R_NS}/officeDocument" Target="word/document.xml"/>` +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    '</Relationships>',
  )
  put('word/_rels/document.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `<Relationship Id="rId1" Type="${R_NS}/styles" Target="styles.xml"/>` +
    (pageNumbers ? `<Relationship Id="rId2" Type="${R_NS}/footer" Target="footer1.xml"/>` : '') +
    (toc ? `<Relationship Id="rId3" Type="${R_NS}/settings" Target="settings.xml"/>` : '') +
    '</Relationships>',
  )
  put('docProps/core.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    `<dc:title>${xmlEscape(options.title ?? '')}</dc:title>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:created>` +
    '</cp:coreProperties>',
  )
  put('word/styles.xml', stylesXml(halfPoints))
  if (pageNumbers) put('word/footer1.xml', footerXml())
  if (toc) {
    put('word/settings.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      `<w:settings xmlns:w="${W_NS}"><w:updateFields w:val="true"/><w:defaultTabStop w:val="420"/></w:settings>`,
    )
  }
  put('word/document.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body>` +
    bodyXml(markdown, { toc }) +
    '<w:sectPr>' +
    (pageNumbers ? '<w:footerReference w:type="default" r:id="rId2"/>' : '') +
    '<w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1440" w:right="1418" w:bottom="1440" w:left="1418" w:header="851" w:footer="992" w:gutter="0"/>' +
    '</w:sectPr></w:body></w:document>',
  )
  return Buffer.from(zipSync(files, { level: 6 }))
}

/** 从 Markdown 里解析出表格（xlsx 创建用）；没有表格返回 null。 */
export function tablesFromMarkdown(markdown: string, sheetName = 'Sheet1'): XlsxSheetInput[] | null {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const sheets: XlsxSheetInput[] = []
  let index = 0
  while (index < lines.length) {
    const trimmed = lines[index].trim()
    if (trimmed.startsWith('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1].trim())) {
      const rows: Array<Array<string | number>> = [splitRow(trimmed)]
      index += 2
      while (index < lines.length && lines[index].trim().startsWith('|')) {
        rows.push(splitRow(lines[index].trim()))
        index += 1
      }
      sheets.push({ name: sheets.length === 0 ? sheetName : `${sheetName}${sheets.length + 1}`, rows })
      continue
    }
    index += 1
  }
  if (sheets.length === 0) return null
  return sheets
}

export interface XlsxSheetInput {
  name: string
  rows: Array<Array<string | number | null | undefined>>
}
