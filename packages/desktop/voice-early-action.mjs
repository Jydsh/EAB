/**
 * D363 语音半句早动作：还没说完就先跑一步
 *
 * 参照物：MiniSkydive 的 submit_partial_speech（半句不送模型也能先动）。
 * 这里只做「判断该不该早动」和「早动哪一步」，不含任何 IO：
 *   1) 零模型快路：半句里已经出现明确的「打开某应用 / 打开某网站」就直接开；
 *   2) 其余半句一律不动——语音输入是先写文字，让模型自己决定要不要动手；
 *   3) 每句最多 3 次，同一动作不重复，整句到达后不再补跑。
 *
 * 三条硬约束：
 * 1) 只认可逆动作：开应用、开网站、开设置页、打开本机文件/文件夹。删除、发送、关闭、付款这类整句里出现就整句放弃；
 * 2) 语气词、开场白（「你好」「帮我」「我想」）不触发，避免边说话边乱开窗口；
 * 3) 纯函数、无状态外泄：一个 gate 只管一句，下一句必须 begin()。
 */
import { matchInstalledApp, matchAliasApp, isSensitiveAppTarget, verbSpan, allowMatchAt } from './installed-apps.mjs'

const FILLERS = new Set([
  '嗯', '啊', '呃', '哦', '唉', '喂', '是', '对', '好',
  'uh', 'um', 'hm', 'hmm', 'ah', 'oh', 'ok', 'okay', 'yeah', 'yep', 'yes', 'no',
])

// 开场白：这些半句本身不是命令，等后面接上真正的内容再判断
const INCOMPLETE_PREFIXES = new Set([
  '你好', '你好帮', '你好帮我', '你好帮我把', '你好请', '你好请帮我',
  '帮我', '帮我打', '帮我打开', '帮我看', '帮我看看', '请帮我', '请帮我把', '请问',
  '我说', '我说的是', '我想', '那个', '就是', '我说一下',
  'open', 'please', 'can', 'could',
])

// 整句里出现这些词就不要早动：多半是删、关、发、付这类不能提前执行的事
const DESTRUCTIVE = /(?:删|清空|卸载|发送|发出|提交|付款|支付|转账|关闭|退出|重启|关机|格式化|覆盖|\b(?:delete|remove|send|submit|pay|purchase|close|quit|exit|kill|shutdown|format)\b)/i

const OPEN_VERB = /(?:打开|启动|开一下|开个|切到|切换到|进入|回到|\b(?:open|launch|start|go\s+to|visit|switch\s+to)\b)/i

// 只收录「开了不痛不痒、失败也只当没开」的目标
const SITES = [
  { pattern: /(?:bilibili|b站|哔哩哔哩)/i, target: 'https://www.bilibili.com' },
  { pattern: /(?:github)/i, target: 'https://github.com' },
  { pattern: /(?:百度|baidu)/i, target: 'https://www.baidu.com' },
  { pattern: /(?:知乎|zhihu)/i, target: 'https://www.zhihu.com' },
  { pattern: /(?:淘宝|taobao)/i, target: 'https://www.taobao.com' },
  { pattern: /(?:必应|bing)/i, target: 'https://www.bing.com' },
  { pattern: /(?:谷歌|google)/i, target: 'https://www.google.com' },
]

const APPS = [
  { pattern: /(?:浏览器|chrome|edge)/i, target: 'chrome' },
  { pattern: /(?:记事本|notepad)/i, target: 'notepad' },
  { pattern: /(?:计算器|calculator)/i, target: 'calc' },
  { pattern: /(?:资源管理器|文件管理器|explorer)/i, target: 'explorer' },
  { pattern: /(?:终端|命令行|powershell|cmd)/i, target: 'wt' },
  { pattern: /(?:微信|wechat)/i, target: 'wechat' },
  { pattern: /(?:钉钉|dingtalk)/i, target: 'dingtalk' },
  { pattern: /(?:飞书|lark|feishu)/i, target: 'feishu' },
  { pattern: /(?:画图|mspaint|paint)/i, target: 'mspaint' },
  { pattern: /(?:控制面板|control)/i, target: 'control' },
]

const TRIM_CHARS = /[。，！？,.!?…~～、;；:：\s]+/g

