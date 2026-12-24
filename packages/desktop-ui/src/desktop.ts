export interface ServerInfo {
  serverUrl: string
  version: string
  platform: string
  arch: string
  profile: { id: string; name: string } | null
}

export interface WindowChromeState {
  maximized: boolean
  focused: boolean
  fullscreen: boolean
}

export interface DesktopPreferences {
  launchAtLogin: boolean
  globalShortcut: boolean
  taskNotifications: boolean
  notificationSound: boolean
  terminalInheritEnv: boolean
  voiceInput: boolean
  /** D278 语音唤醒：开着就常驻采集，说唤醒词起一次语音输入。 */
  voiceWake: boolean
  /** 唤醒词（助手名字），留空只认 EAB。 */
  wakeName: string
  /** D378 唤醒后做什么：conversation 直接进语音对话，input 只写进输入框。 */
  wakeAction?: 'conversation' | 'input'
  /** D363 语音半句早动作：说话还没完，先开应用或网站。默认关闭。 */
  voiceEarlyAction: boolean
  /** D385/D386 播报分段：short 超过 40 字按次级停顿再切（开口更快），sentence 按整句，hybrid 首句短后续整句。 */
  speechSegmentMode?: 'short' | 'hybrid' | 'sentence'
  wakeActive?: boolean
  wakeError?: string
  notificationCategories: Record<'done' | 'failed' | 'approval' | 'clarify', boolean>
  quietHours: { enabled: boolean; start: string; end: string }
  launchAtLoginSupported: boolean
  globalShortcutRegistered: boolean
  shortcut: string
  closeToTray: boolean
  voiceHotkey?: string
  voiceHotkeyRegistered?: boolean
}

export type DesktopPreferencesPatch = Partial<Omit<DesktopPreferences, 'notificationCategories' | 'quietHours'>> & {
  notificationCategories?: Partial<DesktopPreferences['notificationCategories']>
  quietHours?: Partial<DesktopPreferences['quietHours']>
}

/** 本地能力包条目（桌面壳 capability-list 原样返回，字段按需要取用）。 */
export interface CapabilityItem {
  id: string
  name?: string
  activeVersion?: string
  versions?: string[]
  description?: string
  installedAt?: number
  sizeBytes?: number
  publisher?: string
  signatureKeyLabel?: string
  signatureKeyId?: string
  present?: boolean
}

export interface CapabilityRuntime {
  platform?: string
  arch?: string
  containment?: string
  node?: string
  jobObject?: boolean
}

export interface CapabilityTrustKey {
  id: string
  label?: string
  publicKey?: string
  fingerprint?: string
  builtin?: boolean
}

/** 随客户端自带的本机工具（ffmpeg/7-Zip/Poppler 这类），只读清单，没有安装口子。 */
export interface LocalToolInfo {
  id: string
  name?: string
  summary?: string
  version?: string
  path?: string
  dir?: string
  bytes?: number
  usage?: string[]
}

export type DoctorStatus = 'ok' | 'warn' | 'fail' | 'skip'
export interface DoctorCheck {
  id: string
  title: string
  status: DoctorStatus
  summary: string
  details: string[]
  fix: string
}

export interface DoctorReport {
  ok: boolean
  generatedAt: string
  durationMs: number
  app: {
    version: string
    packaged: boolean
    platform: string
    arch: string
    electron: string
    node: string
  }
  server: { url: string }
  overall: DoctorStatus
  summary: string
  counts: Record<string, number>
  checks: DoctorCheck[]
  memory: Record<string, unknown>
  events: Array<{ at: string; level: string; check: string; message: string }>
}

export interface DesktopUpdateState {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'installing' | 'current' | 'error' | 'unconfigured'
  current: string
  latest: string
  version?: string
  progress: number
  received?: number
  total?: number
  error: string
  downloadUrl?: string
  fileName?: string
  size?: number
  sha256?: string
  publishedAt?: string
  notes?: string
  mandatory?: boolean
  installedFile?: string
}

export interface DesktopUpdateApplyResult {
  started: boolean
  error?: string
}

export interface TerminalShellOption {
  id: string
  label: string
  title: string
  available: boolean
  reason: string
}

