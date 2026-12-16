/**
 * docx（Word OOXML）批注子系统：读取 / 新增 / 回复 / 解决 / 删除批注。
 *
 * 从 `office-content.ts` 迁出：纯 OOXML 解析与包内部件增改，不依赖正文改写入口，
 * 也不反向引用 `office-content.js`，避免环依赖；通用遍历解包在 `office-docx-helper.js`。
 */
import { zipSync } from 'fflate'
import { encodeXmlText } from './office-xml.js'
import {
  readDocxFiles,
  readDocumentXml,
  locateElementSegment,
  findOpen,
  matchingClose,
  runSegmentsOf,
  runXmlWithText,
  xmlAttribute,
  docxPartPath,
  textOfXml,
  DOCX_MAIN_NS,
} from './office-docx-helper.js'

const COMMENTS_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments'
const COMMENTS_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml'
const W14_NS = 'http://schemas.microsoft.com/office/word/2010/wordml'

export type OfficeCommentAction = 'add' | 'reply' | 'resolve' | 'delete' | 'list'

export interface OfficeCommentOptions {
  /** add / reply / resolve / delete / list，默认 add。 */
  action?: OfficeCommentAction
  /** `pN` 或 `tN-rN-cN`；add 必填。 */
  elementId?: string
  /** 目标批注 ID；reply / resolve / delete 必填。 */
  commentId?: number
  text?: string
  author?: string
  /** 短语范围起始字符偏移（含），只对 add 有效。 */
  start?: number
  /** 短语范围结束字符偏移（不含），只对 add 有效。 */
  end?: number
  /** 按文本定位短语范围，与 start/end 二选一。 */
  oldText?: string
  occurrence?: number
  /** resolve 是否标记为解决，默认 true；false 表示重新打开。 */
  resolved?: boolean
}
export interface DocxCommentSummary {
  id: number
  author: string
  initials: string
  date: string
  text: string
  anchor: string
  paraId: string
  parentId: number | null
  threadRootId: number
  resolved: boolean
  replyCount: number
  durableId: string | null
}

export interface DocxCommentReport {
  comments: DocxCommentSummary[]
  total: number
  open: number
  resolvedCount: number
  threads: number
}

export interface OfficeCommentResult {
  buffer: Buffer
  action: OfficeCommentAction
  changed: boolean
  elementId?: string
  kind?: 'paragraph' | 'table_cell'
  commentId?: number
  parentCommentId?: number
  author?: string
  text?: string
  start?: number
  end?: number
  resolved?: boolean
  replyId?: number
  deletedIds?: number[]
  deletedCommentIds?: number[]
  comments?: DocxCommentSummary[]
  total?: number
  open?: number
  resolvedCount?: number
  threads?: number
  unresolved?: number
}

export interface OfficeCommentAddResult extends OfficeCommentResult {
  elementId: string
  kind: 'paragraph' | 'table_cell'
  commentId: number
  author: string
  text: string
}

export interface OfficeCommentReplyResult extends OfficeCommentResult {
  commentId: number
  parentCommentId: number
  replyId: number
}

export interface OfficeCommentDeleteResult extends OfficeCommentResult {
  commentId: number
  deletedIds: number[]
}

function ensureCommentsPart(files: Record<string, Uint8Array>): string {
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

  let commentsPath = ''
  const relationships = [...rels.matchAll(/<Relationship\b([^>]*?)\/?>/gi)]
  for (const relationship of relationships) {
    if (xmlAttribute(relationship[1], 'Type') !== COMMENTS_REL_TYPE) continue
    commentsPath = docxPartPath(xmlAttribute(relationship[1], 'Target'))
    break
  }

  if (!commentsPath) {
    let target = 'comments.xml'
    let suffix = 0
    while (files[`word/${target}`]) {
      suffix += 1
      target = `comments${suffix}.xml`
    }
    const ids = new Set(
      relationships.map((relationship) => xmlAttribute(relationship[1], 'Id')).filter(Boolean),
    )
    let id = 'rIdEabComments'
    let idSuffix = 0
    while (ids.has(id)) {
      idSuffix += 1
      id = `rIdEabComments${idSuffix}`
    }
    const rel = `<Relationship Id="${id}" Type="${COMMENTS_REL_TYPE}" Target="${target}"/>`
    rels = rels.replace(/<\/Relationships>/, `${rel}</Relationships>`)
    files[relsPath] = new TextEncoder().encode(rels)
    commentsPath = `word/${target}`
  }
  if (!files[commentsPath]) {
    files[commentsPath] = new TextEncoder().encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:comments xmlns:w="${DOCX_MAIN_NS}"></w:comments>`,
    )
  }
  const partName = `/${commentsPath}`
  if (!new RegExp(`<Override\\b[^>]*PartName="${partName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'i').test(contentTypes)) {
    if (/<\/Types>/.test(contentTypes)) {
      contentTypes = contentTypes.replace(
        /<\/Types>/,
        `<Override PartName="${partName}" ContentType="${COMMENTS_CONTENT_TYPE}"/></Types>`,
      )
    } else if (/<Types\b[^>]*\/>/.test(contentTypes)) {
      contentTypes = contentTypes.replace(
        /<Types\b([^>]*)\/>/,
        `<Types$1><Override PartName="${partName}" ContentType="${COMMENTS_CONTENT_TYPE}"/></Types>`,
      )
    } else {
      throw new Error('[Content_Types].xml 缺少结束标签')
    }
    files[contentTypesPath] = new TextEncoder().encode(contentTypes)
  }
  if (!files[commentsPath]) throw new Error(`docx 缺少批注部件 ${commentsPath}`)
  return commentsPath
}

