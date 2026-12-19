import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { consoleApiRuleFor } from '../src/console/console-api-access.js'

/** 源码里注册的 console 接口：method + 路由路径。 */
interface ConsoleRoute {
  readonly method: string
  readonly url: string
  readonly file: string
}

const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))

function walkTs(dir: string, out: string[]): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walkTs(full, out)
    else if (full.endsWith('.ts')) out.push(full)
  }
  return out
}

/** 匹配 `app.METHOD('/api/console/...')` 与带泛型的 `app.METHOD<...>('/api/console/...')`。 */
const ROUTE_RE = /app\.(get|post|put|patch|delete)(?:<[^>]*>)?\(\s*'(\/api\/console\/[^']*)'/g

function collectConsoleRoutes(): ConsoleRoute[] {
  const routes: ConsoleRoute[] = []
  for (const file of walkTs(SRC_DIR, [])) {
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(ROUTE_RE)) {
      routes.push({
        method: match[1].toUpperCase(),
        url: match[2],
        file: relative(SRC_DIR, file).split(sep).join('/'),
      })
    }
  }
  return routes
}

/** 把路由参数与通配段归一为占位段，便于规则正则匹配。 */
function normalizePath(url: string): string {
  return url
    .split('/')
    .map((seg) => (seg.startsWith(':') || seg === '*' ? 'x' : seg))
    .join('/')
}

describe('console 接口权限规则全覆盖', () => {
  it('源码注册的每个 /api/console/* 路由都登记了页面规则（引导/平台专属除外）', () => {
    const routes = collectConsoleRoutes()
    expect(routes.length, '未扫描到任何 console 路由，正则可能失效').toBeGreaterThan(0)

    const uncovered: string[] = []
    for (const route of routes) {
      const path = normalizePath(route.url)
      const rule = consoleApiRuleFor(route.method, path)
      // 引导接口（登录/会话/权限自查）与平台专属接口不要求成员页面权限规则。
      if (rule === null) continue
      if (rule.platformOnly) continue
      if (rule.pages.length === 0) uncovered.push(`${route.method} ${route.url}  (${route.file})`)
    }
    expect(uncovered, '未登记页面规则的控制台接口（成员会话会被 403 拒绝）').toEqual([])
  })
})
