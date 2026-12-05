// D17：本地文件预览页的桥。只暴露一个"用 ticket 换内容"的只读方法，
// 读盘、路径校验、过期判断全部在主进程（eab:local-preview-read）。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('eabLocalPreview', {
  read: (ticket) => ipcRenderer.invoke('eab:local-preview-read', String(ticket || '')),
})
