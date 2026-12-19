/**
 * 数据回合 / 业务问答规则纯函数簇。
 *
 * 从 routes/chat.ts 外迁：识别取数意图、业务接口候选打分、历史业务数据脱敏、
 * 人数 / 多选口径核对、旧“没有接口”结论作废提示，以及回放切片节奏辅助。
 * 全部为纯输入 → 纯结构 / 文本，不碰 DB、全局状态或模块级可变 Map。
 */
import { chartCatalogPrompt, type ChartChannel } from '@eab/domain'
import { stripBusinessDataLines } from './chat-summary.js'
import { promptRelevance } from '../plugin/plugin-tools.js'
import { type RowStats } from '../tool/batch-results.js'
import type { ChatMessage as LlmMessage } from '../llm.js'

/**
 * 这条消息是不是在要实时数据 / 需要核实的结论（对所有工具一视同仁）。
 *
 * 命中后仍按数据回合注入取数与数字规则，但不再由服务端做数字核对或模型白名单拦截。
 * 业务插件、知识库检索、数据库查询、文件读取都算，具体用哪个由模型自己判断。
 */
const DATA_QUESTION_PATTERN =
  /(多少|几个|几条|几个人|哪些人|谁在|谁上|谁值|谁当|几号|几天|几小时|合计|总计|总共|总时长|累计|一共|统计|明细|平均|排名|排行|占比|比例|数据|记录|条数|时长|工时|加班|考勤|打卡|班次|排班|值班|当班|值守|出勤|在岗|在班|白班|夜班|上班人员|上班名单|值班人员|当班人员|次数|金额|工资|薪酬|人数|名单|清单|台账|报表|进度|库存|余额|额度|分析|查询|查一下|查查|核对|最近|最新|当前|今天|昨天|本周|本月|上月|今年|去年|是谁|哪一位|什么时候)/
// “再查一次/查一下 + 个人信息/工作计划”这类取数动作不带“数据/统计”等词，但同样要实时调接口。
// 只有“数据名词 + 查阅动词”同时出现才算，避免把“帮我写一份工作计划”误判成取数。
const DATA_LOOKUP_NOUN_PATTERN =
  /(个人信息|人员档案|身份证|手机号|联系方式|家庭住址|户籍|学历|入职|转正|司龄|岗位|职务|工作计划|目标任务)/
const DATA_LOOKUP_VERB_PATTERN = /(查|看|读|调取|调出|获取|列出|导出|核对)/

export function isDataQuestion(text: string): boolean {
  const normalized = String(text || '').replace(/\s+/g, ' ')
  return DATA_QUESTION_PATTERN.test(normalized)
    || (DATA_LOOKUP_NOUN_PATTERN.test(normalized) && DATA_LOOKUP_VERB_PATTERN.test(normalized))
}

export function wantsBusinessDataAnswer(text: string): boolean {
  return isDataQuestion(text)
}

/**
 * 需要按节奏回放的正文：把整段文本切成小段，逐段送往前端。
 * 目前用于“内容先被压住、确认收口后再补发”的路径；正常流式正文不受影响。
 *
 * 用 Array.from 按码点切，避免把 emoji / 代理对截成半个字符。
 */
export function splitStreamRelease(text: string, maxChars = 60): string[] {
  const chars = Array.from(String(text || ''))
  const chunks: string[] = []
  for (let start = 0; start < chars.length; start += maxChars) {
    chunks.push(chars.slice(start, start + maxChars).join(''))
  }
  return chunks
}

