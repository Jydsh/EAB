import { describe, expect, it } from 'vitest'
import { EC, EabError, type ErrorCode } from '@eab/domain'
import { parseExpertTemplateInput, resolveExpertTemplate, resolveExpertTemplates, type TemplateFetchOptions } from '../src/agent/template-import.js'

function expectValidation(fn: () => unknown): void {
  try {
    fn()
    throw new Error('应当抛出 VALIDATION 错误')
  } catch (err) {
    expect((err as EabError).code).toBe(EC.VALIDATION)
  }
}

async function expectReject(code: ErrorCode, fn: () => Promise<unknown>): Promise<void> {
  await expect(fn()).rejects.toMatchObject({ code })
}

function mockResponse(body: unknown, ok = true, status = 200): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return { ok, status, text: async () => text } as unknown as Response
}

describe('parseExpertTemplateInput', () => {
  it('最小合法输入：仅名称，限额给默认值，技能/工具为空', () => {
    const t = parseExpertTemplateInput({ name: 'Analyst' })
    expect(t.templateKey).toBe('analyst')
    expect(t.name).toBe('Analyst')
    expect(t.description).toBe('')
    expect(t.prompt).toBe('')
    expect(t.skills).toEqual([])
    expect(t.tools).toEqual([])
    expect(t.limits).toEqual({ maxRounds: 40, timeoutMs: 300_000, maxTokens: 120_000 })
  })

  it('完整输入：保留显式 templateKey，数组去空去重', () => {
    const t = parseExpertTemplateInput({
      templateKey: 'my-analyst',
      name: '自定义分析员',
      description: '整理数据并给出结论',
      prompt: '先确认口径再统计',
      skills: ['数据整理', '', '数据整理', '口径核对'],
      tools: ['workspace.read', 'workspace.read', 'kb.search'],
      limits: { maxRounds: 60, timeoutMs: 600_000, maxTokens: 200_000 },
    })
    expect(t.templateKey).toBe('my-analyst')
    expect(t.skills).toEqual(['数据整理', '口径核对'])
    expect(t.tools).toEqual(['workspace.read', 'kb.search'])
    expect(t.limits.maxRounds).toBe(60)
  })

  it('纯中文名称无显式标识时，派生出稳定非空 key', () => {
    const a = parseExpertTemplateInput({ name: '数据分析员' })
    const b = parseExpertTemplateInput({ name: '数据分析员' })
    expect(a.templateKey).toBeTruthy()
    expect(a.templateKey).toBe(b.templateKey)
  })

  it('限额数值越界被钳制到允许区间', () => {
    const t = parseExpertTemplateInput({ name: 'X', limits: { maxRounds: 9999, timeoutMs: 1, maxTokens: -5 } })
    expect(t.limits.maxRounds).toBe(200)
    expect(t.limits.timeoutMs).toBe(10_000)
    expect(t.limits.maxTokens).toBe(1_000)
  })

  it('名称为空或超长时报 VALIDATION', () => {
    expectValidation(() => parseExpertTemplateInput({ name: '   ' }))
    expectValidation(() => parseExpertTemplateInput({ name: 'a'.repeat(65) }))
  })

  it('skills / tools 非数组时报 VALIDATION', () => {
    expectValidation(() => parseExpertTemplateInput({ name: 'X', skills: '数据整理' }))
    expectValidation(() => parseExpertTemplateInput({ name: 'X', tools: {} }))
  })

  it('limits 非对象时报 VALIDATION', () => {
    expectValidation(() => parseExpertTemplateInput({ name: 'X', limits: '40' }))
  })
})

