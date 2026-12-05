/**
 * D13 浏览器语义录制：采集脚本、语义 locator、流程规范化、技能包生成。
 *
 * 设计要点：
 * - 采集脚本注入到 Agent 标签页，只记录“语义动作”（导航/点击/输入/选择/回车/等待/断言），
 *   不录屏、不录像素坐标；回放靠 locator 多候选定位，不依赖一次性快照 ref。
 * - 只录 Agent 标签页：用户自己的标签带登录态，录进去会把账号态带进流程。
 * - 密码/邮箱/手机/验证码/文件类字段只记“有输入”，值一律不落盘，流程标记 redacted。
 * - 本模块不依赖 Electron，可被 node 直接 require 做单测。
 */

export const RECORDER_VERSION = 1

export const STEP_ACTIONS = ['navigate', 'click', 'type', 'select', 'press', 'wait', 'assert']

const SENSITIVE_PROBE = /(pass|pwd|secret|token|otp|captcha|email|mail|phone|mobile|tel|card|cvv|idcard|account|pin|密码|验证码|手机|邮箱|身份证|银行卡|口令)/i

const SUBMIT_PROBE = /(提交|保存|发布|确认|支付|下单|购买|删除|同意|登录|注册|发送|submit|save|pay|confirm|delete|login|sign\s*in|register|send)/i

/* -------------------------------------------------------------------------- */
/* 页面内采集脚本                                                              */
/* -------------------------------------------------------------------------- */

/**
 * 在页面里安装录制器。函数体会被 toString() 后注入页面，禁止引用外部变量。
 */
