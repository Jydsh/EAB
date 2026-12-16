import { afterEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import {
  CHANNEL_STOP_IDLE_TEXT,
  activeChannelTurnOf,
  channelStopDoneText,
  isChannelStopCommand,
  registerChannelTurn,
  requestStopChannelTurn,
} from '../src/channel/channel-turn-stop.js'

const dbs: Db[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
})

function testDb(): Db {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.exec('PRAGMA foreign_keys = OFF')
  dbs.push(db)
  return db
}

describe('渠道停止：识别指令', () => {
  it('只有整条消息就是停止词才算', () => {
    for (const text of ['停止', ' 停止 ', '停止。', '停止执行', 'STOP', '中断', '别做了', '不用继续了']) {
      expect(isChannelStopCommand(text)).toBe(true)
    }
  })

  it('带别的话或问句不当成停止', () => {
    for (const text of [
      '停止以后帮我看看别的',
      '怎么停止任务',
      '这个能停吗',
      '确认',
      '确认 3F9A2C71',
      '取消',
      '帮我停止这个服务',
    ]) {
      expect(isChannelStopCommand(text)).toBe(false)
    }
  })
})

describe('渠道停止：回合登记表', () => {
  it('登记后能停到同一员工的那一轮，信号真的 abort 了', () => {
    const db = testDb()
    const turn = registerChannelTurn({ companyId: 'c1', userId: 'u1', provider: 'dingtalk' })
    expect(turn.signal.aborted).toBe(false)
    expect(activeChannelTurnOf('c1', 'u1')?.turnId).toBe(turn.turnId)
    const stopped = requestStopChannelTurn({ db, companyId: 'c1', userId: 'u1', provider: 'feishu' })
    expect(stopped.stopped).toBe(true)
    expect(stopped.turnId).toBe(turn.turnId)
    expect(turn.signal.aborted).toBe(true)
    // 停完就没有在跑的回合，再停一次是空闲口径。
    expect(activeChannelTurnOf('c1', 'u1')).toBeNull()
    expect(requestStopChannelTurn({ db, companyId: 'c1', userId: 'u1', provider: 'feishu' }).stopped).toBe(false)
    // 审计写下去，能追到“从哪个渠道停了谁的那一轮”。
    const audit = db
      .prepare("SELECT detail_json FROM audit_logs WHERE action = 'channel.turn.stop'")
      .get() as { detail_json: string } | undefined
    expect(audit?.detail_json ?? '').toContain(turn.turnId)
  })

  it('只停本公司的本人员，别人的回合不受影响', () => {
    const first = registerChannelTurn({ companyId: 'c1', userId: 'u1', provider: 'feishu' })
    const second = registerChannelTurn({ companyId: 'c1', userId: 'u2', provider: 'wecom' })
    const third = registerChannelTurn({ companyId: 'c2', userId: 'u1', provider: 'dingtalk' })
    const db = testDb()
    expect(requestStopChannelTurn({ db, companyId: 'c1', userId: 'u1', provider: 'dingtalk' }).stopped).toBe(true)
    expect(first.signal.aborted).toBe(true)
    expect(second.signal.aborted).toBe(false)
    expect(third.signal.aborted).toBe(false)
    // 收尾把第二、第三条清掉，避免测试之间互相串。
    second.finish()
    third.finish()
    expect(activeChannelTurnOf('c1', 'u2')).toBeNull()
  })

  it('finish 之后停止报告空闲，文案不撒谎', () => {
    const db = testDb()
    const turn = registerChannelTurn({ companyId: 'c1', userId: 'u3', provider: 'wecom' })
    turn.finish()
    expect(activeChannelTurnOf('c1', 'u3')).toBeNull()
    expect(requestStopChannelTurn({ db, companyId: 'c1', userId: 'u3', provider: 'wecom' }).stopped).toBe(false)
    expect(CHANNEL_STOP_IDLE_TEXT).toContain('没有正在执行的任务')
    expect(channelStopDoneText(12000)).toContain('12 秒前')
  })
})
