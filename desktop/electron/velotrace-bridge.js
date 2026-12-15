// Local VeloTrace data bridge (loopback HTTP only, redirect: 'manual', credentials: 'omit').
// Reuses local-sign-in bearer tokens and provides athlete summary, recent activity listing,
// and versioned ride-package fetching for indoor route replay.
const { L } = require('./lang')
const { parseLoopbackHttpUrl, SAFE_ID_RE } = require('./helpers')

const TOKEN_TTL_MS = 4 * 60 * 1000
const DEFAULT_AUTH_TIMEOUT_MS = 5000
const DEFAULT_READ_TIMEOUT_MS = 10000
const DEFAULT_PACKAGE_TIMEOUT_MS = 15000

const finiteNum = (v) => {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function createVeloTraceBridge({ fetch, detectVeloTrace, now = () => Date.now() }) {
  let cachedToken = null // { url, token, expiresAt }

  async function resolveRunningUrl() {
    const status = await detectVeloTrace()
    const base = parseLoopbackHttpUrl(status?.running ? status.url : null)
    if (!base) return { ok: false, error: L('未检测到运行中的本机 VeloTrace', 'VeloTrace is not running on this computer') }
    return { ok: true, url: base.origin }
  }

  async function acquireToken(url, { forceRefresh = false, timeoutMs = DEFAULT_AUTH_TIMEOUT_MS } = {}) {
    if (!forceRefresh && cachedToken && cachedToken.url === url && now() < cachedToken.expiresAt) {
      return { ok: true, token: cachedToken.token }
    }
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const resp = await fetch(`${url}/api/v1/auth/local-sign-in`, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        credentials: 'omit',
        signal: ac.signal,
      })
      if (resp.status === 404) {
        return { ok: false, error: L('当前本机 VeloTrace 未开启桌面免登录模式', 'Local sign-in is not enabled in this VeloTrace') }
      }
      if (!resp.ok) {
        return { ok: false, error: L(`本机 VeloTrace 本地鉴权失败（HTTP ${resp.status}）`, `VeloTrace local sign-in failed (HTTP ${resp.status})`) }
      }
      const data = await resp.json().catch(() => null)
      if (data?.next_step === 'tokens' && typeof data.access_token === 'string' && data.access_token) {
        cachedToken = { url, token: data.access_token, expiresAt: now() + TOKEN_TTL_MS }
        return { ok: true, token: data.access_token }
      }
      return { ok: false, error: L('请先在 VeloTrace 中完成账号初始化或登录', 'Finish account setup or sign in to VeloTrace first') }
    } catch (err) {
      return { ok: false, error: L(`连接 VeloTrace 鉴权失败：${err?.message || '请求异常'}`, `Could not sign in to VeloTrace: ${err?.message || 'request failed'}`) }
    } finally {
      clearTimeout(timer)
    }
  }

  async function authedGetJson(url, apiPath, { timeoutMs = DEFAULT_READ_TIMEOUT_MS } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const auth = await acquireToken(url, { forceRefresh: attempt > 0 })
      if (!auth.ok) return auth
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), timeoutMs)
      try {
        const resp = await fetch(`${url}${apiPath}`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${auth.token}`,
            Accept: 'application/json',
          },
          redirect: 'manual',
          credentials: 'omit',
          signal: ac.signal,
        })
        if (resp.status === 401 && attempt === 0) {
          cachedToken = null
          continue
        }
        if (!resp.ok) {
          return { ok: false, status: resp.status, error: L(`VeloTrace 接口返回 HTTP ${resp.status}`, `VeloTrace returned HTTP ${resp.status}`) }
        }
        const data = await resp.json().catch(() => null)
        if (data == null) {
          return { ok: false, error: L('VeloTrace 返回了无效的 JSON 响应', 'VeloTrace returned an invalid JSON response') }
        }
        return { ok: true, data }
      } catch (err) {
        return { ok: false, error: L(`请求 VeloTrace 失败：${err?.message || '连接超时'}`, `Request to VeloTrace failed: ${err?.message || 'timed out'}`) }
      } finally {
        clearTimeout(timer)
      }
    }
    return { ok: false, error: L('VeloTrace 本地令牌已失效', 'The VeloTrace local token has expired') }
  }

  async function getVeloTraceAthleteSummary() {
    const target = await resolveRunningUrl()
    if (!target.ok) return target

    const loadRes = await authedGetJson(target.url, '/api/v1/activities/summaries/training-load')
    if (!loadRes.ok) return { ok: false, error: loadRes.error }

    const load = loadRes.data || {}
    const days = Array.isArray(load.days) ? load.days : []
    const lastDay = days.length ? days[days.length - 1] : null
    const form = lastDay && typeof lastDay === 'object'
      ? {
          date: typeof lastDay.date === 'string' ? lastDay.date : null,
          ctl: finiteNum(lastDay.fitness),
          atl: finiteNum(lastDay.fatigue),
          tsb: finiteNum(lastDay.form),
        }
      : null

    let weightKg = null
    const weightRes = await authedGetJson(target.url, '/api/v1/health/weight?page_number=1&num_records=1')
    if (weightRes.ok && Array.isArray(weightRes.data?.items) && weightRes.data.items.length) {
      const first = weightRes.data.items[0]
      const rawW = finiteNum(first?.weight_kg ?? first?.weight)
      if (rawW != null && rawW > 0 && rawW < 500) weightKg = rawW
    }

    const ftpRaw = finiteNum(load.ftp_watts)
    const maxHrRaw = finiteNum(load.max_heart_rate_bpm)
    const restHrMeasured = load.has_measured_resting_heart_rate !== false
    const restHrRaw = restHrMeasured ? finiteNum(load.resting_heart_rate_bpm) : null
    return {
      ok: true,
      ftpWatts: ftpRaw != null && ftpRaw > 0 ? Math.round(ftpRaw) : null,
      maxHr: maxHrRaw != null && maxHrRaw > 0 ? Math.round(maxHrRaw) : null,
      restingHr: restHrRaw != null && restHrRaw > 0 ? Math.round(restHrRaw) : null,
      weightKg,
      form: form && (form.ctl != null || form.atl != null || form.tsb != null) ? form : null,
    }
  }

  async function listVeloTraceActivities(limit = 30) {
    const target = await resolveRunningUrl()
    if (!target.ok) return target
    const n = Math.max(1, Math.min(100, Math.round(Number(limit) || 30)))
    const res = await authedGetJson(target.url, `/api/v1/activities?page_number=1&num_records=${n}`)
    if (!res.ok) return { ok: false, error: res.error }
    const rawItems = Array.isArray(res.data?.items) ? res.data.items : Array.isArray(res.data) ? res.data : []
    const items = []
    for (const it of rawItems) {
      if (!it || typeof it !== 'object') continue
      const id = String(it.id ?? '').trim()
      if (!SAFE_ID_RE.test(id)) continue
      items.push({
        id,
        name: String(it.name || '').trim() || L('未命名活动', 'Untitled activity'),
        startTime: typeof it.start_time === 'string' ? it.start_time : (typeof it.startTime === 'string' ? it.startTime : null),
        distanceM: Math.max(0, finiteNum(it.distance_m ?? it.distance) ?? 0),
        elevationGainM: finiteNum(it.elevation_gain_m ?? it.elevation_gain),
        movingTimeS: finiteNum(it.moving_time_s ?? it.total_timer_time ?? it.total_elapsed_time),
        activityType: it.activity_type ?? it.activityType ?? null,
      })
    }
    return { ok: true, items }
  }

  async function fetchVeloTraceRidePackage(activityId) {
    const id = String(activityId ?? '').trim()
    if (!SAFE_ID_RE.test(id)) {
      return { ok: false, error: L('无效的活动 ID', 'Invalid activity ID') }
    }
    const target = await resolveRunningUrl()
    if (!target.ok) return target
    const res = await authedGetJson(target.url, `/api/v1/activities/${encodeURIComponent(id)}/ride-package`, {
      timeoutMs: DEFAULT_PACKAGE_TIMEOUT_MS,
    })
    if (!res.ok) return { ok: false, error: res.error }
    const pkg = res.data
    if (
      !pkg ||
      typeof pkg !== 'object' ||
      pkg.format !== 'velotrace.ride-package' ||
      pkg.format_version !== 1 ||
      !pkg.activity ||
      typeof pkg.activity !== 'object' ||
      !Array.isArray(pkg.points)
    ) {
      return { ok: false, error: L('VeloTrace 返回的骑行数据包格式不兼容', 'The ride package from VeloTrace is in an incompatible format') }
    }
    return { ok: true, package: pkg }
  }

  function clearTokenCache() {
    cachedToken = null
  }

  return {
    getVeloTraceAthleteSummary,
    listVeloTraceActivities,
    fetchVeloTraceRidePackage,
    clearTokenCache,
  }
}

module.exports = { createVeloTraceBridge }