function nextCommentId(commentsXml: string): number {
  let max = 0
  const re = /<w:comment\b[^>]*w:id="(\d+)"/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(commentsXml))) max = Math.max(max, Number.parseInt(match[1], 10))
  return max + 1
}

function xmlAttributeExists(attrs: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${escaped}\\s*=\\s*"`, 'i').test(attrs)
}

function ensureCommentRoot(xml: string): string {
  let next = xml
  if (/<w:comments\b[^>]*\/>/.test(next)) {
    next = next.replace(/<w:comments\b([^>]*)\/>/i, '<w:comments$1></w:comments>')
  }
  if (!/xmlns:w14\s*=/.test(next)) {
    next = next.replace(/<w:comments\b([^>]*)>/i, `<w:comments$1 xmlns:w14="${W14_NS}">`)
  }
  return next
}

function relatedPartPath(files: Record<string, Uint8Array>, relType: string, fallback: string): string {
  const rels = files['word/_rels/document.xml.rels']
  if (rels) {
    const relsXml = new TextDecoder().decode(rels)
    for (const relationship of [...relsXml.matchAll(/<Relationship\b([^>]*?)\/?>/gi)]) {
      if (xmlAttribute(relationship[1], 'Type') !== relType) continue
      return docxPartPath(xmlAttribute(relationship[1], 'Target'))
    }
  }
  return files[fallback] ? fallback : ''
}

function ensureContentTypeEntry(files: Record<string, Uint8Array>, partPath: string, contentType: string): void {
  const contentTypesPath = '[Content_Types].xml'
  let contentTypes = files[contentTypesPath]
    ? new TextDecoder().decode(files[contentTypesPath])
    : `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>`
  if (!/<Types\b/i.test(contentTypes)) throw new Error('[Content_Types].xml 结构不完整')
  const partName = `/${partPath}`
  const present = new RegExp(
    `<Override\\b[^>]*PartName="${partName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`,
    'i',
  ).test(contentTypes)
  if (present) return
  if (/<\/Types>/.test(contentTypes)) {
    contentTypes = contentTypes.replace(
      /<\/Types>/,
      `<Override PartName="${partName}" ContentType="${contentType}"/></Types>`,
    )
  } else if (/<Types\b[^>]*\/>/.test(contentTypes)) {
    contentTypes = contentTypes.replace(
      /<Types\b([^>]*)\/>/,
      `<Types$1><Override PartName="${partName}" ContentType="${contentType}"/></Types>`,
    )
  } else {
    throw new Error('[Content_Types].xml 缺少结束标签')
  }
  files[contentTypesPath] = new TextEncoder().encode(contentTypes)
}

function ensureRelatedCommentsPart(
  files: Record<string, Uint8Array>,
  relType: string,
  contentType: string,
  baseName: string,
  rootXml: string,
): string {
  const relsPath = 'word/_rels/document.xml.rels'
  let rels = files[relsPath]
    ? new TextDecoder().decode(files[relsPath])
    : `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`
  if (!/<Relationships\b/i.test(rels)) throw new Error('word/_rels/document.xml.rels 结构不完整')

  let partPath = ''
  const relationships = [...rels.matchAll(/<Relationship\b([^>]*?)\/?>/gi)]
  for (const relationship of relationships) {
    if (xmlAttribute(relationship[1], 'Type') !== relType) continue
    partPath = docxPartPath(xmlAttribute(relationship[1], 'Target'))
    break
  }

  if (!partPath) {
    let target = baseName
    let suffix = 0
    while (files[`word/${target}`]) {
      suffix += 1
      target = `${baseName.replace(/\.xml$/i, '')}${suffix}.xml`
    }
    const ids = new Set(relationships.map((relationship) => xmlAttribute(relationship[1], 'Id')).filter(Boolean))
    const idBase = `rIdEab${baseName.replace(/\W+/g, '')}`
    let id = idBase
    let idSuffix = 0
    while (ids.has(id)) {
      idSuffix += 1
      id = `${idBase}${idSuffix}`
    }
    rels = rels.replace(
      /<\/Relationships>/,
      `<Relationship Id="${id}" Type="${relType}" Target="${target}"/></Relationships>`,
    )
    files[relsPath] = new TextEncoder().encode(rels)
    partPath = `word/${target}`
  }

  if (!files[partPath]) files[partPath] = new TextEncoder().encode(rootXml)
  ensureContentTypeEntry(files, partPath, contentType)
  return partPath
}

function ensureCommentsExtendedPart(files: Record<string, Uint8Array>): string {
  return ensureRelatedCommentsPart(
    files,
    'http://schemas.microsoft.com/office/2011/relationships/commentsExtended',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml',
    'commentsExtended.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w15:commentsEx xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"></w15:commentsEx>`,
  )
}

function ensureCommentsIdsPart(files: Record<string, Uint8Array>): string {
  return ensureRelatedCommentsPart(
    files,
    'http://schemas.microsoft.com/office/2016/09/relationships/commentsIds',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.commentsIds+xml',
    'commentsIds.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w16cid:commentsIds xmlns:w16cid="http://schemas.microsoft.com/office/word/2016/wordml/cid"></w16cid:commentsIds>`,
  )
}

