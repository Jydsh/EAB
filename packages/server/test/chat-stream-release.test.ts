import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { splitStreamRelease } from '../src/chat/chat-data-turn.js'
import { promptContextFor, toolResultBudgetForChat, dedupeToolSpecs } from '../src/chat/chat-model-budget.js'

describe('chat stream release', () => {
  it('把批量回放的长正文切成稳定的小段', () => {
    const text = '结'.repeat(1553)
    const parts = splitStreamRelease(text, 60)
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.every((part) => Array.from(part).length <= 60)).toBe(true)
    expect(parts.join('')).toBe(text)
  })

  it('短正文不额外拆分', () => {
    expect(splitStreamRelease('已查到 18 条记录。', 60)).toEqual(['已查到 18 条记录。'])
  })

  it('门禁/工具失败压住的正文也从 60 字节拍回放，而不是一次 send', () => {
    const source = readFileSync(new URL('../src/routes/chat.ts', import.meta.url), 'utf8')
    const publish = source.slice(source.indexOf('publishHeldContent = async'), source.indexOf('const candidateProfile'))
    expect(publish).toContain('releaseContentProgressively(chunk, publishEvent, true)')
    expect(publish).not.toContain('releaseContentProgressively(chunk, publishEvent, holdForGate)')
  })

  it('长正文按总量反推段大小，整段回放保持在几秒量级', () => {
    const source = readFileSync(new URL('../src/routes/chat.ts', import.meta.url), 'utf8')
    const release = source.slice(source.indexOf('releaseContentProgressively = async'), source.indexOf('const failedModelIds'))
    expect(release).toContain('Array.from(full).length / 120')
    expect(release).toContain('sleepForStreamRelease(55)')
  })

  it('前端按已揭示前缀渲染正文，不直接铺满 rawAnswer', () => {
    const source = readFileSync(new URL('../public/chat.js', import.meta.url), 'utf8')
    expect(source).toContain('let shownAnswerLength = 0')
    expect(source).toContain('chars.slice(0, shownAnswerLength).join')
    expect(source).toContain('shownAnswerLength < finalLength')
  })

  it('整段正文一次性到达时按逐字节奏揭示，正常 token 流不受影响', () => {
    const source = readFileSync(new URL('../public/chat.js', import.meta.url), 'utf8')
    expect(source).toContain('let batchReveal = false')
    expect(source).toContain('if (batchReveal)')
    expect(source).toContain('shownAnswerLength += Math.min(backlog, 4)')
    expect(source).toContain('Array.from(text).length > 120')
  })

  it('收尾正文被替换时从 0 重播，不把终稿瞬间铺满', () => {
    const source = readFileSync(new URL('../public/chat.js', import.meta.url), 'utf8')
    expect(source).toContain("finalText.trim() !== rawAnswer.trim()")
    expect(source).toContain("finalText.trim() !== revealed.trim()")
    expect(source).toContain('answer.innerHTML = \'\'')
  })

  it('工具完成后的收尾模型调用也接流式事件，不再静默到整段生成完', () => {
    const source = readFileSync(new URL('../src/routes/chat.ts', import.meta.url), 'utf8')
    const finalize = source.slice(
      source.indexOf('const finalizeOptions: ModelStreamOptions'),
      source.indexOf('const callFinalize'),
    )
    expect(finalize).toContain('onEvent: (event) =>')
    expect(finalize).toContain("emit({ type: 'content', text: event.text })")
    expect(source).toContain('if (!finalizeContentStreamed) await releaseContentProgressively')
  })

  it('动作结束等待正文时，任务卡显示动态等待态和已等待秒数', () => {
    const source = readFileSync(new URL('../public/chat.js', import.meta.url), 'utf8')
    const styles = readFileSync(new URL('../public/chat.css', import.meta.url), 'utf8')
    const preview = source.slice(
      source.indexOf('function runCollapsedPreview('),
      source.indexOf('function runCollapsedPreviewHtml('),
    )
    expect(preview).toContain("label: '正在整理结果'")
    expect(preview).toContain("kind: 'answer-wait'")
    expect(source).toContain('data-run-wait-since')
    expect(source).toContain('currentPreview.dataset.runWaitSince = nextPreview.dataset.runWaitSince')
    expect(styles).toContain('.run-collapsed[data-run-preview-kind="answer-wait"]')
    expect(source).toContain('data-run-collapsed-detail')
    expect(source).toContain("detail.textContent = `已等待 ${formatRunDuration(waited)}`")
  })

  it('工具结束到模型首字之间下发阶段，界面显示可计时的模型处理中', () => {
    const server = readFileSync(new URL('../src/routes/chat.ts', import.meta.url), 'utf8')
    const client = readFileSync(new URL('../public/chat.js', import.meta.url), 'utf8')
    expect(server).toContain("type: 'phase'")
    expect(server).toContain("phase: 'model_call'")
    expect(server).toContain("phase: 'finalize'")
    expect(server).toContain("emitSse('phase'")
    expect(client).toContain('run-live-phase')
    expect(client).toContain('data-run-phase-since')
    expect(client).toContain('turn.phase(data.phase, data.text)')
    expect(client).toContain("text: event.status === 'done' ? '工具已返回 · 正在继续思考'")
    expect(server).toContain('当前模型未返回 · 正在切换备用模型')
  })

  it('轮次之间的空白正文不提前清掉阶段行', () => {
    const client = readFileSync(new URL('../public/chat.js', import.meta.url), 'utf8')
    const content = client.slice(client.indexOf('content(text) {'), client.indexOf('tool(event) {'))
    expect(content).toContain("if (!text.trim()) {")
    expect(content).toContain('rawAnswer += text')
    const reasoning = client.slice(client.indexOf('reasoning(text) {'), client.indexOf('plan(nextPlan)'))
    expect(reasoning).toContain("if (!text.trim()) {")
  })

  it('数据回合的思考不再截断，完整进入时序思维链', () => {
    const server = readFileSync(new URL('../src/routes/chat.ts', import.meta.url), 'utf8')
    expect(server).not.toContain('REASONING_DISPLAY_LIMIT')
    expect(server).toContain("publishEvent({ type: 'reasoning', text: accepted.text })")
  })

  it('数据回合把 prompt 压到 56K 以内，并下调单条工具结果注入上限', () => {
    expect(promptContextFor(128_000, true)).toBe(56_000)
    expect(promptContextFor(32_000, true)).toBe(32_000)
    expect(promptContextFor(16_000, true)).toBe(16_000)
    expect(promptContextFor(128_000, false)).toBe(128_000)
    expect(toolResultBudgetForChat(128_000, 4_096, true)).toBe(16_000)
    expect(toolResultBudgetForChat(128_000, 4_096, false)).toBe(32_000)
    const server = readFileSync(new URL('../src/routes/chat.ts', import.meta.url), 'utf8')
    expect(server).toContain('[eab] 模型上下文')
    expect(server).toContain('dedupeToolSpecs(allTools)')
    expect(server).toContain('dedupeToolSpecs(tools)')
  })

  it('同一函数名的重复工具 schema 只保留一份', () => {
    const spec = (name: string, description: string) => ({ type: 'function' as const, function: { name, description } })
    expect(dedupeToolSpecs([spec('a', 'first'), spec('a', 'second'), spec('b', 'third')])).toEqual([
      spec('a', 'first'),
      spec('b', 'third'),
    ])
  })
})