/**
 * D371 系统设置页：Windows 设置（`ms-settings:`）的常用页。
 *
 * 为什么算早动作目标：拉一个设置页是「开了不痛不痒、失败也只当没开」的典型——
 * 不写盘、不改配置，用户自己点几下才算数，和开一个应用窗口完全同级。
 * 更具体的关键词优先于泛化的「设置」（`generic` 只有没别的命中时才用）。
 */
const SETTINGS_PAGES = [
  { names: ['wifi', '无线网络', '无线网', '连wifi'], uri: 'ms-settings:network-wifi', label: 'WiFi 设置' },
  { names: ['蓝牙'], uri: 'ms-settings:bluetooth', label: '蓝牙设置' },
  { names: ['网络和internet', '网络设置', '网络和互联网', '连网', '网络'], uri: 'ms-settings:network', label: '网络设置' },
  { names: ['飞行模式'], uri: 'ms-settings:network-airplanemode', label: '飞行模式' },
  { names: ['移动热点', '热点'], uri: 'ms-settings:network-mobilehotspot', label: '移动热点' },
  { names: ['vpn'], uri: 'ms-settings:network-vpn', label: 'VPN 设置' },
  { names: ['显示设置', '显示器', '分辨率', '屏幕设置', '显示'], uri: 'ms-settings:display', label: '显示设置' },
  { names: ['声音设置', '音频设置', '声音', '音量'], uri: 'ms-settings:sound', label: '声音设置' },
  { names: ['打印机', '打印'], uri: 'ms-settings:printers', label: '打印机设置' },
  { names: ['windows更新', '系统更新', '检查更新', '更新'], uri: 'ms-settings:windowsupdate', label: 'Windows 更新' },
  { names: ['个性化', '壁纸', '主题', '桌面背景'], uri: 'ms-settings:personalization', label: '个性化设置' },
  { names: ['电源设置', '电源管理', '电源和睡眠', '电源', '电池', '省电'], uri: 'ms-settings:powersleep', label: '电源设置' },
  { names: ['存储设置', '存储空间', '磁盘空间', '存储'], uri: 'ms-settings:storagesense', label: '存储设置' },
  { names: ['已安装的应用', '应用列表', '应用管理', '卸载程序'], uri: 'ms-settings:appsfeatures', label: '应用设置' },
  { names: ['默认应用', '默认程序'], uri: 'ms-settings:defaultapps', label: '默认应用' },
  { names: ['时间和语言', '日期和时间', '时间设置', '时区'], uri: 'ms-settings:dateandtime', label: '日期和时间' },
  { names: ['语言设置', '区域设置', '输入法设置', '语言'], uri: 'ms-settings:regionlanguage', label: '语言与区域' },
  { names: ['键盘设置', '触控板', '鼠标设置', '手写笔'], uri: 'ms-settings:devices', label: '输入设备设置' },
  { names: ['账户设置', '账号设置', '账户信息', '登录选项'], uri: 'ms-settings:yourinfo', label: '账户设置' },
  { names: ['隐私设置', '权限设置', '隐私'], uri: 'ms-settings:privacy', label: '隐私设置' },
  { names: ['剪贴板'], uri: 'ms-settings:clipboard', label: '剪贴板设置' },
  { names: ['专注助手', '免打扰', '勿扰模式'], uri: 'ms-settings:quiethours', label: '专注助手' },
  { names: ['远程桌面设置'], uri: 'ms-settings:remotedesktop', label: '远程桌面设置' },
  { names: ['关于本机', '关于电脑', '系统版本'], uri: 'ms-settings:about', label: '关于本机' },
  { names: ['设置页', '系统设置', '设置'], uri: 'ms-settings:', label: '设置', generic: true },
]

/**
 * 半句里的设置页：具体页优先，`generic` 只兜底。多个具体页同时命中取名字最长的。
 */
