import { describe, expect, it } from 'vitest'
import { assignSubtreeMemberCounts } from '../src/routes/org.js'

interface OrgNode {
  id: string
  name: string
  path: string
  depth: number
  orderNo: number
  managerUserId: string | null
  managerName: string | null
  memberCount: number
  children: OrgNode[]
  subtreeMemberCount?: number
}

function makeNode(id: string, path: string, children: OrgNode[] = []): OrgNode {
  return {
    id,
    name: id,
    path,
    depth: path.split('/').filter(Boolean).length,
    orderNo: 0,
    managerUserId: null,
    managerName: null,
    memberCount: 0,
    children,
  }
}

describe('组织树子树人数', () => {
  it('多级部门累加含下级人数', () => {
    const d11 = makeNode('d11', '/c1/d10/d11/')
    const d10 = makeNode('d10', '/c1/d10/', [d11])
    const root = makeNode('root', '/c1/', [d10])
    const nodes = new Map<string, OrgNode>([
      [root.id, root],
      [d10.id, d10],
      [d11.id, d11],
    ])

    assignSubtreeMemberCounts(root, nodes, [
      { dept_path: '/c1/d10/d11/' },
      { dept_path: '/c1/d10/d11/' },
      { dept_path: '/c1/d10/' },
    ])

    expect(d11.subtreeMemberCount).toBe(2)
    expect(d10.subtreeMemberCount).toBe(3)
    expect(root.subtreeMemberCount).toBe(3)
  })

  it('历史路径成员归属到现存祖先部门', () => {
    const d10 = makeNode('d10', '/c1/d10/')
    const root = makeNode('root', '/c1/', [d10])
    const nodes = new Map<string, OrgNode>([
      [root.id, root],
      [d10.id, d10],
    ])

    assignSubtreeMemberCounts(root, nodes, [{ dept_path: '/c1/d10/gone/' }])

    expect(d10.subtreeMemberCount).toBe(1)
    expect(root.subtreeMemberCount).toBe(1)
  })

  it('空路径成员不计入任何部门', () => {
    const root = makeNode('root', '/c1/')
    const nodes = new Map<string, OrgNode>([[root.id, root]])

    assignSubtreeMemberCounts(root, nodes, [{ dept_path: '' }])

    expect(root.subtreeMemberCount).toBe(0)
  })
})
