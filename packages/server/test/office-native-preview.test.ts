import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildNativeOfficePreview, nativeOfficeKindOf } from '../src/office/office-native-preview.js'

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'native-office')
const load = (name: string) => readFileSync(join(fixtures, name))

describe('原生只读 Office 预览', () => {
  it('docx 摊成段落块，正文可读、字数统计跟着走', () => {
    const preview = buildNativeOfficePreview('安全防护记录表.docx', load('sample.docx'))
    expect(preview?.kind).toBe('docx')
    if (preview?.kind !== 'docx') throw new Error('kind 不对')
    expect(preview.blocks.length).toBeGreaterThan(0)
    const textBlocks = preview.blocks.filter((block) => block.t === 'p')
    expect(textBlocks.length).toBeGreaterThan(0)
    expect(preview.chars).toBeGreaterThan(0)
    expect(preview.truncated).toBe(false)
  })

  it('xlsx 摊成按行分组的网格，列标从 A 起、公式格被标记', () => {
    const preview = buildNativeOfficePreview('台账.xlsx', load('sample.xlsx'))
    expect(preview?.kind).toBe('xlsx')
    if (preview?.kind !== 'xlsx') throw new Error('kind 不对')
    expect(preview.sheets.length).toBeGreaterThan(0)
    const sheet = preview.sheets[0]
    expect(sheet.name.length).toBeGreaterThan(0)
    expect(sheet.colLabels[0]).toBe('A')
    expect(sheet.grid.length).toBeGreaterThan(0)
    // 每行格子数与列标数一致，前端才能按列对齐画表
    for (const row of sheet.grid) expect(row.cells.length).toBe(sheet.colLabels.length)
  })

  it('pptx 摊成逐页段落，页码从 1 起', () => {
    const preview = buildNativeOfficePreview('汇报.pptx', load('sample.pptx'))
    expect(preview?.kind).toBe('pptx')
    if (preview?.kind !== 'pptx') throw new Error('kind 不对')
    expect(preview.slides.length).toBeGreaterThan(0)
    expect(preview.slides[0].index).toBe(1)
  })

  it('不是 OOXML 的后缀直接不认', () => {
    expect(nativeOfficeKindOf('老文件.doc')).toBeNull()
    expect(nativeOfficeKindOf('表格.xls')).toBeNull()
    expect(nativeOfficeKindOf('幻灯片.ppt')).toBeNull()
    expect(nativeOfficeKindOf('正文.docx')).toBe('docx')
    expect(buildNativeOfficePreview('老文件.doc', Buffer.from('x'))).toBeNull()
  })

  it('内容坏掉的 docx 抛错，由路由翻成可读提示', () => {
    expect(() => buildNativeOfficePreview('坏文件.docx', Buffer.from('not a zip'))).toThrow()
  })
})
