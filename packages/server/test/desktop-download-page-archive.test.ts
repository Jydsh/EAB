import { describe, expect, it } from 'vitest'
import {
  desktopDownloadPage,
  type DownloadPageRelease,
} from '../src/routes/desktop-download-page.js'

const release = (
  version: string,
  platform: string,
  arch: string,
  fileName: string,
  notes = '',
): DownloadPageRelease => ({
  version,
  platform,
  arch,
  fileName,
  size: 10 * 1024 * 1024,
  sha256: 'a'.repeat(64),
  publishedAt: '2026-11-29',
  notes,
})

describe('公开下载页版本档案', () => {
  it('每个平台各自标记最新，历史行不抢另一个平台的最新位置', () => {
    const releases = [
      release('2026.11.28', 'win32', 'x64', 'EAB-Setup-2026.11.28-x64.exe', 'Windows 最新'),
      release('2026.11.27', 'win32', 'x64', 'EAB-Setup-2026.11.27-x64.exe', 'Windows 历史'),
      release('2026.11.28', 'darwin', 'arm64', 'EAB-2026.11.28-arm64.dmg', 'macOS 最新'),
      release('2026.11.28', 'android', 'universal', 'EAB-2026.11.28.apk', 'Android 最新'),
    ]
    const html = desktopDownloadPage({
      latest: releases[0],
      releases,
      serverVersion: '2026.11.28',
    })
    const rows = html.match(/<div class="version-row[^>]*>/g) || []

    expect(rows).toHaveLength(4)
    expect(rows.filter((row) => row.includes('is-latest'))).toHaveLength(3)
    expect(rows[0]).toContain('data-release-platform="win32"')
    expect(rows[0]).toContain('data-release-arch="x64"')
    expect(rows[1]).not.toContain('is-latest')
    expect(rows[2]).toContain('data-release-platform="darwin"')
    expect(rows[2]).toContain('data-release-arch="arm64"')
    expect(rows[3]).toContain('data-release-platform="android"')
    expect(rows[3]).toContain('data-release-arch="universal"')
    expect(html).toContain('id="package-title">Windows x64 安装包')
    expect(html).toContain('id="package-count">4 个版本')
  })

  it('没有版本时保留筛选空状态的挂载点，由页面按平台切换', () => {
    const html = desktopDownloadPage({
      latest: null,
      releases: [],
      serverVersion: '2026.11.28',
    })
    expect(html).toContain('id="version-filter-empty" hidden')
    expect(html).toContain('id="package-title"')
    expect(html).toContain('id="package-count"')
    expect(html).not.toContain('class="version-row')
  })
})
