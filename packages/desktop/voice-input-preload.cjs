/**
 * D15 语音悬浮窗的桥。
 *
 * 只给 voice-input.html 用：收主进程指令、回传录到的音频、回报失败。
 * 页面拿不到任何文件、命令或凭据能力。
 */

const { contextBridge, ipcRenderer } = require('electron')

const COMMAND_CHANNEL = 'eab:voice-command'

contextBridge.exposeInMainWorld('eabVoice', {
  onCommand(callback) {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, command) => callback(command || {})
    ipcRenderer.on(COMMAND_CHANNEL, listener)
    return () => ipcRenderer.removeListener(COMMAND_CHANNEL, listener)
  },
  ready(payload) {
    ipcRenderer.send('eab:voice-ready', payload || {})
  },
  submit(payload) {
    ipcRenderer.send('eab:voice-audio', payload || {})
  },
  fail(payload) {
    ipcRenderer.send('eab:voice-failed', payload || {})
  },
})