export interface TerminalSessionView {
  ok: boolean
  id: string
  shell: string
  shellId: string
  cwd: string
  pid: number
  backend?: string
  cols: number
  rows: number
  conversationId: string
  busy?: boolean
  history?: string
  error?: string
}

export interface TerminalMetaPayload {
  id: string
  conversationId: string
  cwd: string
  shell: string
  shellId: string
  pid: number
  running: boolean
}

export interface EabDesktopBridge {
  isDesktop: boolean
  usesCustomWindowChrome: boolean
  getServerInfo(): Promise<ServerInfo>
  getClientSession(): Promise<{ token: string }>
  setClientSession(token: string): Promise<{ ok: boolean }>
  clearClientSession(): Promise<{ ok: boolean }>
  /** 「截图提问」：主进程抓一张当前屏幕，返回 dataUrl；非桌面环境或失败时为 null。 */
  captureScreen?(): Promise<{ dataUrl: string; name: string; width: number; height: number } | null>
  getWindowChromeState(): Promise<WindowChromeState>
  onWindowChromeState(callback: (state: WindowChromeState) => void): () => void
  minimizeWindow(): void
  toggleMaximizeWindow(): Promise<unknown>
  closeWindow(): void
  openServerSettings(): Promise<unknown>
  open(url: string): Promise<unknown>
  /** 管理后台在独立桌面窗口打开（与工作台共用 Cookie 分区），地址已带一次性入口票据。 */
  openConsole?(href: string): Promise<{ ok?: boolean; reused?: boolean; error?: string }>
  /** 插件页面在当前工作台窗口内嵌显示，由主进程 WebContentsView 承载；不新开窗口。 */
  openPluginPage?(url: string, title: string): Promise<{ ok?: boolean; reused?: boolean; pageId?: string; title?: string; url?: string; error?: string }>
  /** 当前会话的原生网页/文件标签；标签本身在主进程，这里只拿列表和激活项。 */
  listTabs?(userId: string, sessionId: string): Promise<{
    sessionId: string
    activePageId: string
    tabs: Array<{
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
    }>
  }>
  navigate?(pageId: string, action: 'back' | 'forward' | 'reload' | 'navigate', url?: string): Promise<unknown>
  setBrowserSession?(sessionId: string): Promise<unknown>
  adoptBrowserSession?(sessionId: string, pageIds: string[]): Promise<unknown>
  activateTab?(pageId: string): Promise<{ ok?: boolean; pageId?: string; error?: string }>
  /** 在主窗口里开一条项目文件工作区标签，不新开窗体。 */
  openFileWorkspace?(projectId: string, sessionId: string, relPath?: string, line?: number, newFile?: boolean): Promise<{ ok?: boolean; state?: Record<string, unknown>; error?: string }>
  onState?(callback: (state: Record<string, unknown>) => void): () => void
  onClosed?(callback: (payload: Record<string, unknown>) => void): () => void
  onTabOpen?(callback: (state: Record<string, unknown>) => void): () => void
  onActivate?(callback: (payload: Record<string, unknown>) => void): () => void
  onCommand?(callback: (payload: Record<string, unknown>) => void): () => void
  /** 连接器 OAuth 自定义协议回跳：connected/error 由目录页刷新并提示；callback 态携带 code/state 待换码。 */
  onConnectorOauth?(callback: (payload: { status: string; provider: string; msg: string; code: string; state: string }) => void): () => void
  /** 内嵌网页视图的矩形与显隐；坐标相对窗口内容区。 */
  setBounds?(pageId: string, rect: { x: number; y: number; width: number; height: number }): void
  show?(pageId: string): void
  close?(pageId: string): Promise<{ closed?: boolean; pending?: boolean; pageId?: string }>
  hideAll?(): void
  /** 本机终端：PTY 在主进程，页面只负责渲染与键盘输入。 */
  terminalShells?(): Promise<{ ok: boolean; defaultShellId: string; shells: TerminalShellOption[] }>
  terminalCreate?(options: {
    cwd?: string
    cols?: number
    rows?: number
    conversationId?: string
    resumeId?: string
    shellId?: string
    /** 右栏终端页签的身份：同一个对话多开终端时，一枚页签一条 PTY。 */
    tabKey?: string
  }): Promise<TerminalSessionView>
  terminalAdopt?(id: string, conversationId: string): Promise<TerminalSessionView>
  terminalInput?(id: string, data: string): void
  terminalResize?(id: string, cols: number, rows: number): void
  terminalClose?(id: string): Promise<{ ok?: boolean }>
  terminalRestart?(id: string): Promise<TerminalSessionView>
  terminalCopy?(text: string): Promise<unknown>
  terminalReadClipboard?(): Promise<string>
  onTerminalData?(callback: (payload: { id: string; data: string }) => void): () => void
  onTerminalExit?(callback: (payload: { id: string; code: number | null; signal: string | null }) => void): () => void
  onTerminalMeta?(callback: (payload: TerminalMetaPayload) => void): () => void
  onTerminalOpen?(callback: (payload: { id: string; conversationId: string; shell: string; cwd: string; agent?: boolean }) => void): () => void
  getDesktopInfo(): Promise<Record<string, unknown>>
  /** 随客户端自带的本机工具清单（只读）：设置页「随客户端自带」组用它，和服务端注册的是同一份。 */
  localTools?(): Promise<{ ok?: boolean; data?: { tools?: LocalToolInfo[] }; error?: { code?: string; message?: string } }>
  /** 本地能力包（网页版设置「本地能力」那一组）：装在本机的签名能力包，走桌面壳的验签与沙箱运行。 */
  capabilityList?(): Promise<{ ok?: boolean; data?: { items?: CapabilityItem[]; runtime?: CapabilityRuntime; root?: string }; error?: { code?: string; message?: string } }>
  capabilityInstall?(args?: Record<string, unknown>): Promise<{ ok?: boolean; data?: { id?: string; name?: string; activeVersion?: string }; error?: { code?: string; message?: string } }>
  capabilityRemove?(id: string): Promise<{ ok?: boolean; data?: Record<string, unknown>; error?: { code?: string; message?: string } }>
  capabilityDevKey?(): Promise<{ ok?: boolean; data?: { publicKey?: string; keys?: unknown[] }; error?: { code?: string; message?: string } }>
  capabilityTrustList?(): Promise<{ ok?: boolean; data?: { keys?: CapabilityTrustKey[] }; error?: { code?: string; message?: string } }>
  capabilityTrustAdd?(args?: Record<string, unknown>): Promise<{ ok?: boolean; data?: { key?: CapabilityTrustKey }; error?: { code?: string; message?: string } }>
  capabilityTrustRemove?(id: string): Promise<{ ok?: boolean; data?: Record<string, unknown>; error?: { code?: string; message?: string } }>
  /** 试跑：跑一次能力包入口，过程事件走 onCapabilityEvent，结果按 { ok, code, durationMs, containment, ... } 返回。 */
  capabilityRun?(args: { id: string; args?: unknown[] }): Promise<{ ok?: boolean; data?: Record<string, unknown>; error?: { code?: string; message?: string } }>
  onCapabilityEvent?(callback: (payload: { id?: string; line?: string; stream?: string }) => void): () => void
  getDesktopPreferences(): Promise<DesktopPreferences>
  setDesktopPreferences(patch: DesktopPreferencesPatch): Promise<DesktopPreferences>
  diagnostics(): Promise<Record<string, unknown>>
  openLogsDirectory(): Promise<unknown>
  exportDiagnostics(): Promise<{ ok?: boolean; path?: string }>
  runDoctor(options?: { sampleMs?: number; checks?: string[] }): Promise<DoctorReport>
  /** 桌面更新：版本清单来自当前登录的 EAB 服务器，下载、校验、安装由主进程完成。 */
  getUpdateState(): Promise<DesktopUpdateState>
  checkUpdates(): Promise<DesktopUpdateState>
  downloadUpdate(): Promise<DesktopUpdateState>
  applyUpdate(): Promise<DesktopUpdateApplyResult>
  onUpdate(callback: (state: DesktopUpdateState) => void): () => void
  /** 正文里的本机图片/视频/音频：交给主进程回环 http 服务，按 Range 取字节。 */
  localMediaUrl?(absPath: string): Promise<{ ok: boolean; url?: string; error?: string }>
  /** 本机图片走摘要读取（4MB 内直接 data URL），避免 app:// 页面加载 http 回环时被混合内容拦。 */
  filePeek?(absPath: string): Promise<{ ok?: boolean; kind?: string; name?: string; ext?: string; dataUrl?: string; text?: string; error?: string }>
  /** 产物/改动状态校准：只判断本机文件是否存在，不读取内容。 */
  pathExists?(absPath: string): Promise<{ exists?: boolean; error?: string }>
  /** 图表导出：PNG data URL 交给主进程弹系统「另存为」，避免 app:// 下的 blob 解码问题。 */
  saveDataUrl?(options: { dataUrl: string; defaultName?: string }): Promise<{ ok?: boolean; canceled?: boolean; path?: string; error?: string }>
  /** 运行记录导出：文本交给主进程弹系统「另存为」，按 UTF-8 写入 JSON。 */
  saveTextFile?(options: { text: string; defaultName?: string }): Promise<{ ok?: boolean; canceled?: boolean; path?: string; size?: number; error?: string }>
  /** 运行记录导入：主进程弹系统「打开」，按 UTF-8 读回 JSON 文本。 */
  openTextFile?(): Promise<{ ok?: boolean; canceled?: boolean; path?: string; name?: string; text?: string; size?: number; error?: string }>
  /** 运行记录本机留档：启动时读回，运行、清空、导入后按工具覆盖保存。 */
  loadRunHistory?(): Promise<{
    ok?: boolean
    entries?: Array<{ toolId: string; records: unknown[] }>
    path?: string
    error?: string
  }>
  saveRunHistory?(payload: {
    version: 1
    entries: Array<{ toolId: string; records: unknown[] }>
  }): Promise<{ ok?: boolean; path?: string; size?: number; count?: number; error?: string }>
  /** 本机电脑授权：会话切到「全部允许」时同步登记，切回其它档位时撤销。 */
  setComputerApproval?(options: { sessionId: string; allow: boolean; mode?: 'smart' | 'allow' }): Promise<Record<string, unknown>>
  /** 电脑接管档位：设置页「电脑接管」读的那份本机状态（服务端不存，只在本机 desktop-config）。 */
  getComputerControl?(sessionId?: string, approvalMode?: string): Promise<ComputerControlState>
  setComputerControl?(payload: { mode: 'off' | 'session' | 'always'; sessionId?: string; confirmSensitive?: boolean }): Promise<ComputerControlState>
  setComputerPause?(payload: { sessionId: string; paused: boolean }): Promise<ComputerControlState>
  onComputerControlChanged?(callback: () => void): () => void
  /** D361 电脑记忆：统计、开关、清空。画面本体不下发给渲染层。 */
  getComputerMemory?(): Promise<{ enabled?: boolean; count?: number; bytes?: number; dir?: string; retentionMs?: number; maxBytes?: number; brokenLines?: number }>
  setComputerMemory?(payload: { enabled: boolean }): Promise<{ ok?: boolean; enabled?: boolean; stats?: { count?: number; bytes?: number } }>
  clearComputerMemory?(): Promise<{ ok?: boolean; stats?: { count?: number; bytes?: number } }>
  /** 虚拟桌面自检：默认只读（宿主开着读运行时矩阵，没开核对打包资源）；传 deep 会真起一次宿主读完再收掉。 */
  virtualDesktopProbe?(options?: { desktopName?: string; deep?: boolean }): Promise<VirtualDesktopProbe>
  /** D350 应用内虚拟桌面：画面、输入、应用清单都与独立预览窗同源。 */
  vdList?(): Promise<{ ok?: boolean; desktops?: Array<{ name: string; pid?: number | null; idle?: boolean }> }>
  vdEnsure?(options?: { desktopName?: string; target?: string; arguments?: string }): Promise<VirtualDesktopStatus>
  vdStatus?(desktopName?: string): Promise<VirtualDesktopStatus>
  vdFrame?(options?: { desktopName?: string; mode?: string; windowId?: number; maxDimension?: number }): Promise<VirtualDesktopFrame>
  vdInput?(payload: VirtualDesktopInput): Promise<{ ok?: boolean; error?: string }>
  vdStartApps?(desktopName?: string): Promise<{ ok?: boolean; apps?: VirtualDesktopApp[]; error?: string }>
  vdOpenApp?(payload: { desktopName?: string; appId: string; name?: string }): Promise<{ ok?: boolean; error?: string }>
  vdOpenFile?(desktopName?: string): Promise<{ ok?: boolean; opened?: boolean; name?: string; error?: string }>
  vdFocusWindow?(payload: { desktopName?: string; windowId: number }): Promise<{ ok?: boolean; error?: string }>
  vdClose?(desktopName?: string): Promise<{ ok?: boolean; closed?: boolean; error?: string }>
  vdWatch?(watching: boolean): Promise<{ ok?: boolean; watchers?: number; error?: string }>
  /** 右栏窄，看不清就把同一块桌面开到独立的大窗口里操作。 */
  openVirtualDesktopPreview?(desktopName?: string): Promise<{ ok?: boolean; provider?: string; error?: string }>
  /** 桌面能力租约：项目目录、文件预览等本机动作必须先拿到租约，主进程才放行。 */
  getLeaseState?(): Promise<{
    ok: boolean
    mode: string
    leaseId: string
    scopes: string[]
    expiresAt: number
    sessionId?: string
    error?: string
  }>
  issueLease?(options?: {
    sessionId?: string
    requested?: string[]
    ttlMs?: number
    force?: boolean
  }): Promise<{
    ok: boolean
    mode: string
    leaseId: string
    scopes: string[]
    expiresAt: number
    error?: string
  }>
  /** 新建本地项目：由主进程弹系统目录选择，返回那台电脑上的真实路径。 */
  pickDirectory?(options?: { title?: string; defaultPath?: string }): Promise<{ canceled: boolean; path: string; name?: string }>
  /** 本地项目登记成功后，把项目和真实目录的绑定写进主进程，项目文件预览与工具才读得到。 */
  bindProject?(projectId: string, rootPath: string): Promise<{ ok: boolean; error?: string; rootPath?: string; name?: string }>
  /** 项目从列表移除或删除后解绑，避免主进程继续挂着一个已不存在的项目目录。 */
  unbindProject?(projectId: string): Promise<{ ok: boolean; error?: string }>
  /** 把当前账号下的本地项目一次性同步给主进程，和网页版桥接口径一致。 */
  syncProjects?(projects: Array<{ id: string; rootPath: string }>): Promise<{ ok: boolean; saved?: Array<{ projectId: string; rootPath: string }>; rejected?: Array<{ projectId: string; error: string }> }>
  /** 在资源管理器打开项目文件夹；主进程只允许打开目录，不会启动任意可执行文件。 */
  openPath?(targetPath: string): Promise<{ ok: boolean; error?: string }>
  revealPath?(targetPath: string): Promise<{ ok: boolean; error?: string }>
  /** 跨应用语音输入：Ctrl+Alt+M 说话，文字写进当前输入框。 */
  voiceStatus?(): Promise<Record<string, unknown>>
  voiceToggle?(): Promise<Record<string, unknown>>
  /** D379：语音对话相位回推主进程，主进程据此让语音输入与半句早动作让位。 */
  voiceConversationState?(payload: { active?: boolean; phase?: string }): Promise<Record<string, unknown>>
  /** D376：主进程每换一次语音相位（recording/thinking/idle）回推一次，按钮亮灭由它决定。 */
  onVoicePhase?(handler: (payload: { phase?: string }) => void): () => void
  /** D376：EAB 在前台时，识别结论直接追加进输入框草稿。 */
  onVoiceText?(handler: (payload: { text?: string }) => void): () => void
  /** D18 端侧离线语音：模型状态只问主进程，渲染层不猜路径也不缓存。 */
  voiceModelStatus?(): Promise<VoiceModelStatus>
  voiceModelDownload?(): Promise<{ ok?: boolean; status?: VoiceModelStatus; error?: string }>
  voiceModelRemove?(): Promise<{ ok?: boolean; status?: VoiceModelStatus; error?: string }>
  /** 导入本地模型包：不传 path 时主进程弹系统选择框，返回 canceled 表示用户取消。 */
  voiceModelImport?(options?: { path?: string }): Promise<{ ok?: boolean; canceled?: boolean; status?: VoiceModelStatus; error?: string }>
  onVoiceModelProgress?(handler: (payload: VoiceModelProgress) => void): () => void
  /** D278 语音唤醒：状态只问主进程（是否开启、是否真的在听、失败原因）。 */
  wakeStatus?(): Promise<{ enabled?: boolean; active?: boolean; error?: string; modelPresent?: boolean; action?: 'conversation' | 'input' }>
  onWakeError?(handler: (payload: { message?: string }) => void): () => void
  /** D378：唤醒命中后主进程把「进语音对话」交给前台窗口，说了名字之后那句话一起带过来。 */
  onVoiceConversationOpen?(handler: (payload: { command?: string }) => void): () => void
  /** D378：语音对话独占麦克风，进对话先收唤醒监听、退出再接回来。 */
  wakePause?(): Promise<{ ok?: boolean; active?: boolean }>
  wakeResume?(): Promise<{ ok?: boolean; active?: boolean }>
  quitApp(): Promise<unknown>
}

