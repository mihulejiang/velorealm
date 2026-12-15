const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const {
  buildVeloTraceDeepLink,
  compareVersions,
  extractVeloTraceActivityId,
  getBluetoothChooserMeta,
  getVeloTraceInstancePath,
  openVeloTraceWithFallback,
  parseVeloTraceInstance,
  pollVeloTraceUploadJob,
  resolveVeloTraceJobPollUrl,
  sanitizeDeepLink,
  sanitizeVeloTracePath,
} = require('../helpers')

test('compareVersions compares semver strings reliably', () => {
  assert.ok(compareVersions('v0.2.0', '0.1.0') > 0)
  assert.ok(compareVersions('1.0.0', '0.9.9') > 0)
  assert.equal(compareVersions('v0.1.0', '0.1.0'), 0)
  assert.ok(compareVersions('0.1.0', '0.1.1') < 0)
  assert.ok(compareVersions('0.2.0', '0.2.0-beta.1') > 0)
  assert.equal(compareVersions('invalid', '0.1.0'), 0)
})

test('parseVeloTraceInstance parses velo.instance v1 and enforces loopback HTTP on url & health_url', () => {
  assert.deepEqual(
    parseVeloTraceInstance(
      JSON.stringify({
        format: 'velo.instance',
        format_version: 1,
        app: 'velotrace',
        version: '0.2.0',
        url: 'http://127.0.0.1:8765',
        health_url: 'http://127.0.0.1:8765/api/v1/desktop/status',
        pid: 4242,
        started_at: '2026-12-08T10:00:00Z',
      }),
    ),
    {
      url: 'http://127.0.0.1:8765',
      healthUrl: 'http://127.0.0.1:8765/api/v1/desktop/status',
      pid: 4242,
    },
  )
  assert.deepEqual(parseVeloTraceInstance(JSON.stringify({ base_url: 'http://127.0.0.1:8765/app', pid: 4242 })), {
    url: 'http://127.0.0.1:8765',
    healthUrl: null,
    pid: 4242,
  })
  assert.deepEqual(parseVeloTraceInstance(JSON.stringify({ port: 8000, host: 'localhost' })), {
    url: 'http://localhost:8000',
    healthUrl: null,
    pid: null,
  })
  for (const bad of [
    '',
    '{bad json',
    JSON.stringify({ app: 'velocut', url: 'http://127.0.0.1:8765' }),
    JSON.stringify({ url: 'http://evil.example:8765' }),
    JSON.stringify({ url: 'https://127.0.0.1:8765' }),
    JSON.stringify({ url: 'file:///etc/passwd' }),
    JSON.stringify({ host: '192.168.1.5', port: 8000 }),
    JSON.stringify({ url: 'http://127.0.0.1:8765', health_url: 'http://evil.example/api/v1/desktop/status' }),
    JSON.stringify({ url: 'http://127.0.0.1:8765', health_url: 'https://127.0.0.1:8765/api/v1/desktop/status' }),
    JSON.stringify({ url: 'http://127.0.0.1:8765', health_url: 'not-a-url' }),
  ]) {
    assert.equal(parseVeloTraceInstance(bad), null, bad)
  }
})

test('sanitizeDeepLink validates velorealm:// URLs including workout and open', () => {
  assert.equal(sanitizeDeepLink('velorealm://route/jietaisi'), 'velorealm://route/jietaisi')
  assert.equal(sanitizeDeepLink('velorealm://training/library'), 'velorealm://training/library')
  assert.equal(sanitizeDeepLink('velorealm://workout/ftp-ramp'), 'velorealm://workout/ftp-ramp')
  assert.equal(
    sanitizeDeepLink('velorealm://open?route=jietaisi&workout=ftp-20m&tab=library'),
    'velorealm://open?route=jietaisi&workout=ftp-20m&tab=library',
  )
  assert.equal(sanitizeDeepLink('http://velorealm/route/jietaisi'), null)
  assert.equal(sanitizeDeepLink('velorealm://unknown/foo'), null)
  assert.equal(sanitizeDeepLink('not a url'), null)
})

test('sanitizeVeloTracePath and buildVeloTraceDeepLink enforce safe UI paths', () => {
  assert.equal(sanitizeVeloTracePath(), '/')
  assert.equal(sanitizeVeloTracePath(''), '/')
  assert.equal(sanitizeVeloTracePath('/activity/abc-123'), '/activity/abc-123')
  assert.equal(sanitizeVeloTracePath('/activity/42?tab=laps#top'), '/activity/42?tab=laps#top')
  assert.equal(
    buildVeloTraceDeepLink('/activity/abc-123'),
    'velotrace://open?path=%2Factivity%2Fabc-123',
  )
  for (const bad of [
    'activity/abc',
    'https://evil.example/activity/1',
    '//evil.example/activity/1',
    '/\\evil.example',
    '/activity/..\\secret',
    '/activity/../secret',
    '/activity/%2e%2e/secret',
    '/activity/%5cfoo',
    '/api',
    '/api/v1/activities',
    '/API/v1/users',
    '/activity/bad\0id',
  ]) {
    assert.equal(sanitizeVeloTracePath(bad), null, `should reject: ${bad}`)
    assert.equal(buildVeloTraceDeepLink(bad), null, `should reject link: ${bad}`)
  }
})

