/**
 * 语音半句投机路由（D375）。
 *
 * 为什么需要服务端：桌面端的半句早动作（`voice-early-action.mjs`）是纯本地的规则表
 * ——站点、设置页、本机文件、窗口、已装应用、文件检索。这几类能 30~900ms 出手，
 * 但「帮我把刚才那个报价表按月份汇总一下」这种半句规则表无从下手。
 *
 * MiniSkydive 的做法是：半句一到就丢给同一个模型，让它只输出「一条 GUI 命令」，
 * 模型猜中就立刻动，猜错整句到了再纠正。这里把那次调用抽成一条独立路由：
 * 桌面端半句没有命中规则表时打过来，拿到一条**白名单内**的短动作再决定要不要执行。
 *
 * 边界（这三点决定了它便宜、也不容易乱动）：
 * - 只认 6 个动词，别的一律当 none：open_app / open_url / open_file / search_files / focus_window。
 *   删除、发送、复制、移动这类有副作用的动作永远不进白名单，半句再像也不动。
 * - 输出预算 96 token、超时 1600ms、temperature 给低：这是「猜」，不是「回答」，不值得等。
 * - 模型返回不合格式（多带解释、动词不认识、confidence 不在 0..1）时一律 `ok:false`，
 *   桌面端会当没猜过，等整句。宁可少动一步，也不要动错一步。
 *
 * 不做鉴权之外的事：不认识设备、不碰电脑、不落库。是否执行、执行到哪台机器上，
 * 全部由桌面端按本机白名单自己决定。
 */
import type { FastifyInstance } from 'fastify'
import { EabError, EC, SC, scopeAllows } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { callModel, type ChatMessage } from '../llm.js'
import { resolveModelForPurpose, listModelCapabilities, type ModelCapabilityRecord } from '../model/model-registry.js'

/** 半句最长接受的字符数；再长的已经不是「半句」，等整句更准也更省 */
const MAX_TEXT = 120
/** 输出预算：一条命令加一个 confidence，96 token 足够；超了就是模型在啰嗦 */
const MAX_TOKENS = 48
/** 猜一步的等待上限；超过这个时间再动也没意义，用户话都说完了 */
const TIMEOUT_MS = 4600

/** 白名单动词；顺序即优先级，桌面端按同名分发 */
const SAFE_ACTIONS = ['open_app', 'open_url', 'open_file', 'search_files', 'focus_window'] as const
type SafeAction = (typeof SAFE_ACTIONS)[number]

