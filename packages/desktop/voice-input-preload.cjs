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
  // D363 半句早动作：录音途中的半句话是「已说到的音频」，只给主进程做前置判断
  partial(payload) {
    ipcRenderer.send('eab:voice-partial', payload || {})
  },
  // D373 候选点选：只回传「选了第几条」，路径一律留在主进程
  pick(payload) {
    ipcRenderer.send('eab:voice-pick', payload || {})
  },
  fail(payload) {
    ipcRenderer.send('eab:voice-failed', payload || {})
  },
})
