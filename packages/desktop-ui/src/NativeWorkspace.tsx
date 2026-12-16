import { useCallback, useEffect, useRef, useState } from 'react'
import { desktopBridge } from './desktop'
import { Icon } from './Icons'
import { tablistKeyDown } from './tablist'

/**
 * 旧桌面已有的「网页标签 / 文件工作区标签」在新壳里的统一容器。
 * 标签本身由主进程 WebContentsView 承载，这里只画标签条、同步矩形和显隐；
 * 不新开窗体，也不把网页塞进 iframe。
 */
export interface NativeTab {
  pageId: string
  sessionId: string
  kind: string
  native?: boolean
  title: string
  url: string
  favicon?: string
  fileProjectId?: string
  active?: boolean
  loading?: boolean
  canGoBack?: boolean
  canGoForward?: boolean
}

interface TabsPayload {
  sessionId: string
  activePageId: string
  tabs: NativeTab[]
}

interface NativeWorkspaceProps {
  userId: string
  sessionId: string
}

function tabLabel(tab: NativeTab) {
  if (tab.title.trim()) return tab.title.trim()
  if (tab.fileProjectId) return '文件工作区'
  if (tab.url) {
    try {
      return new URL(tab.url).host || tab.url
    } catch {
      return tab.url
    }
  }
  return tab.kind === 'agent' ? 'Agent 页面' : '新标签页'
}

function tabIcon(tab: NativeTab) {
  if (tab.fileProjectId) return 'folder'
  if (tab.kind === 'agent') return 'layers'
  return 'monitor'
}