function nextParaId(commentsXml: string, seed: number): string {
  const used = new Set(
    [...commentsXml.matchAll(/w14:paraId="([0-9A-Fa-f]{8})"/gi)].map((match) => match[1].toUpperCase()),
  )
  let value = (0x40000000 + seed) >>> 0
  let candidate = value.toString(16).toUpperCase().padStart(8, '0')
  while (used.has(candidate)) {
    value = (value + 1) >>> 0
    candidate = value.toString(16).toUpperCase().padStart(8, '0')
  }
  return candidate
}

function nextDurableId(commentsIdsXml: string, seed: number): string {
  const used = new Set(
    [...commentsIdsXml.matchAll(/w16cid:durableId="([0-9A-Fa-f]{8})"/gi)].map((match) => match[1].toUpperCase()),
  )
  let value = (0x50000000 + seed) >>> 0
  let candidate = value.toString(16).toUpperCase().padStart(8, '0')
  while (used.has(candidate)) {
    value = (value + 1) >>> 0
    candidate = value.toString(16).toUpperCase().padStart(8, '0')
  }
  return candidate
}

function commentBlockOf(commentsXml: string, id: number): string {
  const re = new RegExp(`<w:comment\\b[^>]*w:id="${id}"[^>]*>[\\s\\S]*?</w:comment>`, 'i')
  const match = re.exec(commentsXml)
  if (!match) throw new Error(`没有找到批注 id=${id}`)
  return match[0]
}

function commentParaId(commentsXml: string, id: number): string {
  const block = commentBlockOf(commentsXml, id)
  const paragraph = /<w:p\b([^>]*)>/i.exec(block)
  return paragraph ? xmlAttribute(paragraph[1], 'w14:paraId') : ''
}

function ensureCommentParaId(commentsXml: string, id: number): { xml: string; paraId: string } {
  let xml = ensureCommentRoot(commentsXml)
  const existing = commentParaId(xml, id)
  if (existing) return { xml, paraId: existing }
  const block = commentBlockOf(xml, id)
  const paragraph = /<w:p\b([^>]*)>/i.exec(block)
  if (!paragraph) throw new Error(`批注 id=${id} 没有段落，无法生成 paraId`)
  const paraId = nextParaId(xml, id)
  const replacement = block.replace(
    paragraph[0],
    paragraph[0].trimEnd().endsWith('/>')
      ? `<w:p${paragraph[1].replace(/\/$/, '')} w14:paraId="${paraId}"></w:p>`
      : `<w:p${paragraph[1]} w14:paraId="${paraId}">`,
  )
  xml = xml.replace(block, replacement)
  return { xml, paraId }
}

function commentEntryXml(id: number, author: string, text: string, paraId: string, parentId?: number): string {
  const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : ''
  void parentId
  return (
    `<w:comment w:id="${id}" w:author="${encodeXmlText(author)}" ` +
    `w:initials="${encodeXmlText(author.slice(0, 8))}" w:date="${new Date().toISOString()}">` +
    `<w:p w14:paraId="${paraId}" w14:textId="77777777">` +
    `<w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:annotationRef/></w:r>` +
    `<w:r><w:t${preserve}>${encodeXmlText(text)}</w:t></w:r>` +
    `</w:p></w:comment>`
  )
}

function appendCommentEx(xml: string, paraId: string, parentParaId: string | undefined, done: boolean): string {
  if (!/<\/w15:commentsEx>/.test(xml)) throw new Error('commentsExtended.xml 结构不完整')
  const parent = parentParaId ? ` w15:paraIdParent="${parentParaId}"` : ''
  return xml.replace(
    /<\/w15:commentsEx>/,
    `<w15:commentEx w15:paraId="${paraId}"${parent} w15:done="${done ? '1' : '0'}"/></w15:commentsEx>`,
  )
}

function appendCommentId(xml: string, paraId: string, durableId: string): string {
  if (!/<\/w16cid:commentsIds>/.test(xml)) throw new Error('commentsIds.xml 结构不完整')
  return xml.replace(
    /<\/w16cid:commentsIds>/,
    `<w16cid:commentId w16cid:paraId="${paraId}" w16cid:durableId="${durableId}"/></w16cid:commentsIds>`,
  )
}

function commentExEntries(xml: string): Array<{ paraId: string; parentParaId: string; done: boolean }> {
  const result: Array<{ paraId: string; parentParaId: string; done: boolean }> = []
  for (const match of xml.matchAll(/<w15:commentEx\b([^>]*?)\/?>/gi)) {
    const attrs = match[1]
    const paraId = xmlAttribute(attrs, 'w15:paraId').toUpperCase()
    if (!paraId) continue
    const doneValue = xmlAttribute(attrs, 'w15:done').toLowerCase()
    result.push({
      paraId,
      parentParaId: xmlAttribute(attrs, 'w15:paraIdParent').toUpperCase(),
      done: doneValue === '1' || doneValue === 'true' || doneValue === 'on',
    })
  }
  return result
}

function commentIdsEntries(xml: string): Array<{ paraId: string; durableId: string }> {
  const result: Array<{ paraId: string; durableId: string }> = []
  for (const match of xml.matchAll(/<w16cid:commentId\b([^>]*?)\/?>/gi)) {
    const paraId = xmlAttribute(match[1], 'w16cid:paraId').toUpperCase()
    if (paraId) {
      result.push({ paraId, durableId: xmlAttribute(match[1], 'w16cid:durableId').toUpperCase() })
    }
  }
  return result
}