export function matchSettingsPage(text, verb) {
  const value = String(text || '')
  if (!value.trim()) return null
  const span = verb instanceof RegExp ? verbSpan(value, verb) : (verb && typeof verb === 'object' ? verb : null)
  const lowered = value.toLowerCase()
  let best = null
  let generic = null
  for (const page of SETTINGS_PAGES) {
    for (const name of page.names) {
      const key = String(name || '').toLowerCase()
      if (key.length < 2) continue
      const at = lowered.indexOf(key)
      if (at < 0) continue
      if (!allowMatchAt(lowered, at, at + key.length, span)) continue
      if (page.generic) {
        if (!generic || key.length > generic.key.length) generic = { page, key, at }
        continue
      }
      if (!best || key.length > best.key.length || (key.length === best.key.length && at < best.at)) {
        best = { page, key, at }
      }
    }
  }
  const hit = best || generic
  if (!hit) return null
  return { uri: hit.page.uri, label: hit.page.label, key: hit.key }
}

/**
 * D372 「打开本机上的某个文件 / 文件夹」：句子里已经带了完整路径就立刻开。
 *
 * 为什么只认带路径分隔符的写法：裸文件名（「打开会议纪要.docx」）要先在整机里检索才知道是哪一份，
 * 检索出来可能是零份也可能是七八份，半句就替用户挑一份属于「猜」——那一步留给整句 + 模型（模型有 fsSearch）。
 * 带 `D:\…` / `\\服务器\…` / `.\…` 这种写法则是唯一确定的，开错了也只是多开一个窗口。
 *
 * 这里仍然不碰磁盘：真正校验「文件在不在、是不是脚本类」由 main.mjs 做（纯函数才好单测）。
 */
const OPEN_TAIL_URL = /^(?:https?:|ftp:|file:|www\.)/i

