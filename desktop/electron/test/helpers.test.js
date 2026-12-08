const assert = require('node:assert/strict')
const { test } = require('node:test')
const {
  compareVersions,
  getVeloTraceInstancePath,
  parseVeloTraceInstance,
  sanitizeDeepLink,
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

test('sanitizeDeepLink validates velorealm:// URLs', () => {
  assert.equal(sanitizeDeepLink('velorealm://route/jietaisi'), 'velorealm://route/jietaisi')
  assert.equal(sanitizeDeepLink('velorealm://training/library'), 'velorealm://training/library')
  assert.equal(sanitizeDeepLink('http://velorealm/route/jietaisi'), null)
  assert.equal(sanitizeDeepLink('velorealm://unknown/foo'), null)
  assert.equal(sanitizeDeepLink('not a url'), null)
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