test('extractVeloTraceActivityId and resolveVeloTraceJobPollUrl parse safe values only', () => {
  assert.equal(extractVeloTraceActivityId({ activity_id: 'act-1' }), 'act-1')
  assert.equal(extractVeloTraceActivityId({ activityId: 'act_2' }), 'act_2')
  assert.equal(extractVeloTraceActivityId({ activity_ids: ['550e8400-e29b-41d4-a716-446655440000'] }), '550e8400-e29b-41d4-a716-446655440000')
  assert.equal(extractVeloTraceActivityId({ activity: { id: 99 } }), '99')
  assert.equal(extractVeloTraceActivityId({ activity_id: '../etc/passwd' }), null)
  assert.equal(extractVeloTraceActivityId({ activity_id: 'a/b' }), null)
  assert.equal(extractVeloTraceActivityId({ activity_ids: [] }), null)

  assert.equal(
    resolveVeloTraceJobPollUrl('http://127.0.0.1:8765', '/api/v1/jobs/job-1', null),
    'http://127.0.0.1:8765/api/v1/jobs/job-1',
  )
  assert.equal(
    resolveVeloTraceJobPollUrl('http://127.0.0.1:8765', null, 'job-2'),
    'http://127.0.0.1:8765/api/v1/jobs/job-2',
  )
  assert.equal(
    resolveVeloTraceJobPollUrl('http://127.0.0.1:8765', 'https://evil.example/jobs/1', 'job-3'),
    'http://127.0.0.1:8765/api/v1/jobs/job-3',
  )
  assert.equal(resolveVeloTraceJobPollUrl('http://evil.example:8765', '/api/v1/jobs/1', 'job-1'), null)
})

test('pollVeloTraceUploadJob polls until activity_id appears or job terminates', async () => {
  const responses = [
    { ok: true, json: async () => ({ status: 'processing', activity_ids: [] }) },
    { ok: true, json: async () => ({ status: 'succeeded', activity_ids: ['act-999'] }) },
  ]
  let calls = 0
  const okRes = await pollVeloTraceUploadJob({
    fetchFn: async () => responses[calls++],
    pollUrl: 'http://127.0.0.1:8765/api/v1/jobs/j1',
    accessToken: 'tok',
    maxAttempts: 4,
    sleepFn: async () => {},
  })
  assert.deepEqual(okRes, { activityId: 'act-999', status: 'succeeded' })
  assert.equal(calls, 2)

  let failCalls = 0
  const failRes = await pollVeloTraceUploadJob({
    fetchFn: async () => { failCalls++; return { ok: true, json: async () => ({ status: 'failed', activity_ids: [] }) } },
    pollUrl: 'http://127.0.0.1:8765/api/v1/jobs/j2',
    accessToken: 'tok',
    maxAttempts: 4,
    sleepFn: async () => {},
  })
  assert.deepEqual(failRes, { activityId: null, status: 'failed' })
  assert.equal(failCalls, 1)
})

test('openVeloTraceWithFallback prefers velotrace:// deep link and falls back to local URL', async () => {
  const opened1 = []
  const ok1 = await openVeloTraceWithFallback({
    rawPath: '/activity/act-42',
    openExternal: async (url) => { opened1.push(url) },
    detectVeloTrace: async () => ({ running: true, url: 'http://127.0.0.1:8765' }),
  })
  assert.equal(ok1, true)
  assert.deepEqual(opened1, ['velotrace://open?path=%2Factivity%2Fact-42'])

  const opened2 = []
  const ok2 = await openVeloTraceWithFallback({
    rawPath: '/activity/act-42',
    openExternal: async (url) => {
      opened2.push(url)
      if (url.startsWith('velotrace://')) throw new Error('protocol not registered')
    },
    detectVeloTrace: async () => ({ running: true, url: 'http://127.0.0.1:8765' }),
  })
  assert.equal(ok2, true)
  assert.deepEqual(opened2, ['velotrace://open?path=%2Factivity%2Fact-42', 'http://127.0.0.1:8765/activity/act-42'])

  const opened3 = []
  const bad = await openVeloTraceWithFallback({
    rawPath: '/api/v1/secret',
    openExternal: async (url) => { opened3.push(url) },
    detectVeloTrace: async () => ({ running: true, url: 'http://127.0.0.1:8765' }),
  })
  assert.equal(bad, false)
  assert.deepEqual(opened3, [])
})

test('getBluetoothChooserMeta returns role-specific titles and velorealm.iss registers velorealm://', () => {
  assert.equal(getBluetoothChooserMeta('ftms').title, '选择骑行台')
  assert.equal(getBluetoothChooserMeta('hr').title, '选择心率带')
  assert.equal(getBluetoothChooserMeta('pm').title, '选择功率计')
  assert.equal(getBluetoothChooserMeta('').title, '选择蓝牙设备')

  const iss = fs.readFileSync(path.join(__dirname, '..', '..', 'velorealm.iss'), 'utf8')
  assert.match(iss, /\[Registry\]/)
  assert.match(iss, /Root:\s*HKCU;\s*Subkey:\s*"Software\\Classes\\velorealm"/)
  assert.match(iss, /ValueName:\s*"URL Protocol"/)
  assert.match(iss, /Software\\Classes\\velorealm\\shell\\open\\command/)
})

