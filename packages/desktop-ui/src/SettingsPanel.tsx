import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { radioGroupKeyDown } from './radiogroup'
import { createPortal } from 'react-dom'
import type { DoctorReport, DoctorStatus, DesktopPreferences, DesktopPreferencesPatch, DesktopUpdateState, ServerInfo, CapabilityItem, CapabilityTrustKey, LocalToolInfo, VoiceModelStatus, VoiceModelProgress, ComputerControlState, VirtualDesktopProbe } from './desktop'
import { desktopBridge } from './desktop'
import type { EabClient, MeView, MemoryItemView, PermissionCurrentRoleView, VoiceSettings } from './api'
import { deriveClientVerifier } from './auth'
import { ConfirmLayer } from './ConfirmLayer'
import { trapOverlayTab } from './overlayTrap'
import { Icon } from './Icons'
import { UserAvatar } from './UserAvatar'
import { useDelayedLoading } from './Skeleton'

type SettingsTab = 'account' | 'voice' | 'notifications' | 'client' | 'local' | 'diagnostics'

const TAB_ORDER: SettingsTab[] = ['account', 'voice', 'notifications', 'client', 'local', 'diagnostics']
const TAB_STORAGE_KEY = 'eab.settings.tab'

/** 离线语音模型：只在桌面壳里存在，网页版靠 browserHost 的同一套通道。 */
type AsrModelStatus = VoiceModelStatus
type AsrProgress = VoiceModelProgress

/** 下载进度百分比：总量未知时不显示假数字。 */
function asrPercent(progress: AsrProgress | null): number {
  const total = Number(progress?.total || 0)
  const received = Number(progress?.received || 0)
  if (total <= 0) return 0
  return Math.min(100, Math.round((received / total) * 100))
}

const TAB_META: Record<SettingsTab, { label: string; icon: string }> = {
  account: { label: '账户', icon: 'user' },
  voice: { label: '对话与语音', icon: 'chat' },
  notifications: { label: '通知', icon: 'bell' },
  client: { label: '客户端', icon: 'monitor' },
  local: { label: '本地能力', icon: 'cube' },
  diagnostics: { label: '诊断', icon: 'pulse' },
}

const DOCTOR_STATUS_LABEL: Record<DoctorStatus, string> = {
  ok: '通过',
  warn: '注意',
  fail: '失败',
  skip: '跳过',
}

// 网页版 DOCTOR_OVERALL_TEXT（chat.js@44844）：徽标读的是整体结论，不是单项状态。
const DOCTOR_OVERALL_TEXT: Record<DoctorStatus, string> = {
  ok: '全部正常',
  warn: '有需要注意的项',
  fail: '有失败项',
  skip: '未检查',
}

