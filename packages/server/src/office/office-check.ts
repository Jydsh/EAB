/**
 * Office 文档回读质检（G10）。
 *
 * 生成/编辑完 docx、xlsx、pptx 之后，「模型说改完了」和「用户双击打开是对的」
 * 之间还差一步：文件能不能读、结构有没有硬伤、打开会不会看到空白或溢出。
 * 这里只做**能自动判定**的检查，不猜排版好不好看：
 *
 * - docx：压缩包能否解、标题层级跳跃、空标题、有标题却没目录域、页脚没有页码域、
 *   同一张表各行单元格数不一致。
 * - xlsx：工作表名非法/超长/重名、空工作表、公式引用了不存在的工作表、
 *   公式没有缓存值（某些查看器显示空白，要 Excel 重算后再存）。
 * - pptx：形状超出画布、空幻灯片。
 *
 * 只读，不改文件。返回 `verdict`（ok / warn / broken）加上逐条 `issues`，
 * 每条都带 `code` 和可执行建议 `fix`，让上层能直接照着修。
 */
import { unzipSync } from 'fflate'
import { readDocxOutline, readPptxOutline, readXlsxOutline, type OfficeParagraph } from './office-content.js'

export type OfficeCheckKind = 'docx' | 'xlsx' | 'pptx'
export type OfficeCheckLevel = 'fail' | 'warn' | 'info'
export type OfficeCheckVerdict = 'ok' | 'warn' | 'broken'

export interface OfficeCheckIssue {
  level: OfficeCheckLevel
  code: string
  message: string
  where?: string
  fix?: string
}

export interface OfficeCheckReport {
  kind: OfficeCheckKind
  verdict: OfficeCheckVerdict
  issueCount: number
  issues: OfficeCheckIssue[]
  facts: Record<string, number | string | boolean>
}

const EMU_TOLERANCE = 10_000
const MAX_ISSUES = 40
const ILLEGAL_SHEET_CHARS = /[[\]:*?/\\]/

function decode(bytes: Uint8Array | undefined): string {
  if (!bytes) return ''
  return Buffer.from(bytes).toString('utf8')
}

function unzip(buffer: Buffer): Record<string, Uint8Array> | null {
  try {
    return unzipSync(new Uint8Array(buffer))
  } catch {
    return null
  }
}

function pushIssue(issues: OfficeCheckIssue[], issue: OfficeCheckIssue): void {
  if (issues.length >= MAX_ISSUES) return
  issues.push(issue)
}

function verdictOf(issues: OfficeCheckIssue[]): OfficeCheckVerdict {
  if (issues.some((issue) => issue.level === 'fail')) return 'broken'
  if (issues.some((issue) => issue.level === 'warn')) return 'warn'
  return 'ok'
}

/** 域代码（fldSimple 的 instr 与 fldChar 之间的 instrText）里找关键字。 */
function hasFieldCode(xml: string, keyword: string): boolean {
  const upper = keyword.toUpperCase()
  const simple = /<w:instr(?:Text)?[^>]*>([^<]*)</g
  let match: RegExpExecArray | null
  while ((match = simple.exec(xml))) {
    if (match[1].toUpperCase().includes(upper)) return true
  }
  const attr = /w:instr\s*=\s*"([^"]*)"/g
  while ((match = attr.exec(xml))) {
    if (match[1].toUpperCase().includes(upper)) return true
  }
  return false
}

/** 同一张表里各行 w:tc 数量不一致（Word 里表现为缺格/多格）。 */
function docxTableIssue(xml: string): { tables: number; ragged: string[] } {
  const ragged: string[] = []
  let tables = 0
  const tableRe = /<w:tbl[\s>][\s\S]*?<\/w:tbl>/g
  let table: RegExpExecArray | null
  while ((table = tableRe.exec(xml))) {
    tables += 1
    const rows = table[0].split(/<w:tr[\s>]/).slice(1)
    const counts = rows.map((row) => (row.match(/<w:tc[\s>]/g) || []).length).filter((n) => n > 0)
    if (counts.length < 2) continue
    const first = counts[0]
    if (counts.some((n) => n !== first)) ragged.push(`第 ${tables} 张表（${counts.join('/')} 列）`)
  }
  return { tables, ragged }
}

