// VeloRealm desktop shell: serves the web app (app/ and routes/) through app://velorealm and shows it in a native
// window. There is no backend; rides, history and settings stay in the window's IndexedDB / localStorage.
const { app, BrowserWindow, Menu, dialog, ipcMain, net, powerSaveBlocker, protocol, session, shell } = require('electron')
const { sendFitFile } = require('./velotrace-upload')
const { createVeloTraceBridge } = require('./velotrace-bridge')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { SCHEME, ORIGIN, START_URL, resolveAppFile } = require('./static')
const {
  RELEASES_API,
  compareVersions,
  extractVeloTraceActivityId,
  getBluetoothChooserMeta,
  getVeloTraceInstancePath,
  openVeloTraceWithFallback,
  parseVeloTraceInstance,
  pickInstallerAsset,
  pickLatestRelease,
  sanitizeDeepLink,
} = require('./helpers')
const { L, getLang, setLang } = require('./lang')

const isMac = process.platform === 'darwin'
// Shell language: the system locale until the web app reports its own choice (desktop:ui-lang).
const isZh = () => getLang() === 'zh'
// Permissions the web app needs: screen wake lock during a ride and clipboard write for AI/workout copy.
// Everything else is denied. Web Bluetooth uses select-bluetooth-device below.
const ALLOWED_PERMISSIONS = new Set(['screen-wake-lock', 'clipboard-sanitized-write'])
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024

// app:// must be a standard, secure scheme: Web Bluetooth and the wake lock need a secure context, and ES modules,
// fetch() and IndexedDB need a real origin.
protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
])

let win = null
let winLoaded = false
let rideActive = false
let finishSavePending = false
let allowCloseOnce = false
let allowQuitOnce = false
let confirmingLeave = false
let powerBlockerId = null
let pendingDeepLink = null

function setPowerSaveBlocker(active) {
  if (active) {
    if (powerBlockerId == null || !powerSaveBlocker.isStarted(powerBlockerId)) {
      powerBlockerId = powerSaveBlocker.start('prevent-display-sleep')
    }
  } else if (powerBlockerId != null) {
    if (powerSaveBlocker.isStarted(powerBlockerId)) powerSaveBlocker.stop(powerBlockerId)
    powerBlockerId = null
  }
}

function dispatchDeepLink(rawUrl) {
  const clean = sanitizeDeepLink(rawUrl)
  if (!clean) return
  if (win && !win.isDestroyed() && winLoaded) {
    showWindow()
    win.webContents.send('desktop:deep-link', clean)
  } else {
    pendingDeepLink = clean
    if (app.isReady()) showWindow()
  }
}

// ---------- Local VeloTrace bridge (read-only discovery, loopback-only upload) ----------
function isPidAlive(pid) {
  if (!pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err && err.code === 'EPERM'
  }
}

async function detectVeloTrace() {
  const filePath = getVeloTraceInstancePath(process.platform, process.env, os.homedir())
  let raw
  try {
    raw = await fs.promises.readFile(filePath, 'utf8')
  } catch {
    return { running: false, url: null }
  }
  const info = parseVeloTraceInstance(raw)
  if (!info || !isPidAlive(info.pid)) return { running: false, url: null }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 1500)
  try {
    if (info.healthUrl) {
      const resp = await net.fetch(info.healthUrl, {
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        credentials: 'omit',
        signal: ac.signal,
      })
      if (resp.status === 200) {
        const body = await resp.json().catch(() => null)
        if (body && body.app === 'velotrace') return { running: true, url: info.url }
      }
      return { running: false, url: null }
    }
    const resp = await net.fetch(`${info.url}/api/v1/health`, {
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      credentials: 'omit',
      signal: ac.signal,
    })
    if (resp.status === 200) return { running: true, url: info.url }
  } catch {
    // VeloTrace process not listening or timed out
  } finally {
    clearTimeout(timer)
  }
  return { running: false, url: null }
}

