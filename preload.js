const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  startWindowDrag: () => ipcRenderer.send('window-drag-start'),
  moveWindowDrag: () => ipcRenderer.send('window-drag-move'),
  endWindowDrag: () => ipcRenderer.send('window-drag-end'),
  showContextMenu: (state) => ipcRenderer.send('show-context-menu', state),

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
