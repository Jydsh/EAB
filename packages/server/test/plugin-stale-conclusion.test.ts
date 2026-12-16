/**
 * 旧“没有接口”结论作废 + 强制重查。
 *
 * 真实故障：插件沙箱数据根错位导致排班接口注册失败，模型于是在钉钉里写下
 * “公司没有可查的排班表/当班人员接口”。工具修好后，同一个会话再问
 * “今天有哪些人上班”，小参数模型直接照抄上一轮结论、一次工具都没调。
 * 这里锁住两条兜底：识别旧能力性结论，并在有明确贴题接口时把本轮第一步锁给它。
 */
import { describe, expect, it } from 'vitest'
import { pickBusinessToolForQuestion, staleCapabilityConclusion, staleToolRecovery } from '../src/chat/chat-data-turn.js'

const scheduleTool = {
  function: {
    name: 'cy_api_dsh_04e2dd10ea5343d7ab395875fd02c332',
    description:
      '查询客维班次排班表（当班人员/上班名单）。用户问“今天有哪些人上班”“今天谁值班”“排班情况”时用本接口，只传 startStr / endStr 即可。',
  },
}
const overtimeTool = {
  function: {
    name: 'cy_api_dsh_5d941a81da5343d7ab395975fd02c333',
    description: '查询加班数据接口：Username 姓名、Dept 部门、startStr 开始时间、endStr 结束时间。',
  },
}

const poisonedHistory = [
  { role: 'user', content: '今天的排班情况' },
  {
    role: 'assistant',
    content: '缺的信息：公司没有可查的排班表/当班人员接口，12 月 6 日是周日，无法据此判断谁上班。',
  },
  { role: 'user', content: '今天有哪些人上班' },
]

describe('旧能力性结论作废', () => {
  it('能识别“没有可查的接口”这类能力性结论', () => {
    expect(staleCapabilityConclusion(poisonedHistory)).toContain('没有可查的排班表')
  })

  it('正常的数据回答不会误判成能力性结论', () => {
    const normal = [
      { role: 'user', content: '今天有哪些人上班' },
      { role: 'assistant', content: '今天贵阳北白班 3 人：沈荣立、代善嵩、柯杰。' },
    ]
    expect(staleCapabilityConclusion(normal)).toBe('')
  })

  it('有明确贴题的排班接口时，本轮第一步锁死调用它', () => {
    const recovery = staleToolRecovery(
      poisonedHistory,
      [scheduleTool, overtimeTool],
      true,
      '今天有哪些人上班',
    )
    expect(recovery.toolName).toBe(scheduleTool.function.name)
    expect(recovery.note).toContain('旧结论已作废')
    expect(recovery.note).toContain(scheduleTool.function.name)
  })

  it('不是取数回合、或没有业务接口工具时不动手', () => {
    expect(staleToolRecovery(poisonedHistory, [scheduleTool], false, '今天有哪些人上班').toolName).toBeNull()
    expect(staleToolRecovery(poisonedHistory, [], true, '今天有哪些人上班').toolName).toBeNull()
  })
})

describe('数据回合的确定性取数', () => {
  it('问“明天有哪些人上班”时选出排班接口', () => {
    const pick = pickBusinessToolForQuestion([scheduleTool, overtimeTool], '明天有哪些人上班')
    expect(pick?.name).toBe(scheduleTool.function.name)
  })

  it('问“这周加班多少”时选加班接口而不是排班接口', () => {
    const overtime = {
      function: {
        name: 'cy_api_dsh_overtime',
        description: '查询加班数据接口：Username 姓名、Dept 部门、startStr 开始时间、endStr 结束时间。',
      },
    }
    const pick = pickBusinessToolForQuestion([scheduleTool, overtime], '这周加班多少')
    expect(pick?.name).toBe(overtime.function.name)
  })

  it('没有业务接口工具时不硬锁', () => {
    const generic = [{ function: { name: 'web_search', description: '搜索网页' } }]
    expect(pickBusinessToolForQuestion(generic, '明天有哪些人上班')).toBeNull()
    expect(pickBusinessToolForQuestion([], '明天有哪些人上班')).toBeNull()
  })

  it('两个接口分数接近时不锁，交给模型自己判断', () => {
    const twinA = { function: { name: 'cy_api_a', description: '查询客维班次排班表，上班名单' } }
    const twinB = { function: { name: 'cy_api_b', description: '查询客维班次排班表，上班名单' } }
    expect(pickBusinessToolForQuestion([twinA, twinB], '今天有哪些人上班')).toBeNull()
  })
})
