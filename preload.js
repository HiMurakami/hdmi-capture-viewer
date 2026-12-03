const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  restoreAndStartDrag: (payload) => ipcRenderer.send('restore-and-drag-start', payload),
  moveWindowDrag: () => ipcRenderer.send('window-drag-move'),
  endWindowDrag: () => ipcRenderer.send('window-drag-end'),
  toggleMaximize: () => ipcRenderer.send('toggle-maximize'),
  showContextMenu: (state) => ipcRenderer.send('show-context-menu', state),

  onRequestContextMenu: (callback) => {
    ipcRenderer.on('request-context-menu', () => callback());
  },
  onWindowStateChanged: (callback) => {
    ipcRenderer.on('window-state-changed', (_event, windowState) => callback(windowState));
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
  onAlwaysOnTopChanged: (callback) => {
    ipcRenderer.on('always-on-top-changed', (_event, enabled) => callback(enabled));
  },
});
