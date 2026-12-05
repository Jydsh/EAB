/**
 * 桌面端内置的本机工具。
 *
 * 和 D14 的「能力包」不是一回事：能力包是企业自己打包、导入、验签的第三方工具；
 * 这里是随安装包一起发出去、装完就能用的那几个（ffmpeg / 7-Zip / Poppler）。
 *
 * 三重身份：
 * 1. `installBundledToolsPath()` 把工具目录塞进 PATH —— 终端宿主继承 process.env，
 *    用户在右侧终端敲 `ffmpeg` 就能用；
 * 2. `listLocalTools()` 在桌面端注册时上报给服务端 —— 服务端据此在提示词里告诉模型
 *    「这台电脑上已经有什么、在哪、怎么用」，模型才会想到直接用而不是让用户上传文件；
 * 3. `toolFor()` 给设置页显示，让用户看得见「装完自带什么」。
 *
 * 全部是「存在才算」：包被裁掉、文件被杀毒软件吃了，这里直接不返回，不抛错。
 */
import { existsSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

const isWin = process.platform === 'win32'
const withExe = (name) => (isWin ? `${name}.exe` : name)

/**
 * 内置清单。
 * - `dir`：相对 tools 根目录的文件夹
 * - `exe`：主可执行文件名（判断这个工具在不在、探测版本）
 * - `companions`：同目录下的其他可执行文件（poppler 有四个），只做展示
 * - `usage`：给模型看的典型命令范式，一句话一条，越短越好
 * - `versionArgs` / `versionPattern`：探测版本用，匹配不到就留空
 */
export const BUNDLED_TOOLS = [
  {
    id: 'ffmpeg',
    name: 'FFmpeg',
    summary: '音视频转码、抽帧、转 GIF、裁剪拼接、提取音轨、截图',
    dir: 'ffmpeg',
    exe: withExe('ffmpeg'),
    versionArgs: ['-version'],
    versionPattern: /ffmpeg version (\S+)/,
    usage: [
      '抽帧：ffmpeg -i "输入.mp4" -vf fps=1 "输出目录\\帧%02d.png"',
      '转码压缩：ffmpeg -i "输入.mov" -c:v libx264 -crf 23 -c:a aac "输出目录\\输出.mp4"',
      '提音轨：ffmpeg -i "输入.mp4" -vn -c:a libmp3lame "输出目录\\音频.mp3"',
      '截一段：ffmpeg -ss 00:00:10 -t 5 -i "输入.mp4" -c copy "输出目录\\片段.mp4"',
    ],
  },
  {
    id: '7zip',
    name: '7-Zip',
    summary: '解压与压缩 zip/7z/tar/gz/xz 等常见压缩包',
    dir: '7zip',
    exe: withExe('7za'),
    versionArgs: ['i'],
    versionPattern: /7-Zip \(a\) (\d+\.\d+)/,
    usage: [
      '解压：7za x "包.zip" -o"输出目录" -y',
      '压缩：7za a "输出目录\\结果.zip" "待压目录\\*"',
      '看包里有什么：7za l "包.zip"',
      '只解某类文件：7za x "包.zip" "*.pdf" -o"输出目录" -y',
    ],
  },
  {
    id: 'poppler',
    name: 'Poppler',
    summary: 'PDF 转图片、抽文字、取页数与元信息（免 Office）',
    dir: 'poppler',
    /** 保持官方布局：bin 放 exe/dll，share/poppler 放 cMap 等数据，程序自己按 ../share 找 */
    exe: withExe('bin/pdftoppm'),
    versionArgs: ['-v'],
    versionPattern: /version (\d+\.\d+\.\d+)/,
    companions: [
      { name: 'pdftoppm', role: 'PDF 每页转 PNG/JPEG' },
      { name: 'pdftotext', role: '抽取文字（保留版式可选）' },
      { name: 'pdfinfo', role: '页数、尺寸、加密状态' },
      { name: 'pdfimages', role: '抽出 PDF 里的原图' },
    ],
    usage: [
      '每页转 PNG：pdftoppm -png -r 150 "输入.pdf" "输出目录\\页" → 页-1.png…',
      '只转某几页：pdftoppm -png -r 150 -f 3 -l 5 "输入.pdf" "输出目录\\页"',
      '抽文字：pdftotext -layout "输入.pdf" "输出目录\\文字.txt"',
      '看页数：pdfinfo "输入.pdf"',
    ],
  },
]

/** tools 根目录候选：打包态在 resources/app/tools，开发态在包目录下。 */
export function toolsRoots() {
  const roots = []
  if (process.resourcesPath) roots.push(path.join(process.resourcesPath, 'app', 'tools'))
  roots.push(path.join(here, 'tools'))
  return roots
}

/** 某个内置工具的实际可执行文件路径；找不到返回 ''。 */
export function exeOf(tool) {
  for (const root of toolsRoots()) {
    const candidate = path.join(root, tool.dir, tool.exe)
    if (existsSync(candidate)) return candidate
  }
  return ''
}

/** 已经落到磁盘上的工具目录（去重后用于 PATH 注入）。 */
export function bundledToolDirs() {
  const dirs = []
  for (const tool of BUNDLED_TOOLS) {
    const exe = exeOf(tool)
    if (!exe) continue
    const dir = path.dirname(exe)
    if (!dirs.some((item) => item.toLowerCase() === dir.toLowerCase())) dirs.push(dir)
  }
  return dirs
}

/**
 * 把内置工具目录放到 PATH 最前面。
 * 桌面端主进程启动早期调用一次：终端宿主、各类子进程都继承 process.env，一次就够。
 * 返回本次真正加进去的目录，重复调用是幂等的。
 */
export function installBundledToolsPath() {
  const dirs = bundledToolDirs()
  if (dirs.length === 0) return []
  const current = String(process.env.PATH || '')
  const lower = current.toLowerCase()
  const added = dirs.filter((dir) => !lower.includes(dir.toLowerCase()))
  if (added.length > 0) {
    process.env.PATH = [...added, current].filter(Boolean).join(path.delimiter)
  }
  return added
}

function probeVersion(tool, exe) {
  if (!tool.versionPattern || !Array.isArray(tool.versionArgs)) return ''
  try {
    const result = spawnSync(exe, tool.versionArgs, {
      timeout: 4000,
      windowsHide: true,
      encoding: 'utf8',
    })
    const text = `${result.stdout || ''}\n${result.stderr || ''}`
    const match = text.match(tool.versionPattern)
    return match ? String(match[1]).trim() : ''
  } catch {
    return ''
  }
}

let cached = { at: 0, items: [] }

/**
 * 列出本机实际可用的内置工具。
 * 版本要起进程探测（ffmpeg 约 150ms），所以缓存 5 分钟；文件被删/被补的情况下次刷新会纠正。
 */
export function listLocalTools({ refresh = false, maxAgeMs = 5 * 60 * 1000 } = {}) {
  const now = Date.now()
  if (!refresh && cached.items.length > 0 && now - cached.at < maxAgeMs) return cached.items
  if (!refresh && cached.items.length === 0 && cached.at > 0 && now - cached.at < 30_000) return cached.items
  const items = []
  for (const tool of BUNDLED_TOOLS) {
    const exe = exeOf(tool)
    if (!exe) continue
    let bytes = 0
    try {
      bytes = statSync(exe).size
    } catch {
      bytes = 0
    }
    const dir = path.dirname(exe)
    /** 同目录下真正存在的其他可执行文件，只做展示与提示词补充，不影响可用性判断 */
    const companions = Array.isArray(tool.companions)
      ? tool.companions
          .filter((item) => existsSync(path.join(dir, withExe(item.name))))
          .map((item) => ({ name: item.name, role: item.role }))
      : []
    items.push({
      id: tool.id,
      name: tool.name,
      summary: tool.summary,
      version: probeVersion(tool, exe),
      path: exe,
      dir,
      bytes,
      usage: Array.isArray(tool.usage) ? tool.usage : [],
      companions,
      /** bundled = 随安装包自带，不可卸载；企业导入的走能力包那条链路 */
      origin: 'bundled',
    })
  }
  cached = { at: now, items }
  return items
}