describe('resolveExpertTemplate', () => {
  it('内联对象：source 记 inline，模板按既有契约解析', async () => {
    const resolved = await resolveExpertTemplate({ name: 'Analyst', description: '整理数据' })
    expect(resolved.source).toBe('inline')
    expect(resolved.sourceHost).toBeUndefined()
    expect(resolved.template.name).toBe('Analyst')
    expect(resolved.template.description).toBe('整理数据')
  })

  it('外部链接：服务端拉取 JSON 后解析，source 记 url 并记录 hostname', async () => {
    const opts: TemplateFetchOptions = {
      fetchImpl: async () => mockResponse({ name: '远端专家', description: '外部岗位', skills: ['外联'] }),
    }
    const resolved = await resolveExpertTemplate({ url: 'https://example.com/agents/a.json' }, opts)
    expect(resolved.source).toBe('url')
    expect(resolved.sourceHost).toBe('example.com')
    expect(resolved.template.name).toBe('远端专家')
    expect(resolved.template.skills).toEqual(['外联'])
  })

  it('私网 / 本地地址被拒绝（VALIDATION）', async () => {
    const privateUrls = [
      'http://127.0.0.1:8080/a.json',
      'http://localhost/a.json',
      'http://192.168.0.1/a.json',
      'http://10.1.2.3/a.json',
      'http://169.254.1.1/a.json',
      'http://[::1]/a.json',
      'http://node.internal/a.json',
    ]
    for (const url of privateUrls) {
      await expectReject(EC.VALIDATION, () => resolveExpertTemplate({ url }))
    }
  })

  it('非 http/https 协议被拒绝（VALIDATION）', async () => {
    await expectReject(EC.VALIDATION, () => resolveExpertTemplate({ url: 'ftp://example.com/a.json' }))
    await expectReject(EC.VALIDATION, () => resolveExpertTemplate({ url: 'not-a-url' }))
  })

  it('网络异常或上游非 2xx 转 UPSTREAM', async () => {
    const rejectFetch: TemplateFetchOptions['fetchImpl'] = async () => { throw new Error('network down') }
    await expectReject(EC.UPSTREAM, () => resolveExpertTemplate({ url: 'https://example.com/a.json' }, { fetchImpl: rejectFetch }))
    const badFetch: TemplateFetchOptions['fetchImpl'] = async () => mockResponse({}, false, 502)
    await expectReject(EC.UPSTREAM, () => resolveExpertTemplate({ url: 'https://example.com/a.json' }, { fetchImpl: badFetch }))
  })

  it('链接内容不是合法 JSON 转 VALIDATION', async () => {
    const fetchImpl: TemplateFetchOptions['fetchImpl'] = async () => mockResponse('hello world')
    await expectReject(EC.VALIDATION, () => resolveExpertTemplate({ url: 'https://example.com/a.json' }, { fetchImpl }))
  })

  it('响应超出大小上限转 UPSTREAM', async () => {
    const fetchImpl: TemplateFetchOptions['fetchImpl'] = async () => mockResponse({ name: 'X' })
    await expectReject(
      EC.UPSTREAM,
      () => resolveExpertTemplate({ url: 'https://example.com/a.json' }, { fetchImpl, maxBytes: 2 }),
    )
  })
})