function ensureCommentExEntry(
  xml: string,
  paraId: string,
  parentParaId: string | undefined,
  done: boolean,
): string {
  const re = new RegExp(`<w15:commentEx\\b[^>]*w15:paraId="${paraId}"[^>]*\\/?>`, 'i')
  const match = re.exec(xml)
  if (!match) return appendCommentEx(xml, paraId, parentParaId, done)
  let attrs = match[0].slice('<w15:commentEx'.length, match[0].indexOf('>')).replace(/\/$/, '')
  if (attrs.match(/w15:done\s*=\s*"[^"]*"/i)) {
    attrs = attrs.replace(/w15:done\s*=\s*"[^"]*"/i, `w15:done="${done ? '1' : '0'}"`)
  } else {
    attrs += ` w15:done="${done ? '1' : '0'}"`
  }
  if (parentParaId && !xmlAttributeExists(attrs, 'w15:paraIdParent')) {
    attrs += ` w15:paraIdParent="${parentParaId}"`
  }
  return xml.replace(match[0], `<w15:commentEx${attrs}/>`)
}

function ensureCommentIdEntry(xml: string, paraId: string, durableId: string): string {
  const re = new RegExp(`<w16cid:commentId\\b[^>]*w16cid:paraId="${paraId}"[^>]*\\/?>`, 'i')
  return re.test(xml) ? xml : appendCommentId(xml, paraId, durableId)
}

function commentAnchor(documentXml: string, id: number): string {
  const startRe = new RegExp(`<w:commentRangeStart\\b[^>]*w:id="${id}"[^>]*/>`, 'i')
  const endRe = new RegExp(`<w:commentRangeEnd\\b[^>]*w:id="${id}"[^>]*/>`, 'i')
  const start = startRe.exec(documentXml)
  if (!start) return ''
  const rest = documentXml.slice(start.index + start[0].length)
  const end = endRe.exec(rest)
  if (!end) return ''
  return textOfXml(rest.slice(0, end.index)).trim()
}

function parseDocxComments(commentsXml: string, documentXml: string): DocxCommentSummary[] {
  const parsed: Array<{
    id: number
    author: string
    initials: string
    date: string
    text: string
    paraId: string
    resolved: boolean
  }> = []
  for (const match of commentsXml.matchAll(/<w:comment\b([^>]*)>([\s\S]*?)<\/w:comment>/gi)) {
    const attrs = match[1]
    const id = Number.parseInt(xmlAttribute(attrs, 'w:id'), 10)
    if (!Number.isFinite(id)) continue
    const paragraph = /<w:p\b([^>]*)>/i.exec(match[2])
    parsed.push({
      id,
      author: xmlAttribute(attrs, 'w:author') || '未知作者',
      initials: xmlAttribute(attrs, 'w:initials'),
      date: xmlAttribute(attrs, 'w:date'),
      text: textOfXml(match[2]).trim(),
      paraId: paragraph ? xmlAttribute(paragraph[1], 'w14:paraId').toUpperCase() : '',
      resolved: false,
    })
  }
  return parsed.map((comment) => ({
    ...comment,
    anchor: commentAnchor(documentXml, comment.id),
    parentId: null,
    threadRootId: comment.id,
    resolved: false,
    replyCount: 0,
    durableId: null,
  }))
}

function completeCommentThreads(
  comments: Array<Omit<DocxCommentSummary, 'parentId' | 'threadRootId' | 'resolved' | 'durableId' | 'replyCount'>>,
  exEntries: Array<{ paraId: string; parentParaId: string; done: boolean }>,
  idEntries: Array<{ paraId: string; durableId: string }>,
): DocxCommentSummary[] {
  const byPara = new Map<string, (typeof comments)[number]>()
  for (const comment of comments) if (comment.paraId) byPara.set(comment.paraId, comment)
  const exByPara = new Map(exEntries.map((entry) => [entry.paraId, entry]))
  const durableByPara = new Map(idEntries.map((entry) => [entry.paraId, entry.durableId]))
  const completed = comments.map((comment) => {
    const ex = comment.paraId ? exByPara.get(comment.paraId) : undefined
    const parent = ex?.parentParaId ? byPara.get(ex.parentParaId) : undefined
    let rootId = comment.id
    const visited = new Set<number>()
    let cursor = parent
    while (cursor && !visited.has(cursor.id)) {
      visited.add(cursor.id)
      rootId = cursor.id
      const cursorEx = cursor.paraId ? exByPara.get(cursor.paraId) : undefined
      cursor = cursorEx?.parentParaId ? byPara.get(cursorEx.parentParaId) : undefined
    }
    return {
      ...comment,
      parentId: parent?.id ?? null,
      threadRootId: rootId,
      resolved: ex?.done ?? false,
      durableId: comment.paraId ? durableByPara.get(comment.paraId) ?? null : null,
      replyCount: 0,
    }
  })
  const replyCounts = new Map<number, number>()
  for (const comment of completed) {
    if (comment.parentId !== null) replyCounts.set(comment.parentId, (replyCounts.get(comment.parentId) ?? 0) + 1)
  }
  return completed.map((comment) => ({ ...comment, replyCount: replyCounts.get(comment.id) ?? 0 }))
}

