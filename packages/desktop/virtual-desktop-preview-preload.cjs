const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('eabVirtualDesktop', {
  frame: (payload) => ipcRenderer.invoke('eab:virtual-desktop-frame', payload),
  input: (payload) => ipcRenderer.invoke('eab:virtual-desktop-input', payload),
  menuBar: (payload) => ipcRenderer.invoke('eab:virtual-desktop-menu-bar', payload),
  menuCommand: (payload) => ipcRenderer.invoke('eab:virtual-desktop-menu-command', payload),
  focusWindow: (payload) => ipcRenderer.invoke('eab:virtual-desktop-focus-window', payload),
  stats: (payload) => ipcRenderer.invoke('eab:virtual-desktop-stats', payload),
  status: (payload) => ipcRenderer.invoke('eab:virtual-desktop-status', payload),
  openComputer: (payload) => ipcRenderer.invoke('eab:virtual-desktop-open-computer', payload),
  openApps: (payload) => ipcRenderer.invoke('eab:virtual-desktop-open-apps', payload),
  startApps: (payload) => ipcRenderer.invoke('eab:virtual-desktop-start-apps', payload),
  openApp: (payload) => ipcRenderer.invoke('eab:virtual-desktop-open-app', payload),
  appIcons: (payload) => ipcRenderer.invoke('eab:virtual-desktop-app-icons', payload),
  openFile: (payload) => ipcRenderer.invoke('eab:virtual-desktop-open-file', payload),
  openRecent: (payload) => ipcRenderer.invoke('eab:virtual-desktop-open-recent', payload),
  shareStart: (payload) => ipcRenderer.invoke('eab:virtual-desktop-share-start', payload),
  shareStop: (payload) => ipcRenderer.invoke('eab:virtual-desktop-share-stop', payload),
  shareStatus: (payload) => ipcRenderer.invoke('eab:virtual-desktop-share-status', payload),
  shareCopy: (payload) => ipcRenderer.invoke('eab:virtual-desktop-share-copy', payload),
  windowAction: (payload) => ipcRenderer.invoke('eab:virtual-desktop-window-action', payload),
  close: (payload) => ipcRenderer.invoke('eab:virtual-desktop-close', payload),
})