export function sleepForStreamRelease(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 插件工具 schema 里的必填参数是否齐全。
 * 带着空参数调业务接口，拿回来的往往是全公司/全组数据（实测 105 条整组加班被当成某个人），
 * 所以缺必填项就直接把错误丢回模型，让它按 schema 补齐再查。
 */
export function missingRequiredParams(schema: Record<string, unknown> | undefined, args: Record<string, unknown>): string[] {
  const requiredRaw = (schema as { required?: unknown } | undefined)?.required
  const required = Array.isArray(requiredRaw) ? requiredRaw.map((key) => String(key)) : []
  return required.filter((key) => {
    const value = args[key]
    return value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
  })
}

/**
/**
 * 批数据里出现多个人名时的硬警告。
 * 这是实测过的最贵错误：整组 105 条、合计 864.92 小时被当成某个员工一个人的月加班。
 */
export function multiPersonWarning(stats: RowStats): string {
  const persons = stats.labels?.姓名
  if (!persons || persons.count <= 1) return ''
  return `【严重警告｜这批数据不是一个人】返回记录里有 ${persons.count} 个不同姓名（${persons.values.slice(0, 8).join('、')}${persons.count > 8 ? '…' : ''}）。`
    + '说明按姓名的筛选没有生效，上面的合计是这些人的合计，不能当成用户问的那一个人的答案；'
    + '必须重新按用户问的那个人查询（人名原样传）后再回答。\n'
}

/**
 * 数据回合规则（6 条）。
 *
 * 2026-11-23 的 B2：这些约束原来分散在五处（实时数据硬规则、数值计算硬规则、
 * 明细表硬规则、口径自检、结尾 6 条清单），彼此覆盖，模型会逐条复述。现在合成一份，
 * 只在数据回合注入一次，负责“怎么查对、怎么写对”。
 *
 * 2026-11-24 起数字门禁已移除：服务端不再核对答案数字、不再按数据实测白名单选模，
 * 数据类回答和其他回答一样直接流式输出；这些规则只作为模型侧的写作约束保留。
 */
export function dataTurnRules(opts: { hasMath: boolean; hasBatchRead: boolean; channel?: ChartChannel }): string {
  const channel = opts.channel ?? 'web'
  const mathRule = opts.hasMath
    ? '整批合计/平均/最值直接抄 rowStats.fields；按作业地/部门分组的条数、合计、平均、占比直接抄 rowStats.groups；这两类都已算好，不要再调 math_eval，也不要从明细重算。只有 rowStats 里没有的新指标（如总时长÷工作日天数）才用 math_eval：两项关系用 expression，多项求和用 values（至少 3 项），也可把全量原值放进 math_eval.values 让它算；两个已有占比要合并时也必须用 expression，不要把两个占比直接相加写进答案'
    : '合计/平均/最值直接抄 rowStats.fields，分组数字直接抄 rowStats.groups，不要口算或估算'
  const batchHint = opts.hasBatchRead
    ? '（结果被落成批次时，先用 batch_read 读到行）'
    : ''
  return [
    '【数据回合规则｜就这 6 条，按顺序执行】',
    '1. 先取数：这条消息要事实、数字、状态或需要核实的结论时，本轮必须真实调用工具（插件、知识库、数据库、文件读取都算）；长期记忆、会话摘要、历史回答、上一轮工具结果、模型常识都不算数据，不能写进答案，也不能因为“上次查过”跳过取数。历史里说过“没有这个接口/查不到/做不到”，那是当时工具没注册或调用失败的结论；本轮工具目录里有对应能力的工具，就以工具目录为准，先真实调用一次再回答。',
    '2. 条件原样传：人名按用户原话原样传（不改字、不翻译、不换成部门），时间按用户说的传（没说就传本月 1 日到月末），字段名照工具 schema 写；已知接口 id 就直接调数据接口，不要调用任何“接口清单/list”工具来找接口，也不要把清单结果当数据。',
    `3. 数字只认结果：${mathRule}；排名、对比、占比和“最多/最少/平均”只能基于全量结果（服务端对该批记录给出的统计，或全量读出的行），不能凭前几行样本下结论。`,
    `4. 明细只抄真行：表格和逐行清单只能逐行来自工具真实返回的行${batchHint}；一行都没读到就不要写明细，只给合计并说明还需要继续读数据；禁止编造、补全、示例填空，禁止把同一数值重复多行凑数。“白班（14 人）”这类分组人数，括号里的数字必须等于你实际列出的姓名条数，数不清就只列名单不写数字。`,
    '5. 返回先核对：姓名必须等于用户问的人、日期必须落在用户说的区间、量级要过常识（月度日均不可能超过 24 小时）。结果里出现多个姓名或部门，说明没按人过滤，那是全组数据，必须重新按姓名查。对不上就改参数重查，不要拿别人的数据交差。',
    '6. 查不到就说“查不到/工具不可用/还缺什么条件”，不要用记忆或估计补数字，也不要编造推测性原因。',
    '图表（可选，但分组对比、占比、趋势类结论建议画）：在结论后用代码块输出一段 JSON，并把代码块语言标记写成 chart（前端按这个标记渲染）。',
    chartCatalogPrompt(channel),
    '示例：{"type":"bar","title":"各站加班时长","unit":"小时","data":[{"label":"凯里南站","value":52.63},{"label":"铜仁南站","value":50.71}]}；多系列示例：{"type":"groupedBar","categories":["11-01","11-02"],"series":[{"name":"时长","data":[9.2,8.1]},{"name":"次数","data":[2,1]}],"unit":"小时"}。',
  ].join('\n')
}

/**
 * 历史里“没有这个接口/查不到/做不到”这类**能力性**结论的识别。
 *
 * 这类结论只对当时那一轮成立：插件没注册、host 启动失败、参数被守卫拦掉，
 * 都会让模型写出“公司没有可查的接口”。工具修好之后，如果还把它当事实，
 * 就会出现“用户换个说法再问，模型继续复述旧结论、连工具都不调”。
 */
const STALE_CAPABILITY_CLAIM_RE =
  /((没有|缺少|缺|不存在|找不到)[^。\n]{0,16}(接口|API|api|数据源|查询能力))|(没有可查的)|((接口|API|工具)[^。\n]{0,8}(不可用|没注册|调用失败))|((查不到|无法查(询)?|做不到)[^。\n]{0,10}(接口|数据源))/

/** 从历史消息里取最近一条助手正文，判断它是否给了“没有接口”的能力性结论。 */
export function staleCapabilityConclusion(messages: readonly { role?: unknown; content?: unknown }[]): string {
  for (let i = messages.length - 1; i >= Math.max(0, messages.length - 8); i -= 1) {
    const message = messages[i]
    if (String(message?.role ?? '') !== 'assistant') continue
    const content = message?.content
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part) => String((part as { text?: unknown })?.text ?? '')).join('\n')
        : ''
    if (!text.trim()) continue
    if (STALE_CAPABILITY_CLAIM_RE.test(text)) return text.trim().slice(0, 200)
    return ''
  }
  return ''
}

