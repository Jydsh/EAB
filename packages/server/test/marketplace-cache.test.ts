import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { clearMarketCache, marketCacheKey, searchWithCache } from '../src/marketplace/cache.js'
import type { MarketAdapter, MarketItem } from '../src/marketplace/types.js'

const handles: Db[] = []
const ENV_KEYS = ['EAB_MARKET_CACHE_TTL_SEC', 'EAB_MARKET_RETRY_COOLDOWN_SEC'] as const
const envBackup = new Map<string, string | undefined>()

afterEach(() => {
  for (const db of handles.splice(0)) db.close()
  for (const key of ENV_KEYS) {
    const value = envBackup.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  envBackup.clear()
})

beforeEach(() => {
  clearMarketCache()
  for (const key of ENV_KEYS) {
    envBackup.set(key, process.env[key])
    delete process.env[key]
  }
})

function makeDb(): Db {
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  return db
}

function item(id: string, extra: Partial<MarketItem> = {}): MarketItem {
  return {
    id,
    kind: 'plugin',
    name: id,
    title: '',
    description: '',
    version: '1.0.0',
    author: 'tester',
    icon: '',
    websiteUrl: '',
    source: 'npm',
    sourceRef: id,
    installed: false,
    ...extra,
  }
}

interface CountingAdapter extends MarketAdapter {
  calls: number
}

function adapterOf(behaviour: () => Promise<MarketItem[]>): CountingAdapter {
  const adapter: CountingAdapter = {
    source: 'npm',
    kinds: ['plugin'],
    calls: 0,
    async search() {
      adapter.calls += 1
      return behaviour()
    },
  }
  return adapter
}

function snapshotRows(db: Db): Array<{ items_json: string; fetched_at: number }> {
  return db
    .prepare('SELECT items_json, fetched_at FROM market_snapshots')
    .all() as unknown as Array<{ items_json: string; fetched_at: number }>
}

const PLAN = { kind: 'plugin' as const, source: '', query: 'redis' }

describe('市场缓存 identity / freshness', () => {
  it('同键 TTL 内第二次搜索不再打外部源，并沿用首次时间', async () => {
    const db = makeDb()
    const adapter = adapterOf(async () => [item('redis-mcp')])

    const first = await searchWithCache(db, PLAN, () => adapter.search({ q: PLAN.query }))
    const second = await searchWithCache(db, PLAN, () => adapter.search({ q: PLAN.query }))

    expect(adapter.calls).toBe(1)
    expect(first.meta).toMatchObject({ cached: false, stale: false })
    expect(second.meta.cached).toBe(true)
    expect(second.meta.stale).toBe(false)
    expect(second.meta.fetchedAt).toBe(first.meta.fetchedAt)
    expect(second.items.map((entry) => entry.id)).toEqual(['redis-mcp'])
    // 缓存里是适配器原始条目，不携带任何人叠加过的安装态。
    expect(second.items.every((entry) => entry.installed === false)).toBe(true)
  })

  it('关键词大小写与首尾空白归一后共用一份缓存，类别与来源各自隔离', async () => {
    const db = makeDb()
    const adapter = adapterOf(async () => [item('redis-mcp')])

    await searchWithCache(db, PLAN, () => adapter.search({ q: 'redis' }))
    await searchWithCache(db, { ...PLAN, query: '  REDIS ' }, () => adapter.search({ q: 'REDIS' }))
    expect(adapter.calls).toBe(1)

    await searchWithCache(db, { ...PLAN, kind: 'skill' }, () => adapter.search({ q: 'redis' }))
    await searchWithCache(db, { ...PLAN, source: 'github' }, () => adapter.search({ q: 'redis' }))
    expect(adapter.calls).toBe(3)
  })

  it('同键并发只发起一次外部请求', async () => {
    const db = makeDb()
    const adapter = adapterOf(async () => [item('redis-mcp')])

    const [a, b] = await Promise.all([
      searchWithCache(db, PLAN, () => adapter.search({ q: PLAN.query })),
      searchWithCache(db, PLAN, () => adapter.search({ q: PLAN.query })),
    ])

    expect(adapter.calls).toBe(1)
    expect(a.items.map((entry) => entry.id)).toEqual(['redis-mcp'])
    expect(b.items.map((entry) => entry.id)).toEqual(['redis-mcp'])
  })

  it('缓存开关关闭时每次都实时抓取', async () => {
    const db = makeDb()
    process.env.EAB_MARKET_CACHE_TTL_SEC = '0'
    const adapter = adapterOf(async () => [item('redis-mcp')])

    await searchWithCache(db, PLAN, () => adapter.search({ q: PLAN.query }))
    await searchWithCache(db, PLAN, () => adapter.search({ q: PLAN.query }))
    expect(adapter.calls).toBe(2)
  })
})

describe('市场快照兜底', () => {
  it('外部源全部失败时回退最近一次成功结果，并标记 stale', async () => {
    const db = makeDb()
    process.env.EAB_MARKET_CACHE_TTL_SEC = '0'
    const ok = adapterOf(async () => [item('redis-mcp'), item('redis-tools')])
    const first = await searchWithCache(db, PLAN, () => ok.search({ q: PLAN.query }))
    expect(first.items).toHaveLength(2)

    const broken = adapterOf(async () => {
      throw new Error('HTTP 403')
    })
    const fallback = await searchWithCache(db, PLAN, () => broken.search({ q: PLAN.query }))

    expect(fallback.meta.stale).toBe(true)
    expect(fallback.meta.cached).toBe(true)
    expect(fallback.meta.fetchedAt).toBe(first.meta.fetchedAt)
    expect(fallback.items.map((entry) => entry.id)).toEqual(['redis-mcp', 'redis-tools'])
  })

  it('没有快照时如实返回空，不编造条目也不写空快照', async () => {
    const db = makeDb()
    const broken = adapterOf(async () => {
      throw new Error('ECONNREFUSED')
    })

    const outcome = await searchWithCache(db, PLAN, () => broken.search({ q: PLAN.query }))

    expect(outcome.items).toEqual([])
    expect(outcome.meta.stale).toBe(false)
    expect(snapshotRows(db)).toHaveLength(0)
  })

  it('成功结果落库为快照，供后续读取', async () => {
    const db = makeDb()
    const ok = adapterOf(async () => [item('redis-mcp')])
    await searchWithCache(db, PLAN, () => ok.search({ q: PLAN.query }))

    const rows = snapshotRows(db)
    expect(rows).toHaveLength(1)
    expect(JSON.parse(rows[0].items_json).map((entry: MarketItem) => entry.id)).toEqual(['redis-mcp'])
    expect(rows[0].fetched_at).toBeGreaterThan(0)
  })

  it('失败后的冷却期内不再重复打外部源', async () => {
    const db = makeDb()
    process.env.EAB_MARKET_CACHE_TTL_SEC = '0'
    const broken = adapterOf(async () => {
      throw new Error('HTTP 429')
    })

    await searchWithCache(db, PLAN, () => broken.search({ q: PLAN.query }))
    const second = await searchWithCache(db, PLAN, () => broken.search({ q: PLAN.query }))

    expect(broken.calls).toBe(1)
    expect(second.meta.cached).toBe(true)
  })
})

describe('缓存键', () => {
  it('缺省来源记为通配，键不含主体信息', () => {
    expect(marketCacheKey('plugin', undefined, ' Redis ')).toBe('plugin|*|redis')
    expect(marketCacheKey('connector', 'mcp-registry', '')).toBe('connector|mcp-registry|')
  })
})