export function matchLocalFileOpen(text, verb) {
  const value = String(text || '')
  if (!value.trim()) return null
  const span = verb instanceof RegExp ? verbSpan(value, verb) : (verb && typeof verb === 'object' ? verb : null)
  if (!span) return null
  const tail = value.slice(span.end).trim().replace(/^[“"「『]+/, '').trim()
  if (!tail) return null
  // 网址交给上面 SITES，别把 https://…/x.pdf 当成本机文件
  if (OPEN_TAIL_URL.test(tail)) return null
  // 必须带路径分隔符，且以盘符 / UNC / ./ ../ 开头：这才是「唯一确定的一条路径」
  if (!/[\\/]/.test(tail)) return null
  if (!/^(?:[A-Za-z]:[\\/]|\\\\|[.]{1,2}[\\/]|[\\/])/.test(tail)) return null
  const target = tail.replace(/[。！？；，、!?;,…~～]+$/, '').trim()
  if (!target) return null
  return { verb: 'open_local', target, source: 'file-path', raw: `open_local ${target}` }
}

export function cleanedLength(text) {
  return String(text || '').replace(TRIM_CHARS, '').length
}

export function isVoiceFiller(text) {
  const cleaned = String(text || '').replace(TRIM_CHARS, '')
  if (!cleaned) return true
  if (FILLERS.has(cleaned.toLowerCase())) return true
  // 短且不含中英文数字的识别噪声（背景音乐、外语幻觉）也算语气词
  if (cleaned.length <= 18 && !/[A-Za-z0-9\u4e00-\u9fff]/.test(cleaned)) return true
  return false
}

export function isIncompletePrefix(text) {
  const compact = String(text || '').replace(TRIM_CHARS, '').toLowerCase()
  return INCOMPLETE_PREFIXES.has(compact)
}

export function isDestructive(text) {
  return DESTRUCTIVE.test(String(text || ''))
}

/**
 * 半句里的零模型快路：命中返回 {verb, target, raw}，否则 null。
 * verb 与电脑接管动作面对齐：open_url / open_app。
 *
 * D367：除了固定表，还认「本机已装应用」（开始菜单快捷方式，由 installed-apps.mjs 提供）。
 * apps 是调用方在开录时后台扫好的表，这里只做纯匹配，不碰磁盘。
 */
export function matchInstantAction(text, options = {}) {
  const value = String(text || '')
  if (!value.trim() || isDestructive(value)) return null
  const rawSpan = verbSpan(value, OPEN_VERB)
  if (!rawSpan) return null
  // 「打开看看 / 打开看一眼」是说「看看现成的东西」，不是「开一个新的」：
  // 这种句子里只认动词之后的目标，动词前出现的东西一概不算。
  const lookOnly = /^\s*(?:看看|看下|看一眼|看|瞧|瞅)/.test(value.slice(rawSpan.end))
  const span = lookOnly ? { ...rawSpan, afterVerbOnly: true } : rawSpan
  const firstAllowed = (pattern) => {
    const re = pattern.global ? new RegExp(pattern.source, pattern.flags.replace(/g/g, '')) : pattern
    const match = re.exec(value)
    if (!match) return null
    if (!allowMatchAt(value, match.index, match.index + match[0].length, span)) return null
    return match
  }
  for (const site of SITES) {
    if (firstAllowed(site.pattern)) return { verb: 'open_url', target: site.target, raw: `open_url ${site.target}` }
  }
  // D371 设置页也是「开了不痛不痒」的一类：先说「打开网络设置」就先开设置页，
  // 不用等整句。泛化的「打开设置」放在这个函数里的 generic 兜底。
  const settings = matchSettingsPage(value, span)
  if (settings) {
    return { verb: 'open_url', target: settings.uri, label: settings.label, source: 'settings', raw: `open_url ${settings.uri}` }
  }
  // D372 本机文件路径（「打开 D:\AI kaifa\EAB\README.md」）：路径唯一确定，直接开。
  // 放在别名/已装表之前：带分隔符的写法本来也不会命中应用名。
  const localFile = matchLocalFileOpen(value, span)
  if (localFile) return localFile
  // D374「切到 / 回到 xxx」：切窗口是只读动作（只换前台，不关不写），
  // 只要说的是个名字就先切过去；找不到这个窗口再由主进程退回「开应用」。
  const windowSwitch = matchWindowSwitch(value, span)
  if (windowSwitch) return windowSwitch
  // D370 系统管理类工具打上 sensitive：gate 见到它就不早动，整句交给模型（模型那条链路有确认弹窗）。
  const openApp = (target, extra = {}) => {
    const action = { verb: 'open_app', target, ...extra, raw: `open_app ${target}` }
    if (isSensitiveAppTarget(action)) action.sensitive = true
    return action
  }
  // D369 别名层先走：它是「中文俗称 → 本机真实条目」，比下面那张硬编码表更准，
  // 而且自带兜底命令（内置表的 wechat / feishu / wt 在没装的机器上会直接失败）。
  const alias = matchAliasApp(value, options.apps, span)
  if (alias && alias.target) {
    return openApp(alias.target, {
      label: alias.label,
      source: 'alias',
      // 某些 .lnk 起不来（资源管理器那条），失败后由调用方用兜底命令再开一次
      fallback: alias.fallback || '',
    })
  }
  for (const app of APPS) {
    if (firstAllowed(app.pattern)) return openApp(app.target)
  }
  const installed = matchInstalledApp(value, options.apps, span)
  if (installed && installed.target) {
    return openApp(installed.target, { label: installed.label, source: 'installed' })
  }
  return null
}

/**
 * D374 「切到 / 回到 xxx」：把前台换成那个窗口。
 *
 * 边界：只换前台（不关、不最小化、不写），所以可以抢在整句前做；
 * 但**必须是明确说出的名字**——「切到那个窗口」这种代词不算，留给整句。
 * 找不到活着的同名窗口时，主进程会退回「开应用」，所以这里只负责认名字。
 */
const WINDOW_VERB = /(?:切到|切换到|切过去|切换过去|切回|回到|转回到|转到|跳转到|\b(?:switch\s+to|go\s+back\s+to|back\s+to)\b)/i
// 名字后面常跟的尾巴：「切到记事本窗口」「回到 d374-alpha 那个记事本」
const WINDOW_TAIL = /(?:那个|这个|一个)?(?:窗口|页面|界面|应用|程序|记事本|资源管理器|浏览器|终端)\s*$/i
const WINDOW_FILLERS = ['那个窗口', '这个窗口', '刚才那个', '那个', '这个', '一下', '吧', '呢', '吗', '了', '的']

export function matchWindowSwitch(text, verb) {
  const value = String(text || '')
  if (!value.trim() || isDestructive(value)) return null
  const span = verb instanceof RegExp ? verbSpan(value, verb) : (verb && typeof verb === 'object' ? verb : null)
  const useSpan = span && WINDOW_VERB.test(value) ? span : verbSpan(value, WINDOW_VERB)
  if (!useSpan) return null
  let target = value.slice(useSpan.end).trim().replace(/[。，！？；、!?;…~～]+$/g, '').trim()
  target = target.replace(/^[“"「『]+/, '').replace(/[”"」』]+$/g, '').trim()
  // 「切到那个窗口」：先把指代 + 泛称整段剥掉，剥完没剩名字就当没说过
  target = target.replace(/^(?:那个|这个|一个)?(?:窗口|页面|界面|应用|程序)\s*$/, '').trim()
  let changed = true
  while (changed) {
    changed = false
    for (const filler of WINDOW_FILLERS) {
      if (target.length > filler.length && target.includes(filler)) {
        target = target.split(filler).join('').trim()
        changed = true
      }
    }
    const tail = target.match(WINDOW_TAIL)
    if (tail && target.length > tail[0].length + 1) { target = target.slice(0, target.length - tail[0].length).trim(); changed = true }
  }
  target = target.replace(/\s+/g, '')
  if (!target || target.length < 2) return null
  // 名字里还挂着别的动作（「切到记事本然后关掉它」）说明这句要做的不止切前台，交给整句
  if (/(?:打开|关掉|关闭|删除|删掉|最小化|最大化|发送|复制|移动|退出)/.test(target)) return null
  // 代词式说法（「切到那个」「回到它」）不猜
  if (/^(?:它|他|她|那边|那里|这里|刚才|上次|之前|那个|这个|窗口|页面|界面)$/.test(target)) return null
  return { verb: 'focus_window', target, source: 'window', raw: `focus_window ${target}` }
}

/**
 * D373 「帮我找一下 xxx」：半句就先把检索跑掉，但**不替用户打开任何东西**。
 * 和 D372 的差别：带完整路径的「打开」是唯一确定的，可以直接开；只说名字的「找」是模糊的，
 * 只能搜出候选交给用户点。所以这里返回的是 verb:'search_files'，主进程只做检索 + 弹候选，
 * 绝不自动打开——多命中时猜一个，比什么都不做更糟。
 */
const SEARCH_VERB = /(?:帮我找一下|帮我找找|帮忙找一下|找一下|找找|查一下|查找一下|查找|搜一下|搜搜|搜索一下|搜索|\b(?:find|search|look\s+for)\b)/i
// 检索词里的口头填充：这些词留在查询里会让「昨天那个报表」搜不到任何东西。
// 注意「文档」不是填充词——「EAB 的设计文档」剥掉它就只剩「EAB设计」了。
const SEARCH_FILLERS = [
  '昨天那个', '今天那个', '刚才那个', '上次那个', '之前那个', '那个', '这个', '我的', '你的', '咱们的',
  '昨天', '今天', '刚才', '上次', '之前', '一下', '一个', '文件', '文件夹', '东西', '帮我', '给我',
  '在哪里', '在哪儿', '在哪', '吧', '呢', '吗', '了', '的',
]
// 后置动词：「把那个报价单找一下」「会议纪要帮我查一下」也算检索意图
const SEARCH_VERB_TAIL = /(?:找一下|找找|查一下|查找一下|搜一下|搜搜)\s*[。！？!?]?$/
// 说话人常说在开头的那些主语 / 敬语，检索词里不该带
const SEARCH_LEAD = /^(?:麻烦|请|你|帮我|帮忙|给我|替我|把|将|那个|这个|我的|你的)[\s,，]*/

function cleanSearchQuery(raw) {
  let query = String(raw || '').trim().replace(/[。，！？；、!?,;…~～]+$/g, '').trim()
  query = query.replace(/^[“"「『]+/, '').replace(/[”"」』]+$/g, '').trim()
  // 说话带停顿时常留下「/查找」这种斜杠，检索词里不能有
  query = query.replace(/^[\s/\\|·—–,，、。:：]+/, '').trim()
  let changed = true
  while (changed) {
    changed = false
    for (const filler of SEARCH_FILLERS) {
      if (query.length > filler.length && query.includes(filler)) {
        query = query.split(filler).join('').trim()
        changed = true
      }
    }
    const lead = query.match(SEARCH_LEAD)
    if (lead) { query = query.slice(lead[0].length).trim(); changed = true }
    // 说两遍动词：「查一下 查找 会议纪要」后半段还挂着一个动词
    const verbLead = query.match(SEARCH_VERB)
    if (verbLead && verbLead.index === 0 && query.length > verbLead[0].length + 1) {
      query = query.slice(verbLead[0].length).trim()
      changed = true
    }
    if (/^[\s,，、/\\]+/.test(query)) { query = query.replace(/^[\s,，、/\\]+/, ''); changed = true }
  }
  return query.replace(/\s+/g, '')
}

export function matchFileQuery(text, verb) {
  const value = String(text || '')
  if (!value.trim() || isDestructive(value)) return null
  const span = verb instanceof RegExp ? verbSpan(value, verb) : (verb && typeof verb === 'object' ? verb : null)
  const leadSpan = span && SEARCH_VERB.test(value) ? span : verbSpan(value, SEARCH_VERB)
  // 动词在句尾时（「把那个报价单找一下」），span 会落在末尾、后面没东西可检索，
  // 这种情况改成把动词之前那一段当检索词。
  let rawQuery = null
  if (leadSpan && cleanSearchQuery(value.slice(leadSpan.end))) rawQuery = value.slice(leadSpan.end)
  if (rawQuery === null) {
    const tailVerb = value.match(SEARCH_VERB_TAIL)
    if (tailVerb) rawQuery = value.slice(0, value.length - tailVerb[0].length)
  }
  if (rawQuery === null) return null
  const query = cleanSearchQuery(rawQuery)
  if (!query) return null
  if (query.length < 2) return null
  // 检索词里再带一个动作，说明这句话后面要做别的事，交给整句
  // （「发货单」这种词里的「发」不算动作，所以只认发送/发给/传给/转给等完整说法）
  if (/(?:打开|删除|删掉|关掉|发送|发给|发过去|传给|转给|转发|复制|移动|改名|重命名)/.test(query)) return null
  return { verb: 'search_files', target: query, source: 'file-search', raw: `search_files ${query}` }
}

/**
 * D375 半句投机（送模型猜一步）的纯逻辑，放在这里是为了能单测：
 * 网络、额度、执行都在 main.mjs，这里只管「这句话该不该猜 / 猜出来的东西能不能落地」。
 */

/** 模型能猜的动词，和 voice-early-action 的 verb 口径一致 */
export const SPECULATE_VERBS = new Set(['open_app', 'open_url', 'open_file', 'search_files', 'focus_window'])

/** 带「要真干活」的词就不猜：这类动作猜错不是多开一个窗口，而是改错东西 */
const SPECULATE_BLOCK = /(删除|删掉|删了|清空|发送|发出去|发给|复制|拷贝|移动|剪切|改名|重命名|覆盖|关闭|关掉|退出|结束|杀掉|打包|汇总|统计|写一个|写个|生成|改一下|修改|安装|卸载|提交|推送)/

export function isSpeculateBlocked(text) {
  return SPECULATE_BLOCK.test(String(text || ''))
}

/** 投机用的文本：去掉首尾标点空白与语气尾巴，截前 80 字（更长的句子等整句更准） */
export function cleanSpeculateText(text) {
  return String(text || '')
    .trim()
    .replace(/^[\s，,。.、!！?？~～:：;；"'“”]+/, '')
    .replace(/[\s，,。.！?？~～:：;；"'“”]+$/, '')
    .replace(/[\s，,。.、!！?？~～]*(?:吧|啊|呀|呢|哦|嘛|就行了|就好)$/g, '')
    .slice(0, 80)
}

/**
 * 服务端回的 {action, target, confidence} 落成本机动作。
 * 返回 null 表示这条不接（动词不在白名单 / 目标空 / 网址不像网址）。
 */
export function mapSpeculateAction(payload) {
  const verb = String(payload?.action || '').trim()
  const target = String(payload?.target || '').trim()
  if (!verb || !target) return null
  if (!SPECULATE_VERBS.has(verb)) return null
  if (verb === 'open_url') {
    if (!/^(?:https?:|www\.)/i.test(target)) return null
    return { verb: 'open_url', target }
  }
  if (verb === 'open_file') return { verb: 'open_local', target }
  if (verb === 'search_files') return target.length >= 2 ? { verb: 'search_files', target } : null
  if (verb === 'focus_window') return target.length >= 2 ? { verb: 'focus_window', target } : null
  return { verb: 'open_app', target }
}

/**
 * 一句一 gate。
 *
 * decide() 的判定顺序照 MiniSkydive：
 *   - 零模型快路命中且没做过 → 立刻动；
 *   - 语气词 / 开场白 → 不动；
 *   - 半句长度没到 5 字（第一次）→ 不动；
 *   - 已经动满 3 次 → 不动；
 *   - 距上次早动的增量不到 4 字 → 不动（说明没说出新东西）。
 */
export function createEarlyActionGate(options = {}) {
  const maxPerUtterance = Math.max(1, Math.min(5, Number(options.maxPerUtterance ?? 3)))
  const minChars = Math.max(2, Number(options.minChars ?? 5))
  const minIncrement = Math.max(1, Number(options.minIncrement ?? 4))

  let actedCount = 0
  let attempts = 0
  let lastLength = 0
  let apps = [] // D367：本机已装应用（开录时扫好塞进来）
  const fired = [] // 本次早动记录：{ verb, target, raw, at }
  const signatures = new Set()

  /** 开录时把已装应用表塞进来；传空数组等于关掉这一路。 */
  const setApps = (list) => {
    apps = Array.isArray(list) ? list.slice(0, 500) : []
  }

  const begin = () => {
    actedCount = 0
    attempts = 0
    lastLength = 0
    fired.length = 0
    signatures.clear()
  }

  const decide = (partialText) => {
    const text = String(partialText || '').trim()
    if (!text) return { fire: false, reason: 'empty' }
    if (isVoiceFiller(text)) return { fire: false, reason: 'filler' }

    const instant = matchInstantAction(text, { apps })
    if (instant) {
      // D370 系统管理类工具不早动：不在「半句听错 + 没弹窗点头」的情况下把注册表编辑器
      // 这类工具拉起来。这一步让给整句 → 模型，模型那条 launch 链路会走确认弹窗。
      if (instant.sensitive) return { fire: false, reason: 'sensitive', action: instant }
      if (signatures.has(instant.raw)) return { fire: false, reason: 'duplicate', action: instant }
      // 一句话里最多开 3 个：防止识别抖动把同一句拆成七八个打开
      if (actedCount >= maxPerUtterance) return { fire: false, reason: 'limit', action: instant }
      signatures.add(instant.raw)
      const action = { ...instant, at: Date.now() }
      actedCount += 1
      attempts += 1
      lastLength = cleanedLength(text)
      fired.push(action)
      return { fire: true, reason: 'instant', action }
    }

    const length = cleanedLength(text)
    if (isIncompletePrefix(text)) return { fire: false, reason: 'prefix', length }
    if (length < minChars) return { fire: false, reason: 'short', length }
    if (actedCount >= maxPerUtterance) return { fire: false, reason: 'limit', length }
    // 还没出现可执行目标：记下长度，下一版半句增量不够就不再来一遍判断
    if (attempts > 0 && length - lastLength < minIncrement) return { fire: false, reason: 'increment', length }
    // D373「找一下 xxx」：检索是只读的，可以先跑；但只弹候选，绝不替用户打开。
    const search = matchFileQuery(text)
    if (search) {
      if (signatures.has(search.raw)) return { fire: false, reason: 'duplicate', action: search }
      signatures.add(search.raw)
      const action = { ...search, at: Date.now() }
      actedCount += 1
      attempts += 1
      lastLength = length
      fired.push(action)
      return { fire: true, reason: 'search', action }
    }
    return { fire: false, reason: 'no-instant', length }
  }

  /** 整句到达：返回这一句里已经早动过的动作，调用方不要重复执行。 */
  const settle = (finalText) => {
    const text = String(finalText || '').trim()
    const settled = { fired: fired.slice(), actedCount, isFiller: isVoiceFiller(text), text }
    begin()
    return settled
  }

  const stats = () => ({ actedCount, attempts, lastLength, fired: fired.length })

  begin()
  return { begin, decide, settle, stats, setApps, apps: () => apps.length }
}
