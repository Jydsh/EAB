/**
 * PDF 按页出图：页码夹取、尺寸、PNG 有效性、坏文件的中文原因。
 * 用一份手写的最小 PDF（无压缩、单字体），不依赖任何测试夹具文件。
 */
import { describe, expect, it } from 'vitest'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { releasePdfPreview, renderPdfPage } from '../src/office/pdf-preview.js'

/** 最小可用 PDF：每页一段英文文本，xref 偏移按实际字节算。 */
function makePdf(pageTexts: string[]): Buffer {
  const objects: string[] = []
  const pageCount = pageTexts.length
  const fontId = 3 + pageCount * 2
  const kids = pageTexts.map((_, index) => `${3 + index * 2} 0 R`).join(' ')
  objects.push('<</Type/Catalog/Pages 2 0 R>>')
  objects.push(`<</Type/Pages/Kids[${kids}]/Count ${pageCount}>>`)
  pageTexts.forEach((text, index) => {
    const pageId = 3 + index * 2
    const contentId = pageId + 1
    objects.push(
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F1 ${fontId} 0 R>>>>/Contents ${contentId} 0 R>>`,
    )
    const stream = `BT /F1 24 Tf 60 760 Td (${text}) Tj ET`
    objects.push(`<</Length ${Buffer.byteLength(stream)}>>\nstream\n${stream}\nendstream`)
  })
  objects.push('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>')

  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(out))
    out += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xrefStart = Buffer.byteLength(out)
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

function pngSize(dataUrl: string): { width: number; height: number } {
  const base64 = dataUrl.replace(/^data:image\/png;base64,/, '')
  const buffer = Buffer.from(base64, 'base64')
  expect(buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true)
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

describe('pdf-preview', () => {
  it('渲染第一页：页数、尺寸与 PNG 都对得上', async () => {
    const key = 'test:eab-pdf:1'
    const view = await renderPdfPage(makePdf(['EAB page one', 'EAB page two']), key, 1)
    expect(view.page).toBe(1)
    expect(view.pageCount).toBe(2)
    expect(view.width).toBe(1100)
    expect(view.height).toBeGreaterThan(1400)
    expect(view.image.startsWith('data:image/png;base64,')).toBe(true)
    const size = pngSize(view.image)
    expect(size.width).toBe(view.width)
    expect(size.height).toBe(view.height)
    // 字必须真的画上去：缺标准字体数据时会得到「渲染成功但整页空白」。
    const image = await loadImage(Buffer.from(view.image.replace(/^data:image\/png;base64,/, ''), 'base64'))
    const canvas = createCanvas(image.width, image.height)
    const context = canvas.getContext('2d')
    context.drawImage(image, 0, 0)
    const pixels = context.getImageData(0, 0, image.width, image.height).data
    let dark = 0
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] < 128 && pixels[i + 1] < 128 && pixels[i + 2] < 128) dark += 1
    }
    expect(dark).toBeGreaterThan(300)
    await releasePdfPreview(key)
  }, 30_000)

  it('页码越界夹到最后一页，报错不往上抛', async () => {
    const key = 'test:eab-pdf:2'
    const view = await renderPdfPage(makePdf(['one', 'two', 'three']), key, 99)
    expect(view.page).toBe(3)
    expect(view.pageCount).toBe(3)
    expect(view.width).toBe(1100)
    await releasePdfPreview(key)
  }, 30_000)

  it('同一份文件第二次渲染走缓存，结果仍一致', async () => {
    const key = 'test:eab-pdf:3'
    const buffer = makePdf(['cache me'])
    const first = await renderPdfPage(buffer, key, 1)
    const second = await renderPdfPage(buffer, key, 1)
    expect(second.page).toBe(first.page)
    expect(second.pageCount).toBe(first.pageCount)
    expect(second.width).toBe(first.width)
    expect(second.image.length).toBeGreaterThan(100)
    await releasePdfPreview(key)
  }, 30_000)

  it('坏文件给中文原因', async () => {
    await expect(renderPdfPage(Buffer.from('not a pdf'), 'test:eab-pdf:bad', 1)).rejects.toThrow(/这个 PDF 打不开/)
  }, 30_000)
})