const ROLE_LABEL: Record<string, string> = {
  employee: '员工',
  approver: '审批人',
  admin: '管理员',
  owner: '负责人',
  superadmin: '超级管理员',
  auditor: '审计员',
  member: '成员',
  company_admin: '企业管理员',
  company_sub_admin: '企业级子管理员',
  dept_admin: '部门管理员',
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

/** 虚拟桌面自检结论：可用 / 受限 / 不可用，加一句能看懂的原因。 */
function virtualDesktopView(state: VirtualDesktopProbe | null, busy: boolean): { label: string; tone: string; hint: string } {
  const base = '检测隐藏桌面、Explorer、UIA 与资源完整性'
  if (busy) return { label: '检测中…', tone: '', hint: base }
  if (!state) return { label: '未检测', tone: '', hint: base }
  const parts: string[] = []
  if (state.desktopOpen === true) parts.push('隐藏桌面已就绪')
  else if (state.desktopOpen === false && state.resources) parts.push(Object.values(state.resources).every(Boolean) ? '按需启动 · 资源齐全' : '打包资源缺失')
  if (state.explorerAvailable === true) parts.push('Explorer 可用')
  else if (state.explorerAvailable === false) parts.push('Explorer 不可用')
  if (state.uiaAvailable === true) parts.push('UIA 可用')
  else if (state.uiaAvailable === false) parts.push('UIA 不可用')
  if (typeof state.windowCount === 'number') parts.push(`当前 ${state.windowCount} 个窗口`)
  if (state.error) parts.push(state.error)
  // limits 第一句常常就是上面已经说过的那件事（比如「宿主未启动」），重复贴一遍反而看不懂。
  const limit = state.limits?.[0]
  const duplicated = limit && (limit.startsWith('宿主未启动') || parts.some((part) => limit.startsWith(part.split(' · ')[0])))
  if (limit && !duplicated) parts.push(limit)
  const hint = parts.join(' · ') || '未取到状态'
  if (state.ok === false) return { label: '不可用', tone: 'is-bad', hint }
  if (state.desktopOpen === true) {
    if (state.explorerAvailable === false || state.uiaAvailable === false) return { label: '受限', tone: '', hint }
    return { label: '可用', tone: 'is-ready', hint }
  }
  // 宿主平时不开：资源齐就是「按需启动」，不能读成能力受限。
  if (state.resources && Object.values(state.resources).every(Boolean)) return { label: '可用', tone: 'is-ready', hint }
  return { label: '受限', tone: '', hint }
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
  /** 管理后台入口按服务端权限露出：和网页版 /api/me/console-entry 同一个判定。 */
  canOpenAdmin?: boolean
  onLogout: () => void
  onSendModeChange?: (mode: 'queue' | 'interrupt') => void
  onVoiceChange?: (settings: VoiceSettings) => void
  update?: DesktopUpdateState | null
  onCheckUpdate?: () => void
  onOpenUpdate?: () => void
  queuedPending?: boolean
  /** 当前打开的对话：电脑接管「本次对话」按这个会话授权，和网页版同口径。 */
  sessionId?: string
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
  const voiceEnabledRef = useRef<HTMLDivElement | null>(null)
  const [sendModeBusy, setSendModeBusy] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  // 「个人设置」两行（对齐网页版 settings 的 我的记忆 / 我的权限）：都做成行内展开，点开才拉数据。
  const [memOpen, setMemOpen] = useState(false)
  const [memBusy, setMemBusy] = useState(false)
  const [memList, setMemList] = useState<MemoryItemView[]>([])
  const [memTouched, setMemTouched] = useState(false)
  const [permOpen, setPermOpen] = useState(false)
  const [permBusy, setPermBusy] = useState(false)
  const [permRoles, setPermRoles] = useState<PermissionCurrentRoleView[]>([])
  const [permTouched, setPermTouched] = useState(false)
  // 本地能力包（网页版设置「本地能力」组）：列表/根目录/开发密钥都来自桌面壳，进客户端页才读。
  const [capLoaded, setCapLoaded] = useState(false)
  const [capBusy, setCapBusy] = useState('')
  const [capItems, setCapItems] = useState<CapabilityItem[]>([])
  const [capError, setCapError] = useState('')
  const [devKey, setDevKey] = useState('')
  // 试跑与「最近一次运行」：和网页版 cap-log-wrap 一样，事件流累积成一段日志，默认收起。
  const [capLog, setCapLog] = useState<{ id: string; state: string; lines: string[] }>({ id: '', state: '', lines: [] })
  const [capLogOpen, setCapLogOpen] = useState(false)
  const [trustKeys, setTrustKeys] = useState<CapabilityTrustKey[]>([])
  // 网页版「随客户端自带」组的数据源就是桌面壳的本机工具清单，同一份数据，只是换了展示位置。
  const [bundledTools, setBundledTools] = useState<LocalToolInfo[]>([])
  const [passwordOpen, setPasswordOpen] = useState(false)
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [repeatPassword, setRepeatPassword] = useState('')
  const [passwordBusy, setPasswordBusy] = useState(false)
  const [passwordError, setPasswordError] = useState('')
  // 登录账号绑定：手机 / 邮箱 / 身份证号都能当账号，改任何一项都要当前密码确认（网页版同口径）
  const [contactOpen, setContactOpen] = useState(false)
  const [contactBusy, setContactBusy] = useState(false)
  const [contactError, setContactError] = useState('')
  const [contactPhone, setContactPhone] = useState('')
  const [contactEmail, setContactEmail] = useState('')
  const [contactNational, setContactNational] = useState('')
  const [contactPassword, setContactPassword] = useState('')
  const [contactCode, setContactCode] = useState('')
  const [contactClear, setContactClear] = useState({ phone: false, email: false, nationalId: false })
  const [contactCodeBusy, setContactCodeBusy] = useState(false)
  const [contactCodeLeft, setContactCodeLeft] = useState(0)
  const [doctor, setDoctor] = useState<DoctorReport | null>(null)
  const [doctorBusy, setDoctorBusy] = useState(false)
  // 电脑接管 / 高危操作确认 / 虚拟桌面：本机状态只问主进程；允许远程执行是服务端设备授权。
  const [computer, setComputer] = useState<ComputerControlState | null>(null)
  const [computerBusy, setComputerBusy] = useState('')
  const [vdProbe, setVdProbe] = useState<VirtualDesktopProbe | null>(null)
  const [vdBusy, setVdBusy] = useState(false)
  const [memory, setMemory] = useState<{ enabled: boolean; count: number; bytes: number } | null>(null)
  const [memoryBusy, setMemoryBusy] = useState('')
  const [remoteExec, setRemoteExec] = useState<boolean | null>(null)
  const [remoteExecBusy, setRemoteExecBusy] = useState(false)
  // 网页版进「诊断」页自动跑一次快速体检（chat.js@44802-44805），用户不用先点按钮才知道状态。
  // runner 用 ref 承接：effect 必须注册在「面板未打开就早退」之前，hook 顺序才稳定。
  const doctorRunnerRef = useRef<(deep: boolean) => void>(() => {})
  useEffect(() => {
    if (!props.open || tab !== 'diagnostics') return
    if (doctor || doctorBusy) return
    doctorRunnerRef.current(false)
    // 只在进页或重新打开面板时触发一次；doctor / doctorBusy 是判断条件，不作为依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, props.open])
  const [quietStart, setQuietStart] = useState('22:00')
  const [quietEnd, setQuietEnd] = useState('08:00')
  const [voiceBusyKey, setVoiceBusyKey] = useState('')
  const [previewBusy, setPreviewBusy] = useState('')
  // 播报总开关：与手机端顶栏那颗喇叭同一键（eab.speech.auto），默认关，只看本轮起效
  const [autoSpeak, setAutoSpeakState] = useState(() => {
    try { return localStorage.getItem('eab.speech.auto') === '1' } catch { return false }
  })
  const setAutoSpeak = (on: boolean) => {
    setAutoSpeakState(on)
    try { localStorage.setItem('eab.speech.auto', on ? '1' : '0') } catch { /* 存不进去就按关处理 */ }
  }
  const [voiceEditor, setVoiceEditor] = useState<{ id?: string; name: string; instructions: string } | null>(null)
  const [voiceEditorError, setVoiceEditorError] = useState('')
  const [voiceEditorBusy, setVoiceEditorBusy] = useState(false)
  const [deleteVoice, setDeleteVoice] = useState<{ id: string; name: string } | null>(null)
  const [voiceSheet, setVoiceSheet] = useState(false)
  const [voicePick, setVoicePick] = useState('default')
  // D276 端侧离线语音：模型状态只问主进程（voiceModelStatus），进度靠主进程推。
  const [asrModel, setAsrModel] = useState<AsrModelStatus | null>(null)
  const [asrProgress, setAsrProgress] = useState<AsrProgress | null>(null)
  const [asrBusy, setAsrBusy] = useState(false)
  const [asrMode, setAsrMode] = useState<'download' | 'import' | null>(null)
  // 进「对话与语音」页才问一次主进程，之后只由进度事件推动，不轮询。
  useEffect(() => {
    if (!props.open || tab !== 'voice') return
    const bridge = desktopBridge()
    if (!bridge?.voiceModelStatus) return
    let alive = true
    const load = async () => {
      try {
        const status = await bridge.voiceModelStatus?.()
        if (alive && status) setAsrModel(status)
      } catch {
        if (alive) setAsrModel(null)
      }
    }
    void load()
    const off = bridge.onVoiceModelProgress?.((payload) => {
      if (!alive) return
      setAsrProgress(payload || null)
      if (payload?.phase === 'done' || payload?.phase === 'error') void load()
    })
    // 唤醒在后台断了（麦克风被拔、模型坏了）要当场告诉用户，而不是开关还亮着
    const offWake = bridge.onWakeError?.((payload) => {
      if (!alive) return
      const message = String(payload?.message || '').trim()
      if (!message) return
      setNotice({ tone: 'error', text: `语音唤醒已停止：${message}` })
      void bridge.getDesktopPreferences?.().then((next) => alive && setPrefs(next)).catch(() => undefined)
    })
    return () => {
      alive = false
      off?.()
      offWake?.()
    }
  }, [props.open, tab])

  // 进「客户端」页才读接管与远程执行；接管状态本机改完会广播，跟着重读一次。
  useEffect(() => {
    if (!props.open || tab !== 'client') return
    const bridge = desktopBridge()
    if (!bridge?.getComputerControl) return
    let alive = true
    const load = async () => {
      try {
        const state = await bridge.getComputerControl?.(props.sessionId || '')
        if (alive && state) setComputer(state)
      } catch {
        if (alive) setComputer(null)
      }
    }
    void load()
    const off = bridge.onComputerControlChanged?.(() => void load())
    return () => {
      alive = false
      off?.()
    }
  }, [props.open, tab, props.sessionId])

  // 进「客户端」页跑一次只读自检：宿主没开就只核对资源，不新起桌面。
  useEffect(() => {
    if (!props.open || tab !== 'client') return
    const bridge = desktopBridge()
    if (!bridge?.getComputerMemory) return
    let alive = true
    void bridge.getComputerMemory()
      .then((state) => {
        if (!alive || !state) return
        setMemory({ enabled: state.enabled !== false, count: Number(state.count) || 0, bytes: Number(state.bytes) || 0 })
      })
      .catch(() => {
        if (alive) setMemory(null)
      })
    return () => {
      alive = false
    }
  }, [props.open, tab])

  useEffect(() => {
    if (!props.open || tab !== 'client' || vdProbe || vdBusy) return
    void runVdProbe()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open, tab])

  // 允许远程执行读服务端设备授权；读不到（老服务端 / 没设备标识）就把这行收起来，和网页版同口径。
  useEffect(() => {
    if (!props.open || tab !== 'client') return
    const bridge = desktopBridge()
    const client = props.client
    if (!bridge?.getDesktopInfo || !client) return
    let alive = true
    void (async () => {
      try {
        const info = await bridge.getDesktopInfo()
        const deviceId = String((info as { deviceId?: string })?.deviceId || '').trim()
        if (!deviceId) {
          if (alive) setRemoteExec(null)
          return
        }
        const state = await client.getRemoteExec(deviceId)
        if (alive) setRemoteExec(state?.state?.enabled === true)
      } catch {
        if (alive) setRemoteExec(null)
      }
    })()
    return () => {
      alive = false
    }
  }, [props.open, tab, props.client])

  async function saveComputerMode(mode: 'off' | 'session' | 'always') {
    const bridge = desktopBridge()
    if (!bridge?.setComputerControl || computerBusy) return
    setComputerBusy('mode')
    try {
      const next = await bridge.setComputerControl({ mode, sessionId: props.sessionId || '' })
      if (next) setComputer(next)
      setNotice({ tone: 'ok', text: mode === 'off' ? '已关闭电脑接管' : mode === 'always' ? '已开启电脑接管：始终允许' : '已为当前对话开启电脑接管' })
    } catch (error) {
      setNotice({ tone: 'error', text: `电脑接管没生效：${(error as Error).message || '桌面端未响应'}` })
    } finally {
      setComputerBusy('')
    }
  }

  async function saveComputerConfirm(next: boolean) {
    const bridge = desktopBridge()
    if (!bridge?.setComputerControl || computerBusy) return
    setComputerBusy('confirm')
    try {
      // 只改确认档，不动接管档位：mode 沿用当前值，session 档会顺手续期，无害。
      const state = await bridge.setComputerControl({ mode: computer?.mode || 'off', sessionId: props.sessionId || '', confirmSensitive: next })
      if (state) setComputer(state)
      setNotice({ tone: 'ok', text: next ? '高危操作会先弹窗确认' : '高危操作不再确认' })
    } catch (error) {
      setNotice({ tone: 'error', text: `设置没生效：${(error as Error).message || '桌面端未响应'}` })
    } finally {
      setComputerBusy('')
    }
  }

  async function runVdProbe(options: { deep?: boolean } = {}) {
    const bridge = desktopBridge()
    if (!bridge?.virtualDesktopProbe || vdBusy) return
    setVdBusy(true)
    try {
      setVdProbe(await bridge.virtualDesktopProbe(options.deep ? { deep: true } : undefined))
    } catch (error) {
      setVdProbe({ ok: false, error: String((error as Error).message || '检测失败') })
    } finally {
      setVdBusy(false)
    }
  }

  async function saveMemory(enabled: boolean) {
    const bridge = desktopBridge()
    if (!bridge?.setComputerMemory || memoryBusy) return
    setMemoryBusy('toggle')
    try {
      const result = await bridge.setComputerMemory({ enabled })
      setMemory({ enabled: result?.enabled !== false, count: Number(result?.stats?.count) || 0, bytes: Number(result?.stats?.bytes) || 0 })
      setNotice({ tone: 'ok', text: enabled ? '已开启电脑记忆' : '已关闭电脑记忆并清空记录' })
    } catch (error) {
      setNotice({ tone: 'error', text: `电脑记忆没生效：${(error as Error).message || '桌面端未响应'}` })
    } finally {
      setMemoryBusy('')
    }
  }

  async function clearMemory() {
    const bridge = desktopBridge()
    if (!bridge?.clearComputerMemory || memoryBusy) return
    setMemoryBusy('clear')
    try {
      const result = await bridge.clearComputerMemory()
      setMemory((prev) => ({ enabled: prev?.enabled !== false, count: Number(result?.stats?.count) || 0, bytes: Number(result?.stats?.bytes) || 0 }))
      setNotice({ tone: 'ok', text: '已清空电脑记忆' })
    } catch (error) {
      setNotice({ tone: 'error', text: `清空失败：${(error as Error).message || '桌面端未响应'}` })
    } finally {
      setMemoryBusy('')
    }
  }

  async function saveRemoteExec(enabled: boolean) {
    const bridge = desktopBridge()
    const client = props.client
    if (!bridge?.getDesktopInfo || !client || remoteExecBusy) return
    setRemoteExecBusy(true)
    try {
      const info = await bridge.getDesktopInfo()
      const deviceId = String((info as { deviceId?: string })?.deviceId || '').trim()
      if (!deviceId) throw new Error('这台设备还没有设备标识')
      try {
        const data = await client.setRemoteExec(deviceId, enabled)
        setRemoteExec(data?.state?.enabled === true)
        setNotice({ tone: 'ok', text: enabled ? '已允许远程执行' : '已关闭远程执行，绑定关系保留' })
      } catch (error) {
        setNotice({ tone: 'error', text: `设置没生效：${(error as Error).message || '服务端未响应'}` })
        // 失败时按服务端真实状态回落，别让开关停在用户以为的那一档。
        const state = await client.getRemoteExec(deviceId).catch(() => null)
        if (state) setRemoteExec(state.state?.enabled === true)
      }
    } catch (error) {
      setNotice({ tone: 'error', text: `设置没生效：${(error as Error).message || '服务端未响应'}` })
    } finally {
      setRemoteExecBusy(false)
    }
  }

  // 分段控件的当前档：session 授权过期后网页版按「关闭」显示，这里同口径。
  const computerCurrent: 'off' | 'session' | 'always' = computer?.mode === 'session' && !computer.enabled ? 'off' : (computer?.mode || 'off')
  const vdView = virtualDesktopView(vdProbe, vdBusy)
  const asrStage = asrProgress && asrProgress.phase && !['done', 'error'].includes(asrProgress.phase) ? asrProgress : null
  const asrHint = asrStage
    ? asrStage.phase === 'verify'
      ? asrMode === 'import'
        ? '正在校验模型包'
        : '下载完成，正在校验'
      : asrStage.phase === 'extract'
        ? '校验通过，正在解包'
        : `下载中 ${asrPercent(asrStage)}%${Number(asrStage.total) > 0 ? ` · ${Math.round(Number(asrStage.received) / 1048576)}/${Math.round(Number(asrStage.total) / 1048576)}MB` : ''}`
    : asrModel?.present
      ? `已装 ${asrModel.sizeMb || 0} MB：说话时优先离线识别，音频不出这台机器`
      : `装好中文识别模型（约 ${asrModel?.expectedMb || 74}MB）后，没联网也能用 Ctrl+Alt+M 说话`
  async function installAsrModel() {
    const bridge = desktopBridge()
    if (!bridge?.voiceModelDownload || asrBusy) return
    setAsrBusy(true)
    setAsrMode('download')
    setAsrProgress({ phase: 'download', received: 0, total: 0 })
    try {
      const result = await bridge.voiceModelDownload()
      if (result?.status) setAsrModel(result.status)
      if (result?.ok === false) setNotice({ tone: 'error', text: String(result.error || '模型下载失败') })
      else setNotice({ tone: 'ok', text: '离线语音模型已装好，下次说话就不用联网了' })
    } catch (error) {
      setNotice({ tone: 'error', text: (error as Error)?.message || '模型下载失败' })
    } finally {
      setAsrBusy(false)
      setAsrMode(null)
      setAsrProgress(null)
    }
  }
  // 下不动 GitHub 的机器（内网、限速）可以直接选一个本地的 tar.bz2，校验仍只认官方 SHA256
  async function importAsrModel() {
    const bridge = desktopBridge()
    if (!bridge?.voiceModelImport || asrBusy) return
    setAsrBusy(true)
    setAsrMode('import')
    try {
      const result = await bridge.voiceModelImport()
      if (result?.canceled) return
      if (result?.status) setAsrModel(result.status)
      if (result?.ok === false) setNotice({ tone: 'error', text: String(result.error || '模型包导入失败') })
      else setNotice({ tone: 'ok', text: '离线语音模型已装好，下次说话就不用联网了' })
    } catch (error) {
      setNotice({ tone: 'error', text: (error as Error)?.message || '模型包导入失败' })
    } finally {
      setAsrBusy(false)
      setAsrMode(null)
      setAsrProgress(null)
    }
  }
  async function removeAsrModel() {
    const bridge = desktopBridge()
    if (!bridge?.voiceModelRemove || asrBusy) return
    setAsrBusy(true)
    try {
      const result = await bridge.voiceModelRemove()
      if (result?.status) setAsrModel(result.status)
      if (result?.ok === false) setNotice({ tone: 'error', text: String(result.error || '删除失败') })
      else setNotice({ tone: 'ok', text: '已删除离线语音模型，恢复走服务端识别' })
    } catch (error) {
      setNotice({ tone: 'error', text: (error as Error)?.message || '删除失败' })
    } finally {
      setAsrBusy(false)
    }
  }
  // 唤醒词就是账号里的助手名字，没配名字才退回 EAB
  const wakeWord = (prefs?.wakeName || '').trim() || 'EAB'
  const wakeHint = !asrModel?.present
    ? '先装好离线语音模型，才能离线唤醒'
    : prefs?.voiceWake
      ? `说“${wakeWord}”即可开始语音对话；唤醒期间会持续使用麦克风${prefs.wakeActive === false ? '（当前没在听）' : ''}`
      : `开启后说“${wakeWord}”即可开始语音对话`
  // 唤醒要真能听见才算开成功：主进程起来后复查一次，麦克风打不开就退回关闭并说明原因
  async function enableWake() {
    const bridge = desktopBridge()
    if (!bridge?.setDesktopPreferences || savingKey) return
    setSavingKey('voiceWake')
    setNotice(null)
    try {
      const next = await bridge.setDesktopPreferences({ voiceWake: true })
      setPrefs(next)
      await new Promise((resolve) => window.setTimeout(resolve, 1500))
      const status = await bridge.wakeStatus?.()
      if (status && status.active === false) {
        const reason = status.error || '语音唤醒没有启动，检查麦克风权限后重试'
        const reverted = await bridge.setDesktopPreferences({ voiceWake: false })
        setPrefs(reverted)
        setNotice({ tone: 'error', text: `未开启语音唤醒：${reason}` })
      } else {
        setNotice({ tone: 'ok', text: `已开启语音唤醒，说“${wakeWord}”开始对话` })
      }
    } catch (error) {
      setNotice({ tone: 'error', text: `保存失败：${(error as Error)?.message || '未知错误'}` })
    } finally {
      setSavingKey('')
    }
  }
  const previewAudioRef = useRef<HTMLAudioElement | null>(null)
  const overlayTriggerRef = useRef<HTMLElement | null>(null)
  const passwordCardRef = useRef<HTMLDivElement | null>(null)
  const contactCardRef = useRef<HTMLDivElement | null>(null)
  const voiceCardRef = useRef<HTMLDivElement | null>(null)
  const voiceSheetCardRef = useRef<HTMLDivElement | null>(null)
  const overlayStateRef = useRef({ contactOpen: false, contactBusy: false, passwordOpen: false, passwordBusy: false, voiceEditor: false, voiceEditorBusy: false, deleteVoice: false, voiceSheet: false })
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
      if (overlay.voiceSheet) {
        setVoiceSheet(false)
        return
      }
      if (overlay.passwordOpen) {
        if (!overlay.passwordBusy) setPasswordOpen(false)
        return
      }
      if (overlay.contactOpen) {
        if (!overlay.contactBusy) setContactOpen(false)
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

  // 验证码重发倒计时只在本地数秒，真正的频率限制在服务端
  useEffect(() => {
    if (contactCodeLeft <= 0) return
    const timer = window.setTimeout(() => setContactCodeLeft((left) => (left > 0 ? left - 1 : 0)), 1000)
    return () => window.clearTimeout(timer)
  }, [contactCodeLeft])

  // 本地能力包：进「客户端」页读一次；导入/卸载后重读，状态都落在这张卡里。
  const loadCapabilities = async () => {
    const host = desktopBridge()
    if (!host?.capabilityList) {
      setCapError('当前桌面壳不支持能力包')
      setCapLoaded(true)
      return
    }
    const payload = await host.capabilityList().catch(() => null)
    if (!payload || payload.ok === false) {
      setCapError(payload?.error?.message || '读取能力包列表失败')
      setCapItems([])
    } else {
      setCapError('')
      setCapItems(payload.data?.items || [])
    }
    if (host.capabilityTrustList) {
      const trust = await host.capabilityTrustList().catch(() => null)
      if (trust && trust.ok !== false) setTrustKeys(trust.data?.keys || [])
    }
    if (host.localTools) {
      const tools = await host.localTools().catch(() => null)
      if (tools && tools.ok !== false) setBundledTools(tools.data?.tools || [])
    }
    setCapLoaded(true)
  }

  // 试跑输出：桌面壳在运行过程中发事件，这里只负责按行累积；实例订阅一次，随设置面板关闭解绑。
  useEffect(() => {
    const host = desktopBridge()
    if (!host?.onCapabilityEvent) return
    const off = host.onCapabilityEvent((payload) => {
      const line = String(payload?.line ?? (payload as unknown as { text?: string })?.text ?? '').trim()
      if (!line) return
      setCapLog((prev) => ({ ...prev, lines: [...prev.lines, line].slice(-200) }))
    })
    return () => off()
  }, [])

  useEffect(() => {
    if (!props.open || tab !== 'local' || capLoaded) return
    void loadCapabilities()
  }, [props.open, tab, capLoaded])

  const installCapability = async () => {
    const host = desktopBridge()
    if (!host?.capabilityInstall || capBusy) return
    setCapBusy('install')
    const payload = await host.capabilityInstall({}).catch(() => null)
    setCapBusy('')
    if (!payload || payload.ok === false) {
      if (payload?.error?.code !== 'EAB_CANCELED') setNotice({ tone: 'error', text: payload?.error?.message || '能力包没装上' })
    } else {
      setNotice({ tone: 'ok', text: `${payload.data?.name || payload.data?.id || '能力包'} ${payload.data?.activeVersion || ''} 已装好`.trim() })
    }
    await loadCapabilities()
  }

  const removeCapability = async (item: CapabilityItem) => {
    const host = desktopBridge()
    if (!host?.capabilityRemove || capBusy) return
    setCapBusy(item.id)
    const payload = await host.capabilityRemove(item.id).catch(() => null)
    setCapBusy('')
    if (!payload || payload.ok === false) {
      setNotice({ tone: 'error', text: payload?.error?.message || '卸载失败' })
      // 网页版卸载失败也往「最近一次运行」里追一行 ✕，任务面板不弹第二套提示
      setCapLog((prev) => ({ ...prev, lines: [...prev.lines, `✕ ${payload?.error?.message || '卸载失败'}`] }))
      setCapLogOpen(true)
    } else {
      setNotice({ tone: 'ok', text: `${item.name || item.id} 已卸载` })
      setCapLog((prev) => ({ ...prev, lines: [...prev.lines, `✔ 已卸载 ${item.name || item.id}`] }))
      setCapLogOpen(true)
    }
    await loadCapabilities()
  }

  const showDevKey = async () => {
    if (devKey) { setDevKey(''); return }
    const host = desktopBridge()
    if (!host?.capabilityDevKey) {
      setNotice({ tone: 'error', text: '当前桌面壳不提供开发密钥' })
      return
    }
    const payload = await host.capabilityDevKey().catch(() => null)
    const key = payload?.data?.publicKey || ''
    if (!key) setNotice({ tone: 'error', text: payload?.error?.message || '读不到开发密钥' })
    else setDevKey(key)
  }

  const runCapability = async (item: CapabilityItem) => {
    const host = desktopBridge()
    if (!host?.capabilityRun || capBusy) return
    setCapBusy(item.id)
    setCapLogOpen(true)
    setCapLog({ id: item.id, state: '跑着…', lines: [`▸ ${item.name || item.id} ${item.activeVersion || ''} 开始运行`.trim()] })
    const payload = await host.capabilityRun({ id: item.id, args: [] }).catch(() => null)
    setCapBusy('')
    const run = (payload?.data || {}) as {
      code?: number
      durationMs?: number
      containment?: string
      timedOut?: boolean
      ok?: boolean
      error?: string
      result?: unknown
      stderr?: string
      swept?: number
    }
    // 桥层自己出错（没装过、入口文件坏了）才走这条；进程跑起来但退出码非零时 data 仍然带着完整结果，
    // 不能当成桥层失败丢掉，否则退出码、耗时、stderr 全都看不见。
    if (!payload || (!payload.data && payload.ok === false)) {
      const message = payload?.error?.message || '运行失败'
      setCapLog((prev) => ({ ...prev, state: '失败', lines: [...prev.lines, `✕ ${message}`] }))
      return
    }
    const stderrTail = (run.stderr || '').trim()
    const tail = [
      `▸ 退出 ${run.code ?? '-'} · ${run.durationMs ?? '-'}ms · ${run.containment || '-'}${run.swept ? ` · 清掉 ${run.swept} 个残留` : ''}`,
      ...(run.timedOut ? ['✕ 超时，已收口'] : []),
      ...(run.result !== undefined ? [`结果 ${JSON.stringify(run.result).slice(0, 600)}`] : []),
      ...(run.error ? [`✕ ${run.error}`] : []),
      ...(stderrTail ? [`✕ stderr ${stderrTail.slice(0, 600)}`] : []),
    ]
    setCapLog((prev) => ({ ...prev, state: `${run.ok ? '成功' : '失败'} · ${run.durationMs ?? '-'}ms`, lines: [...prev.lines, ...tail] }))
  }

  const importTrustKey = async () => {
    const host = desktopBridge()
    if (!host?.capabilityTrustAdd || capBusy) return
    setCapBusy('trust')
    const payload = await host.capabilityTrustAdd({}).catch(() => null)
    setCapBusy('')
    if (!payload || payload.ok === false) {
      if (payload?.error?.code !== 'EAB_CANCELED') setNotice({ tone: 'error', text: payload?.error?.message || '公钥没导入' })
    } else {
      setNotice({ tone: 'ok', text: `${payload.data?.key?.label || '企业公钥'} 已信任` })
      await loadCapabilities()
    }
  }

  const removeTrustKey = async (key: CapabilityTrustKey) => {
    const host = desktopBridge()
    if (!host?.capabilityTrustRemove || capBusy) return
    setCapBusy(`trust:${key.id}`)
    const payload = await host.capabilityTrustRemove(key.id).catch(() => null)
    setCapBusy('')
    if (!payload || payload.ok === false) setNotice({ tone: 'error', text: payload?.error?.message || '取消信任失败' })
    else {
      setNotice({ tone: 'ok', text: `${key.label || key.id} 已不再信任` })
      setCapLog((prev) => ({ ...prev, lines: [...prev.lines, `✔ 已不再信任 ${key.label || key.id}`] }))
      setCapLogOpen(true)
    }
    await loadCapabilities()
  }

  // 网页版「信任的发布者」只列本地导入的公钥，官方内置那把根本不出现在列表里。
  const localTrustKeys = useMemo(() => trustKeys.filter((key) => !key.builtin), [trustKeys])

  const overlaysOpen = Boolean(contactOpen || passwordOpen || voiceEditor || deleteVoice || voiceSheet)
  overlayStateRef.current = {
    contactOpen,
    contactBusy,
    passwordOpen,
    passwordBusy,
    voiceEditor: Boolean(voiceEditor),
    voiceEditorBusy,
    deleteVoice: Boolean(deleteVoice),
    voiceSheet,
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
  // 网页版「我的音色」只是一行（em 显示当前音色），音色清单在弹层里选，所以这里只算展示文案。
  const activeVoice = voice?.voices.find((item) => item.id === voice.activeVoiceId) || null
  const activeVoiceLabel = !activeVoice || activeVoice.builtin ? '系统默认' : `我的声音 · ${activeVoice.name}`
  const customVoices = (voice?.voices || []).filter((item) => !item.builtin)
  const defaultVoice = voice?.voices.find((item) => item.builtin) || null

  // 我的记忆：点开才拉，失败落在行内文案里，不额外弹提示。
  const toggleMemories = () => {
    if (memOpen) {
      setMemOpen(false)
      return
    }
    setMemOpen(true)
    if (memTouched || !props.client) return
    setMemBusy(true)
    void props.client.memories('active')
      .then((result) => { setMemList(result.memories || []); setMemTouched(true) })
      .catch(() => { setMemList([]); setMemTouched(true) })
      .finally(() => setMemBusy(false))
  }

  // 我的权限：角色 + 生效权限点数量，同一套 permissionConfig 数据源，避免和「当前能力」口径打架。
  const togglePermissions = () => {
    if (permOpen) {
      setPermOpen(false)
      return
    }
    setPermOpen(true)
    if (permTouched || !props.client) return
    setPermBusy(true)
    void props.client.permissionConfig()
      .then((config) => {
        setPermRoles(config.currentRoles || [])
        setPermTouched(true)
      })
      .catch(() => { setPermRoles([]); setPermTouched(true) })
      .finally(() => setPermBusy(false))
  }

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

  /** 音色弹层照网页版 voice-modal：里面先挑，点「保存」才写回服务端。 */
  const saveVoicePick = async () => {
    if (!voice) return
    if (voicePick !== voice.activeVoiceId) await patchVoice({ activeVoiceId: voicePick }, 'active')
    setVoiceSheet(false)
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
      setVoicePick('default')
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
  doctorRunnerRef.current = runDoctor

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

  // 网页版进「诊断」页自动跑一次快速体检（chat.js@44802-44805），用户不用先点按钮才知道状态。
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

  // 登录账号：网页版是独立行 + 弹层（chat.js showLoginAccountModal），桌面端同一套字段与校验。
  const openContact = () => {
    if (me?.passwordConfigured !== true) {
      setNotice({ tone: 'error', text: '请先设置登录密码，再绑定登录账号' })
      return
    }
    setContactPhone('')
    setContactEmail('')
    setContactNational('')
    setContactPassword('')
    setContactCode('')
    setContactClear({ phone: false, email: false, nationalId: false })
    setContactCodeLeft(0)
    setContactError('')
    setContactOpen(true)
  }

  const sendContactCode = async () => {
    if (!props.client || contactCodeBusy) return
    const email = contactEmail.trim()
    if (!email) {
      setContactError('请先填写要绑定的邮箱')
      return
    }
    setContactCodeBusy(true)
    setContactError('')
    try {
      await props.client.sendEmailCode(email)
      setContactCodeLeft(60)
    } catch (error) {
      setContactError((error as Error)?.message || '验证码发送失败，请重试')
    } finally {
      setContactCodeBusy(false)
    }
  }

  const submitContact = async () => {
    if (!props.client || contactBusy) return
    if (!contactPassword) {
      setContactError('请输入当前登录密码')
      return
    }
    const email = contactEmail.trim()
    if (email && !contactCode.trim()) {
      setContactError('请输入邮箱验证码')
      return
    }
    setContactBusy(true)
    setContactError('')
    try {
      const payload: Parameters<NonNullable<typeof props.client>['saveContact']>[0] = {
        verifier: await deriveClientVerifier(contactPassword),
      }
      if (contactClear.phone) payload.clearPhone = true
      else if (contactPhone.trim()) payload.phone = contactPhone.trim()
      if (contactClear.email) payload.clearEmail = true
      else if (email) payload.email = email
      if (contactClear.nationalId) payload.clearNationalId = true
      else if (contactNational.trim()) payload.nationalId = contactNational.trim()
      if (payload.email) await props.client.verifyEmailCode(payload.email, contactCode.trim())
      const saved = await props.client.saveContact(payload)
      setMe((value) => (value ? { ...value, contact: { ...(value.contact || {}), ...saved.contact } } : value))
      setContactOpen(false)
      setNotice({ tone: 'ok', text: '登录账号已更新' })
    } catch (error) {
      setContactError((error as Error)?.message || '保存失败，请稍后重试')
    } finally {
      setContactBusy(false)
    }
  }

  // 体检文案照网页版 renderDoctor / renderDesktopDoctor（chat.js@44870-44966）：徽标读整体结论，标题读整体状态，
  // 副行是「时间 体检 · 用时 Ns · 结论」，内存采样单独一行小字，不混进六项结论里。
  const doctorHeadline = doctorBusy
    ? '正在检查这台机器'
    : !doctor
      ? '一键检查这条链路是否正常'
      : doctor.overall === 'ok'
        ? '这台机器状态正常'
        : doctor.overall === 'fail'
          ? '有链路是断的'
          : '能用，但有需要注意的地方'
  const doctorHeadlineHint = doctorBusy
    ? '六项检查并行跑，内存采样结束后出结论'
    : !doctor
      ? '服务、桌面桥、浏览器、终端、Office、代理，六项逐条给结论'
      : `${new Date(doctor.generatedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 体检 · 用时 ${Math.max(1, Math.round((doctor.durationMs || 0) / 1000))}s · ${doctor.summary}`
  const doctorMemory = doctor?.memory as Record<string, unknown> | undefined
  const doctorMemoryLine = doctorMemory && typeof doctorMemory.windowMs === 'number'
    ? (() => {
        const num = (key: string) => Number(doctorMemory[key]) || 0
        const growth = num('growthMb')
        return `内存采样 ${Math.round(num('windowMs') / 1000)}s：${num('firstTotalMb')}MB → ${num('lastTotalMb')}MB（峰值 ${num('maxTotalMb')}MB · ${num('processes')} 个进程${growth > 30 ? ` · 增长 ${growth}MB` : ''}）`
      })()
    : ''

  // 已绑定的登录标识按网页版口径拼一行（完整号码只在服务端，前端只拿掩码）
  const contactParts = [
    me?.contact?.phoneMasked ? `手机 ${me.contact.phoneMasked}` : '',
    me?.contact?.emailMasked ? `邮箱 ${me.contact.emailMasked}` : '',
    me?.contact?.nationalIdMasked ? `身份证 ${me.contact.nationalIdMasked}` : '',
  ].filter(Boolean)
  const contactSummary = contactParts.length
    ? contactParts.join(' · ')
    : me?.contact?.bound ? '钉钉账号' : '未绑定'

  return (
    <div className="settings-stage" role="dialog" aria-modal="true" aria-label="设置">
      <header className="settings-head">
        <button type="button" className="settings-back" onClick={props.onClose}>
          <Icon name="back" />返回对话
        </button>
        <div className="settings-head-title">设置</div>
      </header>
      <div className="settings-main">
      <aside className="settings-nav">
        <nav aria-label="设置分类">
            {TAB_ORDER.map((key) => (
              <button type="button" key={key} className={tab === key ? 'is-active' : ''} onClick={() => selectTab(key)}>
                <Icon name={TAB_META[key].icon} />
                <span>{TAB_META[key].label}</span>
                {key === 'diagnostics' && doctor?.overall === 'fail' && <i className="set-nav-dot" aria-label="体检未通过" />}
              </button>
            ))}
          </nav>
        </aside>

        <div className="settings-body">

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
                        {props.canOpenAdmin && (
                          <button type="button" className="settings-action" onClick={props.onOpenAdmin}>
                            <Icon name="grid" />管理后台
                          </button>
                        )}
                      </div>
                      <dl className="set-facts">
                        <div><dt>登录账号</dt><dd>{me?.contact?.loginContact || me?.contact?.phoneMasked || me?.contact?.emailMasked || (me?.contact?.bound ? '钉钉账号' : '') || me?.person?.id || '未绑定'}</dd></div>
                        <div><dt>邮箱</dt><dd>{me?.contact?.emailMasked || maskContact(me?.contact?.email)}</dd></div>
                        <div><dt>手机</dt><dd>{me?.contact?.phoneMasked || maskContact(me?.contact?.mobile)}</dd></div>
                        <div><dt>数据范围</dt><dd>{me?.dataScope ? (SCOPE_LABEL[me.dataScope] || me.dataScope) : '按角色授权'}</dd></div>
                      </dl>
                    </section>

                    <section className="set-card">
                      <div className="set-card-head"><h4>个人设置</h4></div>
                      <SettingRow
                        title="我的记忆"
                        value={memBusy ? '读取中…' : memOpen ? `${memList.length} 条生效中` : '偏好、事实与结论'}
                        control={<button type="button" className="settings-action" onClick={toggleMemories}>{memOpen ? '收起' : '查看'}</button>}
                      />
                      {memOpen ? (
                        memBusy ? null : memList.length === 0 ? (
                          <p className="set-empty">还没有记忆</p>
                        ) : (
                          <div className="set-memory-list">
                            {memList.map((item) => (
                              <div key={item.id} className="set-memory-row">
                                <i className="set-memory-type">{item.memoryTypeLabel || item.memoryType}</i>
                                <span className="set-memory-text">{item.content}</span>
                                <small className="set-memory-meta">
                                  {item.scopeType === 'company' ? '企业' : item.scopeType === 'dept' ? '部门' : '本人'} · {new Date(item.createdAt).toLocaleDateString()}
                                </small>
                              </div>
                            ))}
                          </div>
                        )
                      ) : null}
                      <SettingRow
                        title="我的权限"
                        value={permBusy ? '读取中…' : permOpen ? `${permRoles.length} 个角色生效` : roles.map((role) => ROLE_LABEL[role] || role).join(' · ') || '按角色授权'}
                        control={<button type="button" className="settings-action" onClick={togglePermissions}>{permOpen ? '收起' : '查看'}</button>}
                      />
                      {permOpen && !permBusy ? (
                        <>
                          {permRoles.length === 0 ? <p className="set-empty">暂无可查的角色策略</p> : (
                            <div className="set-perm-list">
                              {permRoles.map((role) => (
                                <div key={role.code} className="set-perm-row">
                                  <strong>{role.name || ROLE_LABEL[role.code] || role.code}</strong>
                                  <small>{role.policy ? `${role.policy.maxLevels} 级审批 · 超时 ${role.policy.timeoutHours}h` : '未挂审批策略'}</small>
                                </div>
                              ))}
                            </div>
                          )}
                          {capabilities.length > 0 ? (
                            <div className="set-tags">{capabilities.map((item) => <i key={item}>{item}</i>)}</div>
                          ) : null}
                        </>
                      ) : null}
                    </section>

                    <section className="set-card">
                      <div className="set-card-head"><h4>账号安全</h4></div>
                      <SettingRow
                        title="登录账号"
                        value={contactSummary}
                        control={<button type="button" className="settings-action" onClick={(event) => { overlayTriggerRef.current = event.currentTarget; openContact() }}><Icon name="compose" />{contactParts.length ? '修改' : '绑定'}</button>}
                      />
                      <SettingRow
                        title={me?.passwordConfigured ? '登录密码' : '设置登录密码'}
                        value={me?.passwordConfigured ? '已设置' : '未设置'}
                        control={<button type="button" className="settings-action" onClick={(event) => { overlayTriggerRef.current = event.currentTarget; setPasswordError(''); setPasswordOpen(true) }}><Icon name="compose" />{me?.passwordConfigured ? '修改密码' : '设置密码'}</button>}
                      />
                    </section>

                    <section className="set-card is-danger-zone">
                      <div className="set-card-head"><h4>会话</h4></div>
                      <SettingRow
                        title="退出登录"
                        value="结束当前设备的登录会话，回到登录页"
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
                      <div className="set-card-head"><h4>对话</h4></div>
                      <SettingRow
                        title="回复中再发消息"
                        value={sendMode === 'queue' ? '排队：当前回复结束后，再按顺序发送' : '打断：新消息立刻中止当前回答，直接开始新一轮'}
                        control={(
                          <div className="set-segments" role="radiogroup" aria-label="回复中再发消息" ref={sendModeRef} onKeyDown={(event) => radioGroupKeyDown(event, sendModeRef.current)}>
                            <button type="button" role="radio" aria-checked={sendMode === 'queue'} tabIndex={sendMode === 'queue' ? 0 : -1} className={sendMode === 'queue' ? 'is-active' : ''} aria-disabled={sendModeBusy} onClick={() => { if (sendModeBusy) return; void saveSendMode('queue') }}>排队</button>
                            <button type="button" role="radio" aria-checked={sendMode === 'interrupt'} tabIndex={sendMode === 'interrupt' ? 0 : -1} className={sendMode === 'interrupt' ? 'is-active' : ''} aria-disabled={sendModeBusy} onClick={() => { if (sendModeBusy) return; void saveSendMode('interrupt') }}>打断</button>
                          </div>
                        )}
                      />
                    </section>

                    <section className="set-card">
                      <div className="set-card-head"><h4>语音</h4></div>
                      <SettingRow
                        title="语音回复"
                        value={!voice.speechAvailable ? '还没有配置语音合成模型，暂时只回复文字' : voice.enabled ? '输入区的语音对话按钮可用' : '已关闭：输入区的语音对话按钮会隐藏，只回复文字'}
                        control={(
                          <div className="set-segments" role="radiogroup" aria-label="语音回复" ref={voiceEnabledRef} onKeyDown={(event) => radioGroupKeyDown(event, voiceEnabledRef.current)}>
                            <button type="button" role="radio" aria-checked={voice.enabled} tabIndex={voice.enabled ? 0 : -1} className={voice.enabled ? 'is-active' : ''} aria-disabled={voiceBusyKey === 'enabled'} onClick={() => { if (voiceBusyKey === 'enabled' || voice.enabled) return; void patchVoice({ enabled: true }, 'enabled') }}>开启</button>
                            <button type="button" role="radio" aria-checked={!voice.enabled} tabIndex={voice.enabled ? -1 : 0} className={voice.enabled ? '' : 'is-active'} aria-disabled={voiceBusyKey === 'enabled'} onClick={() => { if (voiceBusyKey === 'enabled' || !voice.enabled) return; void patchVoice({ enabled: false }, 'enabled') }}>关闭</button>
                          </div>
                        )}
                      />
                      <SettingRow
                        title="播报时机"
                        value={voice.speechMode === 'whole' ? '整段播报：回答写完后一次性合成再播' : '边生成边播：第一句说完就开口'}
                        control={(
                          <div className="set-segments" role="radiogroup" aria-label="播报时机" ref={speechModeRef} onKeyDown={(event) => radioGroupKeyDown(event, speechModeRef.current)}>
                            <button type="button" role="radio" aria-checked={voice.speechMode !== 'whole'} tabIndex={voice.speechMode !== 'whole' ? 0 : -1} className={voice.speechMode !== 'whole' ? 'is-active' : ''} aria-disabled={voiceBusyKey === 'speechMode'} onClick={() => { if (voiceBusyKey === 'speechMode' || voice.speechMode !== 'whole') return; void patchVoice({ speechMode: 'stream' }, 'speechMode') }}>边生成边播</button>
                            <button type="button" role="radio" aria-checked={voice.speechMode === 'whole'} tabIndex={voice.speechMode === 'whole' ? 0 : -1} className={voice.speechMode === 'whole' ? 'is-active' : ''} aria-disabled={voiceBusyKey === 'speechMode'} onClick={() => { if (voiceBusyKey === 'speechMode' || voice.speechMode === 'whole') return; void patchVoice({ speechMode: 'whole' }, 'speechMode') }}>整段播报</button>
                          </div>
                        )}
                      />
                      <SettingRow
                        title="自动播报"
                        value={autoSpeak ? '每轮回答写完后自动念出来' : '只在点消息上的朗读时念'}
                        control={(
                          <div className="set-segments" role="group" aria-label="自动播报">
                            <button type="button" aria-pressed={!autoSpeak} className={autoSpeak ? '' : 'is-active'} onClick={() => setAutoSpeak(false)}>关闭</button>
                            <button type="button" aria-pressed={autoSpeak} className={autoSpeak ? 'is-active' : ''} onClick={() => setAutoSpeak(true)}>开启</button>
                          </div>
                        )}
                      />
                      <SettingRow
                        title="语音唤醒"
                        value={wakeHint}
                        control={(
                          <div className="set-segments" role="group" aria-label="语音唤醒">
                            <button type="button" aria-pressed={Boolean(prefs?.voiceWake)} className={prefs?.voiceWake ? 'is-active' : ''} disabled={!prefs || Boolean(savingKey) || !asrModel?.present} onClick={() => void enableWake()}>开启</button>
                            <button type="button" aria-pressed={!prefs?.voiceWake} className={prefs?.voiceWake ? '' : 'is-active'} disabled={!prefs || Boolean(savingKey) || !asrModel?.present} onClick={() => void refreshPrefs({ voiceWake: false }, 'voiceWake')}>关闭</button>
                          </div>
                        )}
                      />
                      <SettingRow
                        title="唤醒后"
                        value={prefs?.wakeAction === 'input'
                          ? '只做语音输入：说完写进当前输入框'
                          : '直接进语音对话：说完会自动发送、回答自动播报'}
                        control={(
                          <div className="set-segments" role="group" aria-label="唤醒后">
                            <button type="button" aria-pressed={prefs?.wakeAction !== 'input'} className={prefs?.wakeAction !== 'input' ? 'is-active' : ''} disabled={!prefs || Boolean(savingKey)} onClick={() => { if (prefs?.wakeAction === 'conversation') return; void refreshPrefs({ wakeAction: 'conversation' }, 'wakeAction') }}>语音对话</button>
                            <button type="button" aria-pressed={prefs?.wakeAction === 'input'} className={prefs?.wakeAction === 'input' ? 'is-active' : ''} disabled={!prefs || Boolean(savingKey)} onClick={() => { if (prefs?.wakeAction === 'input') return; void refreshPrefs({ wakeAction: 'input' }, 'wakeAction') }}>语音输入</button>
                          </div>
                        )}
                      />
                      <SettingRow
                        title="播报分段"
                        value={prefs?.speechSegmentMode === 'short'
                          ? '短句优先：长句按停顿再切，开口最快'
                          : prefs?.speechSegmentMode === 'sentence'
                            ? '整句优先：按整句合成，语气最连贯'
                            : '首句短：第一段切短先出声，之后按整句'}
                        control={(
                          <div className="set-segments" role="group" aria-label="播报分段">
                            <button type="button" aria-pressed={prefs?.speechSegmentMode === 'short'} className={prefs?.speechSegmentMode === 'short' ? 'is-active' : ''} disabled={!prefs || Boolean(savingKey)} onClick={() => { if (prefs?.speechSegmentMode === 'short') return; void refreshPrefs({ speechSegmentMode: 'short' }, 'speechSegmentMode') }}>短句</button>
                            <button type="button" aria-pressed={prefs?.speechSegmentMode !== 'short' && prefs?.speechSegmentMode !== 'sentence'} className={prefs?.speechSegmentMode !== 'short' && prefs?.speechSegmentMode !== 'sentence' ? 'is-active' : ''} disabled={!prefs || Boolean(savingKey)} onClick={() => { if (prefs?.speechSegmentMode === 'hybrid' || (!prefs?.speechSegmentMode)) return; void refreshPrefs({ speechSegmentMode: 'hybrid' }, 'speechSegmentMode') }}>首句短</button>
                            <button type="button" aria-pressed={prefs?.speechSegmentMode === 'sentence'} className={prefs?.speechSegmentMode === 'sentence' ? 'is-active' : ''} disabled={!prefs || Boolean(savingKey)} onClick={() => { if (prefs?.speechSegmentMode === 'sentence') return; void refreshPrefs({ speechSegmentMode: 'sentence' }, 'speechSegmentMode') }}>整句</button>
                          </div>
                        )}
                      />
                      <SettingRow
                        title="语音半句早动作"
                        value={asrModel?.present ? '' : '需先装离线语音模型'}
                        control={(
                          <div className="set-segments" role="group" aria-label="语音半句早动作">
                            <button type="button" aria-pressed={!prefs?.voiceEarlyAction} className={prefs?.voiceEarlyAction ? '' : 'is-active'} disabled={!prefs || Boolean(savingKey) || !asrModel?.present} onClick={() => void refreshPrefs({ voiceEarlyAction: false }, 'voiceEarlyAction')}>关闭</button>
                            <button type="button" aria-pressed={Boolean(prefs?.voiceEarlyAction)} className={prefs?.voiceEarlyAction ? 'is-active' : ''} disabled={!prefs || Boolean(savingKey) || !asrModel?.present} onClick={() => void refreshPrefs({ voiceEarlyAction: true }, 'voiceEarlyAction')}>开启</button>
                          </div>
                        )}
                      />
                      <SettingRow
                        title="跨应用语音输入"
                        value="按下 Ctrl+Alt+M 说话，说完再按一次，文字直接写进当前输入框"
                        control={(
                          <div className="set-segments" role="group" aria-label="跨应用语音输入">
                            <button type="button" aria-pressed={!prefs?.voiceInput} className={prefs?.voiceInput ? '' : 'is-active'} disabled={!prefs || Boolean(savingKey)} onClick={() => void refreshPrefs({ voiceInput: false }, 'voiceInput')}>关闭</button>
                            <button type="button" aria-pressed={Boolean(prefs?.voiceInput)} className={prefs?.voiceInput ? 'is-active' : ''} disabled={!prefs || Boolean(savingKey)} onClick={() => void refreshPrefs({ voiceInput: true }, 'voiceInput')}>开启</button>
                          </div>
                        )}
                      />
                      <SettingRow
                        title="离线语音模型"
                        value={asrHint}
                        control={(
                          // 装好之后只剩「删除」有意义，下载中两个都不给点；这里直接按状态渲染，
                          // 不用 hidden——分段按钮的 display 会把 hidden 覆盖掉。
                          <div className="set-segments" role="group" aria-label="离线语音模型">
                            {!asrModel?.present && (
                              <button type="button" disabled={asrBusy} onClick={() => void installAsrModel()}>
                                {asrStage && asrMode === 'download' ? '下载中' : '下载'}
                              </button>
                            )}
                            {!asrModel?.present && (
                              <button type="button" disabled={asrBusy} onClick={() => void importAsrModel()}>
                                {asrStage && asrMode === 'import' ? '导入中' : '导入'}
                              </button>
                            )}
                            {asrModel?.present && !asrStage && (
                              <button type="button" disabled={asrBusy} onClick={() => void removeAsrModel()}>
                                删除
                              </button>
                            )}
                          </div>
                        )}
                      />
                      <button
                        type="button"
                        className="set-row is-button"
                        onClick={(event) => { overlayTriggerRef.current = event.currentTarget; setVoicePick(voice.activeVoiceId); setVoiceSheet(true) }}
                      >
                        <div className="set-row-text">
                          <strong>我的音色</strong>
                          <em>{activeVoiceLabel}</em>
                        </div>
                      </button>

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
                      <div className="set-card-head"><h4>通知</h4></div>
                      <SettingRow
                        title="任务提醒"
                        value="窗口在后台时，任务完成、未完成、待审批或需要补充信息会发出系统通知"
                        control={(
                          <div className="set-segments" role="group" aria-label="任务提醒">
                            <button type="button" aria-pressed={!prefs.taskNotifications} className={prefs.taskNotifications ? '' : 'is-active'} disabled={Boolean(savingKey)} onClick={() => void refreshPrefs({ taskNotifications: false }, 'taskNotifications')}>关闭</button>
                            <button type="button" aria-pressed={prefs.taskNotifications} className={prefs.taskNotifications ? 'is-active' : ''} disabled={Boolean(savingKey)} onClick={() => void refreshPrefs({ taskNotifications: true }, 'taskNotifications')}>开启</button>
                          </div>
                        )}
                      />
                      <SettingRow
                        title="提醒范围"
                        value="选择哪些情况需要弹出系统通知"
                        control={(
                          <div className="set-cat-toggles" role="group" aria-label="提醒范围">
                            {([['done', '完成'], ['failed', '未完成'], ['approval', '审批'], ['clarify', '补充信息']] as const).map(([key, label]) => (
                              <button
                                key={key}
                                type="button"
                                aria-pressed={prefs.notificationCategories[key]}
                                className={prefs.notificationCategories[key] ? 'is-active' : ''}
                                disabled={!prefs.taskNotifications || Boolean(savingKey)}
                                onClick={() => void refreshPrefs({ notificationCategories: { [key]: !prefs.notificationCategories[key] } }, key)}
                              >{label}</button>
                            ))}
                          </div>
                        )}
                      />
                      <SettingRow
                        title="提醒声音"
                        value="系统通知弹出时播放默认提示音"
                        control={(
                          <div className="set-segments" role="group" aria-label="提醒声音">
                            <button type="button" aria-pressed={!prefs.notificationSound} className={prefs.notificationSound ? '' : 'is-active'} disabled={Boolean(savingKey)} onClick={() => void refreshPrefs({ notificationSound: false }, 'notificationSound')}>静音</button>
                            <button type="button" aria-pressed={prefs.notificationSound} className={prefs.notificationSound ? 'is-active' : ''} disabled={Boolean(savingKey)} onClick={() => void refreshPrefs({ notificationSound: true }, 'notificationSound')}>响铃</button>
                          </div>
                        )}
                      />
                      <SettingRow
                        title="免打扰"
                        value="免打扰时段内不弹完成、失败和补充信息提醒"
                        control={(
                          <div className="set-segments" role="group" aria-label="免打扰">
                            <button type="button" aria-pressed={!prefs.quietHours.enabled} className={prefs.quietHours.enabled ? '' : 'is-active'} disabled={Boolean(savingKey)} onClick={() => void refreshPrefs({ quietHours: { enabled: false } }, 'quietHours')}>关闭</button>
                            <button type="button" aria-pressed={prefs.quietHours.enabled} className={prefs.quietHours.enabled ? 'is-active' : ''} disabled={Boolean(savingKey)} onClick={() => void refreshPrefs({ quietHours: { enabled: true } }, 'quietHours')}>开启</button>
                          </div>
                        )}
                      />
                      {prefs.quietHours.enabled ? (
                        <SettingRow
                          title="免打扰时段"
                          value="跨午夜时段同样生效；审批提醒不受免打扰影响"
                          control={(
                            <div className="set-time-inline">
                              <input type="time" aria-label="免打扰开始时间" value={quietStart} disabled={Boolean(savingKey)} onChange={(event) => setQuietStart(event.target.value)} onBlur={() => void refreshPrefs({ quietHours: { start: quietStart } }, 'quietStart')} />
                              <span>至</span>
                              <input type="time" aria-label="免打扰结束时间" value={quietEnd} disabled={Boolean(savingKey)} onChange={(event) => setQuietEnd(event.target.value)} onBlur={() => void refreshPrefs({ quietHours: { end: quietEnd } }, 'quietEnd')} />
                            </div>
                          )}
                        />
                      ) : null}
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
                      <div className="set-card-head"><h4>服务连接</h4></div>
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

                    <section className="set-card">
                      <div className="set-card-head"><h4>外观</h4></div>
                      <SettingRow
                        title="主题"
                        value={props.theme === 'dark' ? '深色' : '浅色'}
                        control={(
                          <div className="set-segments" role="group" aria-label="主题">
                            <button type="button" aria-pressed={props.theme === 'light'} className={props.theme === 'light' ? 'is-active' : ''} onClick={() => props.onTheme('light')}>浅色</button>
                            <button type="button" aria-pressed={props.theme === 'dark'} className={props.theme === 'dark' ? 'is-active' : ''} onClick={() => props.onTheme('dark')}>深色</button>
                          </div>
                        )}
                      />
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
                        title="电脑接管"
                        control={(
                          <div className="set-segments" role="radiogroup" aria-label="电脑接管" onKeyDown={(event) => radioGroupKeyDown(event, event.currentTarget)}>
                            <button type="button" role="radio" aria-checked={computerCurrent === 'off'} tabIndex={computerCurrent === 'off' ? 0 : -1} className={computerCurrent === 'off' ? 'is-active' : ''} aria-disabled={computerBusy === 'mode'} onClick={() => { if (computerBusy) return; void saveComputerMode('off') }}>关闭</button>
                            <button type="button" role="radio" aria-checked={computerCurrent === 'session'} tabIndex={computerCurrent === 'session' ? 0 : -1} className={computerCurrent === 'session' ? 'is-active' : ''} aria-disabled={computerBusy === 'mode'} onClick={() => { if (computerBusy) return; void saveComputerMode('session') }}>本次对话</button>
                            <button type="button" role="radio" aria-checked={computerCurrent === 'always'} tabIndex={computerCurrent === 'always' ? 0 : -1} className={computerCurrent === 'always' ? 'is-active' : ''} aria-disabled={computerBusy === 'mode'} onClick={() => { if (computerBusy) return; void saveComputerMode('always') }}>始终允许</button>
                          </div>
                        )}
                      />
                      <SettingRow
                        title="高危操作确认"
                        control={(
                          <div className="set-segments" role="radiogroup" aria-label="高危操作确认" onKeyDown={(event) => radioGroupKeyDown(event, event.currentTarget)}>
                            <button type="button" role="radio" aria-checked={(computer?.confirmSensitive ?? true) !== false} tabIndex={(computer?.confirmSensitive ?? true) !== false ? 0 : -1} className={(computer?.confirmSensitive ?? true) !== false ? 'is-active' : ''} aria-disabled={computerBusy === 'confirm'} onClick={() => { if (computerBusy) return; void saveComputerConfirm(true) }}>每次确认</button>
                            <button type="button" role="radio" aria-checked={computer?.confirmSensitive === false} tabIndex={computer?.confirmSensitive === false ? 0 : -1} className={computer?.confirmSensitive === false ? 'is-active' : ''} aria-disabled={computerBusy === 'confirm'} onClick={() => { if (computerBusy) return; void saveComputerConfirm(false) }}>不确认</button>
                          </div>
                        )}
                      />
                      <SettingRow
                        title="电脑记忆"
                        value={memory ? (memory.count ? `${memory.count} 帧 · ${memory.bytes >= 1024 * 1024 ? `${(memory.bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(memory.bytes / 1024))} KB`}` : '暂无记录') : ''}
                        control={(
                          <div className="set-inline-actions">
                            <button type="button" className="settings-action" disabled={Boolean(memoryBusy) || !memory?.count} onClick={() => void clearMemory()}>清空</button>
                            <Switch label="电脑记忆" checked={memory?.enabled !== false} disabled={Boolean(memoryBusy)} onChange={(next) => void saveMemory(next)} />
                          </div>
                        )}
                      />
                      <SettingRow
                        title="虚拟桌面"
                        value={vdView.hint}
                        control={(
                          <div className="set-inline-actions">
                            <span className={`set-pill${vdView.tone ? ` ${vdView.tone}` : ''}`}>{vdView.label}</span>
                            <button type="button" className="settings-action" disabled={vdBusy} onClick={() => void runVdProbe({ deep: true })}>重新检测</button>
                          </div>
                        )}
                      />
                    </section>

                    {/* 远程执行：服务端设备授权，只有桌面端能改；读不到就把整组收起来（网页版同口径）。 */}
                    {remoteExec === null ? null : (
                      <section className="set-card">
                        <div className="set-card-head"><h4>远程执行</h4></div>
                        <SettingRow
                          title="允许远程执行"
                          control={(
                            <div className="set-segments" role="radiogroup" aria-label="允许远程执行" onKeyDown={(event) => radioGroupKeyDown(event, event.currentTarget)}>
                              <button type="button" role="radio" aria-checked={!remoteExec} tabIndex={remoteExec ? -1 : 0} className={remoteExec ? '' : 'is-active'} aria-disabled={remoteExecBusy} onClick={() => { if (remoteExecBusy) return; void saveRemoteExec(false) }}>关闭</button>
                              <button type="button" role="radio" aria-checked={remoteExec} tabIndex={remoteExec ? 0 : -1} className={remoteExec ? 'is-active' : ''} aria-disabled={remoteExecBusy} onClick={() => { if (remoteExecBusy) return; void saveRemoteExec(true) }}>开启</button>
                            </div>
                          )}
                        />
                      </section>
                    )}

                    {props.canOpenAdmin && (
                      <section className="set-card">
                        <div className="set-card-head"><h4>管理</h4></div>
                        <SettingRow
                          title="打开管理后台"
                          control={<button type="button" className="settings-action" onClick={props.onOpenAdmin}><Icon name="grid" />打开</button>}
                        />
                      </section>
                    )}
                  </>
                )}
              </>
            )}

            {tab === 'local' && (
              <>
                {bundledTools.length > 0 ? (
                  <section className="set-card">
                    <div className="set-card-head"><h4>随客户端自带</h4></div>
                    {bundledTools.map((tool) => (
                      <div className="set-row is-static" key={tool.id}>
                        <div className="set-row-text">
                          <strong>{tool.name || tool.id}</strong>
                          <em>{[tool.version ? `v${tool.version}` : '', tool.summary || ''].filter(Boolean).join(' · ')}</em>
                        </div>
                        <span className="set-pill is-ready">内置</span>
                      </div>
                    ))}
                  </section>
                ) : null}

                <section className="set-card">
                  <div className="set-card-head">
                    <h4>能力包</h4>
                    <span className={`set-pill ${capItems.length ? 'is-ready' : ''}`}>{capLoaded ? (capItems.length ? `已装 ${capItems.length}` : '未装') : ''}</span>
                  </div>
                  <button type="button" className="set-row is-button" disabled={Boolean(capBusy)} onClick={() => void installCapability()}>
                    <div className="set-row-text">
                      <strong>导入能力包</strong>
                    </div>
                  </button>
                  {capError ? <p className="set-empty">{capError}</p> : null}
                  {capItems.length > 0 ? (
                    <div className="set-cap-list">
                      {capItems.map((item) => (
                        <div className="set-cap-row" key={item.id}>
                          <div className="set-row-text">
                            <strong>{item.name || item.id}</strong>
                            <em>{[item.activeVersion ? `${item.id}@${item.activeVersion}` : item.id, item.publisher || '', item.signatureKeyLabel ? `签发 ${item.signatureKeyLabel}` : '签发未知'].filter(Boolean).join(' · ')}</em>
                          </div>
                          <button type="button" className="settings-action" disabled={Boolean(capBusy)} onClick={() => void runCapability(item)}>{capBusy === item.id ? '跑着…' : '试跑'}</button>
                          <button type="button" className="settings-action" disabled={Boolean(capBusy)} onClick={() => void removeCapability(item)}>卸载</button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {capLog.lines.length > 0 ? (
                    <details className="set-cap-log" open={capLogOpen} onToggle={(event) => setCapLogOpen((event.currentTarget as HTMLDetailsElement).open)}>
                      <summary>
                        <span>最近一次运行</span>
                        <em>{capLog.state}</em>
                      </summary>
                      <pre>{capLog.lines.join('\n')}</pre>
                    </details>
                  ) : null}
                  <button type="button" className="set-row is-button" onClick={() => void showDevKey()}>
                    <div className="set-row-text">
                      <strong>个人开发密钥</strong>
                    </div>
                  </button>
                  {devKey ? (
                    <div className="set-dev-key">
                      <code>{devKey}</code>
                      <button type="button" className="settings-action" onClick={() => { void navigator.clipboard.writeText(devKey).then(() => setNotice({ tone: 'ok', text: '开发密钥已复制' })).catch(() => setNotice({ tone: 'error', text: '复制失败，手动选中复制' })) }}><Icon name="copy" />复制</button>
                    </div>
                  ) : null}
                </section>

                <section className="set-card">
                  <div className="set-card-head"><h4>信任的发布者</h4></div>
                  <button type="button" className="set-row is-button" disabled={Boolean(capBusy)} onClick={() => void importTrustKey()}>
                    <div className="set-row-text">
                      <strong>导入企业公钥</strong>
                    </div>
                  </button>
                  {localTrustKeys.length > 0 ? (
                    <div className="set-cap-list">
                      {localTrustKeys.map((key) => (
                        <div className="set-cap-row is-trust" key={key.id}>
                          <div className="set-row-text">
                            <strong>{key.label || key.id}</strong>
                            <em>{[key.id, key.fingerprint || ''].filter(Boolean).join(' · ')}</em>
                          </div>
                          <button type="button" className="settings-action" disabled={Boolean(capBusy)} onClick={() => void removeTrustKey(key)}>{capBusy === `trust:${key.id}` ? '移除中…' : '不再信任'}</button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </section>
              </>
            )}

            {tab === 'diagnostics' && (
              <>
                <section className="set-card">
                  <div className="set-card-head"><h4>桌面体检</h4></div>
                  <div className="doctor" data-busy={doctorBusy ? 'true' : 'false'}>
                    <div className="doctor-head">
                      <span className={`doctor-badge${doctor && !doctorBusy ? ` is-${doctor.overall}` : ''}`}>
                        {doctorBusy ? '体检中' : doctor ? DOCTOR_OVERALL_TEXT[doctor.overall] : '未体检'}
                      </span>
                      <div className="doctor-head-text">
                        <strong>{doctorHeadline}</strong>
                        <em>{doctorHeadlineHint}</em>
                      </div>
                      <button type="button" className="doctor-action" disabled={doctorBusy} onClick={() => void runDoctor(false)}>
                        {doctorBusy ? '体检中…' : doctor ? '重新体检' : '开始体检'}
                      </button>
                    </div>
                    {doctor && (
                      <ul className="doctor-checks">
                        {doctor.checks.map((check) => (
                          <li className={`doctor-check is-${check.status}`} key={check.id}>
                            <span className="doctor-dot" aria-hidden="true" />
                            <div className="doctor-check-body">
                              <div className="doctor-check-line">
                                <strong>{check.title} · {DOCTOR_STATUS_LABEL[check.status]}</strong>
                                <span title={check.details.join('\n')}>{check.summary}</span>
                              </div>
                              {check.status === 'fail' && check.fix && <p className="doctor-check-fix">修复建议：{check.fix}</p>}
                            </div>
                          </li>
                        ))}
                        {doctorMemoryLine && (
                          <li className="doctor-check is-skip">
                            <span className="doctor-dot" aria-hidden="true" />
                            <div className="doctor-check-body"><p className="doctor-check-meta">{doctorMemoryLine}</p></div>
                          </li>
                        )}
                      </ul>
                    )}
                    <div className="doctor-foot">
                      <button type="button" className="doctor-link" disabled={doctorBusy} onClick={() => void runDoctor(true)}>深度采样（30 秒内存）</button>
                      <button type="button" className="doctor-link" disabled={!doctor || doctorBusy} onClick={() => void copyDoctor()}>复制结论</button>
                    </div>
                  </div>
                </section>

                <section className="set-card">
                  <div className="set-card-head"><h4>日志与导出</h4></div>
                  <button type="button" className="set-row is-button" onClick={() => void openLogs()}>
                    <div className="set-row-text">
                      <strong>打开日志目录</strong>
                    </div>
                    <span className="set-row-chev" aria-hidden="true">›</span>
                  </button>
                  <button type="button" className="set-row is-button" onClick={() => void exportDiagnostics()}>
                    <div className="set-row-text">
                      <strong>导出诊断包</strong>
                    </div>
                    <span className="set-row-chev" aria-hidden="true">›</span>
                  </button>
                </section>
              </>
            )}
          </div>
        </div>
      </div>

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

      {contactOpen && createPortal(
        <div className="eab-dialog-layer set-password-layer" role="dialog" aria-modal="true" aria-label="登录账号" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !contactBusy) setContactOpen(false)
        }} onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            if (!contactBusy) setContactOpen(false)
            return
          }
          trapOverlayTab(event, contactCardRef.current)
        }}>
          <div className="eab-dialog set-password-card" ref={contactCardRef} onClick={(event) => event.stopPropagation()}>
            <header>
              <div>
                <h3>登录账号</h3>
              </div>
              <button type="button" className="icon-button" aria-label="关闭" disabled={contactBusy} onClick={() => setContactOpen(false)}><Icon name="close" /></button>
            </header>
            <label className="set-field">手机号{me?.contact?.phoneMasked ? ` · 当前 ${me.contact.phoneMasked}` : ''}
              <input type="tel" autoComplete="tel" value={contactPhone} disabled={contactClear.phone} placeholder={contactClear.phone ? '保存后清除' : '11 位手机号'} onChange={(event) => setContactPhone(event.target.value)} />
            </label>
            {me?.contact?.phoneMasked ? (
              <label className="set-field-check"><input type="checkbox" checked={contactClear.phone} onChange={(event) => setContactClear((value) => ({ ...value, phone: event.target.checked }))} />清除已绑定的手机号</label>
            ) : null}
            <label className="set-field">邮箱{me?.contact?.emailMasked ? ` · 当前 ${me.contact.emailMasked}` : ''}
              <input type="email" autoComplete="email" value={contactEmail} disabled={contactClear.email} placeholder={contactClear.email ? '保存后清除' : 'name@company.com'} onChange={(event) => setContactEmail(event.target.value)} />
            </label>
            {me?.contact?.emailMasked ? (
              <label className="set-field-check"><input type="checkbox" checked={contactClear.email} onChange={(event) => setContactClear((value) => ({ ...value, email: event.target.checked }))} />清除已绑定的邮箱</label>
            ) : null}
            {contactEmail.trim() && !contactClear.email ? (
              <label className="set-field">邮箱验证码
                <span className="set-field-inline">
                  <input inputMode="numeric" maxLength={6} autoComplete="one-time-code" placeholder="6 位验证码" value={contactCode} onChange={(event) => setContactCode(event.target.value)} />
                  <button type="button" className="settings-action" disabled={contactCodeBusy || contactCodeLeft > 0 || contactBusy} onClick={() => void sendContactCode()}>{contactCodeBusy ? '发送中…' : contactCodeLeft > 0 ? `重发(${contactCodeLeft}s)` : '发送验证码'}</button>
                </span>
              </label>
            ) : null}
            <label className="set-field">身份证号{me?.contact?.nationalIdMasked ? ` · 当前 ${me.contact.nationalIdMasked}` : ''}
              <input type="text" autoComplete="off" value={contactNational} disabled={contactClear.nationalId} placeholder={contactClear.nationalId ? '保存后清除' : '18 位身份证号'} onChange={(event) => setContactNational(event.target.value)} />
            </label>
            {me?.contact?.nationalIdMasked ? (
              <label className="set-field-check"><input type="checkbox" checked={contactClear.nationalId} onChange={(event) => setContactClear((value) => ({ ...value, nationalId: event.target.checked }))} />清除已绑定的身份证号</label>
            ) : null}
            <label className="set-field">当前密码
              <input type="password" autoComplete="current-password" value={contactPassword} onChange={(event) => setContactPassword(event.target.value)} placeholder="绑定必须确认当前登录密码" />
            </label>
            {contactError && <p className="set-form-error">{contactError}</p>}
            <div className="set-password-actions">
              <button type="button" className="settings-action" disabled={contactBusy} onClick={() => setContactOpen(false)}>取消</button>
              <button type="button" className="settings-action is-primary" disabled={contactBusy} onClick={() => void submitContact()}>{contactBusy ? '保存中…' : '保存'}</button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {voiceSheet && voice && createPortal(
        <div
          className="eab-dialog-layer"
          role="dialog"
          aria-modal="true"
          aria-label="我的音色"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && voiceBusyKey !== 'active') setVoiceSheet(false)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              setVoiceSheet(false)
              return
            }
            trapOverlayTab(event, voiceSheetCardRef.current)
          }}
        >
          <div className="eab-dialog set-voice-sheet" ref={voiceSheetCardRef} onClick={(event) => event.stopPropagation()}>
            <header>
              <div><h3>我的音色</h3></div>
              <button type="button" className="icon-button" aria-label="关闭" onClick={() => setVoiceSheet(false)}><Icon name="close" /></button>
            </header>
            <div className="set-voice-section"><span>内置音色</span></div>
            <button type="button" className={`set-voice-card${voicePick === 'default' ? ' is-active' : ''}`} aria-pressed={voicePick === 'default'} onClick={() => setVoicePick('default')}>
              <span className="set-voice-check">{voicePick === 'default' ? <Icon name="check" /> : null}</span>
              <span className="set-voice-copy">
                <strong>系统默认<i className="set-voice-badge">内置</i></strong>
                <em>{defaultVoice?.instructions || '清晰、自然、亲切的中文女声，语速平稳，适合办公助手。'}</em>
              </span>
            </button>
            <div className="set-voice-section">
              <span>我的声音</span>
              <button
                type="button"
                className="set-voice-add"
                onClick={(event) => { overlayTriggerRef.current = event.currentTarget; setVoiceEditorError(''); setVoiceEditor({ name: '', instructions: '' }) }}
              >
                ＋ 新建声音
              </button>
            </div>
            {customVoices.length === 0 ? (
              <p className="set-voice-empty">还没有自己的声音</p>
            ) : customVoices.map((item) => (
              <div key={item.id} className={`set-voice-card${voicePick === item.id ? ' is-active' : ''}`}>
                <button type="button" className="set-voice-card-pick" aria-pressed={voicePick === item.id} onClick={() => setVoicePick(item.id)}>
                  <span className="set-voice-check">{voicePick === item.id ? <Icon name="check" /> : null}</span>
                  <span className="set-voice-copy">
                    <strong>{item.name}</strong>
                    <em>{item.instructions}</em>
                  </span>
                </button>
                <div className="set-voice-tools">
                  <button
                    type="button"
                    onClick={(event) => { overlayTriggerRef.current = event.currentTarget; setVoiceEditorError(''); setVoiceEditor({ id: item.id, name: item.name, instructions: item.instructions }) }}
                  >
                    编辑
                  </button>
                  <button type="button" onClick={() => setDeleteVoice({ id: item.id, name: item.name })}>删除</button>
                </div>
              </div>
            ))}
            <p className="set-voice-note">{voice.speechAvailable ? '选中后点“保存”，下一轮回答就会使用这个声音。' : '还没有配置语音合成模型，声音可以先保存，配置完成后再生效。'}</p>
            <div className="set-voice-foot">
              <button type="button" className="settings-action" disabled={voiceBusyKey === 'active'} onClick={() => setVoiceSheet(false)}>取消</button>
              <button type="button" className="settings-action is-primary" disabled={voiceBusyKey === 'active'} onClick={() => void saveVoicePick()}>{voiceBusyKey === 'active' ? '保存中…' : '保存'}</button>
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
                placeholder="音色描述"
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


