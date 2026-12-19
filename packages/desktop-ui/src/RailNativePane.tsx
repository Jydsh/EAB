import { useEffect, useRef, useState, type FormEvent } from 'react'
import { desktopBridge } from './desktop'
import { Icon } from './Icons'

export interface RailNativeTabInfo {
  pageId: string
  title: string
  url: string
  fileProjectId?: string
  canGoBack?: boolean
  canGoForward?: boolean
  loading?: boolean
}

interface RailNativePaneProps {
  tab: RailNativeTabInfo
  /**
   * 右栏浮层（≡ 视图菜单等）打开时先收起网页视图：主进程的 WebContentsView
   * 叠在渲染层之上，不收起会把浮层盖住。
   */
  hidden?: boolean
}

function addressHost(url: string) {
  if (!url) return ''
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'about:') return url
    return `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`
  } catch {
    return url
  }
}

/**
 * 右栏里的网页/文件正文宿主：工具条 + 一段空白矩形，真正的页面由主进程叠在上面。
 * 网页版这两类视图的正文就在右栏（web-pane），桌面端照同一口径放，不再占用主区。
 */
export function RailNativePane({ tab, hidden = false }: RailNativePaneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(false)
  const [addressError, setAddressError] = useState('')
  const pageId = tab.pageId

  useEffect(() => {
    setEditing(false)
    setDraft('')
    setAddressError('')
  }, [pageId])

  useEffect(() => {
    const api = desktopBridge()
    const host = hostRef.current
    if (!api?.setBounds || !host || !pageId) return
    let frame = 0
    let disposed = false
    const hide = () => api.setBounds?.(pageId, { x: 0, y: 0, width: 0, height: 0 })
    const sync = () => {
      if (disposed) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (disposed) return
        const rect = host.getBoundingClientRect()
        if (hidden || rect.width < 24 || rect.height < 24) {
          hide()
          return
        }
        api.setBounds?.(pageId, {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        })
        api.show?.(pageId)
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
      // 切到别的视图只收起视图，页面本身留在主进程里，切回来立刻有内容。
      hide()
    }
  }, [pageId, hidden])

  async function navigate(action: 'back' | 'forward' | 'reload') {
    const api = desktopBridge()
    if (!api?.navigate) return
    if (action === 'back' && !tab.canGoBack) return
    if (action === 'forward' && !tab.canGoForward) return
    await api.navigate(pageId, action).catch(() => null)
  }

  async function submitAddress(event: FormEvent) {
    event.preventDefault()
    const api = desktopBridge()
    const value = draft.trim()
    if (!value) {
      setEditing(false)
      return
    }
    const target = /^(http|https):\/\//i.test(value)
      ? value
      : /^(localhost|(\d{1,3}\.){3}\d{1,3}|[\w.-]+:\d+)([/:?#]|$)/i.test(value)
        ? `http://${value}`
        : /^[\w-]+(\.[\w-]+)+([/:?#]|$)/.test(value)
          ? `https://${value}`
          : ''
    if (!target) {
      setAddressError('请输入 http 或 https 网址')
      return
    }
    if (!api?.navigate) {
      setAddressError('当前版本不能切换网页地址')
      return
    }
    setAddressError('')
    setEditing(false)
    await api.navigate(pageId, 'navigate', target).catch(() => {
      setAddressError('打不开这个网址')
    })
  }

  const hostText = addressHost(tab.url)

  return (
    <div className="rail-native-pane">
      {!tab.fileProjectId && (
        <div className="rail-web-bar">
          <div className="rail-web-nav" role="group" aria-label="网页导航">
            <button
              type="button"
              className="rail-web-icon"
              title="后退"
              aria-label="后退"
              disabled={!tab.canGoBack}
              onClick={() => void navigate('back')}
            >
              <Icon name="back" />
            </button>
            <button
              type="button"
              className="rail-web-icon"
              title="前进"
              aria-label="前进"
              disabled={!tab.canGoForward}
              onClick={() => void navigate('forward')}
            >
              <Icon name="forward" />
            </button>
            <button
              type="button"
              className="rail-web-icon"
              title="刷新"
              aria-label="刷新"
              onClick={() => void navigate('reload')}
            >
              <Icon name="refresh" />
            </button>
          </div>
          <form className="rail-web-address" aria-label="地址栏" onSubmit={submitAddress}>
            <input
              value={editing ? draft : hostText}
              aria-label="地址栏，输入网址后回车打开"
              aria-invalid={Boolean(addressError)}
              placeholder="搜索或输入网址"
              autoComplete="off"
              spellCheck={false}
              onFocus={() => {
                setDraft(tab.url || '')
                setEditing(true)
                setAddressError('')
              }}
              onBlur={() => {
                setEditing(false)
                setAddressError('')
              }}
              onChange={(event) => {
                setDraft(event.target.value)
                if (addressError) setAddressError('')
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return
                event.stopPropagation()
                setEditing(false)
                setAddressError('')
                ;(event.currentTarget as HTMLInputElement).blur()
              }}
            />
          </form>
        </div>
      )}
      {addressError && <p className="rail-web-error" role="alert">{addressError}</p>}
      <div className="rail-native-host" ref={hostRef} />
    </div>
  )
}
