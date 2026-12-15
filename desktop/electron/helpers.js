// Pure helpers for the VeloRealm desktop shell: semver comparison, local VeloTrace discovery parsing,
// and velorealm:// deep-link validation. Kept Electron-free so node:test can verify them directly.
const path = require('node:path')
const { L } = require('./lang')

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
// The list endpoint, not /releases/latest: "latest" skips pre-releases, and every VeloRealm build so far is one,
// so /latest answered 404 and the update check never found anything.
const RELEASES_API = 'https://api.github.com/repos/mihulejiang/velorealm/releases?per_page=20'
const RELEASE_DOWNLOAD_PREFIX = 'https://github.com/mihulejiang/velorealm/releases/download/'
const RELEASE_PAGE_PREFIX = 'https://github.com/mihulejiang/velorealm/releases/'
const MAX_INSTALLER_BYTES = 600 * 1024 * 1024

function parseSemver(ver) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(ver || '').trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || '' }
}

/** Returns >0 if `a > b`, <0 if `a < b`, 0 if equal or unparseable. */
function compareVersions(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  if (pa.pre === pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  return pa.pre.localeCompare(pb.pre)
}

/** Newest published (non-draft) release in a GitHub releases list, pre-releases included; null if none parses. */
function pickLatestRelease(list) {
  let best = null
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || r.draft) continue
    const tag = String(r.tag_name || '').trim()
    if (!parseSemver(tag)) continue
    if (!best || compareVersions(tag, best.tag) > 0) {
      const htmlUrl = typeof r.html_url === 'string' && r.html_url.startsWith(RELEASE_PAGE_PREFIX) ? r.html_url : null
      best = { tag, htmlUrl, assets: Array.isArray(r.assets) ? r.assets : [] }
    }
  }
  return best
}

/**
 * The installer for this platform among a release's assets, or null. Only files served from this repository's
 * release downloads are accepted, with a plain file name and a plausible size.
 */
function pickInstallerAsset(assets, platform = process.platform, arch = process.arch) {
  const suffix = platform === 'darwin' ? `-macos-${arch === 'arm64' ? 'arm64' : 'x64'}.dmg`
    : platform === 'win32' ? '-windows-x64-setup.exe' : null
  if (!suffix) return null
  for (const a of Array.isArray(assets) ? assets : []) {
    const name = String(a?.name || '')
    const url = String(a?.browser_download_url || '')
    const size = Number(a?.size)
    if (!/^VeloRealm-[0-9A-Za-z.-]+$/.test(name) || !name.endsWith(suffix)) continue
    if (!url.startsWith(RELEASE_DOWNLOAD_PREFIX) || !url.endsWith(`/${name}`)) continue
    if (!Number.isInteger(size) || size <= 0 || size > MAX_INSTALLER_BYTES) continue
    const m = /^sha256:([0-9a-f]{64})$/i.exec(String(a?.digest || ''))
    return { name, url, size, sha256: m ? m[1].toLowerCase() : null }
  }
  return null
}

/** Platform path to the shared VeloTrace runtime discovery file (read-only), matching backend/app/core/instance_registry.py. */
function getVeloTraceInstancePath(platform = process.platform, env = process.env, homedir = '') {
  const override = typeof env?.VELO_REGISTRY_DIR === 'string' ? env.VELO_REGISTRY_DIR.trim() : ''
  if (override) {
    return path.join(override, 'velotrace.json')
  }
  if (platform === 'darwin') {
    return path.join(homedir, 'Library', 'Application Support', 'Velo', 'instances', 'velotrace.json')
  }
  if (platform === 'win32') {
    const base = env?.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local')
    return path.join(base, 'Velo', 'instances', 'velotrace.json')
  }
  const base = env?.XDG_DATA_HOME || path.join(homedir, '.local', 'share')
  return path.join(base, 'Velo', 'instances', 'velotrace.json')
}

function parseLoopbackHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  let u
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' || !LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return null
  return u
}

/**
 * Parse velotrace.json (velo.instance v1) and enforce loopback-only HTTP origins on both url and health_url
 * so a tampered discovery file can never redirect probes or ride uploads to a remote host.
 */