function pageRecorderMain() {
  const VERSION = 1
  const MAX_EVENTS = 300
  const STASH_KEY = '__eabRecorderStash'
  const INTERACTIVE = [
    'a',
    'button',
    'input',
    'select',
    'textarea',
    'summary',
    'label',
    '[role="button"]',
    '[role="link"]',
    '[role="menuitem"]',
    '[role="tab"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="option"]',
    '[contenteditable="true"]',
    '[onclick]',
  ].join(',')
  const TEXT_POOL = [
    'a',
    'button',
    'summary',
    'label',
    'li',
    'td',
    'th',
    'span',
    'div',
    '[role="button"]',
    '[role="link"]',
    '[role="menuitem"]',
    '[role="tab"]',
    '[role="option"]',
  ].join(',')

  const compact = (value, max) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max)
  const tagOf = (el) => String((el && el.tagName) || '').toLowerCase()
  const attr = (el, name) => (el && el.getAttribute ? el.getAttribute(name) : null) || ''
  const cssAttr = (name, value) => '[' + name + '="' + String(value).replace(/["\\]/g, '\\$&') + '"]'

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false
    const rect = el.getBoundingClientRect()
    if (rect.width <= 2 || rect.height <= 2) return false
    const style = window.getComputedStyle(el)
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
  }

  function rootPath(el) {
    const parts = []
    let node = el
    let depth = 0
    while (node && node.nodeType === 1 && depth < 6) {
      const tag = tagOf(node)
      if (!tag) break
      if (node.id && /^[A-Za-z][\w-]{0,40}$/.test(node.id)) {
        parts.unshift('#' + node.id)
        break
      }
      const parent = node.parentElement
      if (!parent || !parent.children) {
        parts.unshift(tag)
        break
      }
      const index = Array.prototype.indexOf.call(parent.children, node) + 1
      parts.unshift(tag + ':nth-of-type(' + index + ')')
      node = parent
      depth += 1
    }
    if (!parts.length) return ''
    return parts.join(' > ')
  }

  function roleOf(el) {
    const role = attr(el, 'role')
    if (role) return compact(role, 24)
    const tag = tagOf(el)
    if (tag === 'a') return 'link'
    if (tag === 'button') return 'button'
    if (tag === 'input') return (attr(el, 'type') || 'text').toLowerCase() === 'checkbox' ? 'checkbox' : 'input'
    if (tag === 'select') return 'combobox'
    if (tag === 'textarea') return 'textbox'
    if (attr(el, 'contenteditable') === 'true') return 'textbox'
    return tag
  }

  function labelOf(el) {
    const tag = tagOf(el)
    const editable = tag === 'input' || tag === 'textarea' || attr(el, 'contenteditable') === 'true'
    if (editable) {
      // 输入框的名字优先认「这是个什么框」：站点的 placeholder / aria-label 常被拿去做热词轮播，
      // 直接拿来当名字，录出来的步骤读着像乱码。
      const idName = compact(attr(el, 'id') || attr(el, 'name') || '', 40)
      const type = String(attr(el, 'type') || '').toLowerCase()
      const placeholder = attr(el, 'placeholder')
      if (type === 'password') return '密码框'
      if (type === 'search' || /search|query|keyword|chat|^wd$|^kw$|^q$|^s$|搜/.test(idName)) return '搜索框'
      if (placeholder) return compact(placeholder, 60)
      if (/user|account|login|pass|pwd|mail|phone|mobile|code|nick|name/i.test(idName)) return idName
      return tag === 'textarea' ? '文本框' : '输入框'
    }
    const own = attr(el, 'aria-label') || attr(el, 'title') || attr(el, 'placeholder')
    if (own) return compact(own, 60)
    const value = tag === 'input' ? String(el.value || attr(el, 'value') || '') : ''
    if (value.trim() && (attr(el, 'type') || '').toLowerCase() !== 'password') return compact(value, 60)
    const text = String(el.innerText || el.textContent || '')
    if (text.trim()) return compact(text, 60)
    return compact(attr(el, 'name') || attr(el, 'alt') || '', 60)
  }

  function describe(el) {
    const tag = tagOf(el)
    const type = tag === 'input' || tag === 'button' ? String(attr(el, 'type') || '').toLowerCase() : ''
    const editable = tag === 'input' || tag === 'textarea' || attr(el, 'contenteditable') === 'true'
    const candidates = []
    const pushSelector = (kind, selector) => {
      if (selector) candidates.push({ kind, selector })
    }
    const testid = attr(el, 'data-testid') || attr(el, 'data-test') || attr(el, 'data-qa')
    if (testid) {
      const key = attr(el, 'data-testid') ? 'data-testid' : attr(el, 'data-test') ? 'data-test' : 'data-qa'
      pushSelector('testid', cssAttr(key, testid))
    }
    if (el.id && /^[A-Za-z][\w-]{0,60}$/.test(el.id)) pushSelector('id', '#' + el.id)
    const nameAttr = attr(el, 'name')
    if (nameAttr && nameAttr.length <= 60) pushSelector('name', cssAttr('name', nameAttr))
    const aria = attr(el, 'aria-label')
    if (aria && aria.length <= (editable ? 24 : 60)) pushSelector('aria', cssAttr('aria-label', aria))
    const placeholder = attr(el, 'placeholder')
    if (placeholder && placeholder.length <= 60) pushSelector('placeholder', cssAttr('placeholder', placeholder))
    const text = labelOf(el)
    if (!editable && text && text.length <= 40) {
      candidates.push({ kind: 'text', text, tag })
      if (text.length >= 2) candidates.push({ kind: 'text-contains', text: text.slice(0, 20), tag, contains: true })
    }
    const path = rootPath(el)
    if (path) pushSelector('path', path)
    return {
      tag,
      role: roleOf(el),
      type: type || null,
      text: editable ? '' : text,
      candidates,
    }
  }

  function looksSensitive(el) {
    const tag = tagOf(el)
    const type = String(attr(el, 'type') || '').toLowerCase()
    if (['password', 'email', 'tel', 'file', 'number', 'date', 'month', 'week', 'time', 'datetime-local', 'hidden'].includes(type)) return true
    const probe = [attr(el, 'name'), el.id || '', attr(el, 'autocomplete'), attr(el, 'placeholder'), attr(el, 'aria-label')].join(' ')
    if (!probe.trim()) return false
    return /(pass|pwd|secret|token|otp|captcha|email|mail|phone|mobile|tel|card|cvv|idcard|account|pin|密码|验证码|手机|邮箱|身份证|银行卡|口令)/i.test(probe)
      || tag === 'textarea' && /(密码|口令|验证码)/.test(probe)
  }

  function looksSubmit(el) {
    const tag = tagOf(el)
    const type = String(attr(el, 'type') || '').toLowerCase()
    if (type === 'submit' || type === 'image') return true
    if (tag === 'button' && !type && el.closest && el.closest('form')) return true
    const label = compact(String(el.innerText || el.value || attr(el, 'aria-label') || ''), 30)
    return Boolean(label) && /(提交|保存|发布|确认|支付|下单|购买|删除|同意|登录|注册|发送|submit|save|pay|confirm|delete|login|register|send)/i.test(label)
  }

  function pickInteractive(target) {
    if (!target || !target.closest) return null
    const found = target.closest(INTERACTIVE)
    if (!found) return null
    if (tagOf(found) === 'label' && found.control) return found.control
    return found
  }

  const state = { events: [], lastKey: '', lastAt: 0, ceTimer: 0 }

  function push(event) {
    const key = [
      event.kind,
      event.locator ? event.locator.candidates.map((item) => item.selector || item.text || '').join('|') : '',
      event.value || event.key || event.url || '',
    ].join('~')
    const at = Date.now()
    if (key === state.lastKey && at - state.lastAt < 900) return
    state.lastKey = key
    state.lastAt = at
    state.events.push({ ...event, at, pageUrl: String(location.href || '') })
    if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS)
  }

  function onClick(event) {
    if (typeof event.button === 'number' && event.button !== 0) return
    const el = pickInteractive(event.target)
    if (!el) return
    if (!isVisible(el)) return
    push({
      kind: 'click',
      locator: describe(el),
      submitLike: looksSubmit(el),
      label: labelOf(el),
    })
  }

  function readField(el) {
    const tag = tagOf(el)
    if (tag === 'select') {
      const option = el.options && el.options[el.selectedIndex]
      const value = compact(el.value || '', 120)
      if (!value) return
      push({
        kind: 'select',
        locator: describe(el),
        value,
        label: compact((option && option.textContent) || value, 60),
      })
      return
    }
    const raw = String(el.value == null ? el.textContent || '' : el.value)
    if (!raw.trim()) return
    if (raw.length > 500) return
    const hidden = looksSensitive(el)
    push({
      kind: 'fill',
      locator: describe(el),
      value: hidden ? '' : raw,
      redacted: hidden,
      length: raw.length,
      label: labelOf(el),
    })
  }

  function onChange(event) {
    const el = event.target
    if (!el || el.nodeType !== 1) return
    const tag = tagOf(el)
    if (tag !== 'input' && tag !== 'textarea' && tag !== 'select' && attr(el, 'contenteditable') !== 'true') return
    if (!isVisible(el)) return
    readField(el)
  }

  function onKeyDown(event) {
    if (event.key !== 'Enter' || event.isComposing) return
    const el = event.target && event.target.nodeType === 1 ? event.target : null
    if (el) {
      const tag = tagOf(el)
      const editable = tag === 'input' || tag === 'textarea' || attr(el, 'contenteditable') === 'true'
      if (!editable) return
    }
    push({ kind: 'press', key: 'Enter', locator: el ? describe(el) : null })
  }

  function onInput(event) {
    const el = event.target
    if (!el || el.nodeType !== 1) return
    const tag = tagOf(el)
    const editable = tag === 'input' || tag === 'textarea' || attr(el, 'contenteditable') === 'true'
    if (!editable) return
    if (state.ceTimer) window.clearTimeout(state.ceTimer)
    // 边打边收：不能只等 change（失焦），否则“输入完马上点按钮跳页”会丢这一步。
    state.ceTimer = window.setTimeout(() => readField(el), 600)
  }

  // 跳页前把队列塞进 sessionStorage，同源跳转后还能捞回来（跨域丢了也有主进程兜底）。
  function stashPending() {
    try {
      if (!state.events.length) return
      const raw = window.sessionStorage.getItem(STASH_KEY)
      const prev = raw ? JSON.parse(raw) : []
      const merged = (Array.isArray(prev) ? prev : []).concat(state.events)
      window.sessionStorage.setItem(STASH_KEY, JSON.stringify(merged.slice(-MAX_EVENTS)))
      state.events = []
    } catch {}
  }

  function takeStash() {
    try {
      const raw = window.sessionStorage.getItem(STASH_KEY)
      if (!raw) return []
      window.sessionStorage.removeItem(STASH_KEY)
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  // 工具驱动动作的兜底：动作前先让页面把“我要点/要填哪个元素”算成语义 locator，
  // 这样即使点击后立刻跳页、页面队列丢了，主进程也能凭这份快照补出这一步。
  function arm(spec) {
    const selector = spec && spec.selector ? String(spec.selector) : ''
    const kind = String((spec && spec.kind) || '')
    let el = null
    try {
      el = selector ? document.querySelector(selector) : null
    } catch {
      el = null
    }
    if (el) el = pickInteractive(el)
    if (!el) return null
    const locator = describe(el)
    if (!locator || !locator.candidates.length) return null
    const label = labelOf(el)
    if (kind === 'click') {
      return { kind: 'click', locator, label, submitLike: looksSubmit(el) }
    }
    if (kind === 'fill') {
      const tag = tagOf(el)
      const raw = tag === 'select'
        ? compact(el.value || '', 120)
        : String((spec && spec.value) != null ? spec.value : el.value || '')
      if (!raw.trim()) return null
      const hidden = looksSensitive(el)
      return {
        kind: 'fill',
        locator,
        label,
        value: hidden ? '' : compact(raw, 500),
        redacted: hidden,
        length: String(raw).length,
      }
    }
    if (kind === 'press') {
      return { kind: 'press', locator, label, key: String((spec && spec.key) || 'Enter') }
    }
    return null
  }

  const api = {
    version: VERSION,
    drain() {
      const events = takeStash().concat(state.events)
      state.events = []
      return {
        ok: true,
        version: VERSION,
        url: String(location.href || ''),
        title: String(document.title || ''),
        events,
      }
    },
    info() {
      return { ok: true, version: VERSION, pending: state.events.length, url: String(location.href || '') }
    },
    arm,
    detach() {
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('change', onChange, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('input', onInput, true)
      window.removeEventListener('pagehide', stashPending)
      window.removeEventListener('beforeunload', stashPending)
      if (state.ceTimer) window.clearTimeout(state.ceTimer)
      state.ceTimer = 0
    },
  }

  if (window.__eabRecorder && typeof window.__eabRecorder.detach === 'function') {
    window.__eabRecorder.detach()
  }
  window.__eabRecorder = api
  document.addEventListener('click', onClick, true)
  document.addEventListener('change', onChange, true)
  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('input', onInput, true)
  window.addEventListener('pagehide', stashPending)
  window.addEventListener('beforeunload', stashPending)
  return { ok: true, version: VERSION, url: String(location.href || '') }
}

/** 注入页面用的录制器源码。 */
export function recorderScript() {
  return `(${pageRecorderMain.toString()})()`
}

/* -------------------------------------------------------------------------- */
/* 页面内定位脚本                                                              */
/* -------------------------------------------------------------------------- */

/**
 * 按语义 locator 多候选定位。函数体同样会被序列化注入页面。
 */
function pageLocatorFind(locator) {
  const TEXT_POOL = [
    'a',
    'button',
    'summary',
    'label',
    'li',
    'td',
    'th',
    'span',
    'div',
    '[role="button"]',
    '[role="link"]',
    '[role="menuitem"]',
    '[role="tab"]',
    '[role="option"]',
  ].join(',')
  const compact = (value, max) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max)
  const tagOf = (el) => String((el && el.tagName) || '').toLowerCase()

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false
    const rect = el.getBoundingClientRect()
    if (rect.width <= 2 || rect.height <= 2) return false
    const style = window.getComputedStyle(el)
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
  }

  function query(selector) {
    try {
      return Array.from(document.querySelectorAll(selector))
    } catch (error) {
      return []
    }
  }

  const candidates = locator && Array.isArray(locator.candidates) ? locator.candidates : []
  let chosen = null
  let usedKind = ''
  let usedSelector = ''
  let matchCount = 0

  for (const candidate of candidates) {
    let nodes = []
    if (candidate && candidate.selector) {
      nodes = query(String(candidate.selector))
    } else if (candidate && candidate.text) {
      const text = compact(candidate.text, 60)
      if (!text) continue
      const pool = query(candidate.tag ? String(candidate.tag) : TEXT_POOL)
      nodes = pool.filter((el) => {
        const value = compact(el.innerText || el.value || el.getAttribute('aria-label') || '', 80)
        if (!value) return false
        return candidate.contains ? value.indexOf(text) >= 0 : value === text
      })
    }
    const visible = nodes.filter(isVisible)
    if (!visible.length) continue
    if (visible.length === 1) {
      chosen = visible[0]
      usedKind = String((candidate && candidate.kind) || 'selector')
      usedSelector = String((candidate && candidate.selector) || '')
      matchCount = 1
      break
    }
    if (!chosen || visible.length < matchCount) {
      chosen = visible[0]
      usedKind = String((candidate && candidate.kind) || 'selector')
      usedSelector = String((candidate && candidate.selector) || '')
      matchCount = visible.length
    }
  }

  if (!chosen) return { ok: false, code: 'not_found', message: '页面上找不到这个元素', tried: candidates.length }

  for (const el of document.querySelectorAll('[data-eab-hit]')) el.removeAttribute('data-eab-hit')
  chosen.setAttribute('data-eab-hit', '1')
  try {
    chosen.scrollIntoView({ block: 'center' })
  } catch (error) {
    // 少数固定定位元素不支持滚动，忽略
  }

  const tag = tagOf(chosen)
  const type = String(chosen.getAttribute('type') || '').toLowerCase()
  const label = compact(chosen.innerText || chosen.value || chosen.getAttribute('aria-label') || chosen.getAttribute('placeholder') || '', 60)
  const submitLike = type === 'submit' || type === 'image'
    || (tag === 'button' && !type && Boolean(chosen.closest && chosen.closest('form')))
    || (/(提交|保存|发布|确认|支付|下单|购买|删除|同意|登录|注册|发送|submit|save|pay|confirm|delete|login|register|send)/i.test(label))
  const rect = chosen.getBoundingClientRect()
  return {
    ok: true,
    kind: usedKind,
    selector: usedSelector,
    matchCount,
    ambiguous: matchCount > 1,
    tag,
    type: type || null,
    name: label,
    submitLike,
    disabled: Boolean(chosen.disabled),
    rect: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
  }
}

