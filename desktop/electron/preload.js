// Preload bridge for the main VeloRealm window (sandboxed, context-isolated).
// Web browsers leave window.velorealmDesktop undefined so web mode stays completely unchanged.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('velorealmDesktop', {
  platform: process.platform,
  setPowerSaveBlocker: (active) => ipcRenderer.invoke('desktop:power-save', !!active),
  setRideActive: (active) => ipcRenderer.send('desktop:ride-active', !!active),
  getVeloTraceStatus: () => ipcRenderer.invoke('desktop:velotrace-status'),
  sendFitToVeloTrace: (filename, bytes) =>
    ipcRenderer.invoke('desktop:velotrace-upload', {
      filename: String(filename || 'ride.fit'),
      bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
    }),
  openVeloTrace: () => ipcRenderer.invoke('desktop:velotrace-open'),
  onDeepLink: (callback) => {
    if (typeof callback !== 'function') return
    ipcRenderer.on('desktop:deep-link', (_event, url) => callback(url))
  },
})