/**
 * 旧“没有接口”结论作废提示。
 *
 * 只在“本轮要取数 + 历史里确实说过没有接口 + 本轮工具表里有业务接口工具”三条同时成立时
 * 追加到系统提示末尾。这样能压住小参数模型“照抄上一轮结论”的惯性，
 * 又不会在普通闲聊轮次里多花 token。
 */
/** 业务名词：词面相关度对短问题太弱（“这周加班多少”只命中一个二字滑窗），这里单独加权。 */
const BUSINESS_INTENT_TERM_RE =
  /(上班|当班|值班|值守|出勤|排班|班次|交接班|加班|请假|人员档案|个人信息|工作计划|检查整治|目标任务)/g

/**
 * 数据回合里“最贴题的那个业务接口”。
 *
 * 只返回有明显优势的一个：最高分 ≥6 且领先第二名 ≥2，否则返回 null。
 * 这样既能给“今天有哪些人上班”锁定排班接口，又不会在
 * “查一下近半个月检查整治”这类本该反问/多接口并用的场景乱锁。
 */
export function pickBusinessToolForQuestion(
  tools: readonly { function: { name: string; description?: string } }[],
  userText: string,
): { name: string; description: string; score: number } | null {
  const pluginTools = tools.filter((tool) => /_api_/i.test(String(tool.function?.name ?? '')))
  if (pluginTools.length === 0) return null
  const intentTerms = [...new Set(String(userText).match(BUSINESS_INTENT_TERM_RE) ?? [])]
  const scored = pluginTools
    .map((tool) => {
      const description = String(tool.function.description ?? '')
      const haystack = `${tool.function.name} ${description}`
      const intentHits = intentTerms.filter((term) => haystack.includes(term)).length
      return {
        name: String(tool.function.name),
        description,
        score: promptRelevance(haystack, userText) + intentHits * 6,
      }
    })
    .sort((a, b) => b.score - a.score)
  const best = scored[0]
  const runnerUp = scored[1]?.score ?? 0
  if (!best || best.score < 6 || best.score < runnerUp + 2) return null
  return best
}