export function locatorFindScript(locator) {
  return `(${pageLocatorFind.toString()})(${JSON.stringify(locator || null)})`
}

/* -------------------------------------------------------------------------- */
/* 页面内断言脚本                                                              */
/* -------------------------------------------------------------------------- */

function pageAssert(assertion) {
  const kind = String((assertion && assertion.kind) || 'text')
  const expect = String((assertion && assertion.value) || '')
  const compact = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  if (!expect) return { ok: false, code: 'validation', message: '断言内容为空' }
  if (kind === 'selector') {
    let nodes = []
    try {
      nodes = Array.from(document.querySelectorAll(expect))
    } catch (error) {
      return { ok: false, code: 'validation', message: '断言选择器不合法' }
    }
    const hit = nodes.find((el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 2 && rect.height > 2
    })
    return hit
      ? { ok: true, actual: '元素存在' }
      : { ok: false, code: 'assert', message: '页面没有这个元素', actual: '未找到 ' + expect }
  }
  const text = compact(document.body && document.body.innerText ? document.body.innerText : '')
  const found = text.indexOf(compact(expect)) >= 0
  return found
    ? { ok: true, actual: '包含目标文本' }
    : { ok: false, code: 'assert', message: '页面文本里没有「' + compact(expect).slice(0, 40) + '」', actual: '未命中' }
}

