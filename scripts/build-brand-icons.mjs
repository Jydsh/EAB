/**
 * EAB 品牌图标构建脚本
 *
 * 唯一母版：assets/brand/eab-icon.svg（图块 + 字标）、assets/brand/eab-mark.svg（只有字标）。
 * 一次产出手机端（安卓启动图标 / 启动图）与网页端（favicon / apple-touch-icon）全部位图，
 * 保证两端是同一份几何、同一份渐变，不再各写各的。
 *
 * 用法：node scripts/build-brand-icons.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { chromium } = require('D:/AI kaifa/EAB/node_modules/.pnpm/playwright-core@1.65.1/node_modules/playwright-core')

const ROOT = 'D:/AI kaifa/EAB'
const RES = path.join(ROOT, 'packages/mobile/android/app/src/main/res')
const WEB = path.join(ROOT, 'packages/server/public')
const BRAND = path.join(ROOT, 'assets/brand')

const tileSvg = fs.readFileSync(path.join(BRAND, 'eab-icon.svg'), 'utf8')
const markSvg = fs.readFileSync(path.join(BRAND, 'eab-mark.svg'), 'utf8')
const dataUrl = (svg) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`

/** 渐变端点与母版 SVG 里的 linearGradient 保持一致 */
const GRAD = ['#0b6e5d', '#159a80']

