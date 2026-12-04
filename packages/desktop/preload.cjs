const { contextBridge, ipcRenderer } = require('electron')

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
  getDesktopPreferences: () => ipcRenderer.invoke('eab:desktop-preferences-get'),
  getComputerControl: (sessionId) => ipcRenderer.invoke('eab:computer-control-get', String(sessionId || '')),
  setComputerControl: (payload) =>
    ipcRenderer.invoke('eab:computer-control-set', {
      mode: ['off', 'session', 'always'].includes(payload?.mode) ? payload.mode : 'off',
      sessionId: String(payload?.sessionId || ''),
      confirmSensitive: typeof payload?.confirmSensitive === 'boolean' ? payload.confirmSensitive : undefined,
    }),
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
  notifyTargetReady: () => ipcRenderer.send('eab:desktop-target-ready'),
  saveServer: (url) => ipcRenderer.invoke('eab:save-server', String(url || '')),
  testServer: (url) => ipcRenderer.invoke('eab:test-server', String(url || '')),
  trustServer: (url) => ipcRenderer.invoke('eab:trust-server', String(url || '')),
  getServer: () => ipcRenderer.invoke('eab:get-server'),
  returnToChat: () => ipcRenderer.invoke('eab:return-to-chat'),
  getDesktopInfo: () => ipcRenderer.invoke('eab:desktop-info'),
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
  openConsole: (href) => ipcRenderer.invoke('eab:open-console', String(href || '')),
  openLocalPreview: (projectId, relPath, sessionId) =>
    ipcRenderer.invoke('eab:open-local-preview', {
      projectId: String(projectId || ''),
      relPath: String(relPath || ''),
      sessionId: String(sessionId || ''),
    }),
  navigate: (pageId, action, url) => ipcRenderer.invoke('eab:navigate', String(pageId || ''), String(action || ''), url),
  close: (pageId) => ipcRenderer.invoke('eab:close', String(pageId || '')),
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
})