export function assertScript(assertion) {
  return `(${pageAssert.toString()})(${JSON.stringify(assertion || null)})`
}

/* -------------------------------------------------------------------------- */
/* 流程模型                                                                    */
/* -------------------------------------------------------------------------- */

function clampText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max)
}

function safeHttpUrl(value) {
  const raw = String(value || '').trim()
  if (!/^https?:\/\//i.test(raw)) return ''
  try {
    const url = new URL(raw)
    if (!url.hostname) return ''
    return url.href.slice(0, 2000)
  } catch {
    return ''
  }
}

export function isSensitiveLabel(value) {
  return SENSITIVE_PROBE.test(String(value || ''))
}

export function isSubmitLabel(value) {
  return SUBMIT_PROBE.test(String(value || ''))
}

function normalizeLocator(raw) {
  if (!raw || typeof raw !== 'object') return null
  const candidates = []
  for (const item of Array.isArray(raw.candidates) ? raw.candidates : []) {
    if (!item || typeof item !== 'object') continue
    const kind = clampText(item.kind, 24) || 'selector'
    const selector = clampText(item.selector, 300)
    const text = clampText(item.text, 60)
    if (!selector && !text) continue
    candidates.push({
      kind,
      ...(selector ? { selector } : {}),
      ...(text ? { text } : {}),
      ...(item.tag ? { tag: clampText(item.tag, 24) } : {}),
      ...(item.contains ? { contains: true } : {}),
    })
    if (candidates.length >= 8) break
  }
  if (!candidates.length) return null
  return {
    tag: clampText(raw.tag, 24),
    role: clampText(raw.role, 24),
    text: clampText(raw.text, 60),
    candidates,
  }
}

/** 把录制产生的事件补成规范步骤；返回 null 表示这条事件丢弃。 */
export function eventToStep(event) {
  if (!event || typeof event !== 'object') return null
  const kind = String(event.kind || '')
  if (kind === 'click') {
    const target = normalizeLocator(event.locator)
    if (!target) return null
    return {
      action: 'click',
      target,
      label: clampText(event.label || target.text, 60),
      submitLike: Boolean(event.submitLike),
    }
  }
  if (kind === 'fill') {
    const target = normalizeLocator(event.locator)
    if (!target) return null
    const redacted = Boolean(event.redacted)
    const value = redacted ? '' : clampText(event.value, 500)
    if (!redacted && !value) return null
    return {
      action: 'type',
      target,
      label: clampText(event.label || target.text, 60),
      value,
      redacted,
    }
  }
  if (kind === 'select') {
    const target = normalizeLocator(event.locator)
    if (!target) return null
    return {
      action: 'select',
      target,
      label: clampText(event.label || target.text, 60),
      value: clampText(event.value, 120),
      redacted: false,
    }
  }
  if (kind === 'press') {
    const target = normalizeLocator(event.locator)
    const key = clampText(event.key, 20) || 'Enter'
    if (!target) return null
    return { action: 'press', target, key, label: clampText(event.label || target.text, 60) }
  }
  return null
}

/** 生成一条空流程。 */
export function createFlow(input = {}) {
  const now = Date.now()
  return {
    version: RECORDER_VERSION,
    id: clampText(input.id, 60),
    name: clampText(input.name, 60) || '未命名流程',
    description: '',
    startUrl: safeHttpUrl(input.startUrl) || '',
    pageTitle: clampText(input.pageTitle, 120),
    createdAt: Number(input.createdAt) || now,
    updatedAt: now,
    redacted: false,
    steps: [],
  }
}

/** 读取磁盘上的流程时做一次结构校验，坏字段直接丢掉，不让脏数据进 UI。 */
export function normalizeFlow(raw, fallback = {}) {
  const base = createFlow({
    id: fallback.id || raw?.id,
    name: fallback.name || raw?.name,
    startUrl: raw?.startUrl,
    pageTitle: raw?.pageTitle,
    createdAt: raw?.createdAt,
  })
  const steps = []
  for (const item of Array.isArray(raw?.steps) ? raw.steps : []) {
    const action = String(item?.action || '').trim()
    if (!STEP_ACTIONS.includes(action)) continue
    if (action === 'navigate') {
      const url = safeHttpUrl(item.url)
      if (!url) continue
      steps.push({ action, url, note: clampText(item.note, 60) })
      continue
    }
    if (action === 'wait') {
      const ms = Math.max(100, Math.min(10_000, Number(item.ms) || 800))
      steps.push({ action, ms })
      continue
    }
    if (action === 'assert') {
      const value = clampText(item.value, 200)
      if (!value) continue
      steps.push({ action, kind: item.kind === 'selector' ? 'selector' : 'text', value, label: clampText(item.label, 60) })
      continue
    }
    const target = normalizeLocator(item.target)
    if (!target) continue
    const step = { action, target, label: clampText(item.label || target.text, 60) }
    if (action === 'type') {
      step.redacted = Boolean(item.redacted)
      step.value = step.redacted ? '' : clampText(item.value, 500)
      if (!step.redacted && !step.value) continue
    }
    if (action === 'select') {
      step.value = clampText(item.value, 120)
      step.redacted = false
      if (!step.value) continue
    }
    if (action === 'press') step.key = clampText(item.key, 20) || 'Enter'
    if (action === 'click') step.submitLike = Boolean(item.submitLike)
    steps.push(step)
  }
  const flow = {
    ...base,
    description: clampText(raw?.description, 200),
    steps,
    updatedAt: Number(raw?.updatedAt) || base.createdAt,
    redacted: steps.some((step) => step.redacted || step.action === 'click' && step.submitLike) || Boolean(raw?.redacted),
  }
  if (raw?.lastDryRun && typeof raw.lastDryRun === 'object') flow.lastDryRun = raw.lastDryRun
  return flow
}

/** 一步的人读文案，UI 与技能说明共用。 */
export function stepLabel(step) {
  if (!step || typeof step !== 'object') return ''
  const target = step.target?.text || step.label || step.target?.tag || '元素'
  if (step.action === 'navigate') {
    try {
      const url = new URL(step.url)
      return `打开 ${url.host}${url.pathname === '/' ? '' : url.pathname}`
    } catch {
      return `打开 ${step.url}`
    }
  }
  if (step.action === 'click') return `点击「${target}」`
  if (step.action === 'type') {
    if (step.redacted) return `在「${target}」输入（敏感值已脱敏）`
    const value = String(step.value || '')
    const shown = value.length > 18 ? `${value.slice(0, 18)}…` : value
    return `在「${target}」输入「${shown}」`
  }
  if (step.action === 'select') return `在「${target}」选择「${step.label || step.value}」`
  if (step.action === 'press') return `在「${target}」按 ${step.key || 'Enter'}`
  if (step.action === 'wait') return `等待 ${step.ms}ms`
  if (step.action === 'assert') {
    return step.kind === 'selector' ? `断言：存在元素「${step.value}」` : `断言：页面包含「${step.value}」`
  }
  return step.action
}

export function flowStepSummary(flow) {
  const steps = Array.isArray(flow?.steps) ? flow.steps : []
  const counts = {}
  for (const step of steps) counts[step.action] = (counts[step.action] || 0) + 1
  const parts = []
  if (counts.navigate) parts.push(`${counts.navigate} 次导航`)
  if (counts.click) parts.push(`${counts.click} 次点击`)
  if (counts.type) parts.push(`${counts.type} 处输入`)
  if (counts.select) parts.push(`${counts.select} 处选择`)
  if (counts.press) parts.push(`${counts.press} 次按键`)
  if (counts.wait) parts.push(`${counts.wait} 段等待`)
  if (counts.assert) parts.push(`${counts.assert} 条断言`)
  return { total: steps.length, counts, summary: parts.join(' · ') || '暂无步骤' }
}

/* -------------------------------------------------------------------------- */
/* 技能包                                                                      */
/* -------------------------------------------------------------------------- */

/** 技能 id：只留小写字母数字和连字符，首字母必须是字母。 */
export function skillIdFor(name, seed = '') {
  const raw = String(name || '')
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  // 中文名挤出来的 ascii 常常只剩几个字母（“百度搜索”只剩 eab），用名字哈希补足辨识度。
  const hashOf = (value) => {
    let h = 5381
    for (const ch of String(value)) h = ((h * 33) ^ (ch.codePointAt(0) || 0)) >>> 0
    return h.toString(36).padStart(5, '0').slice(-5)
  }
  const tail = hashOf(raw || seed || Date.now())
  let core = ascii
  if (!core) core = `flow-${tail}`
  else if (core.replace(/-/g, '').length < 4) core = `${core}-${tail}`
  const id = /^[a-z]/.test(core) ? core : `s-${core}`
  return id.slice(0, 40)
}

/** skill.json：L1 只读技能，声明 browser 工具，声明来源是桌面端录制。 */
export function buildSkillManifest(flow, meta = {}) {
  const id = skillIdFor(meta.skillId || meta.name || flow?.name, flow?.id)
  const name = clampText(meta.name || flow?.name, 40) || '录制流程'
  return {
    id,
    name,
    version: clampText(meta.version, 24) || '1.0.0',
    description: clampText(meta.description || flow?.description || `${name}（桌面端浏览器录制生成）`, 200),
    author: 'EAB 桌面端录制',
    level: 'L1',
    scopes: ['chat:use', 'skill:list', 'skill:use', 'agent:tool:list', 'agent:tool:invoke'],
    tools: ['browser'],
    triggers: (Array.isArray(meta.triggers) && meta.triggers.length ? meta.triggers : [name])
      .map((item) => clampText(item, 24))
      .filter(Boolean)
      .slice(0, 6),
    entry: 'SKILL.md',
    recordedAt: new Date(flow?.createdAt || Date.now()).toISOString(),
    recorder: `eab-desktop/recorder@${RECORDER_VERSION}`,
  }
}

function targetHint(target) {
  if (!target) return '（未记录元素）'
  const parts = []
  const text = target.text || ''
  if (text) parts.push(`文本「${text}」`)
  for (const candidate of target.candidates || []) {
    if (candidate.kind === 'testid' && candidate.selector) parts.push(`data-testid ${candidate.selector}`)
    if (candidate.kind === 'id' && candidate.selector) parts.push(`id ${candidate.selector}`)
    if (candidate.kind === 'name' && candidate.selector) parts.push(`name ${candidate.selector}`)
  }
  return parts.length ? parts.join('；') : `${target.tag || '元素'}，共 ${target.candidates?.length || 0} 个候选定位`
}

/** SKILL.md：给 Agent 看的可执行说明，必须先查定位再动手，失败就停。 */
export function buildSkillMarkdown(flow, meta = {}) {
  const manifest = buildSkillManifest(flow, meta)
  const steps = Array.isArray(flow?.steps) ? flow.steps : []
  const lines = []
  lines.push(`# ${manifest.name}`)
  lines.push('')
  lines.push(manifest.description)
  lines.push('')
  lines.push('## 适用场景')
  lines.push('')
  lines.push(`用户要${manifest.triggers.map((item) => `「${item}」`).join('、')}，或要求重复这套网页操作时使用本技能。`)
  lines.push('')
  lines.push('## 执行方式')
  lines.push('')
  lines.push(`1. 用 browser 工具在 Agent 标签页打开 \`${flow.startUrl || '（流程未记录起始网址）'}\`，不要用用户自己的标签（那里有用户登录态）。`)
  lines.push('2. 严格按 `flow.json` 的步骤顺序执行；每一步先用 snapshot 确认目标元素存在，再动手。')
  lines.push('3. 某一步定位不到目标时立即停止，如实告诉用户「第 N 步找不到」，不要猜元素、不要跳过、不要换别的按钮凑合。')
  lines.push('4. 步骤里 `redacted: true` 的输入值录制时被脱敏，执行前必须向用户要真实值；拿不到就停在这一步。')
  lines.push('5. 遇到登录、支付、上传、删除类提交按钮（步骤标记 `submitLike`），先请用户本人确认再点。')
  lines.push('')
  lines.push('## 步骤')
  lines.push('')
  if (!steps.length) lines.push('（流程为空）')
  steps.forEach((step, index) => {
    const order = `${index + 1}.`
    let text = `${order} \`${step.action}\` ${stepLabel(step)}`
    if (step.action === 'navigate') text += ` — ${step.url}`
    if (step.target) text += `（定位提示：${targetHint(step.target)}）`
    if (step.action === 'assert') text += `（断言校验：${step.kind === 'selector' ? '元素存在' : '页面文本包含'}）`
    lines.push(text)
  })
  lines.push('')
  lines.push('## 安全边界')
  lines.push('')
  lines.push('- 只操作 Agent 浏览器标签页，不接管用户自己的标签，也不碰页面上的私密输入与本地文件。')
  lines.push('- 不做录制像素回放：定位失败就停，禁止用坐标硬点。')
  lines.push('- 流程文件由桌面端录制生成，修改步骤后重新走一次「试运行」再发布。')
  lines.push('')
  if (flow?.lastDryRun) {
    const run = flow.lastDryRun
    lines.push(`最近一次试运行：${run.okCount || 0}/${run.total || 0} 步通过${run.failedAt ? `，第 ${run.failedAt} 步失败` : ''}（${new Date(run.at || Date.now()).toLocaleString('zh-CN')}）。`)
    lines.push('')
  }
  return lines.join('\n')
}

/** 技能包文件（相对路径 + 文本内容）。 */
export function buildSkillFiles(flow, meta = {}) {
  const manifest = buildSkillManifest(flow, meta)
  const flowDoc = {
    version: RECORDER_VERSION,
    skillId: manifest.id,
    startUrl: flow.startUrl || '',
    pageTitle: flow.pageTitle || '',
    recordedAt: new Date(flow.createdAt || Date.now()).toISOString(),
    steps: (flow.steps || []).map((step) => ({ ...step })),
  }
  return {
    manifest,
    files: [
      { path: 'skill.json', text: `${JSON.stringify(manifest, null, 2)}\n` },
      { path: 'SKILL.md', text: `${buildSkillMarkdown(flow, meta)}\n` },
      { path: 'flow.json', text: `${JSON.stringify(flowDoc, null, 2)}\n` },
    ],
  }
}

/* -------------------------------------------------------------------------- */
/* 试运行结论                                                                  */
/* -------------------------------------------------------------------------- */

export const DRY_STATUS_TEXT = {
  ok: '通过',
  skipped: '跳过',
  blocked: '已拦截',
  failed: '失败',
}

export function summarizeDryRun(result) {
  const steps = Array.isArray(result?.steps) ? result.steps : []
  const total = Number(result?.total) || steps.length
  const okCount = steps.filter((item) => item.status === 'ok').length
  const skipped = steps.filter((item) => item.status === 'skipped').length
  const blocked = steps.filter((item) => item.status === 'blocked').length
  const failed = steps.filter((item) => item.status === 'failed').length
  const firstFail = steps.find((item) => item.status === 'failed')
  const parts = [`${okCount}/${total} 步通过`]
  if (skipped) parts.push(`${skipped} 步跳过`)
  if (blocked) parts.push(`${blocked} 步因提交保护被拦`)
  if (failed) parts.push(`${failed} 步失败`)
  if (firstFail) parts.push(`第 ${firstFail.index} 步：${firstFail.detail || '定位不到元素'}`)
  return {
    ok: failed === 0,
    total,
    okCount,
    skipped,
    blocked,
    failed,
    failedAt: firstFail ? firstFail.index : 0,
    text: parts.join(' · '),
  }
}
