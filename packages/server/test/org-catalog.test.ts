import { describe, expect, it } from 'vitest'
import { hotVersionOf } from '../src/runtime/hot-cache.js'
import { orgCatalogChanged } from '../src/org/org-catalog.js'

describe('orgCatalogChanged', () => {
  it('每次提交后推进 org 域版本号', async () => {
    const before = await hotVersionOf('org')
    await orgCatalogChanged()
    const afterFirst = await hotVersionOf('org')
    expect(afterFirst).toBeGreaterThan(before)
    await orgCatalogChanged()
    const afterSecond = await hotVersionOf('org')
    expect(afterSecond).toBeGreaterThan(afterFirst)
  })
})