/** 离线语音模型：与主进程 `voiceModelStatus()` 一一对应。 */
export interface VoiceModelStatus {
  label?: string
  present?: boolean
  sizeMb?: number
  expectedMb?: number
  dir?: string
  downloading?: VoiceModelProgress | null
}

/** 电脑接管状态：主进程 `computerControlState()` 的渲染层投影。 */
export interface ComputerControlState {
  mode: 'off' | 'session' | 'always'
  enabled: boolean
  sessionEnabled?: boolean
  approvalOverride?: boolean
  approvalTrust?: string
  oneShotOverride?: boolean
  paused?: boolean
  expiresAt?: number
  sessionId?: string
  ttlHours?: number
  confirmSensitive?: boolean
  authorization?: string
}

/** 虚拟桌面自检结果：宿主开着是运行时矩阵，没开是打包资源核对。 */
export interface VirtualDesktopProbe {
  ok?: boolean
  deep?: boolean
  desktopName?: string
  desktopOpen?: boolean
  explorerAvailable?: boolean | null
  uiaAvailable?: boolean | null
  windowCount?: number
  resources?: Record<string, boolean>
  limits?: string[]
  error?: string
}

/** 虚拟桌面里的一扇窗：windowId 是宿主侧的 Win32 句柄，切换靠它。 */
export interface VirtualDesktopWindowInfo {
  windowId?: number
  title?: string
  process?: string
  className?: string
  active?: boolean
  width?: number
  height?: number
}

