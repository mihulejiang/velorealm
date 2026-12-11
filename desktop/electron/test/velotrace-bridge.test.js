const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createVeloTraceBridge } = require('../velotrace-bridge')
const { getBluetoothChooserMeta } = require('../helpers')

const URL_BASE = 'http://127.0.0.1:8765'

test('getVeloTraceAthleteSummary fetches training-load + weight, caches token, and refreshes on 401', async () => {
  const calls = []
  let authCount = 0
  let loadAttempt = 0
  const bridge = createVeloTraceBridge({
    detectVeloTrace: async () => ({ running: true, url: URL_BASE }),
    fetch: async (url, init) => {
      calls.push({ url, init })
      assert.equal(init.redirect, 'manual')
      assert.equal(init.credentials, 'omit')
      if (url.endsWith('/api/v1/auth/local-sign-in')) {
        authCount++
        return Response.json({ next_step: 'tokens', access_token: `tok-${authCount}` })
      }
      if (url.endsWith('/api/v1/activities/summaries/training-load')) {
        loadAttempt++
        if (loadAttempt === 1) return new Response(null, { status: 401 })
        assert.equal(init.headers.Authorization, 'Bearer tok-2')
        return Response.json({
          ftp_watts: 265,
          max_heart_rate_bpm: 192,
          resting_heart_rate_bpm: 48,
          days: [
            { date: '2026-12-09', load: 72, fitness: 51.2, fatigue: 56.8, form: -5.6 },
            { date: '2026-12-10', load: 0, fitness: 50.8, fatigue: 49.4, form: 1.4 },
          ],
        })
      }
      if (url.includes('/api/v1/health/weight')) {
        assert.equal(init.headers.Authorization, 'Bearer tok-2')
        return Response.json({ items: [{ weight_kg: 68.5 }] })
      }
      throw new Error(`unexpected ${url}`)
    },
  })

  const res = await bridge.getVeloTraceAthleteSummary()
  assert.deepEqual(res, {
    ok: true,
    ftpWatts: 265,
    maxHr: 192,
    restingHr: 48,
    weightKg: 68.5,
    form: { date: '2026-12-10', ctl: 50.8, atl: 49.4, tsb: 1.4 },
  })
  assert.equal(authCount, 2, '401 后应重新签发一次令牌，随后 weight 请求复用新令牌')

  // 支持 items[0].weight 字段兼容
  const bridgeLegacyWeight = createVeloTraceBridge({
    detectVeloTrace: async () => ({ running: true, url: URL_BASE }),
    fetch: async (url) => {
      if (url.endsWith('/api/v1/auth/local-sign-in')) return Response.json({ next_step: 'tokens', access_token: 'tok' })
      if (url.includes('training-load')) return Response.json({ ftp_watts: 240, max_heart_rate_bpm: null, resting_heart_rate_bpm: 52, days: [] })
      if (url.includes('/api/v1/health/weight')) return Response.json({ items: [{ weight: 71.2 }] })
      return new Response(null, { status: 404 })
    },
  })
  const res2 = await bridgeLegacyWeight.getVeloTraceAthleteSummary()
  assert.deepEqual(res2, { ok: true, ftpWatts: 240, maxHr: null, restingHr: 52, weightKg: 71.2, form: null })

  // P1-1: has_measured_resting_heart_rate === false 时，不把后端默认 60 bpm 当真实值覆盖本地静息心率
  const bridgeUnmeasuredRestHr = createVeloTraceBridge({
    detectVeloTrace: async () => ({ running: true, url: URL_BASE }),
    fetch: async (url) => {
      if (url.endsWith('/api/v1/auth/local-sign-in')) return Response.json({ next_step: 'tokens', access_token: 'tok' })
      if (url.includes('training-load')) {
        return Response.json({
          ftp_watts: 250,
          max_heart_rate_bpm: 188,
          resting_heart_rate_bpm: 60,
          has_measured_resting_heart_rate: false,
          days: [],
        })
      }
      if (url.includes('/api/v1/health/weight')) return Response.json({ items: [] })
      return new Response(null, { status: 404 })
    },
  })
  const res3 = await bridgeUnmeasuredRestHr.getVeloTraceAthleteSummary()
  assert.equal(res3.ok, true)
  assert.equal(res3.restingHr, null, '未实测静息心率必须返回 null，避免默认 60 bpm 污染本地档案')
  assert.equal(res3.ftpWatts, 250)
  assert.equal(res3.maxHr, 188)
})