function commentsPartOf(files: Record<string, Uint8Array>): { path: string; xml: string } | undefined {
  const path = relatedPartPath(files, COMMENTS_REL_TYPE, 'word/comments.xml')
  if (!path || !files[path]) return undefined
  return { path, xml: new TextDecoder().decode(files[path]) }
}

function extendedPartOf(files: Record<string, Uint8Array>): { path: string; xml: string } | undefined {
  const path = relatedPartPath(
    files,
    'http://schemas.microsoft.com/office/2011/relationships/commentsExtended',
    'word/commentsExtended.xml',
  )
  if (!path || !files[path]) return undefined
  return { path, xml: new TextDecoder().decode(files[path]) }
}

function idsPartOf(files: Record<string, Uint8Array>): { path: string; xml: string } | undefined {
  const path = relatedPartPath(
    files,
    'http://schemas.microsoft.com/office/2016/09/relationships/commentsIds',
    'word/commentsIds.xml',
  )
  if (!path || !files[path]) return undefined
  return { path, xml: new TextDecoder().decode(files[path]) }
}

export function readDocxComments(buffer: Buffer): DocxCommentReport {
  const files = readDocxFiles(buffer)
  const commentsPart = commentsPartOf(files)
  if (!commentsPart) {
    return {
      comments: [],
      total: 0,
      open: 0,
      resolvedCount: 0,
      threads: 0,
    }
  }
  const documentXml = readDocumentXml(files)
  const base = parseDocxComments(commentsPart.xml, documentXml)
  const extended = extendedPartOf(files)
  const ids = idsPartOf(files)
  const comments = completeCommentThreads(
    base.map((comment) => ({
      id: comment.id,
      author: comment.author,
      initials: comment.initials,
      date: comment.date,
      text: comment.text,
      anchor: comment.anchor,
      paraId: comment.paraId,
    })),
    extended ? commentExEntries(extended.xml) : [],
    ids ? commentIdsEntries(ids.xml) : [],
  )
  const replyCounts = new Map<number, number>()
  for (const comment of comments) {
    if (comment.parentId !== null) {
      replyCounts.set(comment.parentId, (replyCounts.get(comment.parentId) ?? 0) + 1)
    }
  }
  const withReplyCount = comments.map((comment) => ({
    ...comment,
    replyCount: replyCounts.get(comment.id) ?? 0,
  }))
  const resolvedCount = withReplyCount.filter((comment) => comment.resolved).length
  const roots = new Set(withReplyCount.map((comment) => comment.threadRootId))
  return {
    comments: withReplyCount,
    total: withReplyCount.length,
    open: withReplyCount.length - resolvedCount,
    resolvedCount,
    threads: roots.size,
  }
}

function commentRangeOffsets(
  segmentXml: string,
  options: OfficeCommentOptions,
): { start: number; end: number } | undefined {
  const hasPhrase = typeof options.oldText === 'string'
  const hasOffsets = options.start !== undefined || options.end !== undefined
  if (!hasPhrase && !hasOffsets) return undefined
  if (hasPhrase && hasOffsets) throw new Error('oldText 和 start/end 只能二选一')
  if (/<w:(?:br|tab)\b/i.test(segmentXml)) throw new Error('批注短语范围暂不支持含换行或制表符的元素')
  const runs = runSegmentsOf(segmentXml)
  if (runs.length === 0) throw new Error('目标元素没有可批注的文本')
  const totalLength = runs[runs.length - 1].textEnd
  let start = 0
  let end = totalLength
  if (hasPhrase) {
    const phrase = String(options.oldText)
    if (!phrase) throw new Error('oldText 不能为空')
    const matches: number[] = []
    let from = 0
    while (from < totalLength) {
      const found = runs.map((run) => run.text).join('').indexOf(phrase, from)
      if (found < 0) break
      matches.push(found)
      from = found + Math.max(1, phrase.length)
    }
    if (matches.length === 0) throw new Error(`目标元素中没有找到 oldText: ${phrase}`)
    const occurrence = options.occurrence ?? 1
    if (occurrence === 0) throw new Error('批注暂不支持 occurrence=0；请指定单处')
    if (occurrence < 1 || occurrence > matches.length) {
      throw new Error(`oldText 命中 ${matches.length} 次，occurrence=${occurrence} 超出范围`)
    }
    if (matches.length > 1 && options.occurrence === undefined) {
      throw new Error(`oldText 命中 ${matches.length} 次，请指定 occurrence（1 起）`)
    }
    start = matches[occurrence - 1]
    end = start + phrase.length
  } else {
    if (options.start === undefined || options.end === undefined) {
      throw new Error('start 和 end 必须同时提供')
    }
    start = options.start
    end = options.end
  }
  if (!Number.isInteger(start) || !Number.isInteger(end)) throw new Error('start/end 必须是整数偏移')
  if (start < 0 || end <= start || end > totalLength) {
    throw new Error(`批注范围必须在 0 到 ${totalLength} 之间，且 start 小于 end`)
  }
  return { start, end }
}

function commentStartXml(id: number): string {
  return `<w:commentRangeStart w:id="${id}"/>`
}

function commentEndAndReferenceXml(id: number): string {
  return `<w:commentRangeEnd w:id="${id}"/><w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="${id}"/></w:r>`
}

