import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { radioGroupKeyDown } from './radiogroup'
import { createPortal } from 'react-dom'
import type { DoctorReport, DoctorStatus, DesktopPreferences, DesktopPreferencesPatch, DesktopUpdateState, ServerInfo } from './desktop'
import { desktopBridge } from './desktop'
import type { EabClient, MeView, VoiceSettings } from './api'
import { deriveClientVerifier } from './auth'
import { ConfirmLayer } from './ConfirmLayer'
import { trapOverlayTab } from './overlayTrap'
import { Icon } from './Icons'
import { UserAvatar } from './UserAvatar'
import { useDelayedLoading } from './Skeleton'

type SettingsTab = 'account' | 'voice' | 'notifications' | 'client' | 'diagnostics'

const TAB_ORDER: SettingsTab[] = ['account', 'voice', 'notifications', 'client', 'diagnostics']
const TAB_STORAGE_KEY = 'eab.settings.tab'

const TAB_META: Record<SettingsTab, { label: string; icon: string }> = {
  account: { label: '账户', icon: 'compose' },
  voice: { label: '对话与语音', icon: 'chat' },
  notifications: { label: '通知', icon: 'clock' },
  client: { label: '客户端', icon: 'gear' },
  diagnostics: { label: '诊断', icon: 'alert' },
}

const DOCTOR_STATUS_LABEL: Record<DoctorStatus, string> = {
  ok: '通过',
  warn: '注意',
  fail: '失败',
  skip: '跳过',
}

const ROLE_LABEL: Record<string, string> = {
  employee: '员工',
  approver: '审批人',
  admin: '管理员',
  owner: '负责人',
  superadmin: '超级管理员',
  auditor: '审计员',
}

const SCOPE_LABEL: Record<string, string> = {
  company: '企业内',
  department: '本部门',
  self: '仅本人',
  all: '全企业',
}

function storedTab(): SettingsTab {
  try {
    const value = localStorage.getItem(TAB_STORAGE_KEY)
    return TAB_ORDER.includes(value as SettingsTab) ? value as SettingsTab : 'account'
  } catch {
    return 'account'
  }
}

function maskContact(value?: string | null) {
  const text = String(value || '').trim()
  if (!text) return '未绑定'
  if (text.includes('@')) {
    const [name, domain] = text.split('@')
    return `${name.slice(0, 1)}***@${domain}`
  }
  return text.length >= 7 ? `${text.slice(0, 3)}****${text.slice(-4)}` : text
}

function SettingRow({ title, value, control, disabled = false }: {
  title: string
  value?: string
  control: ReactNode
  disabled?: boolean
}) {
  return (
    <div className={`set-row${disabled ? ' is-disabled' : ''}`}>
      <div className="set-row-text">
        <strong>{title}</strong>
        {value && <small>{value}</small>}
      </div>
      <div className="set-row-control">{control}</div>
    </div>
  )
}

function Switch({ checked, disabled = false, label, onChange }: {
  checked: boolean
  disabled?: boolean
  label: string
  onChange: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`set-switch${checked ? ' is-on' : ''}`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  )
}

function SetSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className="set-skeleton" aria-hidden="true">
      {Array.from({ length: rows }, (_, index) => (
        <div className="set-skeleton-row" key={index}>
          <div>
            <span className="sk-line is-strong" style={{ width: index === 0 ? '34%' : `${42 - index * 3}%` }} />
            <span className="sk-line" style={{ width: `${64 - index * 4}%` }} />
          </div>
          <span className="sk-line" style={{ width: '62px' }} />
        </div>
      ))}
    </div>
  )
}

interface SettingsPanelProps {
  open: boolean
  server: ServerInfo | null
  personName: string
  personAvatarUrl?: string
  client: EabClient | null
  theme: 'light' | 'dark'
  onClose: () => void
  onTheme: (theme: 'light' | 'dark') => void
  onOpenServerSettings: () => void
  onOpenAdmin: () => void
  onLogout: () => void
  onSendModeChange?: (mode: 'queue' | 'interrupt') => void
  onVoiceChange?: (settings: VoiceSettings) => void
  update?: DesktopUpdateState | null
  onCheckUpdate?: () => void
  onOpenUpdate?: () => void
  queuedPending?: boolean
}

