// Pure helpers for the VeloRealm desktop shell: semver comparison, local VeloTrace discovery parsing,
// and velorealm:// deep-link validation. Kept Electron-free so node:test can verify them directly.
const path = require('node:path')

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const RELEASES_API = 'https://api.github.com/repos/mihulejiang/velorealm/releases/latest'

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
  if (!['route', 'training', 'open'].includes(host)) return null
  return u.toString()
}

module.exports = {
  RELEASES_API,
  compareVersions,
  getVeloTraceInstancePath,
  parseVeloTraceInstance,
  sanitizeDeepLink,
}