function checkDocx(buffer: Buffer): OfficeCheckReport {
  const facts: OfficeCheckReport['facts'] = {}
  const issues: OfficeCheckIssue[] = []
  const files = unzip(buffer)
  if (!files) {
    return {
      kind: 'docx',
      verdict: 'broken',
      issueCount: 1,
      issues: [{
        level: 'fail',
        code: 'docx.unreadable',
        message: '这个 docx 不是有效的压缩包，Word 打不开',
        fix: '重新生成这个文件；手工拼 XML 写出来的 .docx 一定要走 zip 打包。',
      }],
      facts: { readable: false },
    }
  }
  const documentXml = decode(files['word/document.xml'])
  if (!documentXml) {
    return {
      kind: 'docx',
      verdict: 'broken',
      issueCount: 1,
      issues: [{
        level: 'fail',
        code: 'docx.missing_document',
        message: '压缩包里没有 word/document.xml，Word 打不开',
        fix: '用 office.create 重建，或从模板另存一份再改。',
      }],
      facts: { readable: false },
    }
  }

  let outline
  try {
    outline = readDocxOutline(buffer, 400)
  } catch (error) {
    return {
      kind: 'docx',
      verdict: 'broken',
      issueCount: 1,
      issues: [{
        level: 'fail',
        code: 'docx.parse_failed',
        message: `正文结构解析失败：${String((error as Error)?.message || error)}`,
        fix: '文件可能被中途截断，重新生成。',
      }],
      facts: { readable: true },
    }
  }

  const paragraphs = outline.elements.filter((item): item is OfficeParagraph => item.kind === 'paragraph')
  const headings = paragraphs.filter((item) => Boolean(item.headingLevel))
  const emptyHeadings = headings.filter((item) => !item.text)
  facts.paragraphs = paragraphs.length
  facts.headings = headings.length
  facts.tables = outline.elements.filter((item) => item.kind === 'table').length
  facts.emptyHeadings = emptyHeadings.length
  facts.truncated = outline.truncated

  // 标题层级跳跃：h1 直接跳到 h3，目录会缺一层。
  for (let index = 1; index < headings.length; index += 1) {
    const previous = headings[index - 1]
    const current = headings[index]
    if (!previous.headingLevel || !current.headingLevel) continue
    if (current.headingLevel - previous.headingLevel > 1) {
      pushIssue(issues, {
        level: 'warn',
        code: 'docx.heading_skip',
        message: `标题层级从 ${previous.headingLevel} 级跳到 ${current.headingLevel} 级，目录会缺中间一层`,
        where: `「${current.text || '（空标题）'}」`,
        fix: '把这一处改成上一级 +1，或者补齐中间那一级标题。',
      })
      break
    }
  }

  if (emptyHeadings.length > 0) {
    pushIssue(issues, {
      level: 'warn',
      code: 'docx.empty_heading',
      message: `有 ${emptyHeadings.length} 个标题段落没有文字，Word 里会显示成空白行但占一级目录`,
      where: emptyHeadings.map((item) => item.id).slice(0, 5).join('、'),
      fix: '补标题文字，或把段落样式改回正文。',
    })
  }

  const footerXml = Object.keys(files)
    .filter((name) => /^word\/footer\d*\.xml$/.test(name))
    .map((name) => decode(files[name]))
    .join('')
  const pageScopes = `${documentXml}${footerXml}`
  const hasToc = hasFieldCode(documentXml, 'TOC')
  const hasPageField = hasFieldCode(pageScopes, 'PAGE') || hasFieldCode(documentXml, 'NUMPAGES')
  facts.hasToc = hasToc
  facts.hasPageField = hasPageField

  if (headings.length >= 2 && !hasToc) {
    pushIssue(issues, {
      level: 'warn',
      code: 'docx.no_toc',
      message: `有 ${headings.length} 个标题但没有目录域，打印/PDF 里看不到目录`,
      fix: '在 Word 里「引用 → 目录」插入一次；工具侧不伪造目录域。',
    })
  }
  if (!hasPageField) {
    pushIssue(issues, {
      level: 'warn',
      code: 'docx.no_page_field',
      message: '全篇没有页码域，两页以上打印出来没有页码',
      where: footerXml ? '页脚里没找到 PAGE 域' : '没有页脚',
      fix: '在 Word 页脚插入页码；工具侧不凭空写页脚。',
    })
  }

  const { ragged } = docxTableIssue(documentXml)
  if (ragged.length > 0) {
    pushIssue(issues, {
      level: 'warn',
      code: 'docx.table_ragged',
      message: '同一张表里各行的单元格数量不一致，Word 里会缺格或错位',
      where: ragged.slice(0, 4).join('；'),
      fix: '用 office.insert 重排这张表，或者删掉多余/补上缺失的单元格。',
    })
  }

  return { kind: 'docx', verdict: verdictOf(issues), issueCount: issues.length, issues, facts }
}

