/**
 * 模式 B 路径引用：本地绝对路径归一化与最长公共祖先目录。
 * 这两个是纯字符串逻辑，不碰 Electron 与磁盘，单独成测。
 */
import { describe, expect, it } from 'vitest'
// @ts-ignore -- 桌面端运行时是纯 .mjs，没有单独的类型声明
import { normalizeLocalPath, commonAncestorDir, DesktopLocalProjects } from '../local-files.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('normalizeLocalPath', () => {
  it('把反斜杠统一成正斜杠、盘符小写、去掉结尾分隔符', () => {
    expect(normalizeLocalPath('D:\\AI kaifa\\EAB\\台账.txt')).toBe('d:/AI kaifa/EAB/台账.txt')
    expect(normalizeLocalPath('C:/Users/shq/Desktop/')).toBe('c:/Users/shq/Desktop')
  })

  it('空白与空串归一为空', () => {
    expect(normalizeLocalPath('')).toBe('')
    expect(normalizeLocalPath('   ')).toBe('')
  })
})

describe('commonAncestorDir', () => {
  it('同父目录下的多个文件，公共祖先为该目录', () => {
    const ancestor = commonAncestorDir([
      'D:\\项目\\台账甲.txt',
      'D:\\项目\\台账乙.txt',
    ])
    expect(ancestor).toBe('d:/项目')
  })

  it('嵌套子目录取最深的公共上级', () => {
    const ancestor = commonAncestorDir([
      'D:\\项目\\2026\\台账.txt',
      'D:\\项目\\2026\\明细\\乙.txt',
      'D:\\项目\\2026\\明细\\丙.txt',
    ])
    expect(ancestor).toBe('d:/项目/2026')
  })

  it('跨盘符返回空串', () => {
    expect(commonAncestorDir(['C:\\a\\x.txt', 'D:\\a\\y.txt'])).toBe('')
  })

  it('空列表返回空串', () => {
    expect(commonAncestorDir([])).toBe('')
    expect(commonAncestorDir(['a'])).toBe('a')
  })
})

describe('DesktopLocalProjects.registerLocalRef', () => {
  it('登记后可按会话取回 realpath，未登记返回 null', () => {
    const root = mkdtempSync(join(tmpdir(), 'eab-local-ref-'))
    try {
      const fs = new DesktopLocalProjects()
      const descriptor = fs.registerLocalRef('conv-1', root)
      expect(descriptor.conversationId).toBe('conv-1')
      expect(descriptor.rootRealPath).toBeTruthy()
      const ref = fs.resolveLocalRef('conv-1')
      expect(ref?.rootRealPath).toBe(descriptor.rootRealPath)
      expect(fs.resolveLocalRef('conv-missing')).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('空会话标识抛校验错', () => {
    const fs = new DesktopLocalProjects()
    expect(() => fs.registerLocalRef('', 'D:\\anything')).toThrow()
  })
})

describe('DesktopLocalProjects 临时引用根生命周期', () => {
  it('登记时落 deviceId，取回记录可回读归属设备', () => {
    const root = mkdtempSync(join(tmpdir(), 'eab-local-ref-'))
    try {
      const fs = new DesktopLocalProjects()
      fs.registerLocalRef('conv-dev', root, 'device-7')
      const ref = fs.resolveLocalRef('conv-dev')
      expect(ref?.deviceId).toBe('device-7')
      expect(ref?.rootRealPath).toBeTruthy()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('TTL 内可取回；超过 TTL 即失效并清出内存', () => {
    const root = mkdtempSync(join(tmpdir(), 'eab-local-ref-'))
    try {
      const fs = new DesktopLocalProjects({ localRefTtlMs: 1000 })
      fs.registerLocalRef('conv-ttl', root)
      // TTL 内仍有效
      expect(fs.resolveLocalRef('conv-ttl')?.rootRealPath).toBeTruthy()
      // 越过 TTL 后取回为 null
      expect(fs.resolveLocalRef('conv-ttl', Date.now() + 2000)).toBeNull()
      // 过期条目已被清出，再次 resolve 仍是 null
      expect(fs.resolveLocalRef('conv-ttl')).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('unregisterLocalRef 主动注销，重复注销返回 removed=false', () => {
    const root = mkdtempSync(join(tmpdir(), 'eab-local-ref-'))
    try {
      const fs = new DesktopLocalProjects()
      fs.registerLocalRef('conv-close', root)
      expect(fs.unregisterLocalRef('conv-close')).toEqual({ removed: true })
      expect(fs.resolveLocalRef('conv-close')).toBeNull()
      expect(fs.unregisterLocalRef('conv-close')).toEqual({ removed: false })
      expect(fs.unregisterLocalRef('')).toEqual({ removed: false })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('sweepExpiredLocalRefs 只清过期条目，保留未过期', () => {
    const rootA = mkdtempSync(join(tmpdir(), 'eab-local-ref-'))
    const rootB = mkdtempSync(join(tmpdir(), 'eab-local-ref-'))
    try {
      let clock = 0
      const fs = new DesktopLocalProjects({ localRefTtlMs: 1000, now: () => clock })
      fs.registerLocalRef('conv-old', rootA)
      clock = 1500
      fs.registerLocalRef('conv-fresh', rootB)
      clock = 1800
      const expired = fs.sweepExpiredLocalRefs()
      expect(expired).toContain('conv-old')
      expect(expired).not.toContain('conv-fresh')
      expect(fs.resolveLocalRef('conv-old')).toBeNull()
      expect(fs.resolveLocalRef('conv-fresh')?.rootRealPath).toBeTruthy()
    } finally {
      rmSync(rootA, { recursive: true, force: true })
      rmSync(rootB, { recursive: true, force: true })
    }
  })
})

describe('DesktopLocalProjects.rebindLocalRef', () => {
  it('把草稿临时键条目迁移到会话 id，旧键失效、新键命中且保留根路径与设备', () => {
    const root = mkdtempSync(join(tmpdir(), 'eab-local-ref-'))
    try {
      const fs = new DesktopLocalProjects()
      fs.registerLocalRef('draft_u1', root, 'device-7')
      const result = fs.rebindLocalRef('draft_u1', 'conv-9')
      expect(result).toEqual({ rebound: true, conversationId: 'conv-9' })
      expect(fs.resolveLocalRef('draft_u1')).toBeNull()
      const ref = fs.resolveLocalRef('conv-9')
      expect(ref?.rootRealPath).toBeTruthy()
      expect(ref?.deviceId).toBe('device-7')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('旧键不存在时返回 rebound=false，不写入新键', () => {
    const fs = new DesktopLocalProjects()
    expect(fs.rebindLocalRef('draft-missing', 'conv-x')).toEqual({ rebound: false, reason: 'missing' })
    expect(fs.resolveLocalRef('conv-x')).toBeNull()
  })

  it('空标识或新旧键相同返回 rebound=false', () => {
    const fs = new DesktopLocalProjects()
    expect(fs.rebindLocalRef('', 'conv-x').rebound).toBe(false)
    expect(fs.rebindLocalRef('draft-a', '').rebound).toBe(false)
    expect(fs.rebindLocalRef('draft-a', 'draft-a').rebound).toBe(false)
  })
})
