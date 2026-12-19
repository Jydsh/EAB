const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('eabDesktop', {
  isDesktop: true,
  // Windows 主窗口使用网页自绘标题栏；macOS 保留原生标题栏。
  usesCustomWindowChrome: process.platform === 'win32',
  minimizeWindow: () => ipcRenderer.send('eab:window-minimize'),
  toggleMaximizeWindow: () => ipcRenderer.invoke('eab:window-toggle-maximize'),
  closeWindow: () => ipcRenderer.send('eab:window-close'),
  getWindowChromeState: () => ipcRenderer.invoke('eab:window-chrome-state'),
  onWindowChromeState: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:window-chrome-state', handler)
    return () => ipcRenderer.removeListener('eab:window-chrome-state', handler)
  },
  getServerInfo: () => ipcRenderer.invoke('eab:server-info'),
  getClientSession: () => ipcRenderer.invoke('eab:client-session-get'),
  setClientSession: (token) => ipcRenderer.invoke('eab:client-session-set', String(token || '')),
  clearClientSession: () => ipcRenderer.invoke('eab:client-session-clear'),
  getDesktopPreferences: () => ipcRenderer.invoke('eab:desktop-preferences-get'),
  /** 「截图提问」：取当前主屏整屏截图（dataUrl + 文件名），失败返回 null。 */
  captureScreen: () => ipcRenderer.invoke('eab:capture-screen'),
  getComputerControl: (sessionId, approvalMode = '') =>
    ipcRenderer.invoke('eab:computer-control-get', {
      sessionId: String(sessionId || ''),
      approvalMode: ['allow', 'always', 'smart'].includes(approvalMode) ? approvalMode : '',
    }),
  setComputerApproval: (payload) =>
    ipcRenderer.invoke('eab:computer-control-approval', {
      sessionId: String(payload?.sessionId || ''),
      allow: payload?.allow === true,
      mode: payload?.mode === 'smart' ? 'smart' : 'allow',
    }),
  setComputerOneShot: (payload) =>
    ipcRenderer.invoke('eab:computer-control-one-shot', {
      sessionId: String(payload?.sessionId || ''),
      grantId: String(payload?.grantId || ''),
      ttlMs: Number(payload?.ttlMs) || 60_000,
    }),
  setComputerControl: (payload) =>
    ipcRenderer.invoke('eab:computer-control-set', {
      mode: ['off', 'session', 'always'].includes(payload?.mode) ? payload.mode : 'off',
      sessionId: String(payload?.sessionId || ''),
      confirmSensitive: typeof payload?.confirmSensitive === 'boolean' ? payload.confirmSensitive : undefined,
    }),
  setComputerPause: (payload) =>
    ipcRenderer.invoke('eab:computer-control-pause', {
      sessionId: String(payload?.sessionId || ''),
      paused: payload?.paused === true,
    }),
  openVirtualDesktopPreview: (desktopName = '') =>
    ipcRenderer.invoke('eab:virtual-desktop-preview-open', { desktopName: String(desktopName || '') }),
  virtualDesktopProbe: (options = {}) => {
    const payload = typeof options === 'string' ? { desktopName: options } : (options || {})
    return ipcRenderer.invoke('eab:virtual-desktop-probe', {
      desktopName: String(payload.desktopName || ''),
      deep: payload.deep === true,
    })
  },
  onComputerControlChanged: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = () => callback()
    ipcRenderer.on('eab:computer-control-changed', handler)
    return () => ipcRenderer.removeListener('eab:computer-control-changed', handler)
  },
  setDesktopPreferences: (patch) => {
    const categories = {}
    for (const key of ['done', 'failed', 'approval', 'clarify']) {
      if (typeof patch?.notificationCategories?.[key] === 'boolean') {
        categories[key] = patch.notificationCategories[key]
      }
    }
    const quietHours = {}
    if (typeof patch?.quietHours?.enabled === 'boolean') quietHours.enabled = patch.quietHours.enabled
    if (typeof patch?.quietHours?.start === 'string') quietHours.start = patch.quietHours.start
    if (typeof patch?.quietHours?.end === 'string') quietHours.end = patch.quietHours.end
    return ipcRenderer.invoke('eab:desktop-preferences-set', {
      launchAtLogin: typeof patch?.launchAtLogin === 'boolean' ? patch.launchAtLogin : undefined,
      globalShortcut: typeof patch?.globalShortcut === 'boolean' ? patch.globalShortcut : undefined,
      taskNotifications: typeof patch?.taskNotifications === 'boolean' ? patch.taskNotifications : undefined,
      notificationSound: typeof patch?.notificationSound === 'boolean' ? patch.notificationSound : undefined,
      terminalInheritEnv:
        typeof patch?.terminalInheritEnv === 'boolean' ? patch.terminalInheritEnv : undefined,
      voiceInput: typeof patch?.voiceInput === 'boolean' ? patch.voiceInput : undefined,
      voiceWake: typeof patch?.voiceWake === 'boolean' ? patch.voiceWake : undefined,
      wakeName: typeof patch?.wakeName === 'string' ? patch.wakeName : undefined,
      notificationCategories: Object.keys(categories).length ? categories : undefined,
      quietHours: Object.keys(quietHours).length ? quietHours : undefined,
    })
  },
  notifyTask: (payload) =>
    ipcRenderer.invoke('eab:desktop-notify', {
      title: String(payload?.title || ''),
      body: String(payload?.body || ''),
      sessionId: String(payload?.sessionId || ''),
      messageId: String(payload?.messageId || ''),
      category: ['done', 'failed', 'approval', 'clarify'].includes(payload?.category)
        ? payload.category
        : 'done',
      preview: payload?.preview === true,
      force: payload?.force === true,
    }),
  reportTaskActivity: (count) => ipcRenderer.send('eab:task-activity', Number(count) || 0),
  reportServiceHealth: (payload) =>
    ipcRenderer.send('eab:service-health', {
      status: payload?.status === 'offline' ? 'offline' : 'online',
      message: String(payload?.message || ''),
    }),
  onNotificationOpen: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:desktop-notification-open', handler)
    return () => ipcRenderer.removeListener('eab:desktop-notification-open', handler)
  },
  onConnectorOauth: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:connector-oauth', handler)
    return () => ipcRenderer.removeListener('eab:connector-oauth', handler)
  },
  notifyTargetReady: () => ipcRenderer.send('eab:desktop-target-ready'),
  saveServer: (url) => ipcRenderer.invoke('eab:save-server', String(url || '')),
  testServer: (url) => ipcRenderer.invoke('eab:test-server', String(url || '')),
  trustServer: (url) => ipcRenderer.invoke('eab:trust-server', String(url || '')),
  getServer: () => ipcRenderer.invoke('eab:get-server'),
  listProfiles: () => ipcRenderer.invoke('eab:profiles-list'),
  createProfile: (payload) =>
    ipcRenderer.invoke('eab:profile-create', {
      name: String(payload?.name || ''),
      serverUrl: String(payload?.serverUrl || ''),
    }),
  switchProfile: (id) => ipcRenderer.invoke('eab:profile-switch', { id: String(id || '') }),
  deleteProfile: (id) => ipcRenderer.invoke('eab:profile-delete', { id: String(id || '') }),
  returnToChat: () => ipcRenderer.invoke('eab:return-to-chat'),
  getDesktopInfo: () => ipcRenderer.invoke('eab:desktop-info'),
  /** 操作授权「按需确认 / 完全访问」只放行当前会话；登记和撤销都在本机主进程完成，档位一起记下。 */
  setComputerApproval: (payload) =>
    ipcRenderer.invoke('eab:computer-control-approval', {
      sessionId: String(payload?.sessionId || ''),
      allow: payload?.allow === true,
      mode: payload?.mode === 'smart' ? 'smart' : 'allow',
    }),
  bindProject: (projectId, rootPath) =>
    ipcRenderer.invoke('eab:bind-project', {
      projectId: String(projectId || ''),
      rootPath: String(rootPath || ''),
    }),
  unbindProject: (projectId) => ipcRenderer.invoke('eab:unbind-project', String(projectId || '')),
  syncProjects: (projects) =>
    ipcRenderer.invoke('eab:sync-projects', Array.isArray(projects) ? projects : []),
  openServerSettings: () => ipcRenderer.invoke('eab:open-server-settings'),
  pickDirectory: (options) =>
    ipcRenderer.invoke('eab:pick-directory', {
      title: String(options?.title || '选择本地项目文件夹'),
      defaultPath: String(options?.defaultPath || ''),
    }),
  openPath: (targetPath) => ipcRenderer.invoke('eab:open-path', String(targetPath || '')),
  revealPath: (targetPath) => ipcRenderer.invoke('eab:reveal-path', String(targetPath || '')),
  open: (url) => ipcRenderer.invoke('eab:open', String(url || '')),
  // 仅开发自检：直接跑一条 Agent 浏览器任务（打包版主进程不注册该通道）。
  devAgentBrowser: (args) => ipcRenderer.invoke('eab:dev-agent-browser', args || {}),
  // 仅开发自检：直接跑一条电脑接管任务（同样只在 dev 主进程注册）。
  devComputerJob: (args) => ipcRenderer.invoke('eab:dev-computer-job', args || {}),
  // 仅开发自检：语音输入的录制/转写/写入探针（dev 主进程才注册该通道）。
  devVoice: (args) => ipcRenderer.invoke('eab:dev-voice', args || {}),
  // D18 端侧离线语音：模型查询 / 下载 / 删除，打包版可用。
  voiceModelStatus: () => ipcRenderer.invoke('eab:voice-model-status'),
  voiceModelDownload: () => ipcRenderer.invoke('eab:voice-model-download'),
  voiceModelRemove: () => ipcRenderer.invoke('eab:voice-model-remove'),
  voiceModelImport: (options) => ipcRenderer.invoke('eab:voice-model-import', options || {}),
  onVoiceModelProgress: (handler) => {
    if (typeof handler !== 'function') return () => {}
    const listener = (_event, payload) => handler(payload || {})
    ipcRenderer.on('eab:voice-model-progress', listener)
    return () => ipcRenderer.removeListener('eab:voice-model-progress', listener)
  },
  // D278 语音唤醒：状态查询 + 失败通知（麦克风被拒这类）
  wakeStatus: () => ipcRenderer.invoke('eab:wake-status'),
  onWakeError: (handler) => {
    if (typeof handler !== 'function') return () => {}
    const listener = (_event, payload) => handler(payload || {})
    ipcRenderer.on('eab:wake-error', listener)
    return () => ipcRenderer.removeListener('eab:wake-error', listener)
  },
  // 随包自带的本机工具（ffmpeg 这类）：只读清单，没有安装/卸载口子。
  localTools: () => ipcRenderer.invoke('eab:local-tools'),
  // D14 本地能力包：列表 / 安装 / 卸载 / 信任根 / 试跑。安装一律先验签，前端没有绕过口子。
  capabilityList: () => ipcRenderer.invoke('eab:capability-list'),
  capabilityInstall: (args) => ipcRenderer.invoke('eab:capability-install', args || {}),
  capabilityRemove: (id) => ipcRenderer.invoke('eab:capability-remove', { id: String(id || '') }),
  capabilityTrustList: () => ipcRenderer.invoke('eab:capability-trust-list'),
  capabilityDevKey: () => ipcRenderer.invoke('eab:capability-dev-key'),
  capabilityTrustAdd: (args) => ipcRenderer.invoke('eab:capability-trust-add', args || {}),
  capabilityTrustRemove: (id) => ipcRenderer.invoke('eab:capability-trust-remove', { id: String(id || '') }),
  capabilityRun: (args) => ipcRenderer.invoke('eab:capability-run', args || {}),
  onCapabilityEvent: (handler) => {
    if (typeof handler !== 'function') return () => {}
    const listener = (_event, payload) => handler(payload || {})
    ipcRenderer.on('eab:capability-event', listener)
    return () => ipcRenderer.removeListener('eab:capability-event', listener)
  },
  // 仅开发自检：在某个原生页里执行脚本，用来构造测试页面状态。
  devPageEval: (pageId, script) => ipcRenderer.invoke('eab:dev-page-eval', {
    pageId: String(pageId || ''),
    script: String(script || ''),
  }),
  openConsole: (href) => ipcRenderer.invoke('eab:open-console', String(href || '')),
  openLocalPreview: (projectId, relPath, sessionId) =>
    ipcRenderer.invoke('eab:open-local-preview', {
      projectId: String(projectId || ''),
      relPath: String(relPath || ''),
      sessionId: String(sessionId || ''),
    }),
  // 本机任意位置的网页文件（fs.search 找到的那种）直接开一个标签页预览。
  // line>0 表示「打开后定位到第 N 行」，由预览页自己滚动高亮。
  previewFilePath: (absPath, sessionId, line) =>
    ipcRenderer.invoke('eab:preview-local-file', {
      absPath: String(absPath || ''),
      sessionId: String(sessionId || ''),
      line: Number(line) || 0,
    }),
  // 文件卡上的内容摘要：只读前面一小段，用来在卡片里显示预览片段/缩略图。
  filePeek: (absPath) => ipcRenderer.invoke('eab:file-peek', { absPath: String(absPath || '') }),
  // 产物/改动状态校准：只问文件在不在，不读内容。
  pathExists: (absPath) => ipcRenderer.invoke('eab:path-exists', { absPath: String(absPath || '') }),
  // 正文图表导出：渲染层生成 PNG data URL，主进程负责另存为，不把 blob: 交给 app:// 解码。
  saveDataUrl: (options) => ipcRenderer.invoke('eab:file-save-data-url', {
    dataUrl: String(options?.dataUrl || ''),
    defaultName: String(options?.defaultName || ''),
  }),
  // 运行记录导出：文本直接交给主进程弹系统另存为，写入 UTF-8 JSON。
  saveTextFile: (options) => ipcRenderer.invoke('eab:file-save-text', {
    text: String(options?.text || ''),
    defaultName: String(options?.defaultName || ''),
  }),
  // 运行记录导入：系统选择 JSON 文件，文本由主进程按 UTF-8 读回。
  openTextFile: () => ipcRenderer.invoke('eab:file-open-text'),
  // 运行记录本机留档：每个工具最近 5 条，按用户数据目录下的单独 JSON 保存。
  loadRunHistory: () => ipcRenderer.invoke('eab:plugin-run-history-load'),
  saveRunHistory: (payload) => ipcRenderer.invoke('eab:plugin-run-history-save', payload || {}),
  // 模式 B：拖入文件取原生绝对路径（File.path 已被移除，只能经 webUtils）。
  pathForDroppedFile: (file) => {
    try {
      return String(webUtils.getPathForFile(file) || '')
    } catch {
      return ''
    }
  },
  // 模式 B：把会话引用根登记到主进程，返回归属设备与根路径。
  registerLocalRef: (payload) =>
    ipcRenderer.invoke('eab:local-ref-register', {
      conversationId: String(payload?.conversationId || ''),
      absPath: String(payload?.absPath || ''),
      localKind: ['file', 'folder'].includes(payload?.localKind) ? payload.localKind : 'folder',
    }),
  // 模式 B：会话结束/切走时主动注销该会话的临时引用根。
  unregisterLocalRef: (payload) =>
    ipcRenderer.invoke('eab:local-ref-unregister', {
      conversationId: String(payload?.conversationId || ''),
    }),
  // 模式 B：草稿临时键登记的引用根，落库后重绑到真实会话 id。
  rebindLocalRef: (payload) =>
    ipcRenderer.invoke('eab:local-ref-rebind', {
      oldConversationId: String(payload?.oldConversationId || ''),
      newConversationId: String(payload?.newConversationId || ''),
    }),
  // M5 文件浏览器：主窗口里开一条项目文件工作区标签（不再单开窗口）。
  openFileWorkspace: (projectId, sessionId, relPath, line, newFile) => ipcRenderer.invoke('eab:file-browser-open-tab', {
    projectId: String(projectId || ''),
    sessionId: String(sessionId || ''),
    relPath: String(relPath || ''),
    line: Math.max(0, Number(line) || 0),
    newFile: newFile === true,
  }),
  // 老接口保留：真正要「在新窗口打开」时才走它。
  openFileBrowser: (projectId) => ipcRenderer.invoke('eab:file-browser-open-window', { projectId: String(projectId || '') }),
  // 个人插件页面：服务端页面禁止被 app:// 主界面 iframe，独立窗口按网页版原样打开。
  openPluginPage: (url, title) => ipcRenderer.invoke('eab:open-plugin-page', {
    url: String(url || ''),
    title: String(title || ''),
  }),
  // 聊天页内联播放本机视频/音频：主进程换成带 token 的 127.0.0.1 地址，支持 Range。
  localMediaUrl: (absPath) => ipcRenderer.invoke('eab:local-media-url', { absPath: String(absPath || '') }),
  // 产物按钮：系统默认应用打开、在资源管理器里选中。
  openFile: (absPath) => ipcRenderer.invoke('eab:open-file', { absPath: String(absPath || '') }),
  revealFile: (absPath) => ipcRenderer.invoke('eab:reveal-file', { absPath: String(absPath || '') }),
  // D4 文件桥：项目根/产物目录里的文件才能另存为或拖出；下载一律落到产物目录。
  saveFile: (options) => ipcRenderer.invoke('eab:file-save', {
    absPath: String(options?.absPath || ''),
    toPath: String(options?.toPath || ''),
  }),
  dragFile: (absPath) => ipcRenderer.send('eab:file-drag', { absPath: String(absPath || '') }),
  downloadFile: (url, name) => ipcRenderer.invoke('eab:file-download', {
    url: String(url || ''),
    name: String(name || ''),
  }),
  fileBridgeInfo: () => ipcRenderer.invoke('eab:file-bridge-info'),
  openArtifacts: () => ipcRenderer.invoke('eab:file-open-artifacts'),
  onFileDragError: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const handler = (_event, message) => callback(String(message || ''))
    ipcRenderer.on('eab:file-drag-error', handler)
    return () => ipcRenderer.removeListener('eab:file-drag-error', handler)
  },
  navigate: (pageId, action, url) => ipcRenderer.invoke('eab:navigate', String(pageId || ''), String(action || ''), url),
  // D12：当前网页的上下文（标题 / 网址 / 选区 / 前 10 个可点元素）
  getBrowserContext: (options) => ipcRenderer.invoke('eab:browser-context', {
    pageId: String(options?.pageId || ''),
    selectionOnly: options?.selectionOnly === true,
  }),
  close: (pageId) => ipcRenderer.invoke('eab:close', String(pageId || '')),
  // D13 浏览器录制为技能：录制 / review / 试运行 / 发布
  recordStart: (options) => ipcRenderer.invoke('eab:record-start', {
    pageId: String(options?.pageId || ''),
    name: String(options?.name || ''),
  }),
  recordPoll: (pageId) => ipcRenderer.invoke('eab:record-poll', { pageId: String(pageId || '') }),
  recordStop: (options) => ipcRenderer.invoke('eab:record-stop', {
    pageId: String(options?.pageId || ''),
    name: String(options?.name || ''),
  }),
  recordStatus: (pageId) => ipcRenderer.invoke('eab:record-status', { pageId: String(pageId || '') }),
  recordList: () => ipcRenderer.invoke('eab:record-list'),
  recordGet: (id) => ipcRenderer.invoke('eab:record-get', String(id || '')),
  recordUpdate: (payload) => ipcRenderer.invoke('eab:record-update', {
    id: String(payload?.id || ''),
    name: payload?.name == null ? undefined : String(payload.name),
    description: payload?.description == null ? undefined : String(payload.description),
    steps: Array.isArray(payload?.steps) ? payload.steps : undefined,
  }),
  recordDelete: (id) => ipcRenderer.invoke('eab:record-delete', String(id || '')),
  recordDryRun: (options) => ipcRenderer.invoke('eab:record-dry-run', {
    id: String(options?.id || ''),
    pageId: String(options?.pageId || ''),
    allowSubmit: options?.allowSubmit === true,
  }),
  recordExport: (options) => ipcRenderer.invoke('eab:record-export', {
    id: String(options?.id || ''),
    name: String(options?.name || ''),
    description: String(options?.description || ''),
    skillId: String(options?.skillId || ''),
  }),
  recordPublish: (options) => ipcRenderer.invoke('eab:record-publish', {
    id: String(options?.id || ''),
    name: String(options?.name || ''),
    description: String(options?.description || ''),
    overwrite: options?.overwrite === true,
  }),
  setBounds: (pageId, rect) =>
    ipcRenderer.send('eab:bounds', {
      pageId: String(pageId || ''),
      rect: {
        x: Number(rect?.x) || 0,
        y: Number(rect?.y) || 0,
        width: Number(rect?.width) || 0,
        height: Number(rect?.height) || 0,
      },
    }),
  show: (pageId) => ipcRenderer.send('eab:show', String(pageId || '')),
  listTabs: (userId, sessionId) =>
    ipcRenderer.invoke('eab:browser-tabs', String(userId || ''), String(sessionId || '')),
  setBrowserSession: (sessionId) =>
    ipcRenderer.invoke('eab:set-browser-session', String(sessionId || '')),
  adoptBrowserSession: (sessionId, pageIds) =>
    ipcRenderer.invoke(
      'eab:adopt-browser-session',
      String(sessionId || ''),
      Array.isArray(pageIds) ? pageIds.map((id) => String(id || '')) : [],
    ),
  activateTab: (pageId) => ipcRenderer.invoke('eab:activate-tab', String(pageId || '')),
  focusShell: () => ipcRenderer.send('eab:focus-shell'),
  focusPage: (pageId) => ipcRenderer.send('eab:focus-page', String(pageId || '')),
  hideAll: () => ipcRenderer.send('eab:hide-all'),
  diagnostics: () => ipcRenderer.invoke('eab:diagnostics'),
  openLogsDirectory: () => ipcRenderer.invoke('eab:diagnostics-open-logs'),
  exportDiagnostics: () => ipcRenderer.invoke('eab:diagnostics-export'),
  // D7：一键体检。sampleMs 只影响内存采样时长（1s–30s），打包版同样可用。
  runDoctor: (options) =>
    ipcRenderer.invoke('eab:doctor-run', {
      sampleMs: Number(options?.sampleMs) || undefined,
      checks: Array.isArray(options?.checks) ? options.checks.map(String) : undefined,
    }),
  // 仅开发自检：跳过保存对话框，把诊断包写到指定路径。
  devDoctorExport: (filePath) => ipcRenderer.invoke('eab:dev-doctor-export', String(filePath || '')),
  // 恢复页专用：重载工作台（保留标签页与终端）/ 真正退出进程。
  recoverWorkspace: () => ipcRenderer.invoke('eab:renderer-recover'),
  quitApp: () => ipcRenderer.invoke('eab:quit'),
  // D10：能力租约状态（设置页展示 + 排障）
  getLeaseState: () => ipcRenderer.invoke('eab:lease-state'),
  issueLease: (payload) =>
    ipcRenderer.invoke('eab:lease-issue', {
      sessionId: String(payload?.sessionId || ''),
      requested: Array.isArray(payload?.requested) ? payload.requested.map(String) : undefined,
      ttlMs: Number(payload?.ttlMs) || undefined,
      force: payload?.force === true,
    }),
  // D9：启动器提交过来的内容（正文 + 选中文字 + 截图 + 最近文件）
  onLauncherSubmit: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:launcher-submit', handler)
    return () => ipcRenderer.removeListener('eab:launcher-submit', handler)
  },
  openLauncher: () => ipcRenderer.invoke('eab:launcher-show'),
  getLauncherState: () => ipcRenderer.invoke('eab:launcher-state'),
  terminalShells: () => ipcRenderer.invoke('eab:terminal-shells'),
  terminalCreate: (options) =>
    ipcRenderer.invoke('eab:terminal-create', {
      cwd: String(options?.cwd || ''),
      cols: Number(options?.cols) || 100,
      rows: Number(options?.rows) || 30,
      conversationId: String(options?.conversationId || ''),
      resumeId: String(options?.resumeId || ''),
      shellId: String(options?.shellId || ''),
    }),
  terminalAdopt: (id, conversationId) =>
    ipcRenderer.invoke('eab:terminal-adopt', String(id || ''), String(conversationId || '')),
  terminalInput: (id, data) =>
    ipcRenderer.send('eab:terminal-input', String(id || ''), String(data || '')),
  terminalResize: (id, cols, rows) =>
    ipcRenderer.send('eab:terminal-resize', String(id || ''), Number(cols) || 0, Number(rows) || 0),
  terminalClose: (id) => ipcRenderer.invoke('eab:terminal-close', String(id || '')),
  terminalRestart: (id) => ipcRenderer.invoke('eab:terminal-restart', String(id || '')),
  terminalCopy: (text) => ipcRenderer.invoke('eab:terminal-copy', String(text || '')),
  terminalReadClipboard: () => ipcRenderer.invoke('eab:terminal-clipboard-read'),
  onTerminalData: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:terminal-data', handler)
    return () => ipcRenderer.removeListener('eab:terminal-data', handler)
  },
  onTerminalExit: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:terminal-exit', handler)
    return () => ipcRenderer.removeListener('eab:terminal-exit', handler)
  },
  onTerminalMeta: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:terminal-meta', handler)
    return () => ipcRenderer.removeListener('eab:terminal-meta', handler)
  },
  onTerminalOpen: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:terminal-agent-open', handler)
    return () => ipcRenderer.removeListener('eab:terminal-agent-open', handler)
  },
  checkUpdates: () => ipcRenderer.invoke('eab:update-check'),
  getUpdateState: () => ipcRenderer.invoke('eab:update-state-get'),
  downloadUpdate: () => ipcRenderer.invoke('eab:update-download'),
  applyUpdate: () => ipcRenderer.invoke('eab:update-apply'),
  onState: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, state) => callback(state)
    ipcRenderer.on('eab:browser-state', handler)
    return () => ipcRenderer.removeListener('eab:browser-state', handler)
  },
  onClosed: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:browser-closed', handler)
    return () => ipcRenderer.removeListener('eab:browser-closed', handler)
  },
  onTabOpen: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, state) => callback(state)
    ipcRenderer.on('eab:browser-tab-open', handler)
    return () => ipcRenderer.removeListener('eab:browser-tab-open', handler)
  },
  onActivate: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:browser-activate', handler)
    return () => ipcRenderer.removeListener('eab:browser-activate', handler)
  },
  onCommand: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:browser-command', handler)
    return () => ipcRenderer.removeListener('eab:browser-command', handler)
  },
  onUpdate: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, state) => callback(state)
    ipcRenderer.on('eab:update-state', handler)
    return () => ipcRenderer.removeListener('eab:update-state', handler)
  },
  // 小窗里点「在主窗口打开 / 新建标签页」时，主窗口会在同一会话上接着开
  onOpenSession: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:open-session', handler)
    return () => ipcRenderer.removeListener('eab:open-session', handler)
  },
})

// D9：AI 小窗（启动器）专用通道。页面自己就是聊天页，这里只补"收上下文 / 关窗 / 置顶"几件主进程才能做的事。
contextBridge.exposeInMainWorld('eabLauncher', {
  onContext: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:launcher-context', handler)
    return () => ipcRenderer.removeListener('eab:launcher-context', handler)
  },
  // 截图比窗口慢：窗口先出来能打字，截图好了再补一个引用
  onContextPatch: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, patch) => callback(patch)
    ipcRenderer.on('eab:launcher-context-patch', handler)
    return () => ipcRenderer.removeListener('eab:launcher-context-patch', handler)
  },
  close: () => ipcRenderer.send('eab:launcher-close'),
  togglePin: () => ipcRenderer.invoke('eab:launcher-pin'),
  // 把当前会话接到主窗口：newTab=true 时顺带在主窗口新开一个网页标签页
  openInMain: (payload) => ipcRenderer.invoke('eab:launcher-open-main', payload || {}),
  getState: () => ipcRenderer.invoke('eab:launcher-state'),
})
