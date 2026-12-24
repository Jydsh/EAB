const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('eabComputerBar', {
  state: () => ipcRenderer.invoke('eab:computer-bar-state'),
  act: (kind) => ipcRenderer.invoke('eab:computer-bar-action', { kind: String(kind || '') }),
  onState: (callback) => {
    if (typeof callback !== 'function') return () => { }
    const listener = (_event, payload) => {
      try {
        callback(payload && typeof payload === 'object' ? payload : {})
      } catch { }
    }
    ipcRenderer.on('eab:computer-bar-state-changed', listener)
    return () => ipcRenderer.removeListener('eab:computer-bar-state-changed', listener)
  },
})
