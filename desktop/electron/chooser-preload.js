// Bridge for chooser.html: receives the devices found so far and reports the user's choice.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('chooser', {
  onMeta: (callback) => ipcRenderer.on('bluetooth-chooser:meta', (_event, meta) => callback(meta)),
  onDevices: (callback) => ipcRenderer.on('bluetooth-chooser:devices', (_event, devices) => callback(devices)),
  select: (deviceId) => ipcRenderer.send('bluetooth-chooser:select', String(deviceId)),
  cancel: () => ipcRenderer.send('bluetooth-chooser:select', ''),
})
