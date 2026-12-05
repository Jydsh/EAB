const { contextBridge, ipcRenderer } = require('electron')

// 启动器窗口只这三个能力：收上下文、提交、关掉。不能碰终端/文件/浏览器。
contextBridge.exposeInMainWorld('eabLauncher', {
  onContext: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('eab:launcher-context', handler)
    return () => ipcRenderer.removeListener('eab:launcher-context', handler)
  },
  // 截图比窗口慢：窗口先出来能打字，截图好了再补一个 chip
  onContextPatch: (callback) => {
    if (typeof callback !== 'function') return () => undefined
    const handler = (_event, patch) => callback(patch)
    ipcRenderer.on('eab:launcher-context-patch', handler)
    return () => ipcRenderer.removeListener('eab:launcher-context-patch', handler)
  },
  submit: (payload) =>
    ipcRenderer.send('eab:launcher-submit', {
      text: String(payload?.text || ''),
      selection: String(payload?.selection || ''),
      screenshot: payload?.screenshot || null,
      recentFiles: Array.isArray(payload?.recentFiles) ? payload.recentFiles : [],
    }),
  close: () => ipcRenderer.send('eab:launcher-close'),
  // 上下文多的时候 chips 会换行，卡片自己报需要多高，主进程改窗口高度
  resize: (height) => ipcRenderer.send('eab:launcher-resize', Number(height) || 0),
})