async function uploadFitToVeloTrace(filename, rawBytes, retryOf) {
  if (typeof filename !== 'string' || !filename.toLowerCase().endsWith('.fit')) {
    return { ok: false, error: L('仅支持上传 .fit 活动文件', 'Only .fit activity files can be uploaded') }
  }
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : Uint8Array.from(rawBytes || [])
  if (!bytes.byteLength || bytes.byteLength > MAX_UPLOAD_BYTES) {
    return { ok: false, error: L('FIT 文件大小超出允许范围', 'The FIT file size is out of range') }
  }
  const status = await detectVeloTrace()
  if (!status.running || !status.url) {
    return { ok: false, error: L('未检测到运行中的本机 VeloTrace', 'VeloTrace is not running on this computer') }
  }

  // Step 1: 在本机桌面版 VeloTrace（DESKTOP_MODE）下通过 local-sign-in 获取短期访问令牌
  let accessToken = null
  const authAc = new AbortController()
  const authTimer = setTimeout(() => authAc.abort(), 5000)
  try {
    const authResp = await net.fetch(`${status.url}/api/v1/auth/local-sign-in`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      credentials: 'omit',
      signal: authAc.signal,
    })
    if (authResp.status === 404) {
      return { ok: false, error: L('当前本机 VeloTrace 未开启桌面免登录模式，请先导出 FIT 后在 VeloTrace 网页中手动导入', 'Local sign-in is not enabled in this VeloTrace. Export the FIT and import it in VeloTrace manually') }
    }
    if (!authResp.ok) {
      return { ok: false, error: L(`本机 VeloTrace 本地鉴权失败（HTTP ${authResp.status}），可导出 FIT 手动导入`, `VeloTrace local sign-in failed (HTTP ${authResp.status}). You can export the FIT and import it manually`) }
    }
    const authData = await authResp.json().catch(() => null)
    if (authData?.next_step === 'tokens' && typeof authData.access_token === 'string' && authData.access_token) {
      accessToken = authData.access_token
    } else {
      return { ok: false, error: L('请先在 VeloTrace 中完成账号初始化或登录后再同步，也可导出 FIT 手动导入', 'Finish account setup or sign in to VeloTrace before syncing, or export the FIT and import it manually') }
    }
  } catch (err) {
    return { ok: false, error: L(`连接 VeloTrace 鉴权失败：${err.message}`, `Could not sign in to VeloTrace: ${err.message}`) }
  } finally {
    clearTimeout(authTimer)
  }

  const result = await sendFitFile({
    fetch: (url, options) => net.fetch(url, options), url: status.url, accessToken, filename, bytes,
    retryOf: typeof retryOf === 'string' ? retryOf : null,
  })
  if (result?.ok) {
    const activityId = extractVeloTraceActivityId({ activity_ids: result.activityIds })
    return { ...result, activityId, url: status.url }
  }
  return result
}

