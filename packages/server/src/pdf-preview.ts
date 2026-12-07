/**
 * PDF 页面渲染（服务端出图，桌面端只显示）。
 *
 * 桌面端没有给自己开 PDF 内核：自定义协议 + Chromium 内置查看器那条路要么依赖
 * `plugins`，要么被 file:// 的模块 CORS 拦住，都不够稳。改成服务端用 pdfjs +
 * canvas 把某一页画成 PNG，界面一次只拿一页——翻页慢一点，但确定能看，且不用
 * 把整份 PDF 塞进渲染进程。
 *
 * 同一份文件（按 项目+路径+修改时间 认）的 pdfjs 文档会短时间留在内存里，
 * 翻页不必每次重新解析；超过 TTL 或超出上限就销毁。
 */
import { createCanvas } from '@napi-rs/canvas'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

export interface PdfPageView {
  page: number
  pageCount: number
  /** 出图尺寸（像素），界面据此占位，避免加载时页面抖动。 */
  width: number
  height: number
  /** `data:image/png;base64,…`，与图片预览同一个 shape。 */
  image: string
}

/** 目标宽度：文件浏览器中间预览区一屏大约这么宽；再宽只是放大像素。 */
const TARGET_WIDTH = 1100
const MAX_SCALE = 3
const MIN_SCALE = 0.4
const SESSION_TTL = 10 * 60 * 1000
const MAX_SESSIONS = 3

interface PdfSession {
  key: string
  doc: {
    numPages: number
    getPage(page: number): Promise<PdfPage>
    destroy(): Promise<void>
  }
  at: number
}

interface PdfPage {
  getViewport(options: { scale: number }): { width: number; height: number }
  render(options: Record<string, unknown>): { promise: Promise<void> }
  cleanup?(): void
}

const sessions = new Map<string, PdfSession>()
/**
 * pdfjs 的 legacy 构建在 Node 里只用到 getDocument；参数里 `disableWorker` 这类
 * 运行时选项不在它的 TS 声明里，因此按「能跑的形状」声明，不去跟类型声明较劲。
 */
type PdfjsLoader = { getDocument(options: Record<string, unknown>): { promise: Promise<unknown> } }
let pdfjsModule: PdfjsLoader | null = null
const requireFromServer = createRequire(import.meta.url)
let pdfjsRoot = ''

/**
 * 标准字体与 CMap 必须给：PDF 里用 Helvetica 这类非嵌入字体、或用中日韩 CMap 时，
 * pdfjs 缺了这两份数据会把字画成空白，页面看着像「渲染成功但没字」。
 */
function pdfjsAssetDir(name: 'standard_fonts' | 'cmaps'): string {
  if (!pdfjsRoot) pdfjsRoot = dirname(requireFromServer.resolve('pdfjs-dist/package.json'))
  return join(pdfjsRoot, name) + '/'
}

async function loadPdfjs(): Promise<PdfjsLoader> {
  if (!pdfjsModule) {
    pdfjsModule = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfjsLoader
  }
  return pdfjsModule
}

async function dropSession(key: string): Promise<void> {
  const session = sessions.get(key)
  sessions.delete(key)
  if (!session) return
  try {
    await session.doc.destroy()
  } catch {
    /* 已经销毁或渲染中途被打断，忽略 */
  }
}

async function pruneSessions(): Promise<void> {
  const now = Date.now()
  for (const [key, session] of sessions) {
    if (now - session.at > SESSION_TTL) await dropSession(key)
  }
  while (sessions.size > MAX_SESSIONS) {
    const oldest = [...sessions.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (!oldest) break
    await dropSession(oldest[0])
  }
}

async function openSession(buffer: Buffer, key: string): Promise<PdfSession> {
  const cached = sessions.get(key)
  if (cached) {
    cached.at = Date.now()
    return cached
  }
  const pdfjs = await loadPdfjs()
  let doc: PdfSession['doc']
  try {
    doc = (await pdfjs.getDocument({
      data: new Uint8Array(buffer),
      disableWorker: true,
      isEvalSupported: false,
      useSystemFonts: true,
      standardFontDataUrl: pdfjsAssetDir('standard_fonts'),
      cMapUrl: pdfjsAssetDir('cmaps'),
      cMapPacked: true,
    }).promise) as unknown as PdfSession['doc']
  } catch (error) {
    throw new Error(`这个 PDF 打不开：${String((error as Error)?.message || '文件结构不完整')}`)
  }
  const session: PdfSession = { key, doc, at: Date.now() }
  sessions.set(key, session)
  await pruneSessions()
  return session
}

/** 同一份文件渲染第 N 页；页码越界时夹到首尾页，不报错。 */
export async function renderPdfPage(buffer: Buffer, key: string, page: number): Promise<PdfPageView> {
  const session = await openSession(buffer, key)
  const pageCount = Math.max(1, Number(session.doc.numPages) || 1)
  const pageNo = Math.min(Math.max(1, Math.trunc(Number(page) || 1)), pageCount)
  let handle: PdfPage
  try {
    handle = await session.doc.getPage(pageNo)
  } catch (error) {
    // 文档缓存可能已被 pdfjs 内部判废（同一文件被外部改写），丢掉缓存让下次重建。
    await dropSession(key)
    throw new Error(`第 ${pageNo} 页读不出来：${String((error as Error)?.message || '页面结构异常')}`)
  }
  const base = handle.getViewport({ scale: 1 })
  const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, TARGET_WIDTH / Math.max(1, base.width)))
  const viewport = handle.getViewport({ scale })
  const width = Math.max(1, Math.ceil(viewport.width))
  const height = Math.max(1, Math.ceil(viewport.height))
  const canvas = createCanvas(width, height)
  const canvasContext = canvas.getContext('2d')
  try {
    await handle.render({ canvasContext, viewport, canvas }).promise
  } catch (error) {
    await dropSession(key)
    throw new Error(`第 ${pageNo} 页渲染失败：${String((error as Error)?.message || '绘图出错')}`)
  } finally {
    handle.cleanup?.()
  }
  return {
    page: pageNo,
    pageCount,
    width,
    height,
    image: `data:image/png;base64,${canvas.toBuffer('image/png').toString('base64')}`,
  }
}

/** 明确要求释放（例如项目被删或文件换了），避免文档一直占着内存。 */
export async function releasePdfPreview(key: string): Promise<void> {
  await dropSession(key)
}