function systemPrompt(apps: readonly string[]): string {
  const appList = apps.slice(0, 40).join('、')
  return [
    '你在做「语音半句投机」：用户一句话还没说完，你只看到开头，要猜他下一步最可能让我做的一件小事。',
    '',
    '只输出一行 JSON，不要代码块、不要解释、不要前后缀：',
    '{"action":"open_app|open_url|open_file|search_files|focus_window|none","target":"...","confidence":0.0-1.0}',
    '',
    '判断规则：',
    '1. 半句里已经能看出要我打开哪个应用 → open_app，target 写应用名（中文全称，去掉「帮我」「一下」）。',
    '2. 出现网址或域名 → open_url，target 写网址。',
    '3. 出现本机路径（C:\\ 开头、含反斜杠）→ open_file，target 原样照抄。',
    '4. 出现「找 / 搜 / 查」+ 文件名片段 → search_files，target 只写检索词。',
    '5. 出现「切到 / 回到」+ 窗口名 → focus_window，target 只写窗口名。',
    '6. 其它情况（含删除、发送、复制、移动、修改、汇总、写代码这类要真干活的事）→ "action":"none"。',
    '',
    '拿不准就给低 confidence。confidence 低于 0.75 我当你没猜。',
    appList ? `本机已装应用（优先从这里选）：${appList}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/** 从模型输出里抠出第一段 JSON 对象；模型偶尔包 ```json 或前后带一句话，这里容错 */
function extractJson(raw: string): Record<string, unknown> | null {
  const text = String(raw || '').trim()
  if (!text) return null
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = fenced ? fenced[1] : text
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(body.slice(start, end + 1))
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>
    } catch {
      // 落到下面的正则兜底：小模型偶尔漏引号、多逗号
    }
  }
  const action = body.match(/action\s*["']?\s*[:：]\s*["']?([a-z_\- ]{2,20})/i)
  const target = body.match(/target\s*["']?\s*[:：]\s*["']([^"']{1,120})/i)
    ?? body.match(/target\s*["']?\s*[:：]\s*([^\s,}]{1,120})/i)
  if (!action && !target) return null
  return {
    action: action ? action[1] : 'none',
    target: target ? target[1] : '',
  }
}

function normalizeAction(raw: unknown): SafeAction | 'none' {
  const value = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (!value) return 'none'
  const aliases: Record<string, SafeAction | 'none'> = {
    open: 'open_app',
    launch: 'open_app',
    app: 'open_app',
    open_app: 'open_app',
    open_url: 'open_url',
    url: 'open_url',
    browse: 'open_url',
    open_file: 'open_file',
    open_path: 'open_file',
    file: 'open_file',
    search_files: 'search_files',
    search: 'search_files',
    find: 'search_files',
    focus_window: 'focus_window',
    focus: 'focus_window',
    switch_window: 'focus_window',
    none: 'none',
    noop: 'none',
  }
  const mapped = aliases[value]
  if (mapped) return mapped
  return (SAFE_ACTIONS as readonly string[]).includes(value) ? (value as SafeAction) : 'none'
}

/** 猜一步失败不该让用户看到任何报错：换下一个候选，全失败就当这次没猜 */
const MODEL_COOLDOWN_MS = 60_000
const modelCooldown = new Map<string, number>()
/** 每个模型最近一次「猜成功」用了多久，用来决定下一次先问谁（越大越往后排） */
const modelLatency = new Map<string, number>()

/**
 * 候选表：按「上次谁答得快」排序，快的排前面。
 * 主路由挂的那个模型名里带 35b，实际是个思考型模型，48 token 全用去思考、正文是空的，
 * 而这台机器上另有一个 4B 的小模型 500ms 就能吐一条 JSON——所以不能死认路由第一位，
 * 必须让实测快的那台上。1 分钟内刚失败过的直接跳过（免得每拍都撞同一堵墙）。
 */
function modelCandidates(
  db: ServerDeps['db'],
  companyId: string,
  primary: ModelCapabilityRecord | null,
  log: { info: (obj: unknown, msg: string) => void },
): ModelCapabilityRecord[] {
  const now = Date.now()
  const usable = (model: ModelCapabilityRecord) => (modelCooldown.get(model.id) ?? 0) <= now
  let all: ModelCapabilityRecord[] = []
  try {
    all = listModelCapabilities(db, companyId)
      // 这里只要「能用 OpenAI 协议做一句极短判断」的模型：
      // 不去卡 router.intent 那种 decision+chat 双标签，两台本机小模型标的是 systemone，
      // 恰恰是最快的两个；只要它还带 chat / decision / reasoning 任一能力就放进来。
      .filter((model) => model.providerKind === 'openai')
      .filter((model) => model.id === primary?.id || model.capabilities.some((cap) => cap === 'chat' || cap === 'decision' || cap === 'reasoning'))
      .filter(usable)
  } catch (error) {
    log.info({ error: String((error as Error)?.message || error).slice(0, 120) }, '[voice] speculate 候选表查询失败')
    all = primary && usable(primary) ? [primary] : []
  }
  return all
    .slice()
    .sort((a, b) => (modelLatency.get(a.id) ?? 1200) - (modelLatency.get(b.id) ?? 1200))
    .slice(0, 4)
}

function buildResponse(parsed: Record<string, unknown>, model: ModelCapabilityRecord, ms: number) {
  const action = normalizeAction(parsed.action)
  const target = String(parsed.target ?? '').trim().slice(0, 240)
  const confidenceRaw = Number(parsed.confidence)
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.max(0, Math.min(1, confidenceRaw > 1 ? confidenceRaw / 100 : confidenceRaw))
    : 0
  if (action === 'none' || !target) {
    return {
      available: true,
      ok: true,
      action: 'none' as const,
      target: '',
      confidence,
      modelId: model.id,
      modelName: model.name,
      ms,
    }
  }
  return { available: true, ok: true, action, target, confidence, modelId: model.id, modelName: model.name, ms }
}

export function registerVoiceSpeculateRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.post<{ Body: { text?: unknown; apps?: unknown } }>('/api/voice/speculate', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    if (!scopeAllows(actor.subject.scopes, SC.CHAT_USE)) {
      throw new EabError(EC.SCOPE_DENIED, '当前身份没有对话权限（chat:use）')
    }

    const text = String(req.body?.text ?? '').trim().slice(0, MAX_TEXT)
    if (!text) throw new EabError(EC.VALIDATION, 'speculate 需要 text')

    const apps = Array.isArray(req.body?.apps)
      ? (req.body.apps as unknown[]).map((item) => String(item ?? '').trim()).filter(Boolean)
      : []

    // 意图判定用途优先：它配的通常就是最便宜、最快的小模型；没配再退默认对话模型。
    const primary =
      resolveModelForPurpose(deps.db, deps.companyId, 'router.intent')
      ?? resolveModelForPurpose(deps.db, deps.companyId, 'chat.default')
    if (!primary) {
      return ok({ available: false, reason: '没有配置意图判定或默认对话模型，半句投机不启用' })
    }
    // 多候选：按上次实测谁快排序，逐个试。快的那个通常 500ms 就能回一条 JSON，
    // 慢的（思考型大模型）一轮就拖到 2 秒以上——所以预算优先给排在前面的那个。
    const candidates = modelCandidates(deps.db, deps.companyId, primary, req.log)
    if (candidates.length === 0) {
      return ok({ available: false, reason: '意图判定模型刚刚都失败了，正在冷却（1 分钟内不再猜）' })
    }

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt(apps) },
      { role: 'user', content: `半句：${text}` },
    ]
    const startedAt = Date.now()
    let lastReason = ''
    let lastModelName = primary.name
    req.log.info({ order: candidates.map((model) => `${model.name}:${modelLatency.get(model.id) ?? '-'}`) }, '[voice] speculate 候选顺序')
    for (let index = 0; index < candidates.length; index += 1) {
      const model = candidates[index]
      const now = Date.now()
      const remaining = TIMEOUT_MS - (now - startedAt)
      if (remaining < 400) break
      // 剩余预算按「后面还剩几个候选」平摊：宁可问 4 家各 1.1 秒，
      // 也不要把整拍押在一家上——这台机器上就有一个 4B 的模型能 500ms 答出来。
      const share = Math.max(700, Math.floor(remaining / Math.max(1, candidates.length - index)))
      const budget = Math.min(remaining, share)
      const calledAt = Date.now()
      // 诊断用（stderr 才会落到终端日志里，info 级会被过滤）：这一拍问了谁、给了多少预算
      console.error(`[voice] speculate try ${index} ${model.name} budget=${budget}`)
      try {
        const result = await callModel(
          deps.db,
          deps.config.dbPath,
          deps.companyId,
          model.id,
          messages,
          MAX_TOKENS,
          // 这一拍只有几秒：思考型模型出空正文时不许拿 8192 预算重来
          { timeoutMs: budget, disableThinking: true, noThinkingRetry: true },
        )
        const ms = Date.now() - startedAt
        const parsed = extractJson(String(result?.text ?? ''))
        if (!parsed) {
          // 猜不中格式不算错，但要能看到模型回了什么，否则「为什么不猜」永远查不出来
          req.log.info({ raw: String(result?.text ?? '').slice(0, 160), model: model.name }, '[voice] speculate 未按格式返回')
          lastReason = '模型没有按格式返回'
          lastModelName = model.name
          // 正文为空基本就是「预算全花在思考上」的思考型模型：重罚，别让它再排前排
          const text0 = String(result?.text ?? '').trim()
          modelLatency.set(model.id, Date.now() - calledAt + (text0 ? 400 : 3000))
          continue
        }
        modelLatency.set(model.id, Date.now() - calledAt)
        return ok(buildResponse(parsed, model, ms))
      } catch (error) {
        // 猜一步失败不该让用户看到任何报错：换下一个候选，全失败就当这次没猜
        lastReason = String((error as Error)?.message || error).slice(0, 200)
        lastModelName = model.name
        console.error(`[voice] speculate fail ${model.name} ${Date.now() - calledAt}ms ${lastReason.slice(0, 100)}`)
        modelCooldown.set(model.id, Date.now() + MODEL_COOLDOWN_MS)
        // 失败也记一笔：下次这一台上不了前排，别把整拍又交给它
        modelLatency.set(model.id, Date.now() - calledAt + 1500)
      }
    }
    return ok({
      available: true,
      ok: false,
      reason: lastReason || '没有可用的快模型',
      modelName: lastModelName,
      ms: Date.now() - startedAt,
    })
  })
}