describe('非结构化来源：Markdown / CSV / JSONL / 纯文本 / 字段别名', () => {
  const agentsMd = [
    '---',
    'name: 日报助手',
    'description: 每天汇总群里的进展，输出一页简报',
    'skills: 数据整理, 文案撰写',
    'tools: workspace.read',
    '---',
    '',
    '# 日报助手',
    '',
    '你负责把当天的零散进展整理成一页简报，先确认口径再汇总。',
  ].join('\n')

  it('AGENTS.md：frontmatter 给名称/描述/技能，正文整段当提示词', async () => {
    const resolved = await resolveExpertTemplate({ text: agentsMd, filename: 'AGENTS.md' })
    expect(resolved.source).toBe('text')
    expect(resolved.format).toBe('markdown')
    expect(resolved.template.name).toBe('日报助手')
    expect(resolved.template.description).toContain('一页简报')
    expect(resolved.template.skills).toEqual(['数据整理', '文案撰写'])
    expect(resolved.template.tools).toEqual(['workspace.read'])
    expect(resolved.template.prompt).toContain('先确认口径再汇总')
  })

  it('没有 frontmatter 的 Markdown：标题当名称，首个自然段当描述', async () => {
    const text = '# 合同审查\n\n逐条比对风险条款并给出修改建议。\n\n## 步骤\n先读全文。'
    const resolved = await resolveExpertTemplate({ text, filename: 'review.md' })
    expect(resolved.template.name).toBe('合同审查')
    expect(resolved.template.description).toBe('逐条比对风险条款并给出修改建议。')
    expect(resolved.template.prompt).toContain('## 步骤')
  })

  it('prompts.csv：act,prompt 两列 → 每位专家一条，批量导入', async () => {
    const csv = [
      'act,prompt',
      '写作教练,"你是写作教练，指出文章结构问题。"',
      '面试官,"你是面试官，逐题追问细节。"',
    ].join('\n')
    const resolved = await resolveExpertTemplate({ text: csv, filename: 'prompts.csv' })
    expect(resolved.format).toBe('csv')
    expect(resolved.count).toBe(2)
    expect(resolved.template.name).toBe('写作教练')
    expect(resolved.template.prompt).toBe('你是写作教练，指出文章结构问题。')
  })

  it('CSV 里带引号内逗号与换行的字段不会被切碎', async () => {
    const csv = 'name,description,prompt\n"复盘","含逗号,的描述","第一行\n第二行"'
    const resolved = await resolveExpertTemplate({ text: csv, filename: 'a.csv' })
    expect(resolved.count).toBe(1)
    expect(resolved.template.description).toBe('含逗号,的描述')
    expect(resolved.template.prompt).toContain('第二行')
  })

  it('CSV 只有表头或超过批量上限时报 VALIDATION', async () => {
    await expectReject(EC.VALIDATION, () => resolveExpertTemplate({ text: 'name,prompt', filename: 'e.csv' }))
    const many = ['name,prompt', ...Array.from({ length: 60 }, (_, i) => `专家${i},提示词${i}`)].join('\n')
    await expectReject(EC.VALIDATION, () => resolveExpertTemplate({ text: many, filename: 'many.csv' }))
  })

  it('persona.json：别名归一（instructions / system_prompt / persona 都能当提示词）', async () => {
    const cases: Array<Record<string, unknown>> = [
      { name: '翻译官', instructions: '把中文翻成地道英文。' },
      { name: '翻译官', system_prompt: '把中文翻成地道英文。' },
      { name: '翻译官', persona: '把中文翻成地道英文。' },
      { name: '翻译官', content: '把中文翻成地道英文。' },
    ]
    for (const input of cases) {
      const template = parseExpertTemplateInput(input)
      expect(template.prompt).toBe('把中文翻成地道英文。')
    }
  })

  it('包装对象（app / expert / agent）被拆开后再校验', () => {
    const template = parseExpertTemplateInput({ app: { name: '客服专家', description: '处理售后', instructions: '先安抚再定位。' } })
    expect(template.name).toBe('客服专家')
    expect(template.description).toBe('处理售后')
    expect(template.prompt).toBe('先安抚再定位。')
  })

  it('缺名称时按提示词推导，仍缺才报 VALIDATION', () => {
    const template = parseExpertTemplateInput({ prompt: 'Act as a Linux terminal. I will type commands.' })
    expect(template.name).toBe('a Linux terminal')
    expectValidation(() => parseExpertTemplateInput({ description: '没有名称也没有提示词' }))
  })

  it('纯文本：首行当名称、整段当提示词', async () => {
    const text = '周报润色\n\n把口语化的周报改成书面表达，保留全部事实。'
    const resolved = await resolveExpertTemplate({ text })
    expect(resolved.format).toBe('text')
    expect(resolved.template.name).toBe('周报润色')
    expect(resolved.template.prompt).toContain('保留全部事实')
  })

  it('JSONL：一行一位专家，批量解析', async () => {
    const text = ['{"name":"甲","prompt":"做甲"}', '{"name":"乙","prompt":"做乙"}'].join('\n')
    const resolved = await resolveExpertTemplate({ text, filename: 'list.jsonl' })
    expect(resolved.format).toBe('jsonl')
    expect(resolved.count).toBe(2)
  })

  it('templates 数组：一次导入多位，同 key 自动补序号', async () => {
    const resolved = await resolveExpertTemplates({
      templates: [
        { name: '同名专家', prompt: '甲' },
        { name: '同名专家', prompt: '乙' },
      ],
    })
    expect(resolved.templates.length).toBe(2)
    expect(new Set(resolved.templates.map((t) => t.templateKey)).size).toBe(2)
  })

  it('外部链接是 Markdown 时按路径后缀识别，不再要求 JSON', async () => {
    const opts: TemplateFetchOptions = { fetchImpl: async () => mockResponse(agentsMd) }
    const resolved = await resolveExpertTemplate({ url: 'https://example.com/agents/AGENTS.md' }, opts)
    expect(resolved.source).toBe('url')
    expect(resolved.format).toBe('markdown')
    expect(resolved.template.name).toBe('日报助手')
  })
})
