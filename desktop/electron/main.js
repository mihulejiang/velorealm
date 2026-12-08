// VeloRealm desktop shell: serves the web app (app/ and routes/) through app://velorealm and shows it in a native
// window. There is no backend; rides, history and settings stay in the window's IndexedDB / localStorage.
const { app, BrowserWindow, Menu, dialog, ipcMain, net, protocol, session, shell } = require('electron')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { SCHEME, ORIGIN, START_URL, resolveAppFile } = require('./static')

const isMac = process.platform === 'darwin'
// Permissions the web app needs: screen wake lock during a ride and clipboard write for AI/workout copy.
// Everything else is denied. Web Bluetooth uses select-bluetooth-device below.
const ALLOWED_PERMISSIONS = new Set(['screen-wake-lock', 'clipboard-sanitized-write'])

// app:// must be a standard, secure scheme: Web Bluetooth and the wake lock need a secure context, and ES modules,
// fetch() and IndexedDB need a real origin.
protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
])

let win = null

// Packaged: the web app copied to Resources/velorealm by build.py. Unpacked: the repository checkout.
const contentRoot = () =>
  app.isPackaged ? path.join(process.resourcesPath, 'velorealm') : path.join(__dirname, '..', '..')

function serveApp() {
  const root = contentRoot()
  protocol.handle(SCHEME, async (request) => {
    const file = resolveAppFile(root, request.url)
    if (!file) return new Response('Not found', { status: 404 })
    try {
      const resp = await net.fetch(pathToFileURL(file).toString())
      const headers = new Headers(resp.headers)
      headers.set('Cache-Control', 'no-store')
      return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })
}

// ---------- Bluetooth device chooser ----------
// Electron shows no chooser for navigator.bluetooth.requestDevice(): it emits select-bluetooth-device, repeatedly
// while the scan finds devices, and waits for the callback (a deviceId, or '' to cancel).
let chooser = null // { window, callback }
let latestDevices = [] // the newest list from select-bluetooth-device

function closeChooser(deviceId) {
  if (!chooser) return
  const { window, callback } = chooser
  chooser = null
  callback(deviceId)
  if (!window.isDestroyed()) window.destroy()
}

function showChooser(parent, devices, callback) {
  if (chooser && !chooser.window.isDestroyed()) {
    chooser.callback = callback
    chooser.window.webContents.send('bluetooth-chooser:devices', devices)
    return
  }
  const window = new BrowserWindow({
    parent,
    modal: true,
    width: 420,
    height: 400,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    title: '选择蓝牙设备',
    show: false,
    backgroundColor: '#111311',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'chooser-preload.js'),
    },
  })
  chooser = { window, callback }
  window.setMenu(null)
  window.on('closed', () => closeChooser(''))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.once('did-finish-load', () => {
    window.webContents.send('bluetooth-chooser:devices', latestDevices)
    window.show()
  })
  window.loadFile(path.join(__dirname, 'chooser.html'))
}


ipcMain.on('bluetooth-chooser:select', (event, deviceId) => {
  if (!chooser || event.sender !== chooser.window.webContents) return
  const known = deviceId === '' || latestDevices.some((device) => device.deviceId === deviceId)
  closeChooser(known ? deviceId : '')
})

// Pairing prompts (Windows and Linux; macOS pairs through the system). Trainers and heart-rate straps normally need
// none; PIN entry is not supported and is declined.
function handlePairing(details, callback) {
  const show = (options) => (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))
  const name = details.deviceName || details.deviceId
  if (details.pairingKind !== 'confirm' && details.pairingKind !== 'confirmPin') {
    show({ type: 'warning', message: `${name} 需要输入 PIN 码配对`, detail: '暂不支持这类设备。' })
    callback({ confirmed: false })
    return
  }
  show({
    type: 'question',
    buttons: ['配对', '取消'],
    defaultId: 0,
    cancelId: 1,
    message: `与 ${name} 配对？`,
    detail: details.pairingKind === 'confirmPin' ? `请确认设备上显示的 PIN 码为 ${details.pin}。` : undefined,
  }).then(({ response }) => callback({ confirmed: response === 0 }))
}

// ---------- Window ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: 'VeloRealm',
    show: false,
    autoHideMenuBar: true,
    // --background in app/style.css; the app is dark-only.
    backgroundColor: '#111311',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // A ride must keep running when the window is covered or minimized: physics and trainer grade commands run on
      // a 100 ms timer that Chromium would otherwise throttle to once a second (once a minute after 5 minutes), and
      // a hidden page cannot hold the screen wake lock.
      backgroundThrottling: false,
    },
  })
  win.once('ready-to-show', () => win.show())
  win.on('closed', () => {
    win = null
  })
  // Only the app origin loads in the window; map attributions and other links open in the system browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (['http:', 'https:', 'mailto:'].includes(new URL(url).protocol)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    const target = new URL(url)
    if (target.origin === ORIGIN) return
    event.preventDefault()
    if (['http:', 'https:'].includes(target.protocol)) shell.openExternal(url)
  })
  win.webContents.on('select-bluetooth-device', (event, devices, callback) => {
    event.preventDefault()
    latestDevices = devices
    showChooser(win, devices, callback)
  })
  win.loadURL(START_URL)
}

function showWindow() {
  if (!app.isReady()) return
  if (!win) return createWindow()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function buildMenu() {
  const view = [{ role: 'reload' }, { role: 'forceReload' }]
  if (!app.isPackaged) view.push({ role: 'toggleDevTools' })
  view.push({ type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' })
  view.push({ type: 'separator' }, { role: 'togglefullscreen' })
  const template = [
    { label: 'File', submenu: [{ role: isMac ? 'close' : 'quit' }] },
    { role: 'editMenu' },
    { label: 'View', submenu: view },
    { role: 'windowMenu' },
  ]
  if (isMac) template.unshift({ role: 'appMenu' })
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', showWindow)
  // macOS keeps the app running without windows; the Dock icon reopens the window.
  app.on('activate', showWindow)
  app.on('window-all-closed', () => {
    if (!isMac) app.quit()
  })
  app.whenReady().then(() => {
    serveApp()
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      callback(ALLOWED_PERMISSIONS.has(permission))
    })
    if (typeof session.defaultSession.setBluetoothPairingHandler === 'function') {
      session.defaultSession.setBluetoothPairingHandler(handlePairing)
    }
    buildMenu()
    createWindow()
  })
}