const browser = await chromium.launch({ channel: 'msedge', headless: true })
const page = await browser.newPage()
await page.setContent('<body style="margin:0;background:transparent"></body>')
await page.evaluate(async ({ tile, mark }) => {
  const load = async (src) => { const img = new Image(); img.src = src; await img.decode(); return img }
  window.__tile = await load(tile)
  window.__mark = await load(mark)

  /**
   * kind:
   *   tile   圆角图块（透明四角）
   *   bleed  满幅图块（无圆角，给 iOS / 圆形遮罩 / PWA 用）
   *   round  满幅图块裁圆形
   *   fg     透明底，只有字标，字标方框占画布 72/108（安卓自适应图标前景）
   *   splash 白底 + 居中图块（边长取短边 25.2%）
   */
  window.__raster = ({ w, h, kind }) => {
    const cv = document.createElement('canvas')
    cv.width = w; cv.height = h
    const ctx = cv.getContext('2d')
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    const size = Math.min(w, h)

    if (kind === 'tile') {
      ctx.drawImage(window.__tile, (w - size) / 2, (h - size) / 2, size, size)
    } else if (kind === 'bleed' || kind === 'round') {
      ctx.save()
      if (kind === 'round') { ctx.beginPath(); ctx.arc(w / 2, h / 2, size / 2, 0, Math.PI * 2); ctx.clip() }
      const g = ctx.createLinearGradient((w - size) / 2, (h - size) / 2, (w + size) / 2, (h + size) / 2)
      g.addColorStop(0, '#0b6e5d'); g.addColorStop(1, '#159a80')
      ctx.fillStyle = g
      ctx.fillRect(0, 0, w, h)
      ctx.drawImage(window.__mark, (w - size) / 2, (h - size) / 2, size, size)
      ctx.restore()
    } else if (kind === 'fg') {
      const side = size * (72 / 108)
      ctx.drawImage(window.__mark, (w - side) / 2, (h - side) / 2, side, side)
    } else if (kind === 'glyph') {
      // 通知小图标：系统只认 alpha，颜色会被涂成白色/主题色，所以画纯白字标
      ctx.fillStyle = '#ffffff'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.font = `700 ${Math.round(size * 0.74)}px 'Segoe UI', Inter, Arial, sans-serif`
      ctx.fillText('E', w / 2, h * 0.52)
    } else if (kind === 'splash') {
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, w, h)
      const side = size * 0.252
      ctx.drawImage(window.__tile, (w - side) / 2, (h - side) / 2, side, side)
    } else if (kind === 'preview') {
      ctx.fillStyle = '#f7f8f9'
      ctx.fillRect(0, 0, w, h)
      for (const [x, s] of [[24, 256], [312, 128], [472, 96], [600, 64], [696, 48], [776, 32]]) {
        ctx.drawImage(window.__tile, x, (h - s) / 2, s, s)
      }
    } else if (kind === 'tab') {
      // 浏览器标签页长相：验证 16px 下还认得出，和手机图标同一张脸
      ctx.fillStyle = '#dee1e6'
      ctx.fillRect(0, 0, w, h)
      const tabs = ['EAB 工作台', 'EAB 管理控制台', 'EAB 管理后台 · 登录']
      let x = 16
      for (const label of tabs) {
        const tw = 244
        ctx.fillStyle = '#ffffff'
        ctx.beginPath()
        const r = 10
        ctx.moveTo(x + r, 24); ctx.arcTo(x + tw, 24, x + tw, h, r); ctx.arcTo(x + tw, h, x, h, r)
        ctx.arcTo(x, h, x, 24, r); ctx.arcTo(x, 24, x + tw, 24, r); ctx.closePath()
        ctx.fill()
        ctx.drawImage(window.__tile, x + 18, 40, 16, 16)
        ctx.fillStyle = '#202124'
        ctx.font = "600 13px 'Segoe UI', 'Microsoft YaHei', sans-serif"
        ctx.textBaseline = 'middle'
        ctx.fillText(label, x + 42, 49)
        x += tw + 8
      }
    } else if (kind === 'launchers') {
      // 四种启动器长相并排：旧式圆角、旧式圆形、自适应squircle、自适应圆形
      ctx.fillStyle = '#f7f8f9'
      ctx.fillRect(0, 0, w, h)
      const s = 208
      const gap = 28
      const y = (h - s) / 2
      const draw = (x, mode) => {
        ctx.save()
        ctx.beginPath()
        if (mode === 'circle') ctx.arc(x + s / 2, y + s / 2, s / 2, 0, Math.PI * 2)
        else {
          const r = mode === 'tile' ? s * 0.164 : s * 0.22
          ctx.moveTo(x + r, y); ctx.arcTo(x + s, y, x + s, y + s, r); ctx.arcTo(x + s, y + s, x, y + s, r)
          ctx.arcTo(x, y + s, x, y, r); ctx.arcTo(x, y, x + s, y, r); ctx.closePath()
        }
        ctx.clip()
        if (mode === 'tile') { ctx.drawImage(window.__tile, x, y, s, s); ctx.restore(); return }
        // 自适应图标：108dp 图层里只有中间 72dp 可见，所以底色铺 1.5 倍、字标正好落在可见区
        const layer = s * (108 / 72)
        const lx = x + (s - layer) / 2
        const ly = y + (s - layer) / 2
        const g = ctx.createLinearGradient(lx, ly, lx + layer, ly + layer)
        g.addColorStop(0, '#0b6e5d'); g.addColorStop(1, '#159a80')
        ctx.fillStyle = g
        ctx.fillRect(lx, ly, layer, layer)
        ctx.drawImage(window.__mark, x, y, s, s)
        ctx.restore()
      }
      let x = 24 + 12
      for (const mode of ['tile', 'circle', 'adaptive', 'adaptiveCircle']) {
        draw(x, mode === 'adaptive' ? 'squircle' : mode === 'adaptiveCircle' ? 'circle' : mode)
        x += s + gap
      }
    }
    return cv.toDataURL('image/png')
  }
}, { tile: dataUrl(tileSvg), mark: dataUrl(markSvg) })

const write = async (dest, w, h, kind) => {
  const url = await page.evaluate((args) => window.__raster(args), { w, h, kind })
  const buf = Buffer.from(String(url).split(',')[1], 'base64')
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, buf)
  return { dest: path.relative(ROOT, dest).replace(/\\/g, '/'), w, h, bytes: buf.length }
}