function paragraphCommentStart(xml: string, paragraphStart: number, id: number): string {
  const openEnd = xml.indexOf('>', paragraphStart)
  if (openEnd < 0) throw new Error('批注目标段落结构不完整')
  let at = openEnd + 1
  const pPr = findOpen(xml, 'w:pPr', at)
  if (pPr >= 0) {
    const pPrOpenEnd = xml.indexOf('>', pPr) + 1
    const pPrOpenTag = xml.slice(pPr, pPrOpenEnd)
    at = pPrOpenTag.trimEnd().endsWith('/>') ? pPrOpenEnd : matchingClose(xml, pPr, 'w:pPr')
  }
  return xml.slice(0, at) + commentStartXml(id) + xml.slice(at)
}

function paragraphCommentEnd(xml: string, paragraphStart: number, id: number): string {
  const close = xml.indexOf('</w:p>', paragraphStart)
  if (close < 0) throw new Error('批注目标段落缺少结束标签')
  return xml.slice(0, close) + commentEndAndReferenceXml(id) + xml.slice(close)
}

function paragraphSegments(xml: string): Array<{ start: number; end: number }> {
  const result: Array<{ start: number; end: number }> = []
  let pos = 0
  while (pos < xml.length) {
    const start = findOpen(xml, 'w:p', pos)
    if (start < 0) break
    const end = matchingClose(xml, start, 'w:p')
    if (end <= start) break
    result.push({ start, end })
    pos = end
  }
  return result
}

function addCommentMarkup(
  documentXml: string,
  elementId: string,
  id: number,
): { xml: string; kind: 'paragraph' | 'table_cell' } {
  const { segment, kind } = locateElementSegment(documentXml, elementId)
  let segmentXml = segment.xml
  if (kind === 'paragraph') {
    segmentXml = paragraphCommentEnd(segmentXml, 0, id)
    segmentXml = paragraphCommentStart(segmentXml, 0, id)
  } else {
    const paragraphs = paragraphSegments(segmentXml)
    if (paragraphs.length === 0) throw new Error(`目标 ${elementId} 中没有可批注的段落`)
    segmentXml = paragraphCommentEnd(segmentXml, paragraphs[paragraphs.length - 1].start, id)
    segmentXml = paragraphCommentStart(segmentXml, paragraphs[0].start, id)
  }
  return {
    xml: documentXml.slice(0, segment.start) + segmentXml + documentXml.slice(segment.end),
    kind,
  }
}

function addCommentRangeMarkup(
  documentXml: string,
  elementId: string,
  id: number,
  options: OfficeCommentOptions,
): { xml: string; kind: 'paragraph' | 'table_cell'; start?: number; end?: number } {
  const { segment, kind } = locateElementSegment(documentXml, elementId)
  const offsets = commentRangeOffsets(segment.xml, options)
  if (!offsets) {
    const marked = addCommentMarkup(documentXml, elementId, id)
    return { xml: marked.xml, kind: marked.kind }
  }
  if (/<w:(?:drawing|fldChar|instrText|object|pict|sym)\b/i.test(segment.xml)) {
    throw new Error('批注短语范围暂不支持含图片、域或特殊符号的元素')
  }
  const runs = runSegmentsOf(segment.xml)
  let startIdx = -1
  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index]
    if (offsets.start < run.textEnd || (offsets.start === run.textStart && run.text.length > 0)) {
      startIdx = index
      break
    }
  }
  if (startIdx < 0 && offsets.start === runs[runs.length - 1].textEnd) startIdx = runs.length - 1
  let endIdx = -1
  for (let index = 0; index < runs.length; index += 1) {
    if (offsets.end > runs[index].textStart && offsets.end <= runs[index].textEnd) {
      endIdx = index
      break
    }
  }
  if (endIdx < 0 && offsets.end === runs[runs.length - 1].textEnd) endIdx = runs.length - 1
  if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) throw new Error('批注范围没有落在可定位的文本 run 内')
  const startMarker = commentStartXml(id)
  const endMarker = commentEndAndReferenceXml(id)
  let xml = ''
  let cursor = 0
  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index]
    xml += segment.xml.slice(cursor, run.start)
    if (index === startIdx && index === endIdx) {
      const localStart = offsets.start - run.textStart
      const localEnd = offsets.end - run.textStart
      if (localStart > 0) xml += runXmlWithText(run, run.text.slice(0, localStart))
      xml += startMarker
      if (localEnd > localStart) xml += runXmlWithText(run, run.text.slice(localStart, localEnd))
      xml += endMarker
      if (localEnd < run.text.length) xml += runXmlWithText(run, run.text.slice(localEnd))
    } else if (index === startIdx) {
      const localStart = offsets.start - run.textStart
      if (localStart === 0) {
        xml += startMarker + run.xml
      } else if (localStart >= run.text.length) {
        xml += run.xml + startMarker
      } else {
        xml += runXmlWithText(run, run.text.slice(0, localStart)) + startMarker +
          runXmlWithText(run, run.text.slice(localStart))
      }
    } else if (index === endIdx) {
      const localEnd = offsets.end - run.textStart
      if (localEnd >= run.text.length) {
        xml += run.xml + endMarker
      } else if (localEnd <= 0) {
        xml += endMarker + run.xml
      } else {
        xml += runXmlWithText(run, run.text.slice(0, localEnd)) + endMarker +
          runXmlWithText(run, run.text.slice(localEnd))
      }
    } else {
      xml += run.xml
    }
    cursor = run.end
  }
  xml += segment.xml.slice(cursor)
  return {
    xml: documentXml.slice(0, segment.start) + xml + documentXml.slice(segment.end),
    kind,
    start: offsets.start,
    end: offsets.end,
  }
}

