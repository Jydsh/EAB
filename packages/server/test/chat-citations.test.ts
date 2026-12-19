import { describe, expect, it } from 'vitest'
import {
  kbCitationsFromToolResult,
  knowledgeContextBlock,
  type ChunkHit,
} from '../src/chat/chat-citations.js'
import type { KbFreshness, KbHitLayout } from '../src/kb/kb-retrieval.js'

const fresh = (over: Partial<KbFreshness> = {}): KbFreshness => ({
  level: 'stale',
  label: '可能过期',
  ageDays: 400,
  updatedAt: 1,
  titleYear: 2023,
  message: '资料较旧',
  shouldWarn: true,
  ...over,
})

const layout = (kind: string, over: Partial<KbHitLayout> = {}): KbHitLayout => ({
  kind: kind as KbHitLayout['kind'],
  blockType: 'paragraph',
  pageNo: 2,
  sheetName: null,
  rowRange: null,
  ...over,
})

const hit = (over: Partial<ChunkHit> = {}): ChunkHit => ({
  collectionName: '制度库',
  docTitle: '差旅制度',
  text: '出差可报销市内交通费用。',
  ...over,
})

describe('kbCitationsFromToolResult', () => {
  it('非对象、数组或无 hits 数组时返回空', () => {
    expect(kbCitationsFromToolResult(null)).toEqual([])
    expect(kbCitationsFromToolResult('x')).toEqual([])
    expect(kbCitationsFromToolResult([])).toEqual([])
    expect(kbCitationsFromToolResult({})).toEqual([])
    expect(kbCitationsFromToolResult({ hits: 'x' })).toEqual([])
  })

  it('缺 title 或 text 的行跳过，合法行投影字段', () => {
    const rows = kbCitationsFromToolResult({
      hits: [
        { title: '', text: '正文' },
        { title: '制度', text: '' },
        { title: '报销规定', text: '交通与住宿标准', collection: '财务', docId: 'd1', chunkId: 'c1', score: 0.82, source: 'local' },
      ],
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      collection: '财务',
      title: '报销规定',
      excerpt: '交通与住宿标准',
      docId: 'd1',
      chunkId: 'c1',
      score: 0.82,
      source: 'local',
    })
  })

  it('score 非有限、docId/chunkId 缺失时回落 null', () => {
    const rows = kbCitationsFromToolResult({
      hits: [{ title: '制度', text: '正文', score: 'N/A' }],
    })
    expect(rows[0]?.score).toBeNull()
    expect(rows[0]?.docId).toBeNull()
    expect(rows[0]?.chunkId).toBeNull()
  })

  it('layout kind 与 freshness level 不在白名单时回落 null', () => {
    const rows = kbCitationsFromToolResult({
      hits: [{
        title: '制度',
        text: '正文',
        layout: { kind: 'banner' },
        freshness: { level: 'critical' },
      }],
    })
    expect(rows[0]?.layout).toBeNull()
    expect(rows[0]?.freshness).toBeNull()
  })

  it('images 只取首图并过滤无 url 条目，保留有 url 的并投影页码', () => {
    const rows = kbCitationsFromToolResult({
      hits: [{
        title: '制度',
        text: '正文',
        images: [
          { assetId: 'a2', url: 'https://x/y.png', caption: '流程图', pageNo: 4 },
          { assetId: 'a1', url: '', caption: '无链接' },
        ],
      }],
    })
    expect(rows[0]?.images).toEqual([{ assetId: 'a2', url: 'https://x/y.png', caption: '流程图', pageNo: 4 }])

    const dropped = kbCitationsFromToolResult({
      hits: [{ title: '制度', text: '正文', images: [{ assetId: 'a1', url: '', caption: '无链接' }] }],
    })
    expect(dropped[0]?.images).toEqual([])
  })
})

describe('knowledgeContextBlock', () => {
  it('mode off 返回空串', () => {
    expect(knowledgeContextBlock([hit()], 'off', true)).toBe('')
  })

  it('skipped：有/无 kb_search 工具分别给不同措辞', () => {
    expect(knowledgeContextBlock([], 'skipped', true)).toContain('先调用 kb_search')
    expect(knowledgeContextBlock([], 'skipped', false)).toContain('没有可用的 kb_search 工具')
  })

  it('空命中：有/无 kb_search 工具分别给不同措辞', () => {
    expect(knowledgeContextBlock([], 'miss', true)).toContain('可调用 kb_search 换关键词再查')
    expect(knowledgeContextBlock([], 'miss', false)).toContain('没有 kb_search 工具')
  })

  it('有命中时拼编号、库名与文档名，陈旧资料带新鲜度提示', () => {
    const block = knowledgeContextBlock([hit({ freshness: fresh() })], 'retrieved', true)
    expect(block).toContain('[K1]')
    expect(block).toContain('制度库')
    expect(block).toContain('差旅制度')
    expect(block).toContain('较旧或可能过期')
  })

  it('图片片段输出 Markdown 图片行', () => {
    const block = knowledgeContextBlock([
      hit({ images: [{ assetId: 'a1', url: 'https://x/y.png', caption: '架构图', pageNo: 1 }] }),
    ], 'retrieved', true)
    expect(block).toContain('![架构图](https://x/y.png)')
  })

  it('布局文本区分图片与表格', () => {
    const imageBlock = knowledgeContextBlock([hit({ layout: layout('image') })], 'retrieved', true)
    expect(imageBlock).toContain('图片·第 2 页')

    const tableBlock = knowledgeContextBlock([
      hit({ layout: layout('table', { sheetName: '预算', rowRange: [3, 7] }) }),
    ], 'retrieved', true)
    expect(tableBlock).toContain('表格·预算·第 3-7 行')
  })
})
