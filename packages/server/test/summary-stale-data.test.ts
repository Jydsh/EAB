/**
 * 取数轮不把会话摘要里的旧名单喂给模型。
 *
 * 真实故障：摘要里留着上一轮查到的排班名单（“贵阳北白班 沈荣立、柯杰…”），
 * 用户再问「明天有哪些人上班」，模型直接从摘要拼答案、一次工具都不调，
 * 还自称“基于历史上下文”。只写一句“摘要已过时”没用，名单本身必须从上下文里删掉。
 */
import { describe, expect, it } from 'vitest'
import { stripStaleBusinessData } from '../src/chat/chat-summary.js'
import { stripBusinessHistory } from '../src/chat/chat-data-turn.js'

describe('stripStaleBusinessData 摘要业务数据脱敏', () => {
  it('删掉排班名单行，保留目标与偏好', () => {
    const summary = [
      '用户目标：查询东环线的排班与值班安排。',
      '12-06 排班：贵阳北白班 沈荣立、柯杰、陈波江，古路值守 曾鹏，共 67 人上班。',
      '用户偏好：回答用表格，先给人数再给名单。',
      '加班数据：本月 0 条。',
    ].join('\n')
    const out = stripStaleBusinessData(summary)
    expect(out).not.toContain('沈荣立')
    expect(out).not.toContain('曾鹏')
    expect(out).toContain('用户偏好：回答用表格，先给人数再给名单。')
    expect(out).toContain('本轮必须重新调用接口')
    // “用户目标”里虽然有“排班”二字，也应一并省略——目标可以重新问，旧名单不能留。
    expect(out).not.toContain('用户目标：查询东环线的排班与值班安排。')
  })

  it('整段都是业务数据时只留一句提示，不留空壳', () => {
    const out = stripStaleBusinessData('共 110 条排班记录，其中 67 人上班、42 人休息。')
    expect(out).toBe('（摘要里与排班/值班/加班/人员名单相关的行已省略：这些数据按天变化，本轮必须重新调用接口，不能引用历史名单。）')
  })

  it('与业务无关的摘要原样保留', () => {
    const summary = '用户目标：整理 EAB 桌面端的打包流程。\n结论：pnpm build 通过后产物在 release 目录。'
    expect(stripStaleBusinessData(summary)).toBe(summary)
  })
})

describe('stripBusinessHistory 历史回答脱敏', () => {
  it('删掉上一轮回答里的名单，保留用户追问的上下文', () => {
    const history = [
      { role: 'user' as const, content: '今天有哪些人上班？' },
      {
        role: 'assistant' as const,
        content: [
          '今天共 67 人上班、42 人休息。',
          '白班：沈荣立、柯杰、陈波江（贵阳北）',
          '休息：张锐等 42 人',
          '完整名单可按站点展开。',
        ].join('\n'),
      },
      { role: 'user' as const, content: '只看东环线。' },
    ]
    const out = stripBusinessHistory(history)
    const answer = String(out[1].content)
    expect(answer).not.toContain('沈荣立')
    expect(answer).not.toContain('67 人上班')
    expect(answer).toContain('本轮必须重新调用接口取当天数据')
    // 用户消息一个字都不动，追问的指代（“东环线”）还在。
    expect(out[0]).toBe(history[0])
    expect(out[2]).toBe(history[2])
  })

  it('与排班无关的回答原样返回并保持对象引用', () => {
    const message = { role: 'assistant' as const, content: '打包命令是 pnpm build，产物在 release 目录。' }
    const out = stripBusinessHistory([message])
    expect(out[0]).toBe(message)
  })

  it('非字符串内容与空历史不会抛错', () => {
    const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text: '白班 13 人' }] }
    expect(stripBusinessHistory([message])[0]).toBe(message)
    expect(stripBusinessHistory([])).toEqual([])
  })
})