function parseVeloTraceInstance(rawText) {
  let data
  try {
    data = JSON.parse(String(rawText || ''))
  } catch {
    return null
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  if (data.app != null && data.app !== 'velotrace') return null
  let candidate = data.url || data.base_url || data.baseUrl || data.origin || null
  if (!candidate && Number.isInteger(data.port) && data.port > 0 && data.port < 65536) {
    const host = typeof data.host === 'string' && data.host.trim() ? data.host.trim() : '127.0.0.1'
    candidate = `http://${host}:${data.port}`
  }
  const u = parseLoopbackHttpUrl(candidate)
  if (!u) return null
  let healthUrl = null
  const rawHealth = data.health_url ?? data.healthUrl ?? null
  if (rawHealth != null) {
    const hu = parseLoopbackHttpUrl(rawHealth)
    if (!hu) return null
    healthUrl = hu.toString()
  }
  const pid = Number.isInteger(data.pid) && data.pid > 0 ? data.pid : null
  return { url: u.origin, healthUrl, pid }
}

/** Validate a velorealm:// deep link before forwarding to the renderer. */
function sanitizeDeepLink(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  let u
  try {
    u = new URL(rawUrl)
  } catch {
    return null
  }
  if (u.protocol !== 'velorealm:') return null
  const host = u.hostname.toLowerCase()
  if (!['route', 'training', 'workout', 'open'].includes(host)) return null
  return u.toString()
}

/**
 * Validate a VeloTrace UI path for velotrace://open?path=... or local fallback URL.
 * Only accepts pure relative paths starting with '/', rejecting '..', '\\', null bytes and '/api'.
 * Empty/null input defaults to '/'. Invalid non-empty input returns null.
 */
function sanitizeVeloTracePath(rawPath) {
  if (rawPath == null || rawPath === '') return '/'
  if (typeof rawPath !== 'string') return null
  const trimmed = rawPath.trim()
  if (!trimmed) return '/'
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) return null
  if (trimmed.includes('\\') || trimmed.includes('\0') || trimmed.includes('..')) return null
  const rawPathname = trimmed.split(/[?#]/, 1)[0]
  let rawDecoded
  try {
    rawDecoded = decodeURIComponent(rawPathname)
  } catch {
    return null
  }
  if (
    rawDecoded.includes('\\') ||
    rawDecoded.includes('..') ||
    rawDecoded.includes('\0') ||
    rawDecoded.startsWith('//')
  ) {
    return null
  }
  let normalized
  try {
    normalized = new URL(trimmed, 'http://127.0.0.1')
  } catch {
    return null
  }
  if (normalized.origin !== 'http://127.0.0.1') return null
  let decodedPathname
  try {
    decodedPathname = decodeURIComponent(normalized.pathname)
  } catch {
    return null
  }
  if (
    decodedPathname.includes('\\') ||
    decodedPathname.includes('..') ||
    decodedPathname.includes('\0') ||
    decodedPathname.startsWith('//')
  ) {
    return null
  }
  let renormalized
  try {
    renormalized = new URL(decodedPathname, 'http://127.0.0.1')
  } catch {
    return null
  }
  if (renormalized.origin !== 'http://127.0.0.1') return null
  for (const candidate of [
    normalized.pathname.toLowerCase(),
    decodedPathname.toLowerCase(),
    renormalized.pathname.toLowerCase(),
  ]) {
    if (candidate === '/api' || candidate.startsWith('/api/')) return null
  }
  return normalized.pathname + normalized.search + normalized.hash
}

function buildVeloTraceDeepLink(rawPath = '/') {
  const cleanPath = sanitizeVeloTracePath(rawPath)
  if (!cleanPath) return null
  return `velotrace://open?path=${encodeURIComponent(cleanPath)}`
}

const SAFE_ID_RE = /^[0-9A-Za-z_-]{1,128}$/

/** Extract a safe activity_id from a VeloTrace upload or job status JSON payload. */
function extractVeloTraceActivityId(payload) {
  if (!payload || typeof payload !== 'object') return null
  const candidates = [
    payload.activity_id,
    payload.activityId,
    Array.isArray(payload.activity_ids) ? payload.activity_ids[0] : null,
    payload.activity?.id,
  ]
  for (const raw of candidates) {
    if (raw == null) continue
    const s = String(raw).trim()
    if (SAFE_ID_RE.test(s)) return s
  }
  return null
}

/** Build a loopback-only job poll URL from Content-Location or job id. */
function resolveVeloTraceJobPollUrl(baseUrl, contentLocation, jobId) {
  const base = parseLoopbackHttpUrl(baseUrl)
  if (!base) return null
  if (typeof contentLocation === 'string') {
    const loc = contentLocation.trim()
    let decodedLoc = ''
    try {
      decodedLoc = decodeURIComponent(loc.split(/[?#]/, 1)[0])
    } catch {
      decodedLoc = '..'
    }
    if (
      loc.startsWith('/') &&
      !loc.startsWith('//') &&
      !loc.includes('\\') &&
      !loc.includes('..') &&
      !loc.includes('\0') &&
      !decodedLoc.includes('\\') &&
      !decodedLoc.includes('..') &&
      !decodedLoc.includes('\0') &&
      !decodedLoc.startsWith('//')
    ) {
      try {
        const u = new URL(loc, base.origin)
        if (u.origin === base.origin) return u.toString()
      } catch {
        // fall through to jobId
      }
    }
  }
  if (jobId != null) {
    const id = String(jobId).trim()
    if (SAFE_ID_RE.test(id)) return `${base.origin}/api/v1/jobs/${encodeURIComponent(id)}`
  }
  return null
}

/** Short-poll a VeloTrace ingestion job to retrieve the created activity_id without blocking long. */
async function pollVeloTraceUploadJob({
  fetchFn,
  pollUrl,
  accessToken,
  maxAttempts = 5,
  baseDelayMs = 450,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!fetchFn || !pollUrl || !accessToken) return { activityId: null, status: null }
  const terminal = new Set(['succeeded', 'failed', 'canceled', 'cancelled'])
  for (let i = 0; i < maxAttempts; i++) {
    await sleepFn(baseDelayMs + i * 150)
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 2000)
    try {
      const resp = await fetchFn(pollUrl, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        redirect: 'manual',
        credentials: 'omit',
        signal: ac.signal,
      })
      if (!resp || !resp.ok) return { activityId: null, status: null }
      const body = await resp.json().catch(() => null)
      const activityId = extractVeloTraceActivityId(body)
      const status = typeof body?.status === 'string' ? body.status.toLowerCase() : null
      if (activityId) return { activityId, status: status || 'succeeded' }
      if (status && terminal.has(status)) return { activityId: null, status }
    } catch {
      return { activityId: null, status: null }
    } finally {
      clearTimeout(timer)
    }
  }
  return { activityId: null, status: 'pending' }
}

/** Prefer velotrace://open?path=...; if protocol launch fails, fall back to the running local HTTP URL. */
async function openVeloTraceWithFallback({ rawPath = '/', openExternal, detectVeloTrace } = {}) {
  const cleanPath = sanitizeVeloTracePath(rawPath)
  if (!cleanPath || typeof openExternal !== 'function') return false
  const deepLink = buildVeloTraceDeepLink(cleanPath)
  try {
    await openExternal(deepLink)
    return true
  } catch {
    // Protocol handler unavailable or failed; fall back to detected loopback instance.
  }
  if (typeof detectVeloTrace !== 'function') return false
  const status = await detectVeloTrace()
  const base = parseLoopbackHttpUrl(status?.running ? status.url : null)
  if (!base) return false
  try {
    await openExternal(`${base.origin}${cleanPath}`)
    return true
  } catch {
    return false
  }
}

// Built per call so the wording follows the current shell language.
const chooserRoles = () => ({
  ftms: {
    role: 'ftms',
    title: L('选择骑行台', 'Choose a Trainer'),
    emptyHint: L('正在搜索附近的蓝牙 FTMS 骑行台…请确认骑行台已通电唤醒且未连接其他 App。', 'Searching for nearby Bluetooth FTMS trainers… Make sure the trainer is powered on, awake, and not connected to another app.'),
  },
  hr: {
    role: 'hr',
    title: L('选择心率带', 'Choose an HR Monitor'),
    emptyHint: L('正在搜索附近的蓝牙心率带…请确认已佩戴并唤醒心率带。', 'Searching for nearby Bluetooth HR monitors… Make sure the strap is on and awake.'),
  },
  pm: {
    role: 'pm',
    title: L('选择功率计', 'Choose a Power Meter'),
    emptyHint: L('正在搜索附近的蓝牙功率计…请转动曲柄唤醒功率计。', 'Searching for nearby Bluetooth power meters… Spin the cranks to wake it.'),
  },
  csc: {
    role: 'csc',
    title: L('选择踏频/速度计', 'Choose a Cadence/Speed Sensor'),
    emptyHint: L('正在搜索附近的蓝牙踏频/速度计（CSC）…请转动曲柄或车轮唤醒传感器。', 'Searching for nearby Bluetooth cadence/speed sensors (CSC)… Spin the cranks or wheel to wake the sensor.'),
  },
})

/** Static wording of the chooser window, sent along with the per-role title and hint. */
const chooserLabels = () => ({
  cancel: L('取消', 'Cancel'),
  connect: L('连接', 'Connect'),
  listLabel: L('附近蓝牙设备', 'Nearby Bluetooth devices'),
  noDevices: L('尚未发现设备', 'No devices found yet'),
  unnamed: L('未命名设备', 'Unnamed device'),
  found: L('发现 {n} 台设备，仍在继续搜索。选中后点击“连接”，或双击直接连接。', 'Found {n} device(s), still searching. Select one and click Connect, or double-click to connect.'),
})

function getBluetoothChooserMeta(role) {
  const key = String(role || '').toLowerCase()
  const meta = chooserRoles()[key] || {
    role: '',
    title: L('选择蓝牙设备', 'Choose a Bluetooth Device'),
    emptyHint: L('正在搜索附近的设备…请确认设备已唤醒且没有连接到其他 App。', 'Searching for nearby devices… Make sure the device is awake and not connected to another app.'),
  }
  return { ...meta, labels: chooserLabels() }
}

module.exports = {
  RELEASES_API,
  pickLatestRelease,
  pickInstallerAsset,
  SAFE_ID_RE,
  parseLoopbackHttpUrl,
  compareVersions,
  getVeloTraceInstancePath,
  parseVeloTraceInstance,
  sanitizeDeepLink,
  sanitizeVeloTracePath,
  buildVeloTraceDeepLink,
  extractVeloTraceActivityId,
  resolveVeloTraceJobPollUrl,
  pollVeloTraceUploadJob,
  openVeloTraceWithFallback,
  getBluetoothChooserMeta,
}