// ---------- Update download ----------
// Saves the installer for this platform to the Downloads folder and opens it (the .dmg mounts, the Windows setup
// starts). Nothing is replaced in place: builds are ad-hoc signed, which the platform auto-updaters refuse.
let installerDownload = null
async function downloadInstaller(asset, releaseUrl) {
  const zh = isZh()
  const show = (opts) => (win && !win.isDestroyed() ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts))
  if (installerDownload) return installerDownload
  const target = path.join(app.getPath('downloads'), asset.name)
  const partial = `${target}.part`
  const setProgress = (v) => { if (win && !win.isDestroyed()) win.setProgressBar(v) }
  installerDownload = (async () => {
    const ac = new AbortController()
    let idle = setTimeout(() => ac.abort(), 30000)
    let out = null
    try {
      const resp = await net.fetch(asset.url, { headers: { 'User-Agent': `VeloRealm/${app.getVersion()}` }, signal: ac.signal })
      if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`)
      out = fs.createWriteStream(partial)
      const hash = crypto.createHash('sha256')
      let received = 0
      setProgress(0)
      for await (const chunk of resp.body) {
        clearTimeout(idle)
        idle = setTimeout(() => ac.abort(), 30000)
        received += chunk.byteLength
        if (received > asset.size) throw new Error('size mismatch')
        hash.update(chunk)
        if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve))
        setProgress(received / asset.size)
      }
      await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())))
      out = null
      if (received !== asset.size) throw new Error('size mismatch')
      if (asset.sha256 && hash.digest('hex') !== asset.sha256) throw new Error('checksum mismatch')
      await fs.promises.rename(partial, target)
      setProgress(-1)
      const { response } = await show({
        type: 'info',
        title: zh ? '下载完成' : 'Download Complete',
        message: zh ? `已保存到“下载”文件夹：${asset.name}` : `Saved to Downloads: ${asset.name}`,
        detail: isMac
          ? (zh ? '打开后把 VeloRealm 拖入“应用程序”替换旧版本；替换前请先退出 VeloRealm。' : 'Open it and drag VeloRealm into Applications to replace the old version. Quit VeloRealm before replacing.')
          : (zh ? '安装程序启动后请先退出 VeloRealm，再继续安装。' : 'Quit VeloRealm once the installer starts, then continue the setup.'),
        buttons: zh ? ['立即打开', '在文件夹中显示', '稍后'] : ['Open Now', 'Show in Folder', 'Later'],
        defaultId: 0,
        cancelId: 2,
      })
      if (response === 0) {
        const failure = await shell.openPath(target)
        if (failure) shell.showItemInFolder(target)
      } else if (response === 1) shell.showItemInFolder(target)
    } catch (err) {
      setProgress(-1)
      if (out) out.destroy()
      await fs.promises.rm(partial, { force: true }).catch(() => {})
      console.error(`Installer download failed: ${err?.message || err}`)
      const { response } = await show({
        type: 'warning',
        title: zh ? '下载失败' : 'Download Failed',
        message: zh ? '安装包没有下载完成' : 'The installer was not downloaded',
        detail: err?.name === 'AbortError'
          ? (zh ? '连接中断或超时。可以稍后重试，或到发布页手动下载。' : 'The connection stalled. Try again later or download it from the release page.')
          : (zh ? `原因：${err?.message || err}。未完成的文件已删除。` : `Reason: ${err?.message || err}. The partial file was removed.`),
        buttons: releaseUrl ? (zh ? ['打开发布页', '关闭'] : ['Open Release Page', 'Close']) : [zh ? '关闭' : 'Close'],
        defaultId: 0,
        cancelId: releaseUrl ? 1 : 0,
      })
      if (releaseUrl && response === 0) shell.openExternal(releaseUrl)
    } finally {
      clearTimeout(idle)
      installerDownload = null
    }
  })()
  return installerDownload
}

// ---------- Update check ----------
// At startup (`manual` false) it stays silent unless a newer version exists; from the menu it also reports
// "up to date", "no release yet" and failures.
async function checkForUpdates(manual) {
  const zh = isZh()
  const current = app.getVersion()
  const show = (opts) => (win && !win.isDestroyed() ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts))
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 8000)
  try {
    const resp = await net.fetch(RELEASES_API, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `VeloRealm/${current}`,
      },
      signal: ac.signal,
    })
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
    const release = pickLatestRelease(await resp.json())
    if (!release) {
      if (!manual) return
      await show({
        type: 'info',
        title: zh ? '检查更新' : 'Check for Updates',
        message: zh ? `当前版本 v${current}` : `Current version v${current}`,
        detail: zh ? 'GitHub 仓库暂未发布任何版本。' : 'No GitHub release has been published yet.',
      })
      return
    }
    const latest = release.tag
    if (compareVersions(latest, current) > 0) {
      const asset = pickInstallerAsset(release.assets)
      const buttons = []
      if (asset) buttons.push(zh ? '下载安装包' : 'Download Installer')
      if (release.htmlUrl) buttons.push(zh ? '打开发布页' : 'Open Release Page')
      buttons.push(zh ? '稍后再说' : 'Later')
      const { response } = await show({
        type: 'info',
        title: zh ? '发现新版本' : 'Update Available',
        message: zh ? `VeloRealm ${latest} 已发布（当前 v${current}）` : `VeloRealm ${latest} is available (current v${current})`,
        detail: asset
          ? (zh
            ? `可直接下载 ${asset.name}（${(asset.size / 1048576).toFixed(0)} MB）到“下载”文件夹，下载完成后自动打开。骑行记录与设置保存在数据目录，更新不会清除。`
            : `Download ${asset.name} (${(asset.size / 1048576).toFixed(0)} MB) to your Downloads folder; it opens when the download finishes. Rides and settings live in the data folder and are kept.`)
          : (zh ? '这个版本没有适用于当前系统的安装包，请到发布页查看。' : 'This release has no installer for this system. See the release page.'),
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
      })
      const choice = buttons[response]
      if (asset && response === 0) await downloadInstaller(asset, release.htmlUrl)
      else if (release.htmlUrl && choice === (zh ? '打开发布页' : 'Open Release Page')) shell.openExternal(release.htmlUrl)
    } else if (manual) {
      await show({
        type: 'info',
        title: zh ? '检查更新' : 'Check for Updates',
        message: zh ? `当前已是最新版本（v${current}）` : `You are up to date (v${current})`,
      })
    }
  } catch (err) {
    console.error(`Update check failed: ${err?.message || err}`)
    if (!manual) return
    await show({
      type: 'warning',
      title: zh ? '检查更新失败' : 'Update Check Failed',
      message: zh ? '无法连接 GitHub 获取最新版本信息' : 'Unable to reach GitHub Releases',
      detail: err?.name === 'AbortError' ? (zh ? '请求超时，请检查网络连接。' : 'Request timed out.') : String(err?.message || err),
    })
  } finally {
    clearTimeout(timer)
  }
}

async function confirmLeaveActiveRide(actionZh, actionEn) {
  if (confirmingLeave || !win || win.isDestroyed()) return false
  confirmingLeave = true
  try {
    const zh = isZh()
    const action = zh ? actionZh : actionEn
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: zh ? [finishSavePending ? '返回保存' : '继续骑行', action] : [finishSavePending ? 'Return to Save' : 'Keep Riding', action],
      defaultId: 0,
      cancelId: 0,
      message: finishSavePending
        ? (zh ? '骑行记录尚未确认保存' : 'The ride has not been confirmed saved')
        : (zh ? '当前正在骑行中' : 'A ride is currently in progress'),
      detail: finishSavePending
        ? (zh ? '请返回完成保存，或先导出 FIT。现在离开可能丢失尚未写入的记录。' : 'Return to finish saving or export a FIT file. Leaving now may lose unwritten data.')
        : (zh
          ? `${action}将中断当前未结束的骑行（进度会自动存档，重新打开后可恢复）。`
          : `${action} will interrupt the active ride (progress is auto-saved and can be restored on reopen).`),
    })
    return response === 1
  } finally {
    confirmingLeave = false
  }
}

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
let chooserRole = ''

function closeChooser(deviceId) {
  if (!chooser) return
  const { window, callback } = chooser
  chooser = null
  chooserRole = ''
  callback(deviceId)
  if (!window.isDestroyed()) window.destroy()
}

function showChooser(parent, devices, callback) {
  const meta = getBluetoothChooserMeta(chooserRole)
  if (chooser && !chooser.window.isDestroyed()) {
    chooser.callback = callback
    chooser.window.setTitle(meta.title)
    chooser.window.webContents.send('bluetooth-chooser:meta', meta)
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
    title: meta.title,
    show: false,
    backgroundColor: '#0b0e13',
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
    window.webContents.send('bluetooth-chooser:meta', meta)
    window.webContents.send('bluetooth-chooser:devices', latestDevices)
    window.show()
  })
  window.loadFile(path.join(__dirname, 'chooser.html'))
}

ipcMain.on('bluetooth-chooser:role', (event, role) => {
  if (!win || event.sender !== win.webContents) return
  chooserRole = String(role || '')
})


ipcMain.on('bluetooth-chooser:select', (event, deviceId) => {
  if (!chooser || event.sender !== chooser.window.webContents) return
  const known = deviceId === '' || latestDevices.some((device) => device.deviceId === deviceId)
  closeChooser(known ? deviceId : '')
})

ipcMain.handle('desktop:power-save', (event, active) => {
  if (!win || event.sender !== win.webContents) return false
  setPowerSaveBlocker(!!active)
  return powerBlockerId !== null
})

// The web app reports its interface language (it can differ from the system locale); menus follow it.
ipcMain.on('desktop:ui-lang', (event, lang) => {
  if (!win || event.sender !== win.webContents) return
  const next = lang === 'en' ? 'en' : 'zh'
  if (next === getLang()) return
  setLang(next)
  buildMenu()
})

ipcMain.on('desktop:ride-active', (event, active, saving) => {
  if (!win || event.sender !== win.webContents) return
  rideActive = !!active
  finishSavePending = !!saving
})

const veloTraceBridge = createVeloTraceBridge({
  fetch: (url, options) => net.fetch(url, options),
  detectVeloTrace,
})

ipcMain.handle('desktop:velotrace-status', (event) => {
  if (!win || event.sender !== win.webContents) return { running: false, url: null }
  return detectVeloTrace()
})

ipcMain.handle('desktop:velotrace-upload', (event, payload) => {
  if (!win || event.sender !== win.webContents) return { ok: false, error: L('未授权请求', 'Unauthorized request') }
  return uploadFitToVeloTrace(payload?.filename, payload?.bytes, payload?.retryOf)
})

ipcMain.handle('desktop:velotrace-athlete', (event) => {
  if (!win || event.sender !== win.webContents) return { ok: false, error: L('未授权请求', 'Unauthorized request') }
  return veloTraceBridge.getVeloTraceAthleteSummary()
})

ipcMain.handle('desktop:velotrace-activities', (event, limit = 30) => {
  if (!win || event.sender !== win.webContents) return { ok: false, error: L('未授权请求', 'Unauthorized request') }
  return veloTraceBridge.listVeloTraceActivities(limit)
})

ipcMain.handle('desktop:velotrace-ride-package', (event, activityId) => {
  if (!win || event.sender !== win.webContents) return { ok: false, error: L('未授权请求', 'Unauthorized request') }
  return veloTraceBridge.fetchVeloTraceRidePackage(activityId)
})

ipcMain.handle('desktop:velotrace-open', async (event, rawPath = '/') => {
  if (!win || event.sender !== win.webContents) return false
  return openVeloTraceWithFallback({
    rawPath,
    openExternal: (url) => shell.openExternal(url),
    detectVeloTrace,
  })
})

// Pairing prompts (Windows and Linux; macOS pairs through the system). Trainers and heart-rate straps normally need
// none; PIN entry is not supported and is declined.
function handlePairing(details, callback) {
  const show = (options) => (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))
  const name = details.deviceName || details.deviceId
  if (details.pairingKind !== 'confirm' && details.pairingKind !== 'confirmPin') {
    show({ type: 'warning', message: L(`${name} 需要输入 PIN 码配对`, `${name} needs a PIN to pair`), detail: L('暂不支持这类设备。', 'Devices like this are not supported yet.') })
    callback({ confirmed: false })
    return
  }
  show({
    type: 'question',
    buttons: [L('配对', 'Pair'), L('取消', 'Cancel')],
    defaultId: 0,
    cancelId: 1,
    message: L(`与 ${name} 配对？`, `Pair with ${name}?`),
    detail: details.pairingKind === 'confirmPin' ? L(`请确认设备上显示的 PIN 码为 ${details.pin}。`, `Check that the device shows the PIN ${details.pin}.`) : undefined,
  }).then(({ response }) => callback({ confirmed: response === 0 }))
}

// ---------- Window ----------
function createWindow() {
  winLoaded = false
  rideActive = false
  allowCloseOnce = false
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: 'VeloRealm',
    show: false,
    autoHideMenuBar: true,
    // --background in app/style.css; the app is dark-only.
    backgroundColor: '#0b0e13',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
      // A ride must keep running when the window is covered or minimized: physics and trainer grade commands run on
      // a 100 ms timer that Chromium would otherwise throttle to once a second (once a minute after 5 minutes), and
      // a hidden page cannot hold the screen wake lock.
      backgroundThrottling: false,
    },
  })
  win.once('ready-to-show', () => win.show())
  win.on('close', (event) => {
    if (rideActive && !allowCloseOnce && !allowQuitOnce) {
      event.preventDefault()
      confirmLeaveActiveRide('关闭窗口', 'Close Window').then((ok) => {
        if (ok && win && !win.isDestroyed()) {
          allowCloseOnce = true
          win.close()
        }
      })
    }
  })
  win.on('closed', () => {
    setPowerSaveBlocker(false)
    rideActive = false
    winLoaded = false
    allowCloseOnce = false
    win = null
  })
  win.webContents.on('did-finish-load', () => {
    setPowerSaveBlocker(false)
    winLoaded = true
    rideActive = false
    if (pendingDeepLink) {
      const url = pendingDeepLink
      pendingDeepLink = null
      win.webContents.send('desktop:deep-link', url)
    }
  })
  win.webContents.on('render-process-gone', () => {
    setPowerSaveBlocker(false)
    rideActive = false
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

async function guardedReload(ignoreCache = false) {
  if (!win || win.isDestroyed()) return
  if (rideActive) {
    const ok = await confirmLeaveActiveRide('重新加载', 'Reload')
    if (!ok) return
  }
  setPowerSaveBlocker(false)
  rideActive = false
  if (ignoreCache) win.webContents.reloadIgnoringCache()
  else win.webContents.reload()
}

function openDataFolder() {
  shell.openPath(app.getPath('userData'))
}

function buildMenu() {
  const zh = isZh()
  const t = (cn, en) => (zh ? cn : en)
  const view = [
    { label: t('重新加载', 'Reload'), accelerator: 'CmdOrCtrl+R', click: () => guardedReload(false) },
    { label: t('强制重新加载', 'Force Reload'), accelerator: 'CmdOrCtrl+Shift+R', click: () => guardedReload(true) },
  ]
  if (!app.isPackaged) view.push({ label: t('开发者工具', 'Toggle Developer Tools'), role: 'toggleDevTools' })
  view.push(
    { type: 'separator' },
    { label: t('实际大小', 'Actual Size'), role: 'resetZoom' },
    { label: t('放大', 'Zoom In'), role: 'zoomIn' },
    { label: t('缩小', 'Zoom Out'), role: 'zoomOut' },
    { type: 'separator' },
    { label: t('切换全屏', 'Toggle Full Screen'), role: 'togglefullscreen' },
  )
  const fileSubmenu = [
    { label: t('打开数据目录', 'Open Data Folder'), click: openDataFolder },
  ]
  if (!isMac) fileSubmenu.push({ label: t('检查更新…', 'Check for Updates…'), click: () => checkForUpdates(true) })
  fileSubmenu.push({ type: 'separator' }, { label: isMac ? t('关闭窗口', 'Close Window') : t('退出', 'Quit'), role: isMac ? 'close' : 'quit' })

  const template = [
    { label: t('文件', 'File'), submenu: fileSubmenu },
    {
      label: t('编辑', 'Edit'),
      submenu: [
        { label: t('撤销', 'Undo'), role: 'undo' },
        { label: t('重做', 'Redo'), role: 'redo' },
        { type: 'separator' },
        { label: t('剪切', 'Cut'), role: 'cut' },
        { label: t('复制', 'Copy'), role: 'copy' },
        { label: t('粘贴', 'Paste'), role: 'paste' },
        { label: t('全选', 'Select All'), role: 'selectAll' },
      ],
    },
    { label: t('视图', 'View'), submenu: view },
    {
      label: t('窗口', 'Window'),
      submenu: [
        { label: t('最小化', 'Minimize'), role: 'minimize' },
        { label: t('缩放', 'Zoom'), role: 'zoom' },
        ...(isMac ? [{ type: 'separator' }, { label: t('前置全部窗口', 'Bring All to Front'), role: 'front' }] : []),
      ],
    },
  ]
  if (isMac) {
    template.unshift({
      label: app.name,
      submenu: [
        { label: t('关于 VeloRealm', 'About VeloRealm'), role: 'about' },
        { label: t('检查更新…', 'Check for Updates…'), click: () => checkForUpdates(true) },
        { type: 'separator' },
        { label: t('打开数据目录', 'Open Data Folder'), click: openDataFolder },
        { type: 'separator' },
        { label: t('服务', 'Services'), role: 'services' },
        { type: 'separator' },
        { label: t('隐藏 VeloRealm', 'Hide VeloRealm'), role: 'hide' },
        { label: t('隐藏其他', 'Hide Others'), role: 'hideOthers' },
        { label: t('显示全部', 'Show All'), role: 'unhide' },
        { type: 'separator' },
        { label: t('退出 VeloRealm', 'Quit VeloRealm'), role: 'quit' },
      ],
    })
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  const initialDeep = process.argv.find((arg) => typeof arg === 'string' && arg.startsWith('velorealm://'))
  if (initialDeep) pendingDeepLink = sanitizeDeepLink(initialDeep)

  app.on('open-url', (event, url) => {
    event.preventDefault()
    dispatchDeepLink(url)
  })
  app.on('second-instance', (_event, argv) => {
    showWindow()
    const deep = (argv || []).find((arg) => typeof arg === 'string' && arg.startsWith('velorealm://'))
    if (deep) dispatchDeepLink(deep)
  })
  // macOS keeps the app running without windows; the Dock icon reopens the window.
  app.on('activate', showWindow)
  app.on('before-quit', (event) => {
    if (rideActive && !allowQuitOnce && win && !win.isDestroyed()) {
      event.preventDefault()
      confirmLeaveActiveRide('退出 VeloRealm', 'Quit VeloRealm').then((ok) => {
        if (ok) {
          allowQuitOnce = true
          allowCloseOnce = true
          setPowerSaveBlocker(false)
          app.quit()
        }
      })
      return
    }
    setPowerSaveBlocker(false)
  })
  app.on('window-all-closed', () => {
    setPowerSaveBlocker(false)
    if (!isMac) app.quit()
  })
  app.whenReady().then(() => {
    try {
      if (process.defaultApp && process.argv.length >= 2) {
        app.setAsDefaultProtocolClient('velorealm', process.execPath, [path.resolve(process.argv[1])])
      } else {
        app.setAsDefaultProtocolClient('velorealm')
      }
    } catch {
      // Non-fatal in unpacked or restricted environments
    }
    serveApp()
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      callback(ALLOWED_PERMISSIONS.has(permission))
    })
    if (typeof session.defaultSession.setBluetoothPairingHandler === 'function') {
      session.defaultSession.setBluetoothPairingHandler(handlePairing)
    }
    setLang(String(app.getLocale() || '').toLowerCase().startsWith('zh') ? 'zh' : 'en')
    buildMenu()
    createWindow()
    // Unpacked dev runs carry no real version. Wait for the window so the dialog attaches to it.
    if (app.isPackaged) win.once('ready-to-show', () => checkForUpdates(false))
  })
}