/** 从公式里抽 `表名!` 前缀，忽略函数名与引号写法差异。 */
function sheetRefsOf(formula: string): string[] {
  const names: string[] = []
  const quoted = /'([^']+)'!/g
  let match: RegExpExecArray | null
  while ((match = quoted.exec(formula))) names.push(match[1].replace(/''/g, "'"))
  const plain = /(^|[^\w.'])([A-Za-z0-9_\u4e00-\u9fa5.]+)!/g
  while ((match = plain.exec(formula))) names.push(match[2])
  return names
}

function checkXlsx(buffer: Buffer): OfficeCheckReport {
  const facts: OfficeCheckReport['facts'] = {}
  const issues: OfficeCheckIssue[] = []
  const files = unzip(buffer)
  if (!files) {
    return {
      kind: 'xlsx',
      verdict: 'broken',
      issueCount: 1,
      issues: [{
        level: 'fail',
        code: 'xlsx.unreadable',
        message: '这个 xlsx 不是有效的压缩包，Excel 打不开',
        fix: '重新生成；手写 XML 的 .xlsx 必须按 OOXML 打包。',
      }],
      facts: { readable: false },
    }
  }
  const workbookXml = decode(files['xl/workbook.xml'])
  if (!workbookXml) {
    return {
      kind: 'xlsx',
      verdict: 'broken',
      issueCount: 1,
      issues: [{
        level: 'fail',
        code: 'xlsx.missing_workbook',
        message: '压缩包里没有 xl/workbook.xml，Excel 打不开',
        fix: '用 office.create 重建，或从模板另存一份再改。',
      }],
      facts: { readable: false },
    }
  }

  let outline
  try {
    outline = readXlsxOutline(buffer, 1000)
  } catch (error) {
    return {
      kind: 'xlsx',
      verdict: 'broken',
      issueCount: 1,
      issues: [{
        level: 'fail',
        code: 'xlsx.parse_failed',
        message: `工作表解析失败：${String((error as Error)?.message || error)}`,
        fix: '文件可能被截断，重新生成。',
      }],
      facts: { readable: true },
    }
  }

  facts.sheetCount = outline.sheetCount
  const names = outline.sheets.map((sheet) => sheet.name)
  const lowerNames = new Map<string, number>()
  for (const name of names) {
    const key = name.toLowerCase()
    lowerNames.set(key, (lowerNames.get(key) ?? 0) + 1)
  }
  const duplicates = names.filter((name) => (lowerNames.get(name.toLowerCase()) ?? 0) > 1)
  if (duplicates.length > 0) {
    pushIssue(issues, {
      level: 'fail',
      code: 'xlsx.duplicate_sheet_name',
      message: '工作表重名（Excel 不允许，打开会被修复提示）',
      where: [...new Set(duplicates)].join('、'),
      fix: '把重名的表改成不同的名字。',
    })
  }
  const tooLong = names.filter((name) => name.length > 31)
  const illegal = names.filter((name) => ILLEGAL_SHEET_CHARS.test(name))
  if (tooLong.length > 0) {
    pushIssue(issues, {
      level: 'fail',
      code: 'xlsx.sheet_name_too_long',
      message: '工作表名超过 31 个字符，Excel 打不开',
      where: tooLong.slice(0, 4).join('、'),
      fix: '缩短到 31 字以内。',
    })
  }
  if (illegal.length > 0) {
    pushIssue(issues, {
      level: 'fail',
      code: 'xlsx.sheet_name_illegal',
      message: '工作表名里有 Excel 不允许的字符（[ ] : * ? / \\）',
      where: illegal.slice(0, 4).join('、'),
      fix: '把这些字符替换成中文括号或短横线。',
    })
  }

  const emptySheets = outline.sheets.filter((sheet) => sheet.cellCount === 0)
  facts.emptySheets = emptySheets.length
  if (emptySheets.length > 0) {
    pushIssue(issues, {
      level: 'warn',
      code: 'xlsx.empty_sheet',
      message: `有 ${emptySheets.length} 张工作表一个单元格都没有，打开时是一片空白页签`,
      where: emptySheets.map((sheet) => sheet.name).slice(0, 5).join('、'),
      fix: '删掉空表，或补上表头。',
    })
  }

  // 公式：引用不存在的表、没有缓存值。
  const known = new Set(names.map((name) => name.toLowerCase()))
  const sheetFiles = Object.keys(files).filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
  let formulaCount = 0
  let noCacheCount = 0
  const missingRefs = new Map<string, string>()
  const formulaRe = /<f[^>]*>([^<]*)<\/f>/g
  const cellRe = /<c[\s>][\s\S]*?<\/c>/g
  for (const file of sheetFiles) {
    const xml = decode(files[file])
    let formula: RegExpExecArray | null
    while ((formula = formulaRe.exec(xml))) {
      const text = formula[1].trim()
      if (!text) continue
      formulaCount += 1
      for (const ref of sheetRefsOf(text)) {
        if (!known.has(ref.toLowerCase())) missingRefs.set(ref, text.slice(0, 60))
      }
    }
    const cellBody = xml.match(cellRe) || []
    for (const cell of cellBody) {
      if (!/<f[\s>]/.test(cell)) continue
      if (/<v>[^<]+<\/v>/.test(cell)) continue
      noCacheCount += 1
    }
  }
  facts.formulas = formulaCount
  facts.formulasWithoutCache = noCacheCount
  if (missingRefs.size > 0) {
    pushIssue(issues, {
      level: 'fail',
      code: 'xlsx.formula_missing_sheet',
      message: '公式引用了不存在的工作表，Excel 打开会显示 #REF!',
      where: [...missingRefs.entries()].slice(0, 4).map(([ref, formula]) => `${ref}（=${formula}）`).join('；'),
      fix: '把公式里的表名改成现有工作表，或补回被删掉的那张表。',
    })
  }
  if (noCacheCount > 0) {
    pushIssue(issues, {
      level: 'warn',
      code: 'xlsx.formula_no_cache',
      message: `有 ${noCacheCount} 个公式没有缓存结果，部分查看器（含预览）会显示空白，要到 Excel 里重算再保存才会出现在表格里`,
      fix: '用 Excel 打开一次，Ctrl+Alt+F9 全表重算后保存。',
    })
  }

  return { kind: 'xlsx', verdict: verdictOf(issues), issueCount: issues.length, issues, facts }
}

function checkPptx(buffer: Buffer): OfficeCheckReport {
  const facts: OfficeCheckReport['facts'] = {}
  const issues: OfficeCheckIssue[] = []
  const files = unzip(buffer)
  if (!files) {
    return {
      kind: 'pptx',
      verdict: 'broken',
      issueCount: 1,
      issues: [{
        level: 'fail',
        code: 'pptx.unreadable',
        message: '这个 pptx 不是有效的压缩包，PowerPoint 打不开',
        fix: '重新生成；手写 XML 的 .pptx 必须按 OOXML 打包。',
      }],
      facts: { readable: false },
    }
  }
  const presentationXml = decode(files['ppt/presentation.xml'])
  const slideFiles = Object.keys(files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.replace(/\D+/g, '')) - Number(b.replace(/\D+/g, '')))
  if (!presentationXml || slideFiles.length === 0) {
    return {
      kind: 'pptx',
      verdict: 'broken',
      issueCount: 1,
      issues: [{
        level: 'fail',
        code: 'pptx.missing_slides',
        message: '压缩包里没有幻灯片或 ppt/presentation.xml，PowerPoint 打不开',
        fix: '用 office.create 重建，或从模板另存一份再改。',
      }],
      facts: { readable: false, slides: slideFiles.length },
    }
  }

  let outline
  try {
    outline = readPptxOutline(buffer, 400)
  } catch (error) {
    return {
      kind: 'pptx',
      verdict: 'broken',
      issueCount: 1,
      issues: [{
        level: 'fail',
        code: 'pptx.parse_failed',
        message: `幻灯片解析失败：${String((error as Error)?.message || error)}`,
        fix: '文件可能被截断，重新生成。',
      }],
      facts: { readable: true },
    }
  }

  const sizeMatch = presentationXml.match(/<p:sldSz[^>]*cx="(\d+)"[^>]*cy="(\d+)"/)
  const canvasW = sizeMatch ? Number(sizeMatch[1]) : 12_192_000
  const canvasH = sizeMatch ? Number(sizeMatch[2]) : 6_858_000
  facts.slideCount = outline.slideCount || slideFiles.length
  facts.canvas = `${canvasW}x${canvasH}`

  const emptySlides: string[] = []
  const overflows: string[] = []
  for (let index = 1; index <= slideFiles.length; index += 1) {
    const file = `ppt/slides/slide${index}.xml`
    const xml = decode(files[file])
    if (!xml) continue
    const shapes = xml.split(/<p:sp[\s>]/).slice(1)
    if (shapes.length === 0) emptySlides.push(`第 ${index} 页`)
    const shapeRe = /<p:sp[\s>][\s\S]*?<\/p:sp>/g
    let shape: RegExpExecArray | null
    while ((shape = shapeRe.exec(xml))) {
      const off = shape[0].match(/<a:off x="(-?\d+)" y="(-?\d+)"/)
      const ext = shape[0].match(/<a:ext cx="(\d+)" cy="(\d+)"/)
      if (!off || !ext) continue
      const right = Number(off[1]) + Number(ext[1])
      const bottom = Number(off[2]) + Number(ext[2])
      if (right > canvasW + EMU_TOLERANCE || bottom > canvasH + EMU_TOLERANCE) {
        overflows.push(`第 ${index} 页（右 ${Math.round(right / canvasW * 100)}% / 下 ${Math.round(bottom / canvasH * 100)}%）`)
        break
      }
    }
  }
  facts.overflowSlides = overflows.length
  facts.emptySlides = emptySlides.length

  if (overflows.length > 0) {
    pushIssue(issues, {
      level: 'warn',
      code: 'pptx.shape_overflow',
      message: `有 ${overflows.length} 页的形状超出画布，放映时会被裁掉`,
      where: overflows.slice(0, 4).join('；'),
      fix: '缩小这些形状或把位置往页面里挪；用 office.read_outline 看不清位置，需要直接改生成的形状尺寸。',
    })
  }
  if (emptySlides.length > 0) {
    pushIssue(issues, {
      level: 'warn',
      code: 'pptx.empty_slide',
      message: `有 ${emptySlides.length} 页上没有任何形状，放映时是全白页`,
      where: emptySlides.slice(0, 4).join('、'),
      fix: '补内容，或者删掉这一页。',
    })
  }

  return { kind: 'pptx', verdict: verdictOf(issues), issueCount: issues.length, issues, facts }
}

export function isOfficeCheckExt(ext: string): boolean {
  const value = String(ext || '').toLowerCase()
  return value === 'docx' || value === 'xlsx' || value === 'pptx'
}

export function checkOfficeDocument(buffer: Buffer, ext: string): OfficeCheckReport {
  const value = String(ext || '').toLowerCase()
  if (value === 'docx') return checkDocx(buffer)
  if (value === 'xlsx') return checkXlsx(buffer)
  if (value === 'pptx') return checkPptx(buffer)
  throw new Error('只支持 docx / xlsx / pptx 的质检')
}