export function normalizeAddress(raw: string) {
  const value = raw.trim()
  if (!value) return ''
  if (/^https?:\/\//i.test(value)) return value
  if (/^(localhost|(\d{1,3}\.){3}\d{1,3}|[\w.-]+:\d+)([/:?#]|$)/i.test(value)) return `http://${value}`
  if (/^[\w-]+(\.[\w-]+)+([/:?#]|$)/.test(value)) return `https://${value}`
  return ''
}

export function NativeWorkspace({ userId, sessionId }: NativeWorkspaceProps) {
  const [tabs, setTabs] = useState<NativeTab[]>([])
  const [activePageId, setActivePageId] = useState('')
  const [closePending, setClosePending] = useState('')
  const [addressOpen, setAddressOpen] = useState(false)
  const [address, setAddress] = useState('')
  const [addressError, setAddressError] = useState('')
  const [opening, setOpening] = useState(false)
  const addressRef = useRef<HTMLInputElement | null>(null)
  const tabListRef = useRef<HTMLDivElement | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const activeRef = useRef('')
  const sessionRef = useRef(sessionId)

  activeRef.current = activePageId
  sessionRef.current = sessionId

  const applyPayload = useCallback((payload: TabsPayload | null | undefined) => {
    if (!payload || !Array.isArray(payload.tabs)) return
    setTabs(payload.tabs)
    setActivePageId(String(payload.activePageId || payload.tabs.find((tab) => tab.active)?.pageId || ''))
  }, [])

  const refresh = useCallback(async () => {
    const api = desktopBridge()
    if (!api?.listTabs) return
    try {
      const payload = await api.listTabs(userId, sessionId) as TabsPayload | undefined
      applyPayload(payload)
    } catch {
      // 标签列表失败不影响当前页面；下一条浏览器事件会再拉一次。
    }
  }, [applyPayload, sessionId, userId])

  useEffect(() => {
    const api = desktopBridge()
    if (!api) return
    let cancelled = false
    // 原生标签按对话归属：切会话先让主进程收起旧标签，再拉当前会话自己的。
    void (async () => {
      const payload = await api.setBrowserSession?.(sessionId).catch(() => null) as TabsPayload | null
      if (cancelled) return
      if (payload && Array.isArray(payload.tabs)) applyPayload(payload)
      await refresh()
    })()
    return () => {
      cancelled = true
    }
  }, [applyPayload, refresh, sessionId])

  useEffect(() => {
    const api = desktopBridge()
    if (!api) return
    const schedule = () => {
      window.setTimeout(() => void refresh(), 40)
    }
    const disposers = [
      api.onTabOpen?.(schedule),
      api.onState?.(schedule),
      api.onClosed?.(schedule),
      api.onActivate?.(schedule),
      api.onCommand?.(schedule),
    ]
    return () => {
      for (const dispose of disposers) dispose?.()
    }
  }, [refresh])

  const syncBounds = useCallback(() => {
    const api = desktopBridge()
    const pageId = activeRef.current
    const host = hostRef.current
    if (!api?.setBounds || !pageId || !host) return
    const rect = host.getBoundingClientRect()
    if (rect.width < 24 || rect.height < 24) return
    api.setBounds(pageId, {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    })
    api.show?.(pageId)
  }, [])

  useEffect(() => {
    if (!activePageId) return
    const frame = requestAnimationFrame(syncBounds)
    const observer = new ResizeObserver(() => syncBounds())
    if (hostRef.current) observer.observe(hostRef.current)
    window.addEventListener('resize', syncBounds)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', syncBounds)
    }
  }, [activePageId, tabs.length, syncBounds])

  useEffect(() => {
    if (!addressOpen) return
    const timer = window.setTimeout(() => addressRef.current?.focus(), 30)
    return () => window.clearTimeout(timer)
  }, [addressOpen])

  useEffect(() => () => {
    const api = desktopBridge()
    const pageId = activeRef.current
    if (api?.setBounds && pageId) {
      api.setBounds(pageId, { x: 0, y: 0, width: 0, height: 0 })
    }
  }, [])

  if (tabs.length === 0) return null

  async function selectTab(tab: NativeTab) {
    const api = desktopBridge()
    if (!api?.activateTab || tab.pageId === activePageId) return
    setAddressOpen(false)
    const result = await api.activateTab(tab.pageId).catch(() => null) as { ok?: boolean; error?: string } | null
    if (result?.ok === false) {
      await refresh()
      return
    }
    setActivePageId(tab.pageId)
    activeRef.current = tab.pageId
    requestAnimationFrame(syncBounds)
  }

  async function closeTab(tab: NativeTab) {
    const api = desktopBridge()
    if (!api?.close || closePending) return
    setClosePending(tab.pageId)
    try {
      const result = await api.close(tab.pageId) as { closed?: boolean; pending?: boolean } | undefined
      // 文件工作区有未保存改动时先回 pending，页面确认后再由主进程发关闭事件。
      if (result?.closed || !result?.pending) await refresh()
    } finally {
      setClosePending('')
    }
  }

  async function submitAddress() {
    const api = desktopBridge()
    if (!api?.open || opening) return
    const target = normalizeAddress(address)
    if (!target) {
      setAddressError('请输入 http 或 https 网址')
      return
    }
    setOpening(true)
    setAddressError('')
    try {
      const result = await api.open(target) as { ok?: boolean } | undefined
      if (result && result.ok === false) {
        setAddressError('打不开这个网址')
        return
      }
      setAddressOpen(false)
      setAddress('')
      await refresh()
    } catch {
      setAddressError('打不开这个网址')
    } finally {
      setOpening(false)
    }
  }

  const canOpenPage = Boolean(desktopBridge()?.open)
  const activeTab = tabs.find((tab) => tab.pageId === activePageId) || tabs[0] || null

  async function navigatePage(action: 'back' | 'forward' | 'reload') {
    const api = desktopBridge()
    if (!api?.navigate || !activeTab) return
    if (action === 'back' && !activeTab.canGoBack) return
    if (action === 'forward' && !activeTab.canGoForward) return
    await api.navigate(activeTab.pageId, action).catch(() => null)
    window.setTimeout(() => void refresh(), 200)
  }

  return (
    <section className="native-workspace" aria-label="标签工作台">
      <div className="native-tabbar">
        <div className="native-tab-nav" role="group" aria-label="网页导航">
          <button
            type="button"
            className="native-tab-action"
            title="后退"
            aria-label="后退"
            disabled={!activeTab?.canGoBack}
            onClick={() => void navigatePage('back')}
          >
            <Icon name="back" />
          </button>
          <button
            type="button"
            className="native-tab-action"
            title="前进"
            aria-label="前进"
            disabled={!activeTab?.canGoForward}
            onClick={() => void navigatePage('forward')}
          >
            <Icon name="forward" />
          </button>
          <button
            type="button"
            className="native-tab-action"
            title="刷新当前页"
            aria-label="刷新当前页"
            disabled={!activeTab}
            onClick={() => void navigatePage('reload')}
          >
            <Icon name="refresh" />
          </button>
        </div>
        <div
          className="native-tab-list"
          role="tablist"
          aria-label="已打开的标签"
          ref={tabListRef}
          onKeyDown={(event) => tablistKeyDown(event, tabListRef.current)}
        >
          {tabs.map((tab) => (
            <div
              key={tab.pageId}
              className={`native-tab${tab.pageId === activePageId ? ' is-active' : ''}`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab.pageId === activePageId}
                tabIndex={tab.pageId === (activePageId || tabs[0]?.pageId) ? 0 : -1}
                className="native-tab-main"
                title={tab.url || tab.title}
                onClick={() => void selectTab(tab)}
              >
                <Icon name={tabIcon(tab)} />
                <span>{tabLabel(tab)}</span>
              </button>
              <button
                type="button"
                className="native-tab-close"
                title="关闭标签"
                aria-label={`关闭 ${tabLabel(tab)}`}
                disabled={closePending === tab.pageId}
                onClick={() => void closeTab(tab)}
              >
                <Icon name="close" />
              </button>
            </div>
          ))}
        </div>
        {canOpenPage && (
          <button
            type="button"
            className={`native-tab-action${addressOpen ? ' is-active' : ''}`}
            title="新建网页标签"
            aria-label="新建网页标签"
            aria-expanded={addressOpen}
            onClick={() => {
              setAddressError('')
              setAddressOpen((open) => !open)
            }}
          >
            <Icon name="plus" />
          </button>
        )}
      </div>
      {addressOpen && (
        <div className="native-tab-address">
          <form
            className="native-tab-address-form"
            onSubmit={(event) => {
              event.preventDefault()
              void submitAddress()
            }}
          >
            <Icon name="monitor" />
            <input
              ref={addressRef}
              value={address}
              aria-label="网址"
              aria-invalid={Boolean(addressError)}
              placeholder="输入网址"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setAddress(event.target.value)
                if (addressError) setAddressError('')
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation()
                  setAddressOpen(false)
                }
              }}
            />
            <button type="submit" className="native-tab-address-go" disabled={opening}>
              {opening ? '打开中' : '打开'}
            </button>
            <button
              type="button"
              className="native-tab-action"
              title="关闭地址栏"
              aria-label="关闭地址栏"
              onClick={() => setAddressOpen(false)}
            >
              <Icon name="close" />
            </button>
          </form>
          {addressError && <p className="native-tab-address-error" role="alert">{addressError}</p>}
        </div>
      )}
      <div className="native-tab-host" ref={hostRef} />
    </section>
  )
}