export function addDocxComment(buffer: Buffer, options: OfficeCommentOptions): OfficeCommentAddResult {
  const elementId = options.elementId?.trim()
  if (!elementId) throw new Error('elementId 不能为空')
  const text = options.text?.trim()
  if (!text) throw new Error('text 不能为空')
  const author = (options.author ?? 'EAB Agent').trim() || 'EAB Agent'
  const files = readDocxFiles(buffer)
  const documentXml = readDocumentXml(files)
  const commentsPath = ensureCommentsPart(files)
  let commentsXml = ensureCommentRoot(new TextDecoder().decode(files[commentsPath]))
  const commentId = nextCommentId(commentsXml)
  const paraId = nextParaId(commentsXml, commentId)
  commentsXml = commentsXml.replace(
    /<\/w:comments>/,
    `${commentEntryXml(commentId, author, text, paraId)}</w:comments>`,
  )
  files[commentsPath] = new TextEncoder().encode(commentsXml)
  const extendedPath = ensureCommentsExtendedPart(files)
  const idsPath = ensureCommentsIdsPart(files)
  let extendedXml = new TextDecoder().decode(files[extendedPath])
  let idsXml = new TextDecoder().decode(files[idsPath])
  extendedXml = ensureCommentExEntry(extendedXml, paraId, undefined, false)
  idsXml = ensureCommentIdEntry(idsXml, paraId, nextDurableId(idsXml, commentId))
  files[extendedPath] = new TextEncoder().encode(extendedXml)
  files[idsPath] = new TextEncoder().encode(idsXml)
  const marked = addCommentRangeMarkup(documentXml, elementId, commentId, options)
  files['word/document.xml'] = new TextEncoder().encode(marked.xml)
  return {
    buffer: Buffer.from(zipSync(files, { level: 6 })),
    action: 'add',
    changed: true,
    elementId,
    kind: marked.kind,
    commentId,
    author,
    text,
    start: marked.start,
    end: marked.end,
  }
}

export function replyDocxComment(
  buffer: Buffer,
  options: { commentId: number; text: string; author?: string },
): OfficeCommentReplyResult {
  const text = options.text.trim()
  if (!text) throw new Error('text 不能为空')
  const files = readDocxFiles(buffer)
  const commentsPart = commentsPartOf(files)
  if (!commentsPart) throw new Error('docx 缺少批注部件')
  let commentsXml = ensureCommentRoot(commentsPart.xml)
  const parent = commentBlockOf(commentsXml, options.commentId)
  if (!parent) throw new Error(`没有找到批注 id=${options.commentId}`)
  const prepared = ensureCommentParaId(commentsXml, options.commentId)
  commentsXml = prepared.xml
  const parentParaId = prepared.paraId
  const replyId = nextCommentId(commentsXml)
  const replyParaId = nextParaId(commentsXml, replyId)
  const author = (options.author ?? 'EAB Agent').trim() || 'EAB Agent'
  commentsXml = commentsXml.replace(
    /<\/w:comments>/,
    `${commentEntryXml(replyId, author, text, replyParaId, options.commentId)}</w:comments>`,
  )
  files[commentsPart.path] = new TextEncoder().encode(commentsXml)
  const extendedPath = ensureCommentsExtendedPart(files)
  const idsPath = ensureCommentsIdsPart(files)
  let extendedXml = new TextDecoder().decode(files[extendedPath])
  let idsXml = new TextDecoder().decode(files[idsPath])
  extendedXml = ensureCommentExEntry(extendedXml, parentParaId, undefined, false)
  extendedXml = ensureCommentExEntry(extendedXml, replyParaId, parentParaId, false)
  idsXml = ensureCommentIdEntry(idsXml, parentParaId, nextDurableId(idsXml, options.commentId))
  idsXml = ensureCommentIdEntry(idsXml, replyParaId, nextDurableId(idsXml, replyId))
  files[extendedPath] = new TextEncoder().encode(extendedXml)
  files[idsPath] = new TextEncoder().encode(idsXml)
  let documentXml = readDocumentXml(files)
  const parentRef = new RegExp(`<w:commentReference\\b[^>]*w:id="${options.commentId}"[^>]*/>`, 'i')
  const reference = parentRef.exec(documentXml)
  if (!reference) throw new Error(`父批注 id=${options.commentId} 在正文中没有 commentReference，无法建立线程锚点`)
  const runEnd = documentXml.indexOf('</w:r>', reference.index + reference[0].length)
  if (runEnd < 0) throw new Error('父批注 reference run 结构不完整')
  const at = runEnd + '</w:r>'.length
  const anchor =
    `<w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr>` +
    `<w:commentRangeStart w:id="${replyId}"/><w:commentRangeEnd w:id="${replyId}"/>` +
    `<w:commentReference w:id="${replyId}"/></w:r>`
  documentXml = documentXml.slice(0, at) + anchor + documentXml.slice(at)
  files['word/document.xml'] = new TextEncoder().encode(documentXml)
  return {
    buffer: Buffer.from(zipSync(files, { level: 6 })),
    action: 'reply',
    changed: true,
    commentId: replyId,
    parentCommentId: options.commentId,
    replyId,
    author,
    text,
  }
}

