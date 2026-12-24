import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { desktopBridge, type TerminalSessionView, type TerminalShellOption } from './desktop'

interface TerminalPaneProps {
  /** 终端按对话隔离；同一个对话重新打开时恢复同一条 PTY。 */
  sessionId: string
  /** 这一枚终端页签的身份：同一对话里多开终端时，靠它各连各的 PTY。 */
  tabKey?: string
  /** 页签被切走时 xterm 容器尺寸为 0，重新显示后必须再 fit 一次。 */
  active: boolean
  /** 用键盘切到终端页签时不要抢焦点：抢走之后方向键就打不到页签栏了。 */
  autoFocus?: boolean
  /** 把当前 PTY id 抛给上层：页签被 ✕ 掉时由外层负责真正关掉这条壳。 */
  onSessionId?: (id: string) => void
  onClose: () => void
}

const SHELL_KEY = 'eab.desktop.terminalShell'
const TERMINAL_THEME = {
  background: '#0b1014',
  foreground: '#d6e1e7',
  cursor: '#7fe0cd',
  cursorAccent: '#0b1014',
  selectionBackground: '#294650',
  black: '#11181c',
  red: '#ff7b72',
  green: '#7fe0cd',
  yellow: '#e3b341',
  blue: '#79c0ff',
  magenta: '#d2a8ff',
  cyan: '#56d4dd',
  white: '#d6e1e7',
  brightBlack: '#66757c',
  brightRed: '#ffa198',
  brightGreen: '#a7f3d7',
  brightYellow: '#f2cc60',
  brightBlue: '#a5d6ff',
  brightMagenta: '#e2c5ff',
  brightCyan: '#9beef2',
  brightWhite: '#f4f8fa',
}

