// M5 文件浏览器的桥：只暴露「列目录 / 读文件 / 用系统应用打开 / 在资源管理器定位」四个只读动作。
// 真正的路径校验、cookie、请求服务端都在主进程做，页面拿不到任意文件读写能力。
const { contextBridge, ipcRenderer } = require('electron')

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
  // PDF 一次一页：服务端渲染成 PNG 回来。
  pdf: (projectId, relPath, page) => call('eab:file-browser-pdf', {
    projectId: String(projectId || ''),
    path: String(relPath || ''),
    page: Number(page) || 1,
  }),
})