export function resolveDocxComment(
  buffer: Buffer,
  options: { commentId: number; resolved: boolean },
): OfficeCommentResult {
  const files = readDocxFiles(buffer)
  const commentsPart = commentsPartOf(files)
  if (!commentsPart) throw new Error('docx 缺少批注部件')
  const commentsXml = ensureCommentRoot(commentsPart.xml)
  commentBlockOf(commentsXml, options.commentId)
  const prepared = ensureCommentParaId(commentsXml, options.commentId)
  files[commentsPart.path] = new TextEncoder().encode(prepared.xml)
  const extendedPath = ensureCommentsExtendedPart(files)
  const idsPath = ensureCommentsIdsPart(files)
  let extendedXml = new TextDecoder().decode(files[extendedPath])
  let idsXml = new TextDecoder().decode(files[idsPath])
  extendedXml = ensureCommentExEntry(extendedXml, prepared.paraId, undefined, options.resolved)
  idsXml = ensureCommentIdEntry(idsXml, prepared.paraId, nextDurableId(idsXml, options.commentId))
  files[extendedPath] = new TextEncoder().encode(extendedXml)
  files[idsPath] = new TextEncoder().encode(idsXml)
  return {
    buffer: Buffer.from(zipSync(files, { level: 6 })),
    action: 'resolve',
    changed: true,
    commentId: options.commentId,
    resolved: options.resolved,
  }
}

function removeCommentAnchors(documentXml: string, id: number): string {
  const idPattern = String(id)
  let xml = documentXml
    .replace(new RegExp(`<w:commentRangeStart\\b[^>]*w:id="${idPattern}"[^>]*/>`, 'gi'), '')
    .replace(new RegExp(`<w:commentRangeEnd\\b[^>]*w:id="${idPattern}"[^>]*/>`, 'gi'), '')
    .replace(
      new RegExp(
        `<w:r\\b[^>]*>\\s*(?:<w:rPr\\b[^>]*>(?:(?!</w:r>)[\\s\\S])*?</w:rPr>|<w:rPr\\b[^>]*/>)?\\s*` +
          `<w:commentReference\\b[^>]*w:id="${idPattern}"[^>]*/>\\s*</w:r>`,
        'gi',
      ),
      '',
    )
    .replace(new RegExp(`<w:commentReference\\b[^>]*w:id="${idPattern}"[^>]*/>`, 'gi'), '')
  return xml
}

export function deleteDocxComment(
  buffer: Buffer,
  options: { commentId: number },
): OfficeCommentDeleteResult {
  const files = readDocxFiles(buffer)
  const commentsPart = commentsPartOf(files)
  if (!commentsPart) throw new Error('docx 缺少批注部件')
  const documentXml = readDocumentXml(files)
  const base = parseDocxComments(commentsPart.xml, documentXml)
  if (!base.some((comment) => comment.id === options.commentId)) {
    throw new Error(`没有找到批注 id=${options.commentId}`)
  }
  const extendedPath = ensureCommentsExtendedPart(files)
  const idsPath = ensureCommentsIdsPart(files)
  const extendedXml = new TextDecoder().decode(files[extendedPath])
  const idsXml = new TextDecoder().decode(files[idsPath])
  const exEntries = commentExEntries(extendedXml)
  const complete = completeCommentThreads(
    base.map((comment) => ({
      id: comment.id,
      author: comment.author,
      initials: comment.initials,
      date: comment.date,
      text: comment.text,
      anchor: comment.anchor,
      paraId: comment.paraId,
    })),
    exEntries,
    commentIdsEntries(idsXml),
  )
  const ids = new Set<number>([options.commentId])
  let changed = true
  while (changed) {
    changed = false
    for (const comment of complete) {
      if (comment.parentId !== null && ids.has(comment.parentId) && !ids.has(comment.id)) {
        ids.add(comment.id)
        changed = true
      }
    }
  }
  let commentsXml = commentsPart.xml
  let nextExtended = extendedXml
  let nextIds = idsXml
  let nextDocument = documentXml
  for (const id of ids) {
    const comment = complete.find((item) => item.id === id)
    commentsXml = commentsXml.replace(
      new RegExp(`<w:comment\\b[^>]*w:id="${id}"[^>]*>[\\s\\S]*?</w:comment>`, 'gi'),
      '',
    )
    if (comment?.paraId) {
      const paraId = comment.paraId
      nextExtended = nextExtended.replace(
        new RegExp(`<w15:commentEx\\b[^>]*w15:paraId="${paraId}"[^>]*\\/?>`, 'gi'),
        '',
      )
      nextIds = nextIds.replace(
        new RegExp(`<w16cid:commentId\\b[^>]*w16cid:paraId="${paraId}"[^>]*\\/?>`, 'gi'),
        '',
      )
    }
    nextDocument = removeCommentAnchors(nextDocument, id)
  }
  files[commentsPart.path] = new TextEncoder().encode(commentsXml)
  files[extendedPath] = new TextEncoder().encode(nextExtended)
  files[idsPath] = new TextEncoder().encode(nextIds)
  files['word/document.xml'] = new TextEncoder().encode(nextDocument)
  return {
    buffer: Buffer.from(zipSync(files, { level: 6 })),
    action: 'delete',
    changed: true,
    commentId: options.commentId,
    deletedCommentIds: [...ids].sort((a, b) => a - b),
    deletedIds: [...ids].sort((a, b) => a - b),
  }
}