/** 宿主状态回包：exists=false 表示这块桌面还没起。 */
export interface VirtualDesktopStatus {
  ok?: boolean
  exists?: boolean
  created?: boolean
  desktopName?: string
  desktopWidth?: number
  desktopHeight?: number
  windowCount?: number
  windows?: VirtualDesktopWindowInfo[]
  hostPid?: number
  provider?: string
  error?: string
}

/** 一帧画面：data 是 base64（不带 data: 前缀），mime 告诉渲染层按什么解。 */
export interface VirtualDesktopFrame {
  ok?: boolean
  unavailable?: boolean
  desktopName?: string
  desktopWidth?: number
  desktopHeight?: number
  width?: number
  height?: number
  mime?: string
  data?: string
  windowCount?: number
  activeWindowId?: number
  title?: string
  error?: string
}

/** 指针 / 键盘动作：和独立预览窗走同一条 IPC，坐标系是归一化比例。 */
export interface VirtualDesktopInput {
  desktopName?: string
  kind?: 'pointer' | 'key'
  action?: string
  xRatio?: number
  yRatio?: number
  buttons?: number
  detail?: number
  delta?: number
  axis?: 'vertical' | 'horizontal'
  key?: string
  text?: string
  modifiers?: string[]
}

/** 开始面板里的一条应用。 */
export interface VirtualDesktopApp {
  appId?: string
  name?: string
  path?: string
  kind?: string
  icon?: string
}

export interface VoiceModelProgress {
  phase?: 'download' | 'verify' | 'extract' | 'done' | 'error' | string
  received?: number
  total?: number
  error?: string
}

declare global {
  interface Window {
    eabDesktop?: EabDesktopBridge
  }
}

export const desktopBridge = (): EabDesktopBridge | null => window.eabDesktop ?? null

