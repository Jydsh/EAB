import { describe, expect, it } from 'vitest'
import {
  canonicalCell,
  canonicalRow,
  checksumRows,
  columnKindOf,
  diffColumns,
} from '../src/pg-reconcile.js'

describe('P4e 全表对账归一化', () => {
  it('BIGINT 在 SQLite number 与 PG string 之间归一化一致', () => {
    expect(canonicalCell(42, 'number')).toBe(canonicalCell('42', 'number'))
    expect(canonicalCell(9007199254740993n, 'number')).toBe('num:9007199254740993')
    expect(canonicalCell('9007199254740993', 'number')).toBe('num:9007199254740993')
  })

  it('TEXT 的数字与 NUMBER 不混淆', () => {
    expect(canonicalCell('1', 'text')).not.toBe(canonicalCell(1, 'number'))
    expect(canonicalCell(null, 'text')).toBe('null')
  })

  it('BOOLEAN 与 BYTEA 跨驱动一致', () => {
    expect(canonicalCell(true, 'boolean')).toBe(canonicalCell('t', 'boolean'))
    expect(canonicalCell(1, 'boolean')).toBe(canonicalCell('true', 'boolean'))
    expect(canonicalCell(Buffer.from([1, 2]), 'bytes')).toBe(canonicalCell(Buffer.from([1, 2]), 'bytes'))
    expect(canonicalCell(Buffer.from([1, 2]), 'bytes')).not.toBe(
      canonicalCell(Buffer.from([2, 1]), 'bytes'),
    )
  })

  it('JSON 文本与 PG jsonb 对象按语义一致', () => {
    expect(canonicalCell('{"b":2,"a":1}', 'json')).toBe(canonicalCell({ a: 1, b: 2 }, 'json'))
    expect(canonicalCell('{"n":1.0}', 'json')).toBe(canonicalCell({ n: 1 }, 'json'))
    expect(canonicalCell('{"a":1}', 'json')).not.toBe(canonicalCell('{"a":2}', 'json'))
    // 非 JSON 文本保留原样，避免把普通字符串误判成对象。
    expect(canonicalCell('not-json', 'json')).toBe('json:raw:not-json')
  })

  it('行顺序与物理分页不影响校验和', () => {
    const columns = ['id', 'name', 'n']
    const kinds = ['number', 'text', 'number'] as const
    const rows = [
      [1, '甲', '10'],
      [2, '乙', '20'],
    ] as const
    const reversed = [rows[1], rows[0]]
    expect(checksumRows(rows, columns, kinds)).toBe(checksumRows(reversed, columns, kinds))
    expect(checksumRows(rows, columns, kinds)).not.toBe(
      checksumRows([[1, '甲', '11'], [2, '乙', '20']], columns, kinds),
    )
  })

  it('同值行重复会参与聚合', () => {
    const columns = ['id']
    const kinds = ['number'] as const
    expect(checksumRows([[1], [1]], columns, kinds)).not.toBe(checksumRows([[1]], columns, kinds))
  })

  it('列差异按大小写不敏感比较', () => {
    expect(diffColumns(['ID', 'text'], ['id', 'meta_json'])).toEqual({
      missingInPg: ['text'],
      missingInSqlite: ['meta_json'],
    })
  })

  it('TIMESTAMPTZ 的 Date 与 SQLite ISO 文本按时刻一致', () => {
    const iso = '2026-12-03T06:00:00.000Z'
    const ms = Date.parse(iso)
    expect(canonicalCell(new Date(ms), 'time')).toBe(`time:${ms}`)
    expect(canonicalCell(iso, 'time')).toBe(`time:${ms}`)
    expect(canonicalCell('2026-12-03 06:00:00+00:00', 'time')).toBe(`time:${ms}`)
    expect(canonicalCell('2026-12-03 06:00:00', 'time')).toBe(`time:${ms}`)
    expect(canonicalCell('not-a-time', 'time')).toBe('time:raw:not-a-time')
  })

  it('声明类型映射到归一化种类', () => {
    expect(columnKindOf('BIGINT')).toBe('number')
    expect(columnKindOf('double precision')).toBe('number')
    expect(columnKindOf('bytea')).toBe('bytes')
    expect(columnKindOf('boolean')).toBe('boolean')
    expect(columnKindOf('timestamp with time zone')).toBe('time')
    expect(columnKindOf('TEXT')).toBe('text')
  })

  it('行序列化固定列顺序', () => {
    const columns = ['id', 'name']
    const kinds = ['number', 'text'] as const
    expect(canonicalRow([1, 'a'], columns, kinds)).toBe(canonicalRow(['1', 'a'], columns, kinds))
  })
})
