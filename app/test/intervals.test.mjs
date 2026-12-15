// intervals.icu 直传：请求组装、结果判定与凭据存取。网络全部用假 fetch，不访问真实服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeAthleteId, buildIntervalsUpload, uploadToIntervals, verifyIntervalsKey,
  loadIntervalsCreds, saveIntervalsCreds, clearIntervalsCreds, intervalsActivityUrl,
} from '../js/intervals.js';

const memStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m };
};
const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const FIT = new Uint8Array([14, 16, 0, 0, 1, 2, 3]);

test('intervals.icu 请求：路径、Basic 鉴权、multipart 字段 file 与查询参数', async () => {
  const { url, init } = buildIntervalsUpload({ apiKey: 'abcdefgh1234', athleteId: 'I2049151', bytes: FIT, filename: 'a.fit', name: '戒台寺爬坡', externalId: 'jietaisi|2026-12-14T01:00:00.000Z' });
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, 'https://intervals.icu/api/v1/athlete/i2049151/activities');
  assert.equal(u.searchParams.get('name'), '戒台寺爬坡');
  assert.equal(u.searchParams.get('external_id'), 'jietaisi|2026-12-14T01:00:00.000Z');
  assert.equal(u.searchParams.get('device_name'), 'VeloRealm');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, `Basic ${btoa('API_KEY:abcdefgh1234')}`);
  const file = init.body.get('file');
  assert.equal(file.name, 'a.fit');
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), FIT);
  assert.equal(new URL(buildIntervalsUpload({ apiKey: 'abcdefgh1234', bytes: FIT }).url).pathname, '/api/v1/athlete/0/activities');
});

test('intervals.icu 运动员 ID：留空为 0，拒绝会改变请求路径的输入', () => {
  assert.equal(normalizeAthleteId(''), '0');
  assert.equal(normalizeAthleteId(' i123 '), 'i123');
  assert.equal(normalizeAthleteId(456), '456');
  for (const bad of ['../x', 'i12/34', 'abc', 'i', '1?x=1']) assert.throws(() => normalizeAthleteId(bad), /运动员 ID/);
});

test('intervals.icu 上传结果：201 新建、200 重复、401 鉴权、其他状态、超时与断网分开报告', async () => {
  const base = { apiKey: 'abcdefgh1234', bytes: FIT };
  const created = await uploadToIntervals(base, { fetch: async () => reply(201, [{ icu_athlete_id: 'i1', id: 'i987654' }]) });
  assert.deepEqual(created, { ok: true, status: 'created', activityId: 'i987654', url: 'https://intervals.icu/activities/i987654' });
  const dup = await uploadToIntervals(base, { fetch: async () => reply(200, { activities: [{ id: 'i111' }] }) });
  assert.equal(dup.status, 'duplicate');
  assert.equal(dup.activityId, 'i111');
  const noId = await uploadToIntervals(base, { fetch: async () => reply(201, null) });
  assert.deepEqual([noId.ok, noId.activityId, noId.url], [true, null, null]);
  const auth = await uploadToIntervals(base, { fetch: async () => reply(401, {}) });
  assert.deepEqual([auth.ok, auth.code], [false, 'auth']);
  const http = await uploadToIntervals(base, { fetch: async () => reply(500, {}) });
  assert.deepEqual([http.ok, http.code], [false, 'http']);
  const net = await uploadToIntervals(base, { fetch: async () => { throw new TypeError('Failed to fetch'); } });
  assert.deepEqual([net.ok, net.code], [false, 'network']);
  const slow = await uploadToIntervals(base, {
    timeoutMs: 20,
    fetch: (_u, { signal }) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))),
  });
  assert.deepEqual([slow.ok, slow.code], [false, 'timeout']);
  assert.match(slow.error, /结果未知/);
  let called = false;
  const noKey = await uploadToIntervals({ bytes: FIT }, { fetch: async () => { called = true; return reply(201, []); } });
  assert.deepEqual([noKey.ok, noKey.code, called], [false, 'auth', false]);
  const empty = await uploadToIntervals({ apiKey: 'abcdefgh1234', bytes: new Uint8Array() }, { fetch: async () => { called = true; return reply(201, []); } });
  assert.deepEqual([empty.ok, called], [false, false]);
});

test('intervals.icu 凭据：独立键保存，校验格式，可清除', () => {
  const s = memStorage();
  assert.equal(loadIntervalsCreds(s), null);
  assert.throws(() => saveIntervalsCreds({ apiKey: '  ' }, s), /API Key/);
  assert.throws(() => saveIntervalsCreds({ apiKey: 'has space in it' }, s), /格式/);
  assert.deepEqual(saveIntervalsCreds({ apiKey: ' abcdefgh1234 ', athleteId: 'i77' }, s), { apiKey: 'abcdefgh1234', athleteId: 'i77' });
  assert.deepEqual([...s._m.keys()], ['velorealm.intervals']);
  assert.deepEqual(loadIntervalsCreds(s), { apiKey: 'abcdefgh1234', athleteId: 'i77' });
  s.setItem('velorealm.intervals', '{broken');
  assert.equal(loadIntervalsCreds(s), null);
  saveIntervalsCreds({ apiKey: 'abcdefgh1234' }, s);
  clearIntervalsCreds(s);
  assert.equal(loadIntervalsCreds(s), null);
});

test('intervals.icu 验证 Key：读取运动员资料，鉴权失败与断网分开', async () => {
  let seen;
  const ok = await verifyIntervalsKey({ apiKey: 'abcdefgh1234' }, { fetch: async (url, init) => { seen = { url, init }; return reply(200, { id: 'i42', name: 'Rider' }); } });
  assert.deepEqual(ok, { ok: true, name: 'Rider', athleteId: 'i42' });
  assert.equal(seen.url, 'https://intervals.icu/api/v1/athlete/0');
  assert.equal(seen.init.headers.Authorization, `Basic ${btoa('API_KEY:abcdefgh1234')}`);
  assert.equal((await verifyIntervalsKey({ apiKey: 'abcdefgh1234' }, { fetch: async () => reply(403, {}) })).code, 'auth');
  assert.equal((await verifyIntervalsKey({ apiKey: 'abcdefgh1234' }, { fetch: async () => { throw new TypeError('Failed to fetch'); } })).code, 'network');
  assert.equal((await verifyIntervalsKey({ apiKey: 'abcdefgh1234', athleteId: '../x' }, { fetch: async () => reply(200, {}) })).ok, false);
  assert.equal(intervalsActivityUrl(null), null);
});
