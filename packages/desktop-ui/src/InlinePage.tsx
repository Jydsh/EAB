import { useEffect, useRef, useState } from 'react'
import { desktopBridge } from './desktop'
import { Icon } from './Icons'
import { tablistKeyDown } from './tablist'

export interface InlinePageTab {
  key: string
  title: string
}

interface InlinePageProps {
  pageId: string
  title: string
  /** 同一个插件声明的全部页面；多于一个时在页头下方显示页签。 */
  pages?: InlinePageTab[]
  activeKey?: string
  onSelectPage?: (key: string) => void
  onClose: () => void
}

/**
 * 当前窗口内嵌网页：主进程把 WebContentsView 叠在宿主矩形上，React 只负责页头与关闭。
 * 不新开 BrowserWindow，也不把插件页面塞进 iframe（服务端 frame-ancestors 会拦）。
 */
export function InlinePage({ pageId, title, pages = [], activeKey = '', onSelectPage, onClose }: InlinePageProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const tabsRef = useRef<HTMLDivElement | null>(null)
  const openedRef = useRef<Set<string>>(new Set())
  const [reloadState, setReloadState] = useState<'idle' | 'busy' | 'done'>('idle')
  const multi = pages.length > 1 && Boolean(onSelectPage)

  useEffect(() => {
    if (pageId) openedRef.current.add(pageId)
  }, [pageId])

  useEffect(() => {
    const bridge = desktopBridge()
    const host = hostRef.current
    if (!bridge || !host || !pageId) return
    let frame = 0
    let disposed = false

    const sync = () => {
      if (disposed) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (disposed) return
        const rect = host.getBoundingClientRect()
        if (rect.width < 24 || rect.height < 24) return
        bridge.setBounds?.(pageId, {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        })
        bridge.show?.(pageId)
      })
    }

    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(host)
    window.addEventListener('resize', sync)
    return () => {
      disposed = true
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', sync)
      // 切到另一个插件页面时只收起当前视图，保留它的页面状态；真正关闭由卸载时统一销毁。
      bridge.setBounds?.(pageId, { x: 0, y: 0, width: 0, height: 0 })
    }
  }, [pageId])

  useEffect(() => {
    const opened = openedRef.current
    return () => {
      const bridge = desktopBridge()
      for (const id of opened) void bridge?.close?.(id)
      opened.clear()
    }
  }, [])

  useEffect(() => {
    if (reloadState !== 'done') return
    const timer = window.setTimeout(() => setReloadState('idle'), 1600)
    return () => window.clearTimeout(timer)
  }, [reloadState])

  async function reloadPage() {
    const bridge = desktopBridge()
    if (!bridge?.navigate || reloadState === 'busy') return
    setReloadState('busy')
    try {
      await bridge.navigate(pageId, 'reload')
      setReloadState('done')
    } catch {
      setReloadState('idle')
    }
  }

  return (
    <aside className="inline-page" aria-label={title}>
      <header className="inline-page-head">
        <button className="page-stage-back" type="button" onClick={onClose}>
          <Icon name="back" />返回
        </button>
        <span className="inline-page-title" title={title}>{title}</span>
        {pages.length > 1 && <span className="inline-page-count">{pages.length} 个页面</span>}
        <span className="inline-page-spacer" />
        <span className="inline-page-status" aria-live="polite">
          {reloadState === 'busy' ? '刷新中…' : reloadState === 'done' ? '已刷新' : ''}
        </span>
        <button
          type="button"
          className="icon-button"
          title="刷新页面"
          aria-label="刷新页面"
          disabled={reloadState === 'busy'}
          onClick={() => void reloadPage()}
        >
          <Icon name="refresh" />
        </button>
        <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={onClose}>
          <Icon name="close" />
        </button>
      </header>
      {multi && (
        <div
          className="inline-page-tabs"
          role="tablist"
          aria-label="插件页面"
          ref={tabsRef}
          onKeyDown={(event) => tablistKeyDown(event, tabsRef.current)}
        >
          {pages.map((page) => (
            <button
              key={page.key}
              type="button"
              role="tab"
              aria-selected={page.key === activeKey}
              tabIndex={page.key === activeKey ? 0 : -1}
              className={`inline-page-tab${page.key === activeKey ? ' is-active' : ''}`}
              onClick={() => {
                if (page.key === activeKey) return
                setReloadState('idle')
                onSelectPage?.(page.key)
              }}
            >
              {page.title || page.key}
            </button>
          ))}
        </div>
      )}
      <div className="inline-page-host" ref={hostRef}>
        <div className="inline-page-loading" aria-hidden="true">
          <span className="inline-page-loading-mark" />
          <span>正在打开插件页面…</span>
        </div>
      </div>
    </aside>
  )
}
