import { describe, expect, it } from 'vitest'
import { detectDesktopRelease } from '../src/desktop/desktop-releases.js'

function peHeader(machine: number): Buffer {
  const header = Buffer.alloc(128)
  header.writeUInt16LE(0x5a4d, 0)
  header.writeUInt32LE(64, 0x3c)
  header.writeUInt32LE(0x00004550, 64)
  header.writeUInt16LE(machine, 68)
  return header
}

describe('桌面安装包自动识别', () => {
  it('从 PE 文件头识别 Windows x64，并从文件名取版本', () => {
    const info = detectDesktopRelease('EAB-Setup-2026.11.30.exe', peHeader(0x8664))
    expect(info).toMatchObject({
      ok: true,
      platform: 'win32',
      arch: 'x64',
      version: '2026.11.30',
      targetId: 'windows-x64',
    })
  })

  it('NSIS 的 32 位壳优先按文件名的 x64 落位', () => {
    const info = detectDesktopRelease('EAB-Setup-2026.11.30-x64.exe', peHeader(0x014c))
    expect(info).toMatchObject({
      ok: true,
      platform: 'win32',
      arch: 'x64',
      targetId: 'windows-x64',
    })
  })

  it('识别 macOS ARM64 和 Intel 两个下载位', () => {
    expect(detectDesktopRelease('EAB-2026.11.30-arm64.dmg')).toMatchObject({
      ok: true,
      platform: 'darwin',
      arch: 'arm64',
      targetId: 'macos-arm64',
    })
    expect(detectDesktopRelease('EAB-2026.11.30-intel.dmg')).toMatchObject({
      ok: true,
      platform: 'darwin',
      arch: 'x64',
      targetId: 'macos-intel',
    })
  })

  it('识别 Linux AppImage，并拒绝 universal 与缺版本的文件名', () => {
    expect(detectDesktopRelease('EAB-2026.11.30-x64.AppImage')).toMatchObject({
      ok: true,
      platform: 'linux',
      arch: 'x64',
      targetId: 'linux-x64',
    })
    expect(detectDesktopRelease('EAB-Setup-2026.11.30-universal.exe')).toMatchObject({
      ok: false,
      arch: 'universal',
    })
    const noVersion = detectDesktopRelease('EAB-Setup-x64.exe')
    expect(noVersion.ok).toBe(false)
    expect(noVersion.reason).toContain('版本号')
  })

  it('识别 Android / iOS / HarmonyOS 移动安装包', () => {
    expect(detectDesktopRelease('EAB-2026.11.30-arm64.apk')).toMatchObject({
      ok: true,
      platform: 'android',
      arch: 'universal',
      targetId: 'android',
      label: 'Android',
    })
    expect(detectDesktopRelease('EAB-2026.11.30-arm64.ipa')).toMatchObject({
      ok: true,
      platform: 'ios',
      arch: 'arm64',
      targetId: 'ios',
    })
    expect(detectDesktopRelease('EAB-2026.11.30-arm64.hap')).toMatchObject({
      ok: true,
      platform: 'harmonyos',
      arch: 'arm64',
      targetId: 'harmony',
    })
  })
})
