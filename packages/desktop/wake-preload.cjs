/**
 * D278 语音唤醒的桥：只给隐藏的 wake-listener.html 用。
 * 拿唤醒词与阈值、把一段 16k 浮点 PCM 交主进程本地识别、命中回报。
 */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('eabWake', {
  config: () => ipcRenderer.invoke('eab:wake-config'),
  transcribe: (payload) => ipcRenderer.invoke('eab:wake-transcribe', payload || {}),
  hit: (payload) => ipcRenderer.send('eab:wake-hit', payload || {}),
  fail: (payload) => ipcRenderer.send('eab:wake-failed', payload || {}),
})
