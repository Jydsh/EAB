import { FormEvent, useEffect, useMemo, useRef, useState } from 'react'
import type { AuthMethods, EabClient, SsoMethod, SsoProvider } from './api'
import { tablistKeyDown } from './tablist'

interface LoginPageProps {
  client: EabClient | null
  serverLabel: string
  error: string
  busy: boolean
  onClearError: () => void
  onPasswordLogin: (account: string, password: string) => Promise<void>
  onSsoLogin: (token: string) => Promise<void>
  onSwitchServer: () => void
}

const PROVIDER_HINT: Record<SsoProvider, string> = {
  dingtalk: '打开手机钉钉扫一扫，确认后这台电脑会自动登录。',
  feishu: '打开手机飞书扫一扫，确认后这台电脑会自动登录。',
  wecom: '打开手机企业微信扫一扫，确认后这台电脑会自动登录。',
}

export default function LoginPage(props: LoginPageProps) {
  const [methods, setMethods] = useState<AuthMethods | null>(null)
  const [methodsError, setMethodsError] = useState('')
  const [mode, setMode] = useState<'qr' | 'password'>('password')
  const [provider, setProvider] = useState<SsoProvider>('dingtalk')
  const [qrImage, setQrImage] = useState('')
  const [qrEmbed, setQrEmbed] = useState('')
  const [qrUrl, setQrUrl] = useState('')
  const [qrStatus, setQrStatus] = useState('正在读取扫码登录配置…')
  const [qrBusy, setQrBusy] = useState(false)
  const [qrError, setQrError] = useState('')
  const [account, setAccount] = useState('')
  const [password, setPassword] = useState('')
  const pollTimer = useRef<number | null>(null)
  const qrSeq = useRef(0)
  const qrStartedFor = useRef('')
  const modeTabsRef = useRef<HTMLDivElement | null>(null)
  const providerTabsRef = useRef<HTMLDivElement | null>(null)

  const providers = useMemo(
    () => (methods?.providers || []).filter((item) => item.configured),
    [methods],
  )
  const active = providers.find((item) => item.provider === provider) || providers[0] || null
  const canQr = providers.length > 0
  const shownError = qrError || methodsError || props.error

  function clearTimers() {
    if (pollTimer.current) window.clearTimeout(pollTimer.current)
    pollTimer.current = null
  }

  useEffect(() => {
    let cancelled = false
    const client = props.client
    if (!client) return
    void (async () => {
      try {
        const data = await client.authMethods()
        if (cancelled) return
        setMethods(data)
        const first = data.providers.find((item) => item.configured)
        if (first) {
          setProvider(first.provider)
          setMode('qr')
        } else {
          setMode('password')
        }
      } catch (error) {
        if (cancelled) return
        setMethodsError((error as Error).message || '读取扫码登录配置失败')
        setMode('password')
      }
    })()
    return () => { cancelled = true }
  }, [props.client])

  useEffect(() => {
    clearTimers()
    qrStartedFor.current = ''
    qrSeq.current += 1
  }, [provider])

  useEffect(() => {
    if (mode !== 'qr' || !active || !props.client) return
    if (qrStartedFor.current === active.provider) return
    qrStartedFor.current = active.provider
    void startQr(active)
  }, [active, mode, props.client])

  useEffect(() => () => clearTimers(), [])

  async function startQr(item: SsoMethod, force = false) {
    const client = props.client
    if (!client) return
    if (!force && qrStartedFor.current !== item.provider) return
    clearTimers()
    const seq = ++qrSeq.current
    setQrBusy(true)
    setQrError('')
    setQrImage('')
    setQrEmbed('')
    setQrUrl('')
    setQrStatus('正在生成二维码…')
    // 自动拉二维码不能清掉“登录已过期”等原因；只有用户主动刷新/切换时才清。
    if (force) props.onClearError()
    try {
      const started = await client.startSsoQr(item.provider)
      if (seq !== qrSeq.current) return
      if (started.embedUrl) {
        // 内嵌扫码：二维码在登录页自己的 iframe 里渲染，手机只在钉钉里确认，
        // 不需要手机回连 EAB。
        setQrEmbed(client.resolveUrl(started.embedUrl))
      } else {
        setQrImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(started.qrSvg)}`)
      }
      setQrUrl(started.url)
      setQrStatus(PROVIDER_HINT[item.provider])
      setQrBusy(false)
      void pollQr(started.ticket, seq)
    } catch (error) {
      if (seq !== qrSeq.current) return
      setQrBusy(false)
      setQrError((error as Error).message || '生成二维码失败，请重试')
    }
  }

  async function pollQr(ticket: string, seq: number) {
    const client = props.client
    if (!client) return
    try {
      const state = await client.ssoQrPoll(ticket)
      if (seq !== qrSeq.current) return
      if (state.status === 'failed') {
        setQrBusy(false)
        setQrError(state.message || '扫码登录失败，请重新扫码')
        return
      }
      if (state.status === 'ready') {
        setQrBusy(true)
        setQrStatus('已扫码，正在完成登录…')
        const claim = await client.claimSsoQr(ticket)
        if (seq !== qrSeq.current) return
        if (!claim.token) throw new Error('服务端没有下发桌面会话凭据')
        await props.onSsoLogin(claim.token)
        return
      }
      pollTimer.current = window.setTimeout(() => { void pollQr(ticket, seq) }, 1800)
    } catch (error) {
      if (seq !== qrSeq.current) return
      setQrBusy(false)
      setQrError((error as Error).message || '扫码状态检查失败')
    }
  }

  async function submitPassword(event: FormEvent) {
    event.preventDefault()
    if (!account.trim()) {
      setQrError('请输入账号')
      return
    }
    if (!password) {
      setQrError('请输入密码')
      return
    }
    setQrError('')
    await props.onPasswordLogin(account.trim(), password)
  }

  function selectMode(next: 'qr' | 'password') {
    if (next === 'qr' && !canQr) return
    setMode(next)
    setQrError('')
    props.onClearError()
    if (next === 'qr' && active) {
      qrStartedFor.current = ''
    }
  }

  function selectProvider(next: SsoProvider) {
    if (next === provider) return
    setProvider(next)
    setQrError('')
    props.onClearError()
  }

  function openQrInBrowser() {
    if (!qrUrl) return
    const bridge = typeof window === 'undefined' ? null : window.eabDesktop
    if (bridge?.open) {
      void bridge.open(qrUrl)
      return
    }
    window.open(qrUrl, '_blank', 'noopener,noreferrer')
  }

  const activeLabel = active?.label || '企业身份'

  return (
    <div className="login-shell">
      <div className={`login-card${canQr ? ' has-sso' : ''}`}>
        <div className="brand-lockup">
          <div className="brand-mark">EAB</div>
          <div>
            <h1>登录工作台</h1>
            <p>{methods?.companyName || props.serverLabel || '企业智能体基座'}</p>
          </div>
        </div>

        {canQr && (
          <div
            ref={modeTabsRef}
            className="login-mode-tabs"
            role="tablist"
            aria-label="登录方式"
            onKeyDown={(event) => tablistKeyDown(event, modeTabsRef.current)}
          >
            <button
              type="button"
              role="tab"
              tabIndex={mode === 'qr' ? 0 : -1}
              aria-selected={mode === 'qr'}
              className={mode === 'qr' ? 'is-active' : ''}
              onClick={() => selectMode('qr')}
            >
              扫码登录
            </button>
            <button
              type="button"
              role="tab"
              tabIndex={mode === 'password' ? 0 : -1}
              aria-selected={mode === 'password'}
              className={mode === 'password' ? 'is-active' : ''}
              onClick={() => selectMode('password')}
            >
              账号密码
            </button>
          </div>
        )}

        {shownError && <div className="inline-error" role="alert">{shownError}</div>}

        {mode === 'qr' && canQr ? (
          <div className="login-qr-pane" aria-live="polite">
            {providers.length > 1 && (
              <div
                ref={providerTabsRef}
                className="login-provider-tabs"
                role="tablist"
                aria-label="扫码渠道"
                onKeyDown={(event) => tablistKeyDown(event, providerTabsRef.current)}
              >
                {providers.map((item) => (
                  <button
                    key={item.provider}
                    type="button"
                    role="tab"
                    tabIndex={item.provider === active?.provider ? 0 : -1}
                    aria-selected={item.provider === active?.provider}
                    className={item.provider === active?.provider ? 'is-active' : ''}
                    onClick={() => selectProvider(item.provider)}
                  >
                    <span className={`provider-mark provider-${item.provider}`} aria-hidden="true" />
                    {item.label}
                  </button>
                ))}
              </div>
            )}

            <div className="login-qr-frame">
              {qrEmbed ? (
                <iframe className="login-qr-embed" src={qrEmbed} title={`${activeLabel}扫码登录`} />
              ) : qrImage ? (
                <img src={qrImage} alt={`${activeLabel}登录二维码`} />
              ) : (
                <div className="login-qr-placeholder"><span className="spinner" /></div>
              )}
              {qrBusy && (qrImage || qrEmbed) && <div className="login-qr-mask">正在完成登录…</div>}
            </div>
            <p className="login-qr-status">{qrStatus}</p>
            <div className="login-qr-actions">
              <button type="button" className="text-button" disabled={qrBusy} onClick={() => active && void startQr(active, true)}>
                刷新二维码
              </button>
              {qrUrl && !qrEmbed && (
                <button type="button" className="text-button" onClick={openQrInBrowser}>
                  在浏览器中打开
                </button>
              )}
            </div>
            
          </div>
        ) : (
          <form className="login-password-pane" onSubmit={submitPassword}>
            <label>
              <span>账号</span>
              <input
                autoFocus={!canQr}
                autoComplete="username"
                value={account}
                onChange={(event) => setAccount(event.target.value)}
                placeholder="手机号 / 邮箱 / 工号"
              />
            </label>
            <label>
              <span>密码</span>
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="登录密码"
              />
            </label>
            <button className="primary wide" type="submit" disabled={props.busy}>
              {props.busy ? '正在登录…' : '登录'}
            </button>
          </form>
        )}

        <button type="button" className="text-button login-switch-server" onClick={props.onSwitchServer}>
          切换服务器
        </button>
      </div>
    </div>
  )
}
