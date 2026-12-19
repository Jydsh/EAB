/**
 * 数据回合的人数口径核对。
 *
 * 真实故障：排班接口已经返回 110 条（白班 48、值守班 12、夜班 7、休息 42），
 * 服务端统计块也注入了，模型仍在钉钉里写“共 38 人休息”，下面却列了 42 个名字。
 * 这里锁住“全局人数与接口统计不一致就压回重写”的判定，同时确认按站点细分的
 * 数字不会被误判。
 */
import { describe, expect, it } from 'vitest'
import { scheduleCountMismatches } from '../src/chat/chat-data-turn.js'
import type { RowStats } from '../src/tool/batch-results.js'

const stats: RowStats = {
  rows: 110,
  path: '$',
  fields: {},
  categories: [
    {
      field: '当班类型',
      values: [
        { value: '白班', count: 48 },
        { value: '休息', count: 42 },
        { value: '值守班', count: 12 },
        { value: '夜班', count: 7 },
      ],
    },
    { field: '站点', values: [{ value: '贵阳北', count: 44 }, { value: '古路', count: 18 }] },
  ],
  note: '',
}

describe('scheduleCountMismatches 人数口径', () => {
  it('休息人数与接口统计不一致时命中', () => {
    const text = '今天（2026-12-06）排班表共 110 条记录。\n\n### 休息\n共 **38 人**休息，包括：李勇、黎成锦、杨波…'
    expect(scheduleCountMismatches(text, stats)).toEqual(['正文写“休息 38 人”，接口统计是 42 人。'])
  })

  it('上班总人数按非休息班次求和核对', () => {
    const ok = '合计 67 人上班（白班 48、值守班 12、夜班 7）。'
    expect(scheduleCountMismatches(ok, stats)).toEqual([])
    const bad = '共计 63 人上班。'
    expect(scheduleCountMismatches(bad, stats)).toEqual(['正文写“上班 63 人”，接口统计是 67 人。'])
  })

  it('按站点细分的数字不参与核对', () => {
    const text = [
      '古路：白班 11 人，值守班 1 人，休息 7 人。',
      '贵阳北：白班 10 人，休息 21 人。',
      '全公司共 110 条记录，其中 67 人上班、42 人休息。',
    ].join('\n')
    expect(scheduleCountMismatches(text, stats)).toEqual([])
  })

  it('没有当班类型这类分类列时不核对', () => {
    const plain: RowStats = { rows: 3, path: '$', fields: {}, note: '' }
    expect(scheduleCountMismatches('共 9 人休息', plain)).toEqual([])
  })
})