test('listVeloTraceActivities clamps limit, filters unsafe IDs, and maps activity fields', async () => {
  const seenUrls = []
  const bridge = createVeloTraceBridge({
    detectVeloTrace: async () => ({ running: true, url: URL_BASE }),
    fetch: async (url) => {
      seenUrls.push(url)
      if (url.endsWith('/api/v1/auth/local-sign-in')) return Response.json({ next_step: 'tokens', access_token: 'tok' })
      return Response.json({
        items: [
          {
            id: '550e8400-e29b-41d4-a716-446655440000',
            name: '妙峰山晨骑',
            start_time: '2026-12-08T06:30:00Z',
            distance: 42300,
            elevation_gain: 1120,
            total_timer_time: 6180,
            activity_type: 'cycling',
          },
          {
            id: '../bad-id',
            name: '非法 ID 应被忽略',
            distance: 1000,
          },
        ],
      })
    },
  })

  const res = await bridge.listVeloTraceActivities(250)
  assert.equal(res.ok, true)
  assert.ok(seenUrls.some((u) => u.endsWith('/api/v1/activities?page_number=1&num_records=100')))
  assert.equal(res.items.length, 1)
  assert.deepEqual(res.items[0], {
    id: '550e8400-e29b-41d4-a716-446655440000',
    name: '妙峰山晨骑',
    startTime: '2026-12-08T06:30:00Z',
    distanceM: 42300,
    elevationGainM: 1120,
    movingTimeS: 6180,
    activityType: 'cycling',
  })
})

test('fetchVeloTraceRidePackage validates safe ID, loopback URL, and ride-package v1 schema', async () => {
  const validPkg = {
    format: 'velotrace.ride-package',
    format_version: 1,
    web_url: `${URL_BASE}/activity/act-1`,
    activity: { id: 'act-1', name: '戒台寺实骑', distance_m: 6700 },
    points: [
      { time: '2026-12-08T07:00:00Z', lat: 39.88, lon: 116.08, elevation_m: 150 },
      { time: '2026-12-08T07:00:05Z', lat: 39.89, lon: 116.09, elevation_m: 165 },
    ],
  }
  let pkgResponse = validPkg
  const bridge = createVeloTraceBridge({
    detectVeloTrace: async () => ({ running: true, url: URL_BASE }),
    fetch: async (url) => {
      if (url.endsWith('/api/v1/auth/local-sign-in')) return Response.json({ next_step: 'tokens', access_token: 'tok' })
      if (url.endsWith('/api/v1/activities/act-1/ride-package')) return Response.json(pkgResponse)
      return new Response(null, { status: 404 })
    },
  })

  // 非法 ID 立即拒绝
  assert.equal((await bridge.fetchVeloTraceRidePackage('../secret')).ok, false)
  assert.equal((await bridge.fetchVeloTraceRidePackage('')).ok, false)
  assert.equal((await bridge.fetchVeloTraceRidePackage('a/b')).ok, false)

  // 合法数据包返回
  const ok = await bridge.fetchVeloTraceRidePackage('act-1')
  assert.equal(ok.ok, true)
  assert.equal(ok.package.format, 'velotrace.ride-package')
  assert.equal(ok.package.format_version, 1)

  // 错误版本拒绝
  pkgResponse = { ...validPkg, format_version: 2 }
  assert.equal((await bridge.fetchVeloTraceRidePackage('act-1')).ok, false)

  // 非 loopback 地址拒绝
  const remoteBridge = createVeloTraceBridge({
    detectVeloTrace: async () => ({ running: true, url: 'http://evil.example:8765' }),
    fetch: async () => { throw new Error('should never fetch remote host') },
  })
  assert.equal((await remoteBridge.getVeloTraceAthleteSummary()).ok, false)
})

test('getBluetoothChooserMeta supports CSC role', () => {
  assert.equal(getBluetoothChooserMeta('csc').title, '选择踏频/速度计')
})
