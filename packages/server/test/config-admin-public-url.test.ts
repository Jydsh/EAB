import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'

describe('EAB_ADMIN_PUBLIC_URL', () => {
  it('normalizes a site root or /admin to an /admin entry', () => {
    expect(loadConfig({ EAB_ADMIN_PUBLIC_URL: 'https://jy.eab' } as NodeJS.ProcessEnv).adminPublicUrl)
      .toBe('https://jy.eab/admin')
    expect(loadConfig({ EAB_ADMIN_PUBLIC_URL: 'https://jy.eab/admin' } as NodeJS.ProcessEnv).adminPublicUrl)
      .toBe('https://jy.eab/admin')
  })

  it('rejects paths other than /admin', () => {
    expect(() => loadConfig({ EAB_ADMIN_PUBLIC_URL: 'https://jy.eab/foo' } as NodeJS.ProcessEnv))
      .toThrow(/只能填站点根或 \/admin/)
  })
})