export function SettingsPanel(props: SettingsPanelProps) {
  const bridge = desktopBridge()
  const [tab, setTab] = useState<SettingsTab>(storedTab)
  const [me, setMe] = useState<MeView | null>(null)
  const [prefs, setPrefs] = useState<DesktopPreferences | null>(null)
  const [voice, setVoice] = useState<VoiceSettings | null>(null)
  const [meLoading, setMeLoading] = useState(false)
  const [prefsLoading, setPrefsLoading] = useState(false)
  const [voiceLoading, setVoiceLoading] = useState(false)
  const [savingKey, setSavingKey] = useState('')
  const [sendMode, setSendMode] = useState<'queue' | 'interrupt'>('queue')
  const sendModeRef = useRef<HTMLDivElement | null>(null)
  const speechModeRef = useRef<HTMLDivElement | null>(null)
  const voiceListRef = useRef<HTMLDivElement | null>(null)
  const [sendModeBusy, setSendModeBusy] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [passwordOpen, setPasswordOpen] = useState(false)
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [repeatPassword, setRepeatPassword] = useState('')
  const [passwordBusy, setPasswordBusy] = useState(false)
  const [passwordError, setPasswordError] = useState('')
  const [doctor, setDoctor] = useState<DoctorReport | null>(null)
  const [doctorBusy, setDoctorBusy] = useState(false)
  const [quietStart, setQuietStart] = useState('22:00')
  const [quietEnd, setQuietEnd] = useState('08:00')
  const [voiceBusyKey, setVoiceBusyKey] = useState('')
  const [previewBusy, setPreviewBusy] = useState('')
  const [voiceEditor, setVoiceEditor] = useState<{ id?: string; name: string; instructions: string } | null>(null)
  const [voiceEditorError, setVoiceEditorError] = useState('')
  const [voiceEditorBusy, setVoiceEditorBusy] = useState(false)
  const [deleteVoice, setDeleteVoice] = useState<{ id: string; name: string } | null>(null)
  const previewAudioRef = useRef<HTMLAudioElement | null>(null)
  const overlayTriggerRef = useRef<HTMLElement | null>(null)
  const passwordCardRef = useRef<HTMLDivElement | null>(null)
  const voiceCardRef = useRef<HTMLDivElement | null>(null)
  const overlayStateRef = useRef({ passwordOpen: false, passwordBusy: false, voiceEditor: false, voiceEditorBusy: false, deleteVoice: false })
  const prevOverlaysRef = useRef(false)

  const meSkeleton = useDelayedLoading(meLoading)
  const prefsSkeleton = useDelayedLoading(prefsLoading)
  const voiceSkeleton = useDelayedLoading(voiceLoading)
  const update = props.update || null
  const updateStatus = update?.status || 'idle'
  const updatePercent = Math.round((Number(update?.progress) || 0) * 100)
  const updateBusy = updateStatus === 'checking' || updateStatus === 'downloading' || updateStatus === 'installing'
  const updateHint = updateStatus === 'checking'
    ? '正在从当前 EAB 服务器检查更新…'
    : updateStatus === 'current'
      ? `已是最新版本${update?.current ? ` v${update.current}` : ''}`
      : updateStatus === 'available'
        ? `发现新版本 v${update?.latest || ''}，正在后台下载…`
        : updateStatus === 'downloading'
          ? `正在下载 v${update?.latest || ''} · ${updatePercent}%`
          : updateStatus === 'ready'
            ? `v${update?.latest || ''} 已下载完成，重启后自动安装`
            : updateStatus === 'installing'
              ? `正在安装 v${update?.latest || ''}；安装器会原地覆盖旧版本`
              : updateStatus === 'error'
                ? `更新失败：${update?.error || '请稍后重试'}`
                : updateStatus === 'unconfigured'
                  ? '尚未连接 EAB 服务器'
                  : `当前版本 v${update?.current || props.server?.version || '—'}，可从这里检查更新`

  useEffect(() => {
    if (!props.open) return
    setTab(storedTab())
    setNotice(null)
    let cancelled = false
    setMeLoading(Boolean(props.client))
    setPrefsLoading(Boolean(bridge))
    setVoiceLoading(Boolean(props.client))
    void Promise.allSettled([
      props.client?.me(),
      bridge?.getDesktopPreferences(),
      props.client?.voiceSettings(),
    ]).then((results) => {
      if (cancelled) return
      if (results[0].status === 'fulfilled' && results[0].value) {
        const value = results[0].value as MeView
        setMe(value)
        setSendMode(value.chatSendMode === 'interrupt' ? 'interrupt' : 'queue')
      }
      else if (results[0].status === 'rejected') {
        setNotice({ tone: 'error', text: `账户资料加载失败：${(results[0].reason as Error)?.message || '未知错误'}` })
      }
      if (results[1].status === 'fulfilled' && results[1].value) {
        const value = results[1].value as DesktopPreferences
        setPrefs(value)
        setQuietStart(value.quietHours?.start || '22:00')
        setQuietEnd(value.quietHours?.end || '08:00')
      } else if (results[1].status === 'rejected') {
        setNotice({ tone: 'error', text: `桌面偏好加载失败：${(results[1].reason as Error)?.message || '未知错误'}` })
      }
      if (results[2].status === 'fulfilled' && results[2].value) {
        setVoice(results[2].value as VoiceSettings)
      } else if (results[2].status === 'rejected') {
        setNotice({ tone: 'error', text: `语音设置加载失败：${(results[2].reason as Error)?.message || '未知错误'}` })
      }
      setMeLoading(false)
      setPrefsLoading(false)
      setVoiceLoading(false)
    })
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      // Esc 一次只收一层：确认层自己吞掉 Esc，音色设置 / 登录密码在这里收，
      // 二层都空着才收起整块设置面板。焦点在层外（比如刚点完触发按钮）时也能收。
      const overlay = overlayStateRef.current
      if (overlay.deleteVoice) return
      if (overlay.voiceEditor) {
        if (!overlay.voiceEditorBusy) setVoiceEditor(null)
        return
      }
      if (overlay.passwordOpen) {
        if (!overlay.passwordBusy) setPasswordOpen(false)
        return
      }
      props.onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      cancelled = true
      window.removeEventListener('keydown', onKey)
      previewAudioRef.current?.pause()
      previewAudioRef.current = null
    }
  }, [props.open, props.client, bridge])

  const overlaysOpen = Boolean(passwordOpen || voiceEditor || deleteVoice)
  overlayStateRef.current = {
    passwordOpen,
    passwordBusy,
    voiceEditor: Boolean(voiceEditor),
    voiceEditorBusy,
    deleteVoice: Boolean(deleteVoice),
  }

  // 二级浮层全部关掉之后，焦点回到打开它的那个控件；浮层还在时不动焦点。
  useEffect(() => {
    if (prevOverlaysRef.current && !overlaysOpen) {
      const trigger = overlayTriggerRef.current
      overlayTriggerRef.current = null
      if (trigger) {
        // 用 setTimeout 而不是 rAF：窗口在后台时 rAF 会被节流甚至不回调，焦点就丢在 body 上。
        setTimeout(() => {
          if (trigger.isConnected && !document.querySelector('.eab-dialog-layer')) trigger.focus()
        }, 0)
      }
    }
    prevOverlaysRef.current = overlaysOpen
  })

  const roles = me?.roles.length ? me.roles : []
  const capabilities = useMemo(() => me?.capabilities?.map((item) => item.label || item.id) || [], [me])

  if (!props.open) return null

  const selectTab = (next: SettingsTab) => {
    setTab(next)
    setNotice(null)
    try {
      localStorage.setItem(TAB_STORAGE_KEY, next)
    } catch {
      // 本地存储不可用时只影响上次页签记忆，不影响设置本身。
    }
  }

  const refreshPrefs = async (patch: DesktopPreferencesPatch, key: string) => {
    if (!bridge) {
      setNotice({ tone: 'error', text: '桌面桥不可用，无法保存本机偏好' })
      return
    }
    setSavingKey(key)
    setNotice(null)
    try {
      const next = await bridge.setDesktopPreferences(patch)
      setPrefs(next)
      setQuietStart(next.quietHours?.start || quietStart)
      setQuietEnd(next.quietHours?.end || quietEnd)
      setNotice({ tone: 'ok', text: '已保存到本机' })
    } catch (error) {
      setNotice({ tone: 'error', text: `保存失败：${(error as Error)?.message || '未知错误'}` })
    } finally {
      setSavingKey('')
    }
  }

  const applyVoiceSettings = (next: VoiceSettings) => {
    const merged: VoiceSettings = {
      ...next,
      speechAvailable: next.speechAvailable ?? voice?.speechAvailable ?? false,
      defaults: next.defaults ?? voice?.defaults,
    }
    setVoice(merged)
    props.onVoiceChange?.(merged)
  }

  const patchVoice = async (patch: { enabled?: boolean; activeVoiceId?: string; speechMode?: 'stream' | 'whole' }, key: string) => {
    if (!props.client) {
      setNotice({ tone: 'error', text: '登录会话不可用，请重新登录' })
      return
    }
    setVoiceBusyKey(key)
    setNotice(null)
    try {
      const next = await props.client.updateVoice(patch)
      applyVoiceSettings(next)
      setNotice({ tone: 'ok', text: '语音设置已保存' })
    } catch (error) {
      setNotice({ tone: 'error', text: `保存语音设置失败：${(error as Error)?.message || '未知错误'}` })
    } finally {
      setVoiceBusyKey('')
    }
  }

  /** 回复中再发消息：排队还是打断，存服务端 users.chat_send_mode，三端共用。 */
  const saveSendMode = async (mode: 'queue' | 'interrupt') => {
    if (!props.client || mode === sendMode) return
    setSendModeBusy(true)
    setNotice(null)
    try {
      const result = await props.client.setChatSendMode(mode)
      const next = result.chatSendMode === 'interrupt' ? 'interrupt' : 'queue'
      setSendMode(next)
      props.onSendModeChange?.(next)
      setNotice({ tone: 'ok', text: next === 'queue' ? '已改为排队发送' : '已改为立即打断' })
    } catch (error) {
      setNotice({ tone: 'error', text: `保存发送方式失败：${(error as Error)?.message || '未知错误'}` })
    } finally {
      setSendModeBusy(false)
    }
  }

  const previewVoice = async (key: string, voiceId?: string, instructions?: string) => {
    if (!props.client || !voice?.speechAvailable) return
    previewAudioRef.current?.pause()
    setPreviewBusy(key)
    setNotice(null)
    try {
      const clip = await props.client.previewVoice({ voiceId, instructions })
      const audio = new Audio(clip.audio)
      previewAudioRef.current = audio
      await audio.play()
      setNotice({ tone: 'ok', text: '正在播放试听' })
    } catch (error) {
      setNotice({ tone: 'error', text: `试听失败：${(error as Error)?.message || '未知错误'}` })
    } finally {
      setPreviewBusy('')
    }
  }

  const saveVoicePreset = async () => {
    if (!props.client || !voiceEditor) return
    setVoiceEditorError('')
    const name = voiceEditor.name.trim()
    const instructions = voiceEditor.instructions.trim()
    if (!name) {
      setVoiceEditorError('请填写音色名称')
      return
    }
    if (name.length > 40) {
      setVoiceEditorError('音色名称最多 40 个字')
      return
    }
    if (!instructions) {
      setVoiceEditorError('请填写声音描述')
      return
    }
    if (instructions.length > 200) {
      setVoiceEditorError('声音描述最多 200 个字')
      return
    }
    setVoiceEditorBusy(true)
    try {
      const next = voiceEditor.id
        ? await props.client.updateVoicePreset(voiceEditor.id, { name, instructions })
        : await props.client.createVoicePreset({ name, instructions })
      applyVoiceSettings(next)
      setVoiceEditor(null)
      setNotice({ tone: 'ok', text: voiceEditor.id ? '音色已更新' : '音色已创建并设为当前音色' })
    } catch (error) {
      setVoiceEditorError((error as Error)?.message || '保存音色失败')
    } finally {
      setVoiceEditorBusy(false)
    }
  }

  const confirmDeleteVoice = async () => {
    if (!props.client || !deleteVoice) return
    setVoiceBusyKey(`delete:${deleteVoice.id}`)
    try {
      const next = await props.client.deleteVoicePreset(deleteVoice.id)
      applyVoiceSettings(next)
      setDeleteVoice(null)
      setNotice({ tone: 'ok', text: '音色已删除' })
    } catch (error) {
      setNotice({ tone: 'error', text: `删除音色失败：${(error as Error)?.message || '未知错误'}` })
    } finally {
      setVoiceBusyKey('')
    }
  }

  const runDoctor = async (deep: boolean) => {
    if (!bridge) {
      setNotice({ tone: 'error', text: '桌面桥不可用，无法体检' })
      return
    }
    setDoctorBusy(true)
    setNotice(null)
    try {
      const report = await bridge.runDoctor({ sampleMs: deep ? 30_000 : 3_000 })
      setDoctor(report)
      setNotice({ tone: 'ok', text: report.overall === 'fail' ? '体检完成：有链路未通过，请按建议修复' : '体检完成' })
    } catch (error) {
      setNotice({ tone: 'error', text: `体检失败：${(error as Error)?.message || '未知错误'}` })
    } finally {
      setDoctorBusy(false)
    }
  }

  const openLogs = async () => {
    if (!bridge) return
    try {
      await bridge.openLogsDirectory()
      setNotice({ tone: 'ok', text: '已打开本机日志目录' })
    } catch (error) {
      setNotice({ tone: 'error', text: `打开日志目录失败：${(error as Error)?.message || '未知错误'}` })
    }
  }

  const exportDiagnostics = async () => {
    if (!bridge) return
    try {
      const result = await bridge.exportDiagnostics()
      if (result?.ok === false) {
        setNotice({ tone: 'error', text: result.path ? `导出失败：${result.path}` : '诊断包导出失败' })
        return
      }
      setNotice({ tone: 'ok', text: result?.path ? `诊断包已保存：${result.path}` : '诊断包已保存' })
    } catch (error) {
      setNotice({ tone: 'error', text: `导出诊断包失败：${(error as Error)?.message || '未知错误'}` })
    }
  }

  const copyDoctor = async () => {
    if (!doctor) return
    const text = [
      `EAB 桌面体检 ${doctor.generatedAt}`,
      `结论：${doctor.summary}`,
      ...doctor.checks.map((item) => `${item.title}：${DOCTOR_STATUS_LABEL[item.status]} - ${item.summary}${item.fix ? `｜建议：${item.fix}` : ''}`),
    ].join('\n')
    try {
      await navigator.clipboard.writeText(text)
      setNotice({ tone: 'ok', text: '体检结论已复制' })
    } catch {
      setNotice({ tone: 'error', text: '复制失败，请手动选择文本' })
    }
  }

  const submitPassword = async () => {
    setPasswordError('')
    if (!props.client) {
      setPasswordError('登录会话不可用，请重新登录')
      return
    }
    if (newPassword.length < 8) {
      setPasswordError('新密码至少 8 位')
      return
    }
    if (newPassword !== repeatPassword) {
      setPasswordError('两次输入的新密码不一致')
      return
    }
    setPasswordBusy(true)
    try {
      const oldVerifier = oldPassword ? await deriveClientVerifier(oldPassword) : ''
      const newVerifier = await deriveClientVerifier(newPassword)
      const result = await props.client.changePassword(oldVerifier, newVerifier)
      await bridge?.setClientSession(props.client.getToken())
      setPasswordOpen(false)
      setOldPassword('')
      setNewPassword('')
      setRepeatPassword('')
      setMe((value) => value ? { ...value, passwordConfigured: true } : value)
      setNotice({ tone: 'ok', text: result.firstSet ? '登录密码已设置' : '登录密码已更新，其他设备的会话已下线' })
    } catch (error) {
      setPasswordError((error as Error)?.message || '修改密码失败')
    } finally {
      setPasswordBusy(false)
    }
  }

  const version = props.server?.version || '—'

  return (
    <div className="settings-layer" role="dialog" aria-modal="true" aria-label="设置" onMouseDown={(event) => {
      if (event.target === event.currentTarget) props.onClose()
    }}>
      <section className="settings-panel">
        <aside className="settings-nav">
          <div className="settings-nav-head">
            <span className="settings-kicker">EAB DESKTOP</span>
            <h2>设置</h2>
          </div>
          <div className="settings-nav-person">
            <UserAvatar className="avatar" name={me?.person?.name || props.personName} src={props.personAvatarUrl} />
            <div>
              <strong>{me?.person?.name || props.personName || '已登录'}</strong>
              <small>{me?.person?.deptName || me?.company?.name || '企业成员'}</small>
            </div>
          </div>
          <nav aria-label="设置分类">
            {TAB_ORDER.map((key) => (
              <button type="button" key={key} className={tab === key ? 'is-active' : ''} onClick={() => selectTab(key)}>
                <Icon name={TAB_META[key].icon} />
                <span>{TAB_META[key].label}</span>
                {key === 'diagnostics' && doctor?.overall === 'fail' && <i className="set-nav-dot" aria-label="体检未通过" />}
              </button>
            ))}
          </nav>
          <footer className="settings-nav-foot">
            <span>EAB 企业智能体基座</span>
            <small>v{version} · {props.server?.platform || 'win32'} {props.server?.arch || 'x64'}</small>
          </footer>
        </aside>

        <div className="settings-body">
          <header className="settings-body-head">
            <h3>{TAB_META[tab].label}</h3>
            <button type="button" className="icon-button" aria-label="关闭设置" onClick={props.onClose}>
              <Icon name="close" />
            </button>
          </header>

          {notice && (
            <div className={`set-toast${notice.tone === 'error' ? ' is-error' : ''}`} role="status">
              <Icon name={notice.tone === 'error' ? 'alert' : 'check'} />
              <span>{notice.text}</span>
              <button type="button" aria-label="关闭提示" onClick={() => setNotice(null)}><Icon name="close" /></button>
            </div>
          )}

          <div className="settings-content">
            {tab === 'account' && (
              <>
                {meSkeleton ? <SetSkeleton rows={5} /> : (
                  <>
                    <section className="set-card set-profile">
                      <div className="set-profile-head">
                        <UserAvatar className="avatar is-large" name={me?.person?.name || props.personName} src={props.personAvatarUrl} />
                        <div>
                          <strong>{me?.person?.name || props.personName || '已登录成员'}</strong>
                          <small>{[me?.person?.deptName, me?.company?.name].filter(Boolean).join(' · ') || 'EAB 企业成员'}</small>
                          {roles.length > 0 && (
                            <div className="set-badges">{roles.map((role) => <i key={role}>{ROLE_LABEL[role] || role}</i>)}</div>
                          )}
                        </div>
                        <button type="button" className="settings-action" onClick={props.onOpenAdmin}>
                          <Icon name="grid" />管理后台
                        </button>
                      </div>
                      <dl className="set-facts">
                        <div><dt>登录账号</dt><dd>{me?.contact?.loginContact || me?.contact?.phoneMasked || me?.contact?.emailMasked || (me?.contact?.bound ? '钉钉账号' : '') || me?.person?.id || '未绑定'}</dd></div>
                        <div><dt>邮箱</dt><dd>{me?.contact?.emailMasked || maskContact(me?.contact?.email)}</dd></div>
                        <div><dt>手机</dt><dd>{me?.contact?.phoneMasked || maskContact(me?.contact?.mobile)}</dd></div>
                        <div><dt>数据范围</dt><dd>{me?.dataScope ? (SCOPE_LABEL[me.dataScope] || me.dataScope) : '按角色授权'}</dd></div>
                      </dl>
                    </section>

                    <section className="set-card">
                      <div className="set-card-head"><h4>登录安全</h4></div>
                      <SettingRow
                        title={me?.passwordConfigured ? '登录密码' : '设置登录密码'}
                        value={me?.passwordConfigured ? '已设置' : '未设置'}
                        control={<button type="button" className="settings-action" onClick={(event) => { overlayTriggerRef.current = event.currentTarget; setPasswordError(''); setPasswordOpen(true) }}><Icon name="compose" />{me?.passwordConfigured ? '修改密码' : '设置密码'}</button>}
                      />
                    </section>

                    <section className="set-card">
                      <div className="set-card-head"><h4>当前能力</h4><small>{capabilities.length ? `${capabilities.length} 项` : ''}</small></div>
                      {capabilities.length ? (
                        <div className="set-tags">{capabilities.map((item) => <i key={item}>{item}</i>)}</div>
                      ) : (
                        <p className="set-empty">无额外能力项</p>
                      )}
                    </section>

                    <section className="set-card is-danger-zone">
                      <SettingRow
                        title="退出登录"
                        control={<button type="button" className="settings-action is-danger" onClick={props.onLogout}><Icon name="exit" />退出</button>}
                      />
                    </section>
                  </>
                )}
              </>
            )}

            {tab === 'voice' && (
              <>
                {voiceSkeleton || !voice ? <SetSkeleton rows={6} /> : (
                  <>
                    <section className="set-card">
                      <div className="set-card-head"><h4>语音回复</h4></div>
                      <SettingRow
                        title="回复时自动朗读"
                        control={(
                          <label className={`set-switch${voice.enabled ? ' is-on' : ''}`}>
                            <input
                              type="checkbox"
                              checked={voice.enabled}
                              disabled={voiceBusyKey === 'enabled'}
                              onChange={(event) => void patchVoice({ enabled: event.target.checked }, 'enabled')}
                            />
                            <span />
                          </label>
                        )}
                      />
                      <div className="set-choice-block">
                        <div className="set-choice-head">
                          <strong>播报时机</strong>
                        </div>
                        <div className="set-segments" role="radiogroup" aria-label="播报时机" ref={speechModeRef} onKeyDown={(event) => radioGroupKeyDown(event, speechModeRef.current)}>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={voice.speechMode === 'stream'}
                            tabIndex={voice.speechMode === 'stream' ? 0 : -1}
                            className={voice.speechMode === 'stream' ? 'is-active' : ''}
                            disabled={!voice.enabled}
                            aria-disabled={!voice.enabled || voiceBusyKey === 'speechMode'}
                            onClick={() => { if (!voice.enabled || voiceBusyKey === 'speechMode') return; void patchVoice({ speechMode: 'stream' }, 'speechMode') }}
                          >
                            <Icon name="chat" />
                            <strong>边生成边播</strong>
                          </button>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={voice.speechMode === 'whole'}
                            tabIndex={voice.speechMode === 'whole' ? 0 : -1}
                            className={voice.speechMode === 'whole' ? 'is-active' : ''}
                            disabled={!voice.enabled}
                            aria-disabled={!voice.enabled || voiceBusyKey === 'speechMode'}
                            onClick={() => { if (!voice.enabled || voiceBusyKey === 'speechMode') return; void patchVoice({ speechMode: 'whole' }, 'speechMode') }}
                          >
                            <Icon name="layers" />
                            <strong>整段写完再播</strong>
                          </button>
                        </div>
                      </div>
                    </section>

                    <section className="set-card">
                      <div className="set-card-head">
                        <h4>我的音色{!voice.speechAvailable && <small>语音合成未配置</small>}</h4>
                        <button
                          type="button"
                          className="settings-action"
                          onClick={(event) => {
                            overlayTriggerRef.current = event.currentTarget
                            setVoiceEditorError('')
                            setVoiceEditor({ name: '', instructions: '' })
                          }}
                        >
                          <Icon name="plus" />新建音色
                        </button>
                      </div>
                      <div className="set-voice-list" role="radiogroup" aria-label="我的音色" ref={voiceListRef} onKeyDown={(event) => radioGroupKeyDown(event, voiceListRef.current)}>
                        {voice.voices.map((item) => (
                          <div className={`set-voice-row${item.active ? ' is-active' : ''}`} key={item.id}>
                            <button
                              type="button"
                              role="radio"
                              aria-checked={item.active}
                              tabIndex={item.active ? 0 : -1}
                              className="set-voice-main"
                              aria-disabled={voiceBusyKey === `active:${item.id}`}
                              onClick={() => { if (voiceBusyKey === `active:${item.id}`) return; void patchVoice({ activeVoiceId: item.id }, `active:${item.id}`) }}
                            >
                              <span className="set-voice-radio">{item.active && <Icon name="check" />}</span>
                              <div>
                                <strong>{item.name}{item.builtin && <i>内置</i>}</strong>
                                <small>{item.instructions}</small>
                              </div>
                            </button>
                            <div className="set-voice-actions">
                              <button
                                type="button"
                                className="settings-action"
                                disabled={!voice.speechAvailable || previewBusy === item.id}
                                onClick={() => void previewVoice(item.id, item.id, item.instructions)}
                              >
                                <Icon name="voice" />{previewBusy === item.id ? '合成中…' : '试听'}
                              </button>
                              {!item.builtin && (
                                <>
                                  <button
                                    type="button"
                                    className="settings-action"
                                    onClick={(event) => {
                                      overlayTriggerRef.current = event.currentTarget
                                      setVoiceEditorError('')
                                      setVoiceEditor({ id: item.id, name: item.name, instructions: item.instructions })
                                    }}
                                  >
                                    编辑
                                  </button>
                                  <button
                                    type="button"
                                    className="settings-action is-danger"
                                    onClick={(event) => { overlayTriggerRef.current = event.currentTarget; setDeleteVoice({ id: item.id, name: item.name }) }}
                                  >
                                    删除
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>

                    <section className="set-card">
                      <div className="set-card-head"><h4>回复中再发消息</h4></div>
                      <div className="set-choice-block">
                        <div className="set-segments" role="radiogroup" aria-label="回复中再发消息" ref={sendModeRef} onKeyDown={(event) => radioGroupKeyDown(event, sendModeRef.current)}>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={sendMode === 'queue'}
                            tabIndex={sendMode === 'queue' ? 0 : -1}
                            className={sendMode === 'queue' ? 'is-active' : ''}
                            aria-disabled={sendModeBusy}
                            onClick={() => { if (sendModeBusy) return; void saveSendMode('queue') }}
                          >
                            <Icon name="clock" />
                            <strong>排队发送</strong>
                          </button>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={sendMode === 'interrupt'}
                            tabIndex={sendMode === 'interrupt' ? 0 : -1}
                            className={sendMode === 'interrupt' ? 'is-active' : ''}
                            aria-disabled={sendModeBusy}
                            onClick={() => { if (sendModeBusy) return; void saveSendMode('interrupt') }}
                          >
                            <Icon name="stop" />
                            <strong>立即打断</strong>
                          </button>
                        </div>
                        {props.queuedPending && <p className="set-empty">1 条消息排队中</p>}
                      </div>
                    </section>
                  </>
                )}
              </>
            )}


            {tab === 'notifications' && (
              <>
                {prefsSkeleton || !prefs ? <SetSkeleton rows={6} /> : (
                  <>
                    <section className="set-card">
                      <div className="set-card-head"><h4>任务提醒</h4></div>
                      <SettingRow
                        title="接收任务通知"
                        control={<Switch label="接收任务通知" checked={prefs.taskNotifications} disabled={Boolean(savingKey)} onChange={(next) => void refreshPrefs({ taskNotifications: next }, 'taskNotifications')} />}
                      />
                      {(['done', 'failed', 'approval', 'clarify'] as const).map((key) => (
                        <SettingRow
                          key={key}
                          title={{ done: '任务完成', failed: '任务失败', approval: '等待审批', clarify: '等待澄清' }[key]}
                          disabled={!prefs.taskNotifications}
                          control={<Switch label={{ done: '任务完成提醒', failed: '任务失败提醒', approval: '等待审批提醒', clarify: '等待澄清提醒' }[key]} checked={prefs.notificationCategories[key]} disabled={!prefs.taskNotifications || Boolean(savingKey)} onChange={(next) => void refreshPrefs({ notificationCategories: { [key]: next } }, key)} />}
                        />
                      ))}
                      <SettingRow
                        title="提醒声音"
                        control={<Switch label="提醒声音" checked={prefs.notificationSound} disabled={Boolean(savingKey)} onChange={(next) => void refreshPrefs({ notificationSound: next }, 'notificationSound')} />}
                      />
                    </section>

                    <section className="set-card">
                      <div className="set-card-head"><h4>免打扰</h4></div>
                      <SettingRow
                        title="开启免打扰"
                        control={<Switch label="开启免打扰" checked={prefs.quietHours.enabled} disabled={Boolean(savingKey)} onChange={(next) => void refreshPrefs({ quietHours: { enabled: next } }, 'quietHours')} />}
                      />
                      <div className={`set-time-row${prefs.quietHours.enabled ? '' : ' is-disabled'}`}>
                        <label>开始时间<input type="time" value={quietStart} disabled={!prefs.quietHours.enabled || Boolean(savingKey)} onChange={(event) => setQuietStart(event.target.value)} onBlur={() => void refreshPrefs({ quietHours: { start: quietStart } }, 'quietStart')} /></label>
                        <span>至</span>
                        <label>结束时间<input type="time" value={quietEnd} disabled={!prefs.quietHours.enabled || Boolean(savingKey)} onChange={(event) => setQuietEnd(event.target.value)} onBlur={() => void refreshPrefs({ quietHours: { end: quietEnd } }, 'quietEnd')} /></label>
                      </div>
                    </section>
                  </>
                )}
              </>
            )}

            {tab === 'client' && (
              <>
                {prefsSkeleton || !prefs ? <SetSkeleton rows={7} /> : (
                  <>
                    <section className="set-card">
                      <div className="set-card-head"><h4>服务连接</h4><small>{props.server?.profile?.name || '当前环境'}</small></div>
                      <div className="set-server">
                        <Icon name="layers" />
                        <div>
                          <strong>{props.server?.profile?.name || 'EAB 服务'}</strong>
                          <small title={props.server?.serverUrl}>{props.server?.serverUrl || '尚未配置服务地址'}</small>
                        </div>
                        <button type="button" className="settings-action" onClick={props.onOpenServerSettings}><Icon name="gear" />切换</button>
                      </div>
                    </section>

                    <section className="set-card">
                      <div className="set-card-head"><h4>外观</h4></div>
                      <div className="settings-segment">
                        <button type="button" className={props.theme === 'light' ? 'is-active' : ''} onClick={() => props.onTheme('light')}><Icon name="sun" />浅色</button>
                        <button type="button" className={props.theme === 'dark' ? 'is-active' : ''} onClick={() => props.onTheme('dark')}><Icon name="moon" />深色</button>
                      </div>
                    </section>

                    <section className="set-card">
                      <div className="set-card-head"><h4>启动与唤回</h4></div>
                      <SettingRow
                        title="开机自动启动"
                        disabled={!prefs.launchAtLoginSupported}
                        control={<Switch label="开机自动启动" checked={prefs.launchAtLogin} disabled={!prefs.launchAtLoginSupported || Boolean(savingKey)} onChange={(next) => void refreshPrefs({ launchAtLogin: next }, 'launchAtLogin')} />}
                      />
                      <SettingRow
                        title="快捷唤回"
                        value={prefs.shortcut || 'Ctrl+Alt+E'}
                        control={<Switch label="快捷唤回" checked={prefs.globalShortcut} disabled={Boolean(savingKey)} onChange={(next) => void refreshPrefs({ globalShortcut: next }, 'globalShortcut')} />}
                      />
                      <SettingRow
                        title="关闭窗口时收进托盘"
                        control={<span className="set-status is-on"><Icon name="check" />固定开启</span>}
                      />
                    </section>

                    <section className="set-card">
                      <div className="set-card-head"><h4>本机能力</h4></div>
                      <SettingRow
                        title="终端完整继承环境变量"
                        control={<Switch label="终端完整继承环境变量" checked={prefs.terminalInheritEnv} disabled={Boolean(savingKey)} onChange={(next) => void refreshPrefs({ terminalInheritEnv: next }, 'terminalInheritEnv')} />}
                      />
                      <SettingRow
                        title="跨应用语音输入"
                        value={prefs.voiceHotkey || 'Ctrl+Alt+M'}
                        control={<Switch label="跨应用语音输入" checked={prefs.voiceInput} disabled={Boolean(savingKey)} onChange={(next) => void refreshPrefs({ voiceInput: next }, 'voiceInput')} />}
                      />
                    </section>

                    <section className="set-card">
                      <div className="set-card-head"><h4>管理</h4></div>
                      <SettingRow
                        title="打开管理后台"
                        control={<button type="button" className="settings-action" onClick={props.onOpenAdmin}><Icon name="grid" />打开</button>}
                      />
                    </section>
                  </>
                )}

                <section className="set-card">
                  <div className="set-card-head"><h4>桌面版本</h4></div>
                  <div className="set-update">
                    <span className={`set-update-icon is-${updateStatus}`}>
                      <Icon name={updateStatus === 'ready' ? 'check' : 'download'} />
                    </span>
                    <div>
                      <strong>v{update?.current || props.server?.version || '—'}</strong>
                      <small>{updateHint}</small>
                    </div>
                    {updateStatus === 'ready' || updateStatus === 'available' || updateStatus === 'downloading' || updateStatus === 'installing'
                      ? <button type="button" className="settings-action" disabled={updateStatus === 'installing'} onClick={props.onOpenUpdate}>{updateStatus === 'ready' ? '重启安装' : '查看进度'}</button>
                      : <button type="button" className="settings-action" disabled={updateBusy} onClick={props.onCheckUpdate}><Icon name="refresh" />{updateStatus === 'checking' ? '检查中…' : '检查更新'}</button>}
                  </div>
                  {(updateStatus === 'downloading' || updateStatus === 'installing') && (
                    <div className="set-update-bar" aria-hidden="true"><span style={{ width: `${updateStatus === 'installing' ? 100 : updatePercent}%` }} /></div>
                  )}
                </section>
              </>
            )}

            {tab === 'diagnostics' && (
              <>
                <section className="set-card">
                  <div className="set-card-head">
                    <h4>一键体检</h4>
                    <div className="set-doctor-actions">
                      <button type="button" className="settings-action" disabled={doctorBusy} onClick={() => void runDoctor(false)}>
                        <Icon name="refresh" />{doctorBusy ? '体检中…' : '快速体检'}
                      </button>
                      <button type="button" className="settings-action" disabled={doctorBusy} onClick={() => void runDoctor(true)}>
                        深度采样 30 秒
                      </button>
                    </div>
                  </div>
                  {doctorBusy && <div className="set-doctor-progress"><span /></div>}
                  {doctor ? (
                    <>
                      <div className={`set-doctor-summary is-${doctor.overall}`}>
                        <strong>{doctor.summary}</strong>
                        <small>{new Date(doctor.generatedAt).toLocaleString()} · 用时 {(doctor.durationMs / 1000).toFixed(1)}s</small>
                      </div>
                      <div className="set-doctor-list">
                        {doctor.checks.map((check) => (
                          <article className={`set-doctor-item is-${check.status}`} key={check.id}>
                            <span className="set-doctor-status">{DOCTOR_STATUS_LABEL[check.status]}</span>
                            <div>
                              <strong>{check.title}</strong>
                              <small>{check.summary}</small>
                              {check.details.length > 0 && <ul>{check.details.map((line, index) => <li key={index}>{line}</li>)}</ul>}
                              {check.fix && <p>建议：{check.fix}</p>}
                            </div>
                          </article>
                        ))}
                      </div>
                      <div className="set-doctor-foot">
                        <button type="button" className="settings-action" onClick={() => void copyDoctor()}><Icon name="copy" />复制结论</button>
                      </div>
                    </>
                  ) : (
                    <p className="set-empty">还没有体检记录</p>
                  )}
                </section>

                <section className="set-card">
                  <div className="set-card-head"><h4>运行环境</h4></div>
                  <dl className="set-facts is-compact">
                    <div><dt>客户端</dt><dd>v{version}</dd></div>
                    <div><dt>平台</dt><dd>{props.server?.platform || 'win32'} {props.server?.arch || 'x64'}</dd></div>
                    <div><dt>服务</dt><dd title={props.server?.serverUrl}>{props.server?.serverUrl || '未配置'}</dd></div>
                    <div><dt>体检时间</dt><dd>{doctor ? new Date(doctor.generatedAt).toLocaleString() : '尚未体检'}</dd></div>
                  </dl>
                  <div className="set-doctor-foot">
                    <button type="button" className="settings-action" onClick={() => void openLogs()}><Icon name="folder" />打开日志目录</button>
                    <button type="button" className="settings-action" onClick={() => void exportDiagnostics()}><Icon name="download" />导出诊断包</button>
                  </div>
                </section>
              </>
            )}
          </div>
        </div>
      </section>

      {passwordOpen && createPortal(
        <div className="eab-dialog-layer set-password-layer" role="dialog" aria-modal="true" aria-label="登录密码" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !passwordBusy) setPasswordOpen(false)
        }} onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            if (!passwordBusy) setPasswordOpen(false)
            return
          }
          // aria-modal 的层把 Tab 关在层里；提交中控件全禁用时不接管，避免锁死焦点。
          trapOverlayTab(event, passwordCardRef.current)
        }}>
          <div className="eab-dialog set-password-card" ref={passwordCardRef} onClick={(event) => event.stopPropagation()}>
            <header>
              <div>
                <h3>{me?.passwordConfigured ? '修改登录密码' : '设置登录密码'}</h3>
              </div>
              <button type="button" className="icon-button" aria-label="关闭" disabled={passwordBusy} onClick={() => setPasswordOpen(false)}><Icon name="close" /></button>
            </header>
            {me?.passwordConfigured && (
              <label className="set-field">当前密码
                <input type="password" autoComplete="current-password" autoFocus value={oldPassword} onChange={(event) => setOldPassword(event.target.value)} />
              </label>
            )}
            <label className="set-field">新密码
              <input type="password" autoComplete="new-password" autoFocus={!me?.passwordConfigured} value={newPassword} onChange={(event) => setNewPassword(event.target.value)} placeholder="至少 8 位" />
            </label>
            <label className="set-field">再输一次
              <input type="password" autoComplete="new-password" value={repeatPassword} onChange={(event) => setRepeatPassword(event.target.value)} />
            </label>
            {passwordError && <p className="set-form-error">{passwordError}</p>}
            <div className="set-password-actions">
              <button type="button" className="settings-action" disabled={passwordBusy} onClick={() => setPasswordOpen(false)}>取消</button>
              <button type="button" className="settings-action is-primary" disabled={passwordBusy} onClick={() => void submitPassword()}>{passwordBusy ? '保存中…' : '确认'}</button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {voiceEditor && createPortal(
        <div className="eab-dialog-layer set-password-layer" role="dialog" aria-modal="true" aria-label="音色设置" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !voiceEditorBusy) setVoiceEditor(null)
        }} onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            if (!voiceEditorBusy) setVoiceEditor(null)
            return
          }
          // aria-modal 的层把 Tab 关在层里；提交中控件全禁用时不接管，避免锁死焦点。
          trapOverlayTab(event, voiceCardRef.current)
        }}>
          <div className="eab-dialog set-password-card set-voice-editor" ref={voiceCardRef} onClick={(event) => event.stopPropagation()}>
            <header>
              <div>
                <h3>{voiceEditor.id ? '编辑音色' : '新建音色'}</h3>
              </div>
              <button type="button" className="icon-button" aria-label="关闭" disabled={voiceEditorBusy} onClick={() => setVoiceEditor(null)}><Icon name="close" /></button>
            </header>
            <label className="set-field">音色名称
              <input
                type="text"
                maxLength={40}
                autoFocus
                value={voiceEditor.name}
                placeholder="例如：稳重播报"
                onChange={(event) => setVoiceEditor((current) => current ? { ...current, name: event.target.value } : current)}
              />
            </label>
            <label className="set-field">声音描述
              <textarea
                maxLength={200}
                rows={4}
                value={voiceEditor.instructions}
                placeholder="例如：沉稳、清晰的中文男声，语速偏慢，适合正式汇报。"
                onChange={(event) => setVoiceEditor((current) => current ? { ...current, instructions: event.target.value } : current)}
              />
              <span className="set-field-count">{voiceEditor.instructions.length}/200</span>
            </label>
            {voiceEditorError && <p className="set-form-error">{voiceEditorError}</p>}
            <div className="set-password-actions">
              <button
                type="button"
                className="settings-action"
                disabled={!voice?.speechAvailable || previewBusy === 'editor' || voiceEditorBusy}
                onClick={() => void previewVoice('editor', voiceEditor.id, voiceEditor.instructions)}
              >
                <Icon name="voice" />{previewBusy === 'editor' ? '合成中…' : '试听这段描述'}
              </button>
              <span className="set-password-spacer" />
              <button type="button" className="settings-action" disabled={voiceEditorBusy} onClick={() => setVoiceEditor(null)}>取消</button>
              <button type="button" className="settings-action is-primary" disabled={voiceEditorBusy} onClick={() => void saveVoicePreset()}>{voiceEditorBusy ? '保存中…' : '保存'}</button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      <ConfirmLayer
        open={Boolean(deleteVoice)}
        title="删除这个音色？"
        message={deleteVoice ? `“${deleteVoice.name}”会从你的账号移除；如果它正在使用，会自动回到系统默认音色。` : ''}
        confirmLabel="删除"
        tone="danger"
        busy={Boolean(deleteVoice && voiceBusyKey === `delete:${deleteVoice.id}`)}
        onCancel={() => setDeleteVoice(null)}
        onConfirm={() => void confirmDeleteVoice()}
      />
    </div>
  )
}