test('getVeloTraceInstancePath respects VELO_REGISTRY_DIR and platform defaults (incl. Linux XDG_DATA_HOME)', () => {
  assert.equal(
    getVeloTraceInstancePath('darwin', { VELO_REGISTRY_DIR: '/tmp/velo-reg' }, '/Users/rider'),
    '/tmp/velo-reg/velotrace.json',
  )
  assert.equal(
    getVeloTraceInstancePath('darwin', {}, '/Users/rider'),
    '/Users/rider/Library/Application Support/Velo/instances/velotrace.json',
  )
  assert.equal(
    getVeloTraceInstancePath('linux', { XDG_DATA_HOME: '/custom/share' }, '/home/rider'),
    '/custom/share/Velo/instances/velotrace.json',
  )
  assert.equal(
    getVeloTraceInstancePath('linux', {}, '/home/rider'),
    '/home/rider/.local/share/Velo/instances/velotrace.json',
  )
})

test('update check picks the newest published release, pre-releases included, and ignores drafts', () => {
  const { pickLatestRelease } = require('../helpers')
  const page = 'https://github.com/mihulejiang/velorealm/releases/tag/'
  const list = [
    { tag_name: 'v0.1.0', prerelease: true, html_url: `${page}v0.1.0`, assets: [] },
    { tag_name: 'v1.1.0', draft: true, html_url: `${page}v1.1.0`, assets: [] },
    { tag_name: 'v1.0.0', prerelease: true, html_url: `${page}v1.0.0`, assets: [{ name: 'a' }] },
    { tag_name: 'nightly', html_url: `${page}nightly`, assets: [] },
  ]
  assert.deepEqual(pickLatestRelease(list), { tag: 'v1.0.0', htmlUrl: `${page}v1.0.0`, assets: [{ name: 'a' }] })
  assert.equal(pickLatestRelease([{ tag_name: 'v2.0.0', html_url: 'https://evil.example/x', assets: [] }]).htmlUrl, null)
  assert.equal(pickLatestRelease([]), null)
  assert.equal(pickLatestRelease({ message: 'Not Found' }), null)
})

test('installer asset must match the platform and come from this repository release downloads', () => {
  const { pickInstallerAsset } = require('../helpers')
  const base = 'https://github.com/mihulejiang/velorealm/releases/download/v1.0.0/'
  const dmg = { name: 'VeloRealm-1.0.0-macos-arm64.dmg', browser_download_url: `${base}VeloRealm-1.0.0-macos-arm64.dmg`, size: 130000000, digest: `sha256:${'a'.repeat(64)}` }
  const exe = { name: 'VeloRealm-1.0.0-windows-x64-setup.exe', browser_download_url: `${base}VeloRealm-1.0.0-windows-x64-setup.exe`, size: 90000000 }
  assert.deepEqual(pickInstallerAsset([exe, dmg], 'darwin', 'arm64'), { name: dmg.name, url: dmg.browser_download_url, size: dmg.size, sha256: 'a'.repeat(64) })
  assert.deepEqual(pickInstallerAsset([dmg, exe], 'win32', 'x64'), { name: exe.name, url: exe.browser_download_url, size: exe.size, sha256: null })
  assert.equal(pickInstallerAsset([dmg, exe], 'darwin', 'x64'), null)
  assert.equal(pickInstallerAsset([dmg, exe], 'linux', 'x64'), null)
  assert.equal(pickInstallerAsset([{ ...dmg, browser_download_url: `https://evil.example/${dmg.name}` }], 'darwin', 'arm64'), null)
  assert.equal(pickInstallerAsset([{ ...dmg, name: '../VeloRealm-1.0.0-macos-arm64.dmg' }], 'darwin', 'arm64'), null)
  assert.equal(pickInstallerAsset([{ ...dmg, size: 0 }], 'darwin', 'arm64'), null)
  assert.equal(pickInstallerAsset([{ ...dmg, size: 700 * 1024 * 1024 }], 'darwin', 'arm64'), null)
})

test('shell wording follows the shell language and defaults to Chinese', () => {
  const { setLang, getLang, L } = require('../lang')
  const { getBluetoothChooserMeta } = require('../helpers')
  assert.equal(getLang(), 'zh')
  try {
    setLang('en')
    assert.equal(L('取消', 'Cancel'), 'Cancel')
    const meta = getBluetoothChooserMeta('ftms')
    assert.equal(meta.title, 'Choose a Trainer')
    assert.equal(meta.labels.connect, 'Connect')
    assert.match(meta.labels.found, /\{n\}/)
    assert.equal(setLang('fr'), 'zh')
  } finally {
    setLang('zh')
  }
  assert.equal(getBluetoothChooserMeta('ftms').title, '选择骑行台')
  assert.equal(getBluetoothChooserMeta('hr').labels.unnamed, '未命名设备')
})
