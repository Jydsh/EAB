/**
 * 桌面端改动集清理：条数、年龄、占用三条线，别让撤回快照把索引盘吃满。
 * 清理只动 `changes/<opId>` 目录，失败也不影响当次写入（这里只验策略本身）。
 */
import { afterEach, describe, expect, it } from 'vitest'
// @ts-ignore -- 桌面端运行时是纯 .mjs，没有单独的类型声明
import { pruneChangeSets } from '../local-files.mjs'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const roots: string[] = []
const DAY = 24 * 60 * 60 * 1000

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'eab-change-prune-'))
  roots.push(root)
  mkdirSync(join(root, 'changes'), { recursive: true })
  return root
}

/** 造一个改动集目录：manifest + 一份字节数可控的快照。 */
function makeSet(root: string, name: string, bytes: number, ageDays: number, now: number) {
  const dir = join(root, 'changes', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ opId: name, entries: [] }))
  if (bytes > 0) writeFileSync(join(dir, '0-before.txt'), 'x'.repeat(bytes))
  const at = new Date(now - ageDays * DAY)
  utimesSync(dir, at, at)
  utimesSync(join(dir, 'manifest.json'), at, at)
  return dir
}

const names = (root: string) => readdirSync(join(root, 'changes')).sort()

describe('改动集清理策略', () => {
  it('超过保留天数的改动集按过期删掉', () => {
    const now = Date.now()
    const root = setup()
    makeSet(root, 'old-40d', 10, 40, now)
    makeSet(root, 'fresh-5d', 10, 5, now)
    makeSet(root, 'fresh-0d', 10, 0, now)

    pruneChangeSets(root, { keepMax: 100, keepDays: 30, maxBytes: Number.MAX_SAFE_INTEGER, now })

    expect(names(root)).toEqual(['fresh-0d', 'fresh-5d'])
  })

  it('超过条数只留最近的若干批', () => {
    const now = Date.now()
    const root = setup()
    for (let index = 0; index < 6; index += 1) {
      makeSet(root, `op-${index}`, 10, (6 - index) * 0.01, now)
    }

    pruneChangeSets(root, { keepMax: 3, keepDays: 0, maxBytes: Number.MAX_SAFE_INTEGER, now })

    expect(names(root)).toEqual(['op-3', 'op-4', 'op-5'])
  })

  it('超过总量预算从最旧往前删，但最近若干批一定保留', () => {
    const now = Date.now()
    const root = setup()
    makeSet(root, 'oldest', 1024 * 1024, 3, now)
    makeSet(root, 'middle', 1024 * 1024, 2, now)
    makeSet(root, 'newest', 1024 * 1024, 0.1, now)

    // 预算把 manifest 的字节也算进去，这里给几 KB 余量，只看数据文件该删哪批。
    pruneChangeSets(root, { keepMax: 100, keepDays: 0, maxBytes: 2 * 1024 * 1024 + 4096, alwaysKeep: 1, now })

    // 2 MB 预算：最旧的先删，删到剩下 middle + newest 正好在预算内。
    expect(names(root)).toEqual(['middle', 'newest'])
  })

  it('清理失败不抛异常，也不动不属于 changes 的目录', () => {
    const root = setup()
    mkdirSync(join(root, 'projects'), { recursive: true })
    pruneChangeSets(join(root, 'no-such-index'), {})
    pruneChangeSets(root, { keepMax: 1, keepDays: 0, maxBytes: 0, now: Date.now() })
    expect(readdirSync(join(root, 'projects'))).toEqual([])
  })
})
