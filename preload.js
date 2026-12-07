const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  startWindowDrag: () => ipcRenderer.send('window-drag-start'),
  restoreAndStartDrag: (payload) => ipcRenderer.send('restore-and-drag-start', payload),
  moveWindowDrag: () => ipcRenderer.send('window-drag-move'),
  endWindowDrag: () => ipcRenderer.send('window-drag-end'),
  toggleMaximize: () => ipcRenderer.send('toggle-maximize'),
  showContextMenu: (state) => ipcRenderer.send('show-context-menu', state),
  openNewWindow: (payload) => ipcRenderer.send('open-new-window', payload),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (partial) => ipcRenderer.send('save-settings', partial),

  onWindowStateChanged: (callback) => {
    ipcRenderer.on('window-state-changed', (_event, windowState) => callback(windowState));
  },
  onSnapPreviewChanged: (callback) => {
    ipcRenderer.on('snap-preview-changed', (_event, active) => callback(active));
  },
  onSetResolution: (callback) => {
    ipcRenderer.on('set-resolution', (_event, resolution) => callback(resolution));
  },
  onSetDevice: (callback) => {
    ipcRenderer.on('set-device', (_event, deviceId) => callback(deviceId));
  },
  onSetObjectFit: (callback) => {
    ipcRenderer.on('set-object-fit', (_event, objectFit) => callback(objectFit));
  },
  onRefreshDevices: (callback) => {
    ipcRenderer.on('refresh-devices', () => callback());
  },
  onZOrderChanged: (callback) => {
    ipcRenderer.on('z-order-changed', (_event, mode) => callback(mode));
  },
  onLockChanged: (callback) => {
    ipcRenderer.on('lock-changed', (_event, locked) => callback(locked));
  },
  onToggleNoSignalCover: (callback) => {
    ipcRenderer.on('toggle-no-signal-cover', () => callback());
  },
  onCaptureNoSignalReference: (callback) => {
    ipcRenderer.on('capture-no-signal-reference', () => callback());
  },
  onResetNoSignalReference: (callback) => {
    ipcRenderer.on('reset-no-signal-reference', () => callback());
  },
});
