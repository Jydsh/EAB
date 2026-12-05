/* D9 小窗形态：把聊天页装进一扇 520×680 的常驻小窗。
   这里只做三件事：自绘标题栏、把唤起时的上下文送进输入区、Esc 收起。
   真正的发消息/流式渲染全部复用 chat.js，不在小窗里另做一套对话。 */
(() => {
  if (!document.documentElement.classList.contains('eab-embed-launcher')) return
  const launcher = window.eabLauncher
  if (!launcher) return

  const ICON = {
    pin: '<path d="M6.2 2.6h3.6l-.5 3.1 2.1 2.1H4.6l2.1-2.1-.5-3.1Z"/><path d="M8 7.8v5.6"/>',
    minimize: '<path d="M3.2 8h9.6"/>',
    close: '<path d="M4 4l8 8M12 4l-8 8"/>',
    sidebar: '<rect x="2.4" y="3.2" width="11.2" height="9.6" rx="2"/><path d="M6.4 3.2v9.6"/>',
    main: '<path d="M9.6 2.8h3.6v3.6"/><path d="M13.2 2.8 8 8"/><path d="M12 9.6v3a1 1 0 0 1-1 1H3.8a1 1 0 0 1-1-1V4.4a1 1 0 0 1 1-1h3"/>',
    summary: '<path d="M6.6 4.4h7M6.6 8h7M6.6 11.6h4"/><circle cx="3.4" cy="4.4" r=".85" fill="currentColor" stroke="none"/><circle cx="3.4" cy="8" r=".85" fill="currentColor" stroke="none"/><circle cx="3.4" cy="11.6" r=".85" fill="currentColor" stroke="none"/>',
    newtab: '<rect x="2.8" y="4.4" width="8.4" height="8.8" rx="2"/><path d="M13.2 2.8v6.6H6.6"/>',
    file: '<path d="M3.6 2.8h5.7l3.1 3.1v7.3H3.6z"/><path d="M9.2 2.9v3.1h3.1"/>',
    quote: '<path d="M6.4 4.2H3.6v3.2h2.8v3.4"/><path d="M12.4 4.2H9.6v3.2h2.8v3.4"/>',
    chevron: '<path d="M6.4 3.6 10.8 8l-4.4 4.4"/>',
    plus: '<path d="M8 4v8M4 8h8"/>',
    cross: '<path d="M4.6 4.6l6.8 6.8M11.4 4.6l-6.8 6.8"/>',
  }

  const svg = (name) =>
    `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${ICON[name] || ''}</svg>`

  let pinned = true
  const bar = document.createElement('div')
  bar.className = 'lch-bar'
  bar.innerHTML = `
    <button class="lch-btn" type="button" data-act="minimize" title="最小化" aria-label="最小化">${svg('minimize')}</button>
    <button class="lch-btn is-on" type="button" data-act="pin" title="取消置顶" aria-label="切换置顶" aria-pressed="true">${svg('pin')}</button>
    <button class="lch-btn" type="button" data-act="sidebar" title="展开侧边栏" aria-label="展开侧边栏" aria-expanded="false">${svg('sidebar')}</button>
    <div class="lch-title" id="lch-title"><span class="lch-title-text">新对话</span><button class="lch-chev" type="button" data-act="sessions" title="切换会话" aria-label="切换会话" aria-expanded="false">${svg('chevron')}</button></div>
    <button class="lch-btn" type="button" data-act="main" title="在主窗口打开" aria-label="在主窗口打开">${svg('main')}</button>
    <button class="lch-btn" type="button" data-act="summary" title="对话摘要" aria-label="对话摘要" aria-expanded="false">${svg('summary')}</button>
    <button class="lch-btn" type="button" data-act="newtab" title="在主窗口新建标签页" aria-label="在主窗口新建标签页">${svg('newtab')}</button>
    <button class="lch-btn" type="button" data-act="close" title="收起（Esc）" aria-label="收起小窗">${svg('close')}</button>
  `

  const titleEl = () => bar.querySelector('#lch-title .lch-title-text')
  const bridge = () => window.__eabLauncherBridge || null
  const input = () => document.querySelector('#input')

  function mount() {
    document.body.append(bar)
    // 会话标题跟着聊天页走：改名、切换会话都不用手动同步
    const chatTitle = document.querySelector('#chat-title')
    if (chatTitle) {
      const sync = () => {
        const text = String(chatTitle.textContent || '').trim()
        if (text) titleEl().textContent = text
      }
      sync()
      new MutationObserver(sync).observe(chatTitle, { childList: true, characterData: true, subtree: true })
    }
    mountContextRow()
    watchHeaderState()
    input()?.focus()
  }

  bar.addEventListener('click', async (event) => {
    const act = event.target.closest('[data-act]')?.dataset.act
    if (!act) return
    if (act === 'close') launcher.close()
    if (act === 'minimize') window.eabDesktop?.minimizeWindow?.()
    if (act === 'sidebar') document.querySelector('#side-toggle')?.click()
    if (act === 'sessions') openSessions()
    if (act === 'summary') toggleSummary()
    if (act === 'main') {
      const sessionId = String(bridge()?.sessionId?.() || '')
      await launcher.openInMain({ sessionId })
    }
    if (act === 'newtab') {
      const sessionId = String(bridge()?.sessionId?.() || '')
      await launcher.openInMain({ sessionId, newTab: true })
    }
    if (act === 'pin') {
      const result = await launcher.togglePin()
      pinned = Boolean(result?.pinned)
      const button = bar.querySelector('[data-act="pin"]')
      button.classList.toggle('is-on', pinned)
      button.title = pinned ? '取消置顶' : '置顶'
      button.setAttribute('aria-pressed', String(pinned))
    }
  })

  /* ── 标题栏的 ›：列出最近会话，点一条直接切过去（豆包同名交互） ──────────
     数据不另取一份，直接读侧栏已经渲染好的 #session-list，保证和侧栏一致。 */
  let sessionsEl = null

  function sessionRows() {
    const list = document.querySelector('#session-list')
    if (!list) return []
    return [...list.querySelectorAll('.side-session')]
      .slice(0, 12)
      .map((row) => {
        const main = row.querySelector('.side-session-main')
        const title = String(main?.getAttribute('title') || main?.textContent || '').trim()
        return { id: String(row.dataset.session || ''), title: title || '未命名对话', active: row.classList.contains('active') }
      })
      .filter((item) => item.id)
  }

  function closeSessions() {
    if (!sessionsEl) return
    sessionsEl.remove()
    sessionsEl = null
    bar.querySelector('[data-act="sessions"]')?.setAttribute('aria-expanded', 'false')
  }

  function openSessions() {
    if (sessionsEl) {
      closeSessions()
      return
    }
    closeSummarySilently()
    const rows = sessionRows()
    const panel = document.createElement('div')
    panel.className = 'lch-sessions'
    panel.innerHTML = `
      <div class="lch-sessions-head"><span>最近会话</span><button class="lch-btn" type="button" data-act="sessions-close" title="关闭" aria-label="关闭">${svg('close')}</button></div>
      <div class="lch-sessions-body">${
        rows.length
          ? rows
              .map(
                (row) =>
                  `<button class="lch-session${row.active ? ' is-on' : ''}" type="button" data-session="${row.id}"><span class="lch-session-title"></span></button>`,
              )
              .join('')
          : '<div class="lch-sessions-empty">还没有对话</div>'
      }</div>
    `
    const labels = panel.querySelectorAll('.lch-session-title')
    rows.forEach((row, index) => {
      if (labels[index]) labels[index].textContent = row.title
    })
    panel.addEventListener('click', (event) => {
      if (event.target.closest('[data-act="sessions-close"]')) {
        closeSessions()
        return
      }
      const button = event.target.closest('.lch-session[data-session]')
      if (!button) return
      const id = button.dataset.session
      closeSessions()
      const inline = document.querySelector(`#session-list .side-session-main[data-open="${CSS.escape(id)}"]`)
      if (inline) inline.click()
      else bridge()?.openSession?.(id)
    })
    document.body.append(panel)
    sessionsEl = panel
    bar.querySelector('[data-act="sessions"]')?.setAttribute('aria-expanded', 'true')
  }


  /* 三个"看页面状态"的入口：侧栏是否是展开、摘要面板是否打开、摘要能不能用。
     直接跟着聊天页自己的状态走，避免小窗里出现"按钮亮着但面板没开"的假状态。 */
  function summaryShown() {
    const pane = document.querySelector('#summary-pane')
    return Boolean(pane) && !pane.hidden && document.body.classList.contains('lch-summary-forced')
  }

  // 小窗里摘要跟"用户点过按钮"绑定：唤起时先把上次残留的展开态盖住
  function closeSummarySilently() {
    if (!document.body.classList.contains('lch-summary-forced')) return
    document.body.classList.remove('lch-summary-forced')
    const pane = document.querySelector('#summary-pane')
    if (pane && !pane.hidden) document.querySelector('#chat-summary-toggle')?.click()
    syncHeaderState()
  }

  function toggleSummary() {
    const pane = document.querySelector('#summary-pane')
    if (!pane) return
    const toggle = document.querySelector('#chat-summary-toggle')
    if (summaryShown()) {
      document.body.classList.remove('lch-summary-forced')
      if (!pane.hidden) toggle?.click()
    } else {
      document.body.classList.add('lch-summary-forced')
      if (pane.hidden) toggle?.click()
    }
    syncHeaderState()
  }

  function syncHeaderState() {
    const collapsed = document.body.classList.contains('is-side-collapsed')
    const sideBtn = bar.querySelector('[data-act="sidebar"]')
    sideBtn.classList.toggle('is-on', !collapsed)
    sideBtn.title = collapsed ? '展开侧边栏' : '收起侧边栏'
    sideBtn.setAttribute('aria-expanded', String(!collapsed))

    const summaryBtn = bar.querySelector('[data-act="summary"]')
    const summaryOpen = summaryShown()
    summaryBtn.classList.toggle('is-on', summaryOpen)
    summaryBtn.setAttribute('aria-expanded', String(summaryOpen))
    summaryBtn.title = summaryOpen ? '收起对话摘要' : '打开对话摘要'
  }

  /* 摘要面板原本住在右栏（.workbench-rail）里，小窗没有右栏，
     把它挪到 body 上，CSS 才能按"右侧浮层"来摆。
     窄屏下聊天页不渲染面板自带的标题栏，这里补一条自己的头，保证能关。 */
  function liftSummaryPane() {
    const pane = document.querySelector('#summary-pane')
    if (!pane) return
    if (pane.parentElement !== document.body) {
      pane.classList.add('lch-summary-pane')
      document.body.append(pane)
    }
    if (pane.querySelector('.lch-pane-head')) return
    const head = document.createElement('div')
    head.className = 'lch-pane-head'
    head.innerHTML = `<span class="lch-pane-title">对话摘要</span><button class="lch-btn" type="button" data-act="summary-close" title="收起" aria-label="收起对话摘要">${svg('close')}</button>`
    head.querySelector('[data-act="summary-close"]').addEventListener('click', () => {
      document.querySelector('#chat-summary-toggle')?.click()
    })
    pane.prepend(head)
  }

  function watchHeaderState() {
    liftSummaryPane()
    syncHeaderState()
    new MutationObserver(syncHeaderState).observe(document.body, {
      attributes: true,
      attributeFilter: ['class'],
    })
    const pane = document.querySelector('#summary-pane')
    if (pane) new MutationObserver(syncHeaderState).observe(pane, { attributes: true, attributeFilter: ['hidden'] })
  }

  // 点摘要以外的地方收起来：小窗空间小，浮层不应该一直挡着消息
  document.addEventListener(
    'click',
    (event) => {
      if (sessionsEl && !sessionsEl.contains(event.target) && !event.target.closest?.('[data-act="sessions"]')) {
        closeSessions()
      }
      if (!document.body.classList.contains('lch-summary-forced')) return
      const pane = document.querySelector('#summary-pane')
      if (!pane) return
      if (pane.contains(event.target)) return
      if (event.target.closest?.('[data-act="summary"]')) return
      toggleSummary()
    },
    true,
  )

  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape') return
      // 有菜单/弹窗开着时先让页面自己处理，别把小窗带走
      if (document.querySelector('.runtime-menu:not([hidden]), .space-menu:not([hidden]), .composer-more-menu:not([hidden])')) return
      // 灯箱开着：Esc 只退出预览（聊天页自己的监听收不到，因为这里在捕获阶段就吞了）
      const lightbox = document.getElementById('image-lightbox')
      if (lightbox && !lightbox.hidden) {
        event.stopPropagation()
        event.preventDefault()
        lightbox.querySelector('[data-image-lightbox-close]')?.click()
        return
      }
      if (sessionsEl) {
        event.stopPropagation()
        closeSessions()
        return
      }
      event.stopPropagation()
      launcher.close()
    },
    true,
  )

  /* ── 上下文：唤起时输入区保持干净，选中文字只作为一条可点的引用条 ────────
     豆包划词唤起时输入框是空的，选中内容以"引用"的形式挂在输入区上方，
     不会被当成用户已经打好的字塞进正文。这里照同一个规矩来：
     正文永远是空的，引用条点一下才落进输入框，点 × 直接丢掉。 */
  let context = { selection: '', screenshot: null, recentFiles: [] }
  let quoteKept = false

  function mountContextRow() {
    if (document.querySelector('.lch-context')) return
    const box = document.querySelector('#composer-box')
    if (!box) return
    const row = document.createElement('div')
    row.className = 'lch-context'
    row.hidden = true
    box.prepend(row)
  }

  function quoteText() {
    return String(context.selection || '').trim()
  }

  function renderQuote() {
    const row = document.querySelector('.lch-context')
    if (!row) return
    row.innerHTML = ''
    const text = quoteText()
    if (!text || !quoteKept) {
      row.hidden = true
      return
    }
    row.hidden = false
    const flat = text.replace(/\s+/g, ' ')
    const chip = document.createElement('button')
    chip.className = 'lch-chip is-on lch-quote'
    chip.type = 'button'
    chip.title = `点击把这段文字放进输入框：\n${text.slice(0, 300)}`
    chip.innerHTML = `<span class="lch-chip-ico">${svg('quote')}</span><span class="lch-chip-label"></span><span class="lch-chip-tail" title="不带这段文字">${svg('cross')}</span>`
    chip.querySelector('.lch-chip-label').textContent = `引用：${flat.slice(0, 16)}${flat.length > 16 ? '…' : ''}`
    chip.addEventListener('click', (event) => {
      quoteKept = false
      const drop = Boolean(event.target.closest('.lch-chip-tail'))
      renderQuote()
      if (!drop) appendText(text)
      else input()?.focus()
    })
    row.append(chip)
  }

  /** 往输入框里追加一段（不覆盖用户已经打了一半的话），并触发聊天页自己的 resize */
  function appendText(text) {
    const el = input()
    const value = String(text || '').trim()
    if (!el || !value) return
    const existing = String(el.value || '')
    el.value = existing.trim() ? `${existing.replace(/\s+$/, '')}\n\n${value}` : value
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.focus()
    try {
      el.setSelectionRange(el.value.length, el.value.length)
    } catch {
      /* 忽略 */
    }
  }

  /* 附件区：小窗里只留缩略图，悬停才出移除徽标，点图直接看大图。
     聊天页自己的 addFiles/renderAttachments 负责数据，这里只补交互，不另存一份状态。
     委托挂在 body 上：attach-strip 是懒创建的，重绘 innerHTML 也不影响。 */
  function mountAttachInteractions() {
    if (document.body.dataset.lchAttachBound === '1') return
    document.body.dataset.lchAttachBound = '1'
    document.addEventListener('click', (event) => {
      if (!event.target.closest?.('#attach-strip')) return
      if (event.target.closest?.('.attach-remove')) return
      const image = event.target.closest('.attach-chip img')
      if (!image) return
      const src = String(image.getAttribute('src') || '')
      if (!src) return
      event.preventDefault()
      event.stopPropagation()
      const api = bridge()
      const name = image.closest('.attach-chip')?.querySelector('.attach-name')?.textContent?.trim() || '图片'
      if (api?.previewImage) api.previewImage(src, name)
      else window.open(src, '_blank')
    })
  }

  /* 唤起时只带选区文字。豆包的小窗不会替你截屏——截图附件一律由用户自己粘/拖进来，
     主进程也不再发 screenshot，这里连兜底都去掉，避免旧主进程推一张就自动塞进输入区。 */
  launcher.onContext((payload) => {
    context = {
      selection: String(payload?.selection || ''),
      screenshot: null,
      recentFiles: Array.isArray(payload?.recentFiles) ? payload.recentFiles : [],
    }
    quoteKept = Boolean(quoteText())
    // 上一轮没发出去的图片不跟着新一次唤起走，避免"一按热键就自带截图"的错觉
    bridge()?.clearImages?.()
    mountContextRow()
    renderQuote()
    input()?.focus()
  })

  // 引用条还挂着就直接点发送时，把这段文字带上：豆包也是"引用了就随这条消息发"
  document.addEventListener(
    'click',
    (event) => {
      if (!quoteKept) return
      if (!event.target.closest?.('#send')) return
      const text = quoteText()
      quoteKept = false
      renderQuote()
      if (text) appendText(text)
    },
    true,
  )

  // 旧主进程若还推 screenshot 补丁，这里也不接：小窗不自动带截图
  launcher.onContextPatch?.(() => {})

  /* ── 小窗永远是"一列对话"：不允许分屏预览/工作台把消息区和输入区挤没 ─────
     聊天页在 <900px 时会把 is-split-preview 的 .chat-thread / .composer 直接
     display:none（窄屏只留右侧预览），小窗正好落在这个区间，所以要把这些
     一次性状态类剥掉，并在它们被重新加上时再剥一遍。 */
  const SPLIT_CLASSES = [
    'is-split-preview',
    'is-file-preview',
    'is-workbench-open',
    'is-workbench-collapsed',
    'is-team-only',
    'is-perm-only',
    'is-web-only',
    'is-web-active',
    'is-terminal-only',
    'is-team-file',
  ]

  function normalizeMain() {
    const main = document.querySelector('.chat-main')
    if (!main) return false
    const hit = SPLIT_CLASSES.filter((name) => main.classList.contains(name))
    if (hit.length) main.classList.remove(...hit)
    return true
  }

  const mainBoot = () => {
    if (!normalizeMain()) {
      setTimeout(mainBoot, 200)
      return
    }
    const main = document.querySelector('.chat-main')
    new MutationObserver(() => normalizeMain()).observe(main, {
      attributes: true,
      attributeFilter: ['class'],
    })
  }

  const boot = () => {
    if (!document.querySelector('#input')) {
      setTimeout(boot, 200)
      return
    }
    mainBoot()
    mount()
    mountAttachInteractions()
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true })
  else boot()
})()
