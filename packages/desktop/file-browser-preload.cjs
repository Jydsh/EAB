// M5 文件浏览器的桥：只暴露「列目录 / 读文件 / 用系统应用打开 / 在资源管理器定位」四个只读动作。
// 真正的路径校验、cookie、请求服务端都在主进程做，页面拿不到任意文件读写能力。
const { contextBridge, ipcRenderer, webUtils } = require('electron')

const call = (channel, payload) => ipcRenderer.invoke(channel, payload)

contextBridge.exposeInMainWorld('eabFiles', {
  bootstrap: (projectId) => call('eab:file-browser-bootstrap', { projectId: String(projectId || '') }),
  list: (projectId, path) => call('eab:file-browser-list', { projectId: String(projectId || ''), path: String(path || '') }),
  read: (absPath) => call('eab:file-browser-read', { absPath: String(absPath || '') }),
  // 保存走服务端接口（项目根在桌面端，只有 bridge 知道真实磁盘位置）。
  save: (projectId, relPath, text, options) => call('eab:file-browser-save', {
    projectId: String(projectId || ''),
    path: String(relPath || ''),
    text: String(text ?? ''),
    baseUpdatedAt: Number(options?.baseUpdatedAt) || 0,
    force: options?.force === true,
  }),
  openPath: (absPath) => call('eab:file-browser-open', { absPath: String(absPath || '') }),
  reveal: (absPath) => call('eab:file-browser-reveal', { absPath: String(absPath || '') }),
  // Office 文档只拿「拆好的结构」（标题/段落/表格/单元格/幻灯片文字），不拿原始字节。
  office: (projectId, relPath) => call('eab:file-browser-office', {
    projectId: String(projectId || ''),
    path: String(relPath || ''),
  }),
  saveAs: (projectId, relPath, text, overwrite) => call('eab:file-browser-save-as', {
    projectId: String(projectId || ''),
    path: String(relPath || ''),
    text: String(text ?? ''),
    overwrite: overwrite === true,
  }),
  // 目录树上的三种写操作：新建文件夹 / 重命名 / 删单文件（都经服务端项目根校验）。
  mkdir: (projectId, relPath) => call('eab:file-browser-mkdir', {
    projectId: String(projectId || ''),
    path: String(relPath || ''),
  }),
  rename: (projectId, relPath, name) => call('eab:file-browser-rename', {
    projectId: String(projectId || ''),
    path: String(relPath || ''),
    name: String(name || ''),
  }),
  remove: (projectId, relPath) => call('eab:file-browser-delete', {
    projectId: String(projectId || ''),
    path: String(relPath || ''),
  }),
  // 移动：名字不变，只换所在目录；空 to 表示项目根。
  move: (projectId, relPath, toDir) => call('eab:file-browser-move', {
    projectId: String(projectId || ''),
    path: String(relPath || ''),
    to: String(toDir || ''),
  }),
  // 右侧 AI 栏：建会话 / 发消息 / 拉最新一页。
  chat: (action, payload) => call('eab:file-browser-chat', {
    action: String(action || ''),
    ...(payload && typeof payload === 'object' ? payload : {}),
  }),
  // PDF 一次一页：服务端渲染成 PNG 回来。
  pdf: (projectId, relPath, page) => call('eab:file-browser-pdf', {
    projectId: String(projectId || ''),
    path: String(relPath || ''),
    page: Number(page) || 1,
  }),
  // 改动视图的写动作：只接受 action + 项目内相对路径（提交另带一行提交信息），项目根由主进程查本机绑定。
  gitWrite: (action, options) => call('eab:file-browser-git-write', {
    projectId: String(options?.projectId || ''),
    action: String(action || ''),
    paths: Array.isArray(options?.paths) ? options.paths.map((item) => String(item || '')) : [],
    message: String(options?.message || ''),
  }),
  git: (action, options) => call('eab:file-browser-git', {
    projectId: String(options?.projectId || ''),
    action: String(action || 'status'),
    path: String(options?.path || ''),
    staged: options?.staged === true,
  }),
  // 拖拽：从资源管理器拖进来的 File 只能经 webUtils 拿真实路径（File.path 已被移除）。
  pathForFile: (file) => {
    try {
      return String(webUtils.getPathForFile(file) || '')
    } catch {
      return ''
    }
  },
  // 往外拖由主进程启动原生拖拽，拖到桌面/微信就是一份真文件。
  startDrag: (absPath) => ipcRenderer.send('eab:file-browser-drag-start', { absPath: String(absPath || '') }),
  onDragError: (handler) => {
    if (typeof handler !== 'function') return () => {}
    const listener = (_event, message) => handler(String(message || '拖拽失败'))
    ipcRenderer.on('eab:file-browser-drag-error', listener)
    return () => ipcRenderer.removeListener('eab:file-browser-drag-error', listener)
  },
  // 关窗拦截：主进程问一句「能关吗」，页面确认后调 confirmClose 才真的关。
  onCloseRequest: (handler) => {
    if (typeof handler !== 'function') return () => {}
    const listener = () => handler()
    ipcRenderer.on('eab:file-browser-close-request', listener)
    return () => ipcRenderer.removeListener('eab:file-browser-close-request', listener)
  },
  confirmClose: () => ipcRenderer.send('eab:file-browser-close-confirm'),
  // 驻留回收前主进程问一句「现在能放掉这个页面吗」：页面有未保存改动就回 safe=false。
  onReleaseRequest: (handler) => {
    if (typeof handler !== 'function') return () => {}
    const listener = (_event, token, pageId) => {
      let safe = false
      try {
        safe = handler() !== false
      } catch {
        safe = false
      }
      ipcRenderer.send('eab:file-browser-release-answer', {
        token: String(token || ''),
        pageId: String(pageId || ''),
        safe: Boolean(safe),
      })
    }
    ipcRenderer.on('eab:file-browser-release-request', listener)
    return () => ipcRenderer.removeListener('eab:file-browser-release-request', listener)
  },
  // 系统「用 EAB 打开」或任务改动定位：主进程推相对路径和行号，页面换标签并定位。
  onOpenPath: (handler) => {
    if (typeof handler !== 'function') return () => {}
    const listener = (_event, payload) => {
      if (payload && typeof payload === 'object') handler(String(payload.relPath || ''), Math.max(0, Number(payload.line) || 0))
      else handler(String(payload || ''), 0)
    }
    ipcRenderer.on('eab:file-browser-open-path', listener)
    return () => ipcRenderer.removeListener('eab:file-browser-open-path', listener)
  },
  // 新标签页的「新建文件」：主进程推一条就落到树头那个新建输入框。
  onNewFile: (handler) => {
    if (typeof handler !== 'function') return () => {}
    const listener = () => handler()
    ipcRenderer.on('eab:file-browser-new-file', listener)
    return () => ipcRenderer.removeListener('eab:file-browser-new-file', listener)
  },
})
