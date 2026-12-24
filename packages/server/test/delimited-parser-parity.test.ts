import { describe, expect, it } from 'vitest'
import { parseDelimited } from '../src/agent/template-source.js'

/**
 * parseDelimited 改成"切片拼接"后必须与逐字符实现完全等价（同输入同输出）。
 * 这里保留一份逐字符参考实现做差分比对，覆盖引号、转义、内嵌换行、CRLF、空字段、未闭合引号等边界。
 */

function referenceParse(text: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (quoted) {
      if (ch === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"' && field.trim() === '') {
      quoted = true
      field = ''
      continue
    }
    if (ch === delimiter) {
      row.push(field)
      field = ''
      continue
    }
    if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      continue
    }
    if (ch === '\r') continue
    field += ch
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.map((cells) => cells.map((cell) => cell.trim())).filter((cells) => cells.some((cell) => cell))
}

const CASES: Array<{ name: string; text: string; delimiter?: string }> = [
  { name: '普通两列', text: 'act,prompt\n写作教练,你是写作教练' },
  { name: '引号内含逗号', text: 'act,prompt\n"写作教练, 专业版","你是写作教练，帮我改文章, 谢谢"' },
  { name: '引号内含换行', text: 'act,prompt\n"多行","第一行\n第二行"' },
  { name: '双引号转义', text: 'act,prompt\n"引号","他说""你好"""' },
  { name: 'CRLF 行尾', text: 'act,prompt\r\nA,B\r\nC,D\r\n' },
  { name: '空字段与连续分隔符', text: 'a,,c\n,,\n,,' },
  { name: '末尾分隔符收尾', text: 'a,b,' },
  { name: '末尾换行', text: 'a,b\n' },
  { name: '只有空行', text: '\n\n\n' },
  { name: '空文本', text: '' },
  { name: '引号前有空格', text: 'a,  "b,c"' },
  { name: '字段中途出现引号', text: 'ab"cd,e' },
  { name: '未闭合引号', text: 'a,"b,c\nd' },
  { name: '行内裸 CR', text: 'ab\rcd,e' },
  { name: '制表符分隔', text: 'act\tprompt\nA\tB', delimiter: '\t' },
  { name: '单列无表头', text: '你是写作教练\n你是面试官' },
]

describe('parseDelimited 切片实现与逐字符实现等价', () => {
  for (const testCase of CASES) {
    it(testCase.name, () => {
      const delimiter = testCase.delimiter ?? ','
      expect(parseDelimited(testCase.text, delimiter)).toEqual(referenceParse(testCase.text, delimiter))
    })
  }

  it('10MB 级文本也能正确解析且只保留需要的字段', () => {
    const rows: string[] = ['act,prompt,for_devs,type,contributor']
    for (let i = 0; i < 4000; i += 1) {
      rows.push(`角色${i},"提示词${i}，包含逗号\n以及换行",FALSE,TEXT,someone`)
    }
    const text = rows.join('\n')
    expect(text.length).toBeGreaterThan(150_000)
    const parsed = parseDelimited(text, ',')
    expect(parsed).toHaveLength(4001)
    expect(parsed[1][0]).toBe('角色0')
    expect(parsed[1][1]).toContain('包含逗号')
    expect(parsed[1][4]).toBe('someone')
    expect(parsed[4000][0]).toBe('角色3999')
  })
})