export function TerminalPane(props: TerminalPaneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const sessionRef = useRef('')
  const sessionIdRef = useRef(props.sessionId)
  const activeRef = useRef(props.active)
  const autoFocusRef = useRef(props.autoFocus !== false)
  const shownRef = useRef(false)
  const [shells, setShells] = useState<TerminalShellOption[]>([])
  const [shellId, setShellId] = useState(() => localStorage.getItem(SHELL_KEY) || '')
  const [session, setSession] = useState<TerminalSessionView | null>(null)
  const [status, setStatus] = useState<'starting' | 'ready' | 'exited' | 'closed' | 'error'>('starting')
  const [error, setError] = useState('')

  sessionIdRef.current = props.sessionId
  activeRef.current = props.active
  autoFocusRef.current = props.autoFocus !== false

  useEffect(() => {
    const bridge = desktopBridge()
    if (!bridge?.terminalCreate) {
      setStatus('error')
      setError('当前桌面版本没有终端通道')
      return
    }
    let disposed = false
    let dataOff: (() => void) | undefined
    let exitOff: (() => void) | undefined
    let metaOff: (() => void) | undefined
    let resizeObserver: ResizeObserver | undefined
    let resizeFrame = 0
    const host = hostRef.current
    if (!host) return

    const term = new Terminal({
      allowProposedApi: true,
      convertEol: true,
      cursorBlink: true,
      cursorStyle: 'bar',
      fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, monospace',
      fontSize: 12,
      fontWeight: '400',
      fontWeightBold: '600',
      letterSpacing: 0,
      lineHeight: 1.22,
      scrollback: 5000,
      smoothScrollDuration: 0,
      theme: TERMINAL_THEME,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    termRef.current = term
    fitRef.current = fit

    const fitNow = () => {
      if (disposed || !activeRef.current) return
      try {
        fit.fit()
      } catch {
        // 容器尚未布局完成时忽略。
      }
      const id = sessionRef.current
      if (id && term.cols > 0 && term.rows > 0) bridge.terminalResize?.(id, term.cols, term.rows)
    }
    const scheduleFit = () => {
      if (resizeFrame) cancelAnimationFrame(resizeFrame)
      resizeFrame = requestAnimationFrame(fitNow)
    }

    /** 关闭/重启后同一页签继续可用：先卸掉旧 PTY 关联，再为新会话清屏。 */
    const attach = (view: TerminalSessionView) => {
      if (disposed) return
      sessionRef.current = view.id
      setSession(view)
      setStatus('ready')
      setError('')
      props.onSessionId?.(view.id)
      if (view.shellId) {
        setShellId(view.shellId)
        try {
          localStorage.setItem(SHELL_KEY, view.shellId)
        } catch {
          // 仅影响下次默认 shell。
        }
      }
      if (view.history) term.write(view.history)
      scheduleFit()
      if (autoFocusRef.current) term.focus()
    }

    const start = async (requestedShell = '') => {
      setStatus('starting')
      setError('')
      try {
        // 先按对话取已有 PTY：Agent 正在执行命令时也能直接接上，不会因 shell 不同被拒绝重启。
        const view = await bridge.terminalCreate!({
          conversationId: sessionIdRef.current,
          tabKey: props.tabKey,
          cols: Math.max(20, term.cols || 80),
          rows: Math.max(5, term.rows || 24),
        })
        if (disposed) return
        if (!view?.ok || !view.id) {
          setStatus('error')
          setError(view?.error || '终端启动失败')
          return
        }
        const preferred = requestedShell || shellId
        if (preferred && view.shellId && view.shellId !== preferred && !view.history) {
          // 全新会话才按用户上次选择切 shell；已有历史说明 Agent 或上屏已经在用，不打断。
          const switched = await bridge.terminalCreate!({
            conversationId: sessionIdRef.current,
            tabKey: props.tabKey,
            shellId: preferred,
            cols: Math.max(20, term.cols || 80),
            rows: Math.max(5, term.rows || 24),
          })
          if (disposed) return
          if (switched?.ok && switched.id) {
            attach(switched)
            scheduleFit()
            return
          }
        }
        attach(view)
        scheduleFit()
      } catch (cause) {
        if (disposed) return
        setStatus('error')
        setError((cause as Error)?.message || '终端启动失败')
      }
    }

    dataOff = bridge.onTerminalData?.((payload) => {
      if (!payload?.id || payload.id !== sessionRef.current) return
      term.write(String(payload.data || ''))
    })
    exitOff = bridge.onTerminalExit?.((payload) => {
      if (!payload?.id || payload.id !== sessionRef.current) return
      sessionRef.current = ''
      setStatus('exited')
      term.write('\r\n')
    })
    metaOff = bridge.onTerminalMeta?.((payload) => {
      if (!payload?.id || payload.id !== sessionRef.current) return
      setSession((current) => (current
        ? {
          ...current,
          cwd: payload.cwd || current.cwd,
          shell: payload.shell || current.shell,
          pid: payload.pid || current.pid,
          busy: Boolean(payload.running),
        }
        : current))
    })

    term.onData((data) => {
      const id = sessionRef.current
      if (id) bridge.terminalInput?.(id, data)
    })
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true
      if (event.ctrlKey && event.shiftKey && event.code === 'KeyC') {
        const text = term.getSelection()
        if (text) void bridge.terminalCopy?.(text)
        return false
      }
      if (event.ctrlKey && event.shiftKey && event.code === 'KeyV') {
        void bridge.terminalReadClipboard?.().then((text) => {
          if (text) bridge.terminalInput?.(sessionRef.current, text)
        })
        return false
      }
      return true
    })

    resizeObserver = new ResizeObserver(scheduleFit)
    resizeObserver.observe(host)
    scheduleFit()

    void bridge.terminalShells?.().then((result) => {
      if (disposed) return
      const list = Array.isArray(result?.shells) ? result.shells : []
      setShells(list)
      const preferred = shellId || localStorage.getItem(SHELL_KEY) || result?.defaultShellId || ''
      void start(preferred)
    }).catch(() => {
      if (!disposed) void start(shellId)
    })

    return () => {
      disposed = true
      if (resizeFrame) cancelAnimationFrame(resizeFrame)
      resizeObserver?.disconnect()
      dataOff?.()
      exitOff?.()
      metaOff?.()
      term.dispose()
      termRef.current = null
      fitRef.current = null
      sessionRef.current = ''
    }
    // 终端只跟当前对话绑定；active 变化不重启 PTY，只重新 fit。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.sessionId, props.tabKey])

  useEffect(() => {
    if (!props.active) {
      shownRef.current = false
      return
    }
    const firstShow = !shownRef.current
    shownRef.current = true
    // 用户主动关闭后再点回终端页签：直接新建会话，不停在“已关闭”的空面板。
    if (firstShow && status === 'closed') void restart()
    const timer = window.setTimeout(() => {
      try {
        fitRef.current?.fit()
      } catch {
        // 布局未完成时下一轮 ResizeObserver 会再算。
      }
      if (autoFocusRef.current) termRef.current?.focus()
    }, 30)
    return () => window.clearTimeout(timer)
  }, [props.active])

  async function changeShell(next: string) {
    const bridge = desktopBridge()
    if (!bridge?.terminalCreate || next === shellId || status === 'starting') return
    const term = termRef.current
    const previousStatus = status
    setStatus('starting')
    setError('')
    try {
      const view = await bridge.terminalCreate({
        conversationId: props.sessionId,
        tabKey: props.tabKey,
        shellId: next,
        cols: Math.max(20, term?.cols || 80),
        rows: Math.max(5, term?.rows || 24),
      })
      if (!view?.ok || !view.id) {
        setStatus(previousStatus === 'ready' ? 'ready' : 'error')
        setError(view?.error || '切换 shell 失败')
        return
      }
      if (view.shellId && view.shellId !== next) {
        // 主进程为保证 Agent 命令不被杀，会拒绝在忙时切 shell；把选择拨回真实 shell。
        setShellId(view.shellId)
        setSession(view)
        setStatus('ready')
        setError('终端正在执行命令，结束后再切换')
        return
      }
      term?.reset()
      sessionRef.current = view.id
      setSession(view)
      props.onSessionId?.(view.id)
      setShellId(next)
      setStatus('ready')
      try {
        localStorage.setItem(SHELL_KEY, next)
      } catch {
        // 仅影响下次默认 shell。
      }
      if (view.history && term) term.write(view.history)
      window.setTimeout(() => fitRef.current?.fit(), 30)
      term?.focus()
    } catch (cause) {
      setStatus(previousStatus === 'ready' ? 'ready' : 'error')
      setError((cause as Error)?.message || '切换 shell 失败')
    }
  }

  async function restart() {
    const bridge = desktopBridge()
    const id = sessionRef.current
    const term = termRef.current
    if (!bridge?.terminalCreate || !term) return
    setStatus('starting')
    setError('')
    term.clear()
    term.reset()
    try {
      const view = id && bridge.terminalRestart
        ? await bridge.terminalRestart(id)
        : await bridge.terminalCreate({
          conversationId: props.sessionId,
          tabKey: props.tabKey,
          shellId: shellId || undefined,
          cols: Math.max(20, term.cols || 80),
          rows: Math.max(5, term.rows || 24),
        })
      if (!view?.ok || !view.id) {
        setStatus('error')
        setError(view?.error || '终端重启失败')
        return
      }
      sessionRef.current = view.id
      props.onSessionId?.(view.id)
      setSession(view)
      setStatus('ready')
      if (view.history) term.write(view.history)
      window.setTimeout(() => fitRef.current?.fit(), 30)
      term.focus()
    } catch (cause) {
      setStatus('error')
      setError((cause as Error)?.message || '终端重启失败')
    }
  }

  async function close() {
    const bridge = desktopBridge()
    const id = sessionRef.current
    sessionRef.current = ''
    setStatus('closed')
    if (id) await bridge?.terminalClose?.(id).catch(() => undefined)
    props.onClose()
  }

  const statusLabel = status === 'starting'
    ? '启动中'
    : status === 'ready'
      ? '运行中'
      : status === 'exited'
        ? '已退出'
        : status === 'closed'
          ? '已关闭'
          : '启动失败'
  const shellOptions = shells.length
    ? shells
    : [{ id: 'powershell', label: 'powershell', title: 'powershell', available: true, reason: '' }]

  return (
    <section className="terminal-pane" aria-label="本机终端">
      <header className="terminal-pane-head">
        <div className="terminal-pane-head-main">
          <div className="terminal-pane-title-row">
            <span className={`terminal-status-dot is-${status}`} aria-hidden="true" />
            <strong>本机终端</strong>
            <span className={`terminal-status is-${status}`}>{statusLabel}</span>
          </div>
          <code className="terminal-pane-cwd" title={session?.cwd || ''}>{session?.cwd || '正在启动…'}</code>
        </div>
        <div className="terminal-pane-actions">
          <select
            className="terminal-shell-select"
            value={shellId || shellOptions[0]?.id || ''}
            disabled={status === 'starting'}
            aria-label="选择终端 shell"
            onChange={(event) => void changeShell(event.currentTarget.value)}
          >
            {shellOptions.map((item) => (
              <option key={item.id} value={item.id} disabled={item.available === false} title={item.reason || item.title}>
                {item.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="terminal-action"
            title={session?.busy ? '终端正在执行命令，结束后可重启' : '重启终端'}
            aria-label="重启终端"
            disabled={status === 'starting' || Boolean(session?.busy)}
            onClick={() => void restart()}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M16 9.4A6.5 6.5 0 1 0 15 13.7" /><path d="M16.2 4.5v4.9h-4.9" /></svg>
          </button>
          <button type="button" className="terminal-action" title="关闭终端" aria-label="关闭终端" onClick={() => void close()}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9" /></svg>
          </button>
        </div>
      </header>
      {error && (
        <div className="terminal-pane-error" role="alert">
          <span>{error}</span>
          {status === 'error' && (
            <button type="button" onClick={() => void restart()}>重试</button>
          )}
        </div>
      )}
      <div className="terminal-screen" ref={hostRef} />
    </section>
  )
}
