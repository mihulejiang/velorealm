const { test } = require('node:test')
const assert = require('node:assert/strict')
const { sendFitFile } = require('../velotrace-upload')

const url = 'http://127.0.0.1:4242'
const id = '854c629d-bc50-4fdc-82d9-8c418d828f84'
const receipt = (status, extra = {}) => ({ id, kind: 'activity_upload', status, activity_ids: [], ...extra })
const success = receipt('succeeded', { activity_ids: ['activity-1'] })

function request(responses, options = {}) {
  const calls = []
  const result = sendFitFile({
    url, accessToken: 'test', filename: 'ride.fit', bytes: Uint8Array.of(1, 2, 3), intervalMs: 0,
    fetch: async (path, init) => {
      calls.push({ path, init })
      assert.ok(responses.length, 'unexpected request')
      const data = responses.shift()
      return typeof data === 'number' ? new Response(null, { status: data }) : Response.json(data)
    }, ...options,
  })
  return { result, calls }
}

test('waits for the reported activity upload job and its resulting activities', async () => {
  const { result, calls } = request([receipt('queued'), 503, receipt('running'), success])
  assert.deepEqual(await result, { ok: true, jobId: id, activityIds: ['activity-1'] })
  assert.deepEqual(calls.map((c) => c.path), [url + '/api/v1/activities/upload', ...Array(3).fill(url + '/api/v1/jobs/' + id)])
  assert.equal(calls[0].init.body.get('file').name, 'ride.fit')
  assert.ok(calls.every((c) => c.init.headers.Authorization === 'Bearer test' && c.init.redirect === 'manual'))
})

test('timeout and uncertain reads reuse the upload key; an explicit retry of a terminal failure gets a new key', async () => {
  const pending = request([receipt('queued')], { timeoutMs: 0 })
  const failed = request([receipt('running'), receipt('failed', { error_code: 'invalid_file' })])
  const repeated = request([success])
  const next = request([success], { retryOf: id })
  assert.equal((await pending.result).pending, true)
  assert.deepEqual(await failed.result, { ok: false, failedJobId: id, error: 'FIT 文件无效' })
  assert.equal((await repeated.result).ok, true)
  assert.equal((await next.result).ok, true)
  const key = (attempt) => attempt.calls[0].init.headers['Idempotency-Key']
  assert.equal(key(pending), key(failed))
  assert.equal(key(pending), key(repeated))
  assert.notEqual(key(next), key(failed))
})

test('a missing activity, wrong job, unreadable status or malformed acceptance cannot report success', async () => {
  for (const replies of [[receipt('succeeded')], [receipt('queued'), receipt('succeeded', { id: 'wrong' })],
    [receipt('queued'), 404], [receipt('queued', { kind: 'activity_refresh' })], [{}], [409]]) {
    assert.equal((await request(replies).result).ok, false)
  }
})