const jobs = []
const PREVIEW_ONLY = process.env.BRAND_PREVIEW_ONLY === '1'
// 安卓：旧式方形 / 圆形 / 自适应前景，三个位图尺寸档
const DENS = [
  ['mdpi', 48, 108],
  ['hdpi', 72, 162],
  ['xhdpi', 96, 216],
  ['xxhdpi', 144, 324],
  ['xxxhdpi', 192, 432],
]
for (const [dens, legacy, fg] of DENS) {
  jobs.push([path.join(RES, `mipmap-${dens}`, 'ic_launcher.png'), legacy, legacy, 'tile'])
  jobs.push([path.join(RES, `mipmap-${dens}`, 'ic_launcher_round.png'), legacy, legacy, 'round'])
  jobs.push([path.join(RES, `mipmap-${dens}`, 'ic_launcher_foreground.png'), fg, fg, 'fg'])
}

// 通知：小图标（24dp 单色 E 字标）+ 大图标（通知头像位 = 启动图标图块）
const NOTIFY = [
  ['mdpi', 24, 64],
  ['hdpi', 36, 96],
  ['xhdpi', 48, 128],
  ['xxhdpi', 72, 192],
  ['xxxhdpi', 96, 256],
]
for (const [dens, stat, big] of NOTIFY) {
  jobs.push([path.join(RES, `drawable-${dens}`, 'ic_stat_eab.png'), stat, stat, 'glyph'])
  jobs.push([path.join(RES, `drawable-${dens}`, 'ic_notify_app.png'), big, big, 'tile'])
}

// 启动图：与旧图同尺寸，避免 styles.xml 里的 drawable 名换掉
const SPLASH = [
  ['drawable', 480, 320],
  ['drawable-land-mdpi', 480, 320],
  ['drawable-land-hdpi', 800, 480],
  ['drawable-land-xhdpi', 1280, 720],
  ['drawable-land-xxhdpi', 1600, 960],
  ['drawable-land-xxxhdpi', 1920, 1280],
  ['drawable-port-mdpi', 320, 480],
  ['drawable-port-hdpi', 480, 800],
  ['drawable-port-xhdpi', 720, 1280],
  ['drawable-port-xxhdpi', 960, 1600],
  ['drawable-port-xxxhdpi', 1280, 1920],
]
for (const [dir, w, h] of SPLASH) jobs.push([path.join(RES, dir, 'splash.png'), w, h, 'splash'])

// 网页：标签页 / 主屏
jobs.push([path.join(WEB, 'favicon-32.png'), 32, 32, 'tile'])
jobs.push([path.join(WEB, 'favicon-192.png'), 192, 192, 'tile'])
jobs.push([path.join(WEB, 'apple-touch-icon.png'), 180, 180, 'bleed'])
jobs.push([path.join(WEB, 'app-icon-512.png'), 512, 512, 'bleed'])

// 交付用预览：256 / 96 / 48 / 32 并排 + 圆形遮罩，浅灰底
jobs.push([path.join(BRAND, 'preview.png'), 900, 320, 'preview'])
// 启动器四种长相并排（旧式圆角 / 旧式圆形 / 自适应 squircle / 自适应圆形）
jobs.push([path.join(BRAND, 'preview-launcher.png'), 1000, 260, 'launchers'])
// 浏览器标签页长相
jobs.push([path.join(BRAND, 'preview-tab.png'), 780, 112, 'tab'])

const done = []
const targets = PREVIEW_ONLY ? jobs.filter(([dest]) => dest.startsWith(BRAND)) : jobs
for (const [dest, w, h, kind] of targets) done.push(await write(dest, w, h, kind))

if (!PREVIEW_ONLY) {
  // favicon.svg 直接就是母版，复制一份，避免两处各改
  fs.writeFileSync(path.join(WEB, 'favicon.svg'), tileSvg)
}

await browser.close()
for (const row of done) console.log(`${String(row.bytes).padStart(7)}  ${row.w}x${row.h}  ${row.dest}`)
console.log('favicon.svg 已同步')