/**
 * 取数轮裁掉历史回答正文里的业务数据行。
 *
 * 摘要已经脱敏，但最近几条原文仍在 messages 里，模型照样能从上一轮回答直接抄名单——
 * 这正是“我记得昨天的名单，所以不用查”的来源。只动 assistant 正文：
 * 用户消息保留（“只看东环线”这类追问的上下文不能丢），工具消息本来就不会进历史。
 */
export function stripBusinessHistory(history: readonly LlmMessage[]): LlmMessage[] {
  return history.map((message) => {
    if (message.role !== 'assistant' || typeof message.content !== 'string') return message
    const stripped = stripBusinessDataLines(
      message.content,
      '（上一轮回答里的人员名单与人数已省略：排班按天变化，本轮必须重新调用接口取当天数据。）',
    )
    if (stripped.removed === 0) return message
    return { ...message, content: stripped.text }
  })
}

/**
 * 数据回合的人数核对。
 *
 * 统计块已经把“白班 48 条、休息 42 条”算好，模型仍会在正文里写“休息 38 人”，
 * 名单却列了 42 个名字。这里只核对**全局口径**（“共 N 人休息/上班”、行首“上班 N 人”），
 * 不碰“古路 休息 7 人”这类按站点细分的数字，避免把正确回答判错。
 */
export function scheduleCountMismatches(text: string, stats: RowStats): string[] {
  const category = (stats.categories ?? []).find((item) => /班|类型|状态/.test(item.field))
  if (!category) return []
  const rest = category.values.find((item) => /休息|休班/.test(item.value))
  const workValues = category.values.filter((item) => !/休息|休班/.test(item.value))
  const workCount = workValues.reduce((sum, item) => sum + item.count, 0)
  const body = String(text || '')
  const issues: string[] = []
  const totals: Array<{ label: string; expected: number; word: string }> = []
  if (rest && rest.count > 0) totals.push({ label: rest.value, expected: rest.count, word: '休息' })
  if (workCount > 0) totals.push({ label: '上班', expected: workCount, word: '上班' })
  for (const item of totals) {
    const patterns = [
      new RegExp(`(?:共|合计|总共|一共)[^0-9\\n]{0,20}(\\d+)\\s*(?:人|名)[^0-9\\n]{0,6}${item.word}`, 'g'),
      new RegExp(`(?:^|[\\n。；;|])\\s*${item.word}\\s*(\\d+)\\s*(?:人|名)`, 'gm'),
    ]
    let mismatch: number | null = null
    for (const pattern of patterns) {
      for (const match of body.matchAll(pattern)) {
        const actual = Number(match[1])
        if (Number.isFinite(actual) && actual !== item.expected) {
          mismatch = actual
          break
        }
      }
      if (mismatch !== null) break
    }
    if (mismatch !== null) {
      issues.push(`正文写“${item.label} ${mismatch} 人”，接口统计是 ${item.expected} 人。`)
    }
  }
  return issues
}

export function staleToolRecovery(  messages: readonly { role?: unknown; content?: unknown }[],
  tools: readonly { function: { name: string; description?: string } }[],
  isDataTurn: boolean,
  userText: string,
): { note: string; toolName: string | null } {
  if (!isDataTurn || tools.length === 0) return { note: '', toolName: null }
  const stale = staleCapabilityConclusion(messages)
  if (!stale) return { note: '', toolName: null }
  const best = pickBusinessToolForQuestion(tools, userText)
  const toolName = best?.name ?? null
  const coin = best
    ? `本轮第一步必须调用「${best.name}」（${best.description.slice(0, 80)}），`
    : '本轮第一步必须先真实调用一个最贴题的业务接口，'
  return {
    note: [
      '【旧结论已作废｜本轮必须重查】',
      `上一轮你回答过：“${stale.replace(/\s+/g, ' ')}”`,
      '那是当时插件没注册或调用失败造成的，不是公司事实，本轮不得引用、不得复述，也不得据此说“没有接口”。',
      `${coin}拿到工具结果后再组织答案；工具报错就换接口或说明缺什么条件，不要回到旧结论。`,
      '这条提示只用于你内部判断，回答里不要出现“旧结论已作废”“接口没注册”这类内部说明，也不要复述上一轮的结论原文。',
    ].join('\n'),
    toolName,
  }
}
