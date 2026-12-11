// Phase 2 (#1 双向生态闭环 + #4 离线瓦片/路线库/Spindown/CSC/高阶 HUD/语音/积木课表/多周模板) 全面单元测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDeepLink } from '../js/deep-link.js';
import { buildRouteFromRidePackage, resample } from '../js/route-build.js';
import {
  lonLatToTile, tilesAlongRoute, planRouteTiles, expandTileUrl, toVeloTileUrl, fromVeloTileUrl,
  parseTileUrlCoords, ancestorTileCrop,
  createTileCache, createMemoryTileBackend, formatBytes, TERRARIUM_URL_TEMPLATE,
} from '../js/tile-cache.js';
import {
  UUID, OP, encodeSpinDownStart, encodeSpinDownIgnore, parseControlResponse, parseMachineStatus,
  parseCscMeasurement, encodeCscMeasurement, computeCscMetrics, hex,
} from '../js/ftms-codec.js';
import { FtmsTrainer, CadenceSpeedSensor } from '../js/devices.js';
import { Route, Ride } from '../js/ride.js';
import { rideToFit, fitCrc } from '../js/fit.js';
import { liveHudMetrics, LiveMetricsTracker } from '../js/stats.js';
import {
  setVolume, getVolume, setVoiceEnabled, isVoiceEnabled,
  formatStepSpeech, formatClimbSpeech, formatRemainSpeech,
} from '../js/audio.js';
import {
  BUILTIN_WORKOUTS, parseWorkoutText, stepsToBlocks, blocksToSteps, blocksToText, isLosslessInBlocks,
} from '../js/workout.js';
import { PLAN_TEMPLATES, applyPlanTemplate, copyWeekPlans, weekStart } from '../js/plan.js';
import { validateBackup } from '../js/store.js';

const dv = (...bytes) => new DataView(new Uint8Array(bytes).buffer);

function syntheticRoute() {
  const data = [];
  for (let d = 0; d <= 2000; d += 10) {
    const ele = d <= 1000 ? 100 : 100 + (d - 1000) * 0.05;
    data.push([d, 39.9 + d / 111320, 116.0, ele, d < 1000 ? 0 : 5]);
  }
  return new Route({
    id: 't-route', name: '测试爬坡', points: { fields: ['d', 'lat', 'lon', 'ele', 'grade'], data },
    segments: [{ id: 'climb', name: '爬坡段', timed: true, start_m: 1000, end_m: 2000 }],
  });
}

function walkFit(bytes) {
  const dvFit = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hs = dvFit.getUint8(0), size = dvFit.getUint32(4, true);
  const defs = {}, out = [];
  let o = hs;
  while (o < hs + size) {
    const h = dvFit.getUint8(o++), local = h & 0xf;
    if (h & 0x40) {
      const global = dvFit.getUint16(o + 2, true), n = dvFit.getUint8(o + 4); o += 5;
      const fields = [];
      for (let i = 0; i < n; i++, o += 3) fields.push([dvFit.getUint8(o), dvFit.getUint8(o + 1), dvFit.getUint8(o + 2)]);
      defs[local] = { global, fields };
    } else {
      const d = defs[local], f = {};
      for (const [num, sz, bt] of d.fields) {
        if (bt === 0x07) {
          const raw = bytes.subarray(o, o + sz);
          const nul = raw.indexOf(0);
          f[num] = new TextDecoder().decode(nul >= 0 ? raw.subarray(0, nul) : raw);
        } else {
          f[num] = sz === 1 ? dvFit.getUint8(o) : sz === 2 ? dvFit.getUint16(o, true) : bt === 0x85 ? dvFit.getInt32(o, true) : dvFit.getUint32(o, true);
        }
        o += sz;
      }
      out.push({ global: d.global, fields: f });
    }
  }
  return out;
}

class MockChar extends EventTarget {
  constructor(uuid, { value, onWrite } = {}) {
    super();
    this.uuid = uuid;
    this.value = value ? new DataView(new Uint8Array(value).buffer) : null;
    this.onWrite = onWrite;
    this.notifying = false;
  }
  async readValue() { if (!this.value) throw new Error('not readable'); return this.value; }
  async startNotifications() { this.notifying = true; return this; }
  async writeValueWithResponse(bytes) { await this.onWrite?.(Uint8Array.from(bytes)); }
  push(bytes) { this.value = bytes instanceof DataView ? bytes : new DataView(new Uint8Array(bytes).buffer); this.dispatchEvent(new Event('characteristicvaluechanged')); }
}

test('P2-1 VeloTrace ride-package 转 3D 室内路线与 velotrace_activity 深链校验', async () => {
  // 深链解析与安全 ID 限制
  assert.deepEqual(
    parseDeepLink('velorealm://open?velotrace_activity=550e8400-e29b-41d4-a716-446655440000'),
    { kind: 'open', routeId: null, workoutId: null, tab: null, velotraceActivityId: '550e8400-e29b-41d4-a716-446655440000' },
  );
  assert.deepEqual(
    parseDeepLink('velorealm://open?velotrace_activity=act_42&workout=sweetspot-3x10'),
    { kind: 'open', routeId: null, workoutId: 'sweetspot-3x10', tab: null, velotraceActivityId: 'act_42' },
  );
  // 拒绝非法路径穿越或非法字符
  assert.equal(parseDeepLink('velorealm://open?velotrace_activity=../etc/passwd').velotraceActivityId, undefined);
  assert.equal(parseDeepLink('velorealm://open?velotrace_activity=bad/id').velotraceActivityId, undefined);
  assert.equal(parseDeepLink('velorealm://open?velotrace_activity=bad%20id').velotraceActivityId, undefined);

  // 构造合法 velotrace.ride-package v1 数据包（含无效 GPS 缺口点与海拔）
  const points = [];
  for (let i = 0; i <= 120; i++) {
    points.push({
      time: new Date(Date.parse('2026-12-09T07:00:00Z') + i * 1000).toISOString(),
      lat: i === 5 ? null : 39.9 + (i * 25) / 111320,
      lon: i === 5 ? null : 116.05,
      elevation_m: 120 + i * 1.2,
      power_w: 220,
    });
  }
  const pkg = {
    format: 'velotrace.ride-package',
    format_version: 1,
    web_url: 'http://127.0.0.1:8765/activity/act-real-1',
    activity: {
      id: 'act-real-1',
      name: '妙峰山周末实骑',
      activity_type: 'cycling',
      start_time: '2026-12-09T07:00:00Z',
      distance_m: 3000,
    },
    points,
  };
  const route = await buildRouteFromRidePackage(pkg);
  assert.equal(route.schema, 'velorealm.route/1');
  assert.equal(route.name, '妙峰山周末实骑');
  assert.equal(route.source, 'velotrace');
  assert.equal(route.velotraceActivityId, 'act-real-1');
  assert.ok(route.summary.length_m > 2800 && route.summary.length_m < 3200);
  assert.ok(route.summary.gain_m > 120, `爬升应约 144 m，实际 ${route.summary.gain_m}`);

  // 缺少海拔时回退 DEM 采样
  const noElePkg = { ...pkg, points: points.map((p) => ({ ...p, elevation_m: null })) };
  let demUsed = false;
  const routeDem = await buildRouteFromRidePackage(noElePkg, {
    demElevation: async (pts) => { demUsed = true; return pts.map((_, k) => 200 + k * 0.5); },
  });
  assert.equal(demUsed, true);
  assert.equal(routeDem.processing.elevation, 'Terrarium z14 地形瓦片');

  // 严格拒绝错误版本或无 GPS 室内活动
  await assert.rejects(buildRouteFromRidePackage({ ...pkg, format_version: 2 }), /format_version/);
  await assert.rejects(buildRouteFromRidePackage({ ...pkg, format: 'other' }), /ride-package/);
  await assert.rejects(
    buildRouteFromRidePackage({ ...pkg, points: [{ time: '2026-12-09T07:00:00Z', lat: null, lon: null }, { time: '2026-12-09T07:00:01Z', lat: null, lon: null }] }),
    /没有有效的 GPS/,
  );
});

test('P2-2 FIT device_info.product_name="VeloRealm" 且严格保持 file_id 兼容 velorealm_files.py', () => {
  const route = syntheticRoute();
  const ride = new Ride(route);
  ride.setInput({ power: 240, cadence: 88, heartRate: 145 });
  for (let i = 0; i < 60; i++) ride.update(0.1);
  ride.startWall = new Date('2026-12-10T08:00:00Z');
  ride.finishNow();

  const fit = rideToFit(ride, { ftp: 220, utcOffsetMinutes: 480 });
  assert.equal(fitCrc(fit), 0, '整文件 CRC 必须为 0');

  // 与 VeloTrace backend/app/modules/activities/activity_ingestion/velorealm_files.py _FILE_ID 字节级一致
  const expectedFileId = '40000000000500010001028402028403048c0404860004ff000000';
  const actualFileId = Array.from(fit.subarray(14, 41), (b) => b.toString(16).padStart(2, '0')).join('');
  assert.equal(actualFileId, expectedFileId, 'file_id 头必须与 velorealm_files.py 完全字节兼容');
  assert.deepEqual(fit.subarray(41, 45), fit.subarray(45, 49), 'serial_number 必须与 time_created 一致');

  const msgs = walkFit(fit);
  const devInfo = msgs.find((m) => m.global === 23);
  assert.ok(devInfo, '必须包含 device_info (23)');
  assert.equal(devInfo.fields[27], 'VeloRealm', 'device_info 字段 27 product_name 必须为 VeloRealm');
  assert.equal(devInfo.fields[2], 255);
  assert.equal(devInfo.fields[4], 0);
});

test('P2-3 离线瓦片缓存：沿线走廊坐标计算、URL 协议校验、并发预下载与共享瓦片按路线清理', async () => {
  const t = lonLatToTile(116.08, 39.88, 12);
  assert.equal(t.z, 12);
  assert.ok(t.x > 3300 && t.x < 3400);
  assert.ok(t.y > 1500 && t.y < 1600);

  const routeA = syntheticRoute().json;
  const coords = tilesAlongRoute(routeA, [12, 13], { padTiles: 1, maxTiles: 100 });
  assert.ok(coords.length >= 9 && coords.length <= 100);
  const uniq = new Set(coords.map((c) => `${c.z}/${c.x}/${c.y}`));
  assert.equal(uniq.size, coords.length, '瓦片坐标必须去重');

  const esri = expandTileUrl('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { z: 12, x: 3368, y: 1552 });
  assert.equal(esri, 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/12/1552/3368');
  const velo = toVeloTileUrl(esri);
  assert.equal(fromVeloTileUrl(velo), esri);
  assert.equal(fromVeloTileUrl('velotile://https://evil.example/tile/1/2/3.png'), null, '非白名单源必须拒绝');
  assert.equal(fromVeloTileUrl('velotile://http://server.arcgisonline.com/a'), null, '非 HTTPS 必须拒绝');
  assert.equal(formatBytes(1536), '1.5 KB');

  // 内存后端完整预缓存、缓存命中、共享瓦片清理与取消控制
  const cache = createTileCache(createMemoryTileBackend());
  let fetchCount = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const mockFetch = async (url) => {
    fetchCount++;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    const payload = new TextEncoder().encode(`tile:${url}`).buffer;
    return { ok: true, status: 200, headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: async () => payload };
  };

  const bmTpl = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  const progressLog = [];
  const res1 = await cache.precacheRoute(routeA, {
    basemap: 'satellite', basemapTemplate: bmTpl, demTemplate: TERRARIUM_URL_TEMPLATE,
    zooms: [12], demZooms: [11], padTiles: 0, concurrency: 3, fetchFn: mockFetch,
    onProgress: (p) => progressLog.push({ ...p }),
  });
  assert.equal(res1.aborted, false);
  assert.equal(res1.failed, 0);
  assert.ok(res1.downloaded > 0);
  assert.ok(maxInFlight <= 3, `并发度不应超过 3，实际 ${maxInFlight}`);
  assert.equal(progressLog.at(-1).done, res1.total);

  // 二次预缓存同一路线：100% 命中缓存不发网络请求
  const beforeFetch = fetchCount;
  const res2 = await cache.precacheRoute(routeA, {
    basemap: 'satellite', basemapTemplate: bmTpl, demTemplate: TERRARIUM_URL_TEMPLATE,
    zooms: [12], demZooms: [11], padTiles: 0, fetchFn: mockFetch,
  });
  assert.equal(fetchCount, beforeFetch, '已缓存瓦片不应重复下载');
  assert.equal(res2.cached, res1.total);

  // 离线状态（fetch 抛错）仍可从本地缓存命中
  const status = await cache.getRouteCacheStatus(routeA.id);
  const sampleUrl = status.urls[0];
  const offlineRes = await cache.fetchAndCacheTile(sampleUrl, {
    fetchFn: async () => { throw new Error('offline'); },
  });
  assert.equal(offlineRes.fromCache, true);
  assert.ok(offlineRes.bytes.byteLength > 0);

  // 另一路线共享相同瓦片：清理路线 A 不得误删路线 B 仍引用的共享瓦片
  const routeB = { ...routeA, id: 't-route-b', name: '共享区域路线' };
  await cache.precacheRoute(routeB, {
    basemap: 'satellite', basemapTemplate: bmTpl, demTemplate: TERRARIUM_URL_TEMPLATE,
    zooms: [12], demZooms: [11], padTiles: 0, fetchFn: mockFetch,
  });
  const clrA = await cache.clearRouteCache(routeA.id);
  assert.equal(clrA.removedTiles, 0, '共享瓦片应保留给路线 B');
  assert.ok(await cache.getTile(sampleUrl), '共享瓦片仍可读');

  const clrB = await cache.clearRouteCache(routeB.id);
  assert.equal(clrB.removedTiles, status.urls.length, '最后引用者清理后应释放全部瓦片');
  assert.equal((await cache.getCacheStats()).totalTiles, 0);

  // AbortController 取消控制
  const ac = new AbortController();
  ac.abort();
  const resAbort = await cache.precacheRoute(routeA, {
    basemap: 'satellite', basemapTemplate: bmTpl, demTemplate: null,
    zooms: [12], padTiles: 0, signal: ac.signal, fetchFn: mockFetch,
  });
  assert.equal(resAbort.aborted, true);
});

test('P2-4 FTMS Spindown 校准 (0x13) 与 Machine Status (0x2ADA) 解析及事件流', async () => {
  assert.equal(hex(encodeSpinDownStart()), '13 01');
  assert.equal(hex(encodeSpinDownIgnore()), '13 02');

  // 控制点应答 0x80 0x13 0x01 + targetSpeedLow (35.00 km/h = 3500 = 0x0dac) + targetSpeedHigh (38.00 km/h = 3800 = 0x0ed8)
  const resp = parseControlResponse(dv(0x80, OP.SPIN_DOWN_CONTROL, 0x01, 0xac, 0x0d, 0xd8, 0x0e));
  assert.equal(resp.ok, true);
  assert.equal(resp.targetSpeedLowKmh, 35);
  assert.equal(resp.targetSpeedHighKmh, 38);

  // Machine Status (0x2ADA) Spindown 全部状态码
  assert.equal(parseMachineStatus(dv(0x14, 0x01)).spinDownState, 'requested');
  assert.equal(parseMachineStatus(dv(0x14, 0x04)).spinDownState, 'stop-pedaling');
  assert.equal(parseMachineStatus(dv(0x14, 0x02)).spinDownState, 'success');
  assert.equal(parseMachineStatus(dv(0x14, 0x03)).spinDownState, 'error');
  assert.equal(parseMachineStatus(dv(0xff)).kind, 'control-lost');
  assert.equal(parseMachineStatus(dv(0x08, 0xf4, 0x01)).watts, 500);
  assert.equal(parseMachineStatus(dv()), null);

  // FtmsTrainer 订阅 0x2ADA 并发起 Spindown
  const cp = new MockChar(UUID.CONTROL_POINT, {
    onWrite: (b) => {
      if (b[0] === OP.SPIN_DOWN_CONTROL && b[1] === 0x01) {
        setTimeout(() => cp.push([0x80, OP.SPIN_DOWN_CONTROL, 0x01, 0xac, 0x0d, 0xd8, 0x0e]), 5);
      } else {
        setTimeout(() => cp.push([0x80, b[0], 0x01]), 5);
      }
    },
  });
  const ms = new MockChar(UUID.MACHINE_STATUS);
  const chars = {
    [UUID.CONTROL_POINT]: cp,
    [UUID.INDOOR_BIKE_DATA]: new MockChar(UUID.INDOOR_BIKE_DATA),
    [UUID.MACHINE_STATUS]: ms,
    [UUID.FTMS_FEATURE]: new MockChar(UUID.FTMS_FEATURE, { value: [0x02, 0x40, 0, 0, 0x0c, 0x20, 0, 0] }),
  };
  const ftmsDev = new EventTarget();
  ftmsDev.id = 'ftms-sd-1';
  ftmsDev.name = 'Spin Trainer';
  ftmsDev.gatt = {
    connected: false,
    async connect() {
      this.connected = true;
      return { getPrimaryService: async () => ({ getCharacteristic: async (u) => { if (!chars[u]) throw new Error('missing'); return chars[u]; } }) };
    },
    disconnect() { this.connected = false; ftmsDev.dispatchEvent(new Event('gattserverdisconnected')); },
  };
  Object.defineProperty(globalThis.navigator, 'bluetooth', {
    configurable: true,
    value: { requestDevice: async () => ftmsDev },
  });

  const trainer = new FtmsTrainer();
  const statuses = [];
  trainer.addEventListener('machine-status', (e) => statuses.push(e.detail));
  await trainer.connect();
  const sdRes = await trainer.startSpinDown();
  assert.equal(sdRes.ok, true);
  assert.equal(sdRes.targetSpeedLowKmh, 35);
  assert.equal(sdRes.targetSpeedHighKmh, 38);
  ms.push([0x14, 0x04]);
  ms.push([0x14, 0x02]);
  assert.deepEqual(statuses.map((s) => s.spinDownState), ['stop-pedaling', 'success']);
  trainer.disconnect();
});

test('P2-5 独立踏频/速度计 BLE CSC (0x1816 / 0x2A5B) 回绕计算与设备类', async () => {
  // 16-bit 曲柄与时间回绕 + 32-bit 车轮回绕
  const p1 = parseCscMeasurement(encodeCscMeasurement({
    wheelRevs: 0xffffffff, wheelEventTime: 65000,
    crankRevs: 65535, crankEventTime: 65000,
  }));
  const p2 = parseCscMeasurement(encodeCscMeasurement({
    wheelRevs: 4, wheelEventTime: 488, // dWheel=5, dTime=1024 (1.0 s) -> 5 * 2.096 m/s = 10.48 m/s = 37.7 km/h
    crankRevs: 1, crankEventTime: 786, // dCrank=2, dTime=1322 (1.291 s) -> ~93.0 rpm
  }));
  const m = computeCscMetrics(p1, p2, 2096);
  assert.ok(m.cadence > 92 && m.cadence < 94, `回绕踏频应约 93.0 rpm，实际 ${m.cadence}`);
  assert.ok(m.speedKmh > 37 && m.speedKmh < 38.5, `回绕车速应约 37.7 km/h，实际 ${m.speedKmh}`);
  assert.equal(parseCscMeasurement(dv(0x03, 0x01)), null, '截断包安全返回 null');
  assert.equal(parseCscMeasurement(dv(0x00)), null, '无标志位包返回 null');

  // CadenceSpeedSensor 设备类连接与事件推送
  const cscChar = new MockChar(UUID.CSC_MEASUREMENT);
  const cscDev = new EventTarget();
  cscDev.id = 'csc-1';
  cscDev.name = 'Magene S3+';
  cscDev.gatt = {
    connected: false,
    async connect() {
      this.connected = true;
      return { getPrimaryService: async (u) => { assert.equal(u, UUID.CSC_SERVICE); return { getCharacteristic: async () => cscChar }; } };
    },
    disconnect() { this.connected = false; cscDev.dispatchEvent(new Event('gattserverdisconnected')); },
  };
  Object.defineProperty(globalThis.navigator, 'bluetooth', {
    configurable: true,
    value: { requestDevice: async () => cscDev, getDevices: async () => [cscDev] },
  });

  const csc = new CadenceSpeedSensor();
  const events = [];
  csc.addEventListener('data', (e) => events.push(e.detail));
  await csc.connect();
  cscChar.push(encodeCscMeasurement({ crankRevs: 100, crankEventTime: 1000 }));
  cscChar.push(encodeCscMeasurement({ crankRevs: 101, crankEventTime: 1683 })); // ~90 rpm
  assert.equal(events.length, 1);
  assert.ok(events[0].cadence > 88 && events[0].cadence < 92);
  csc.disconnect();
});

test('P2-6 实时高阶 HUD (NP/IF/TSS/kJ/W′bal) 与音量/中文语音播报格式化', () => {
  const samples = [
    ...Array.from({ length: 60 }, () => ({ power: 250 })), // 高于 FTP=200，消耗 W′ 3000 J
    ...Array.from({ length: 30 }, () => ({ power: 150 })), // 低于 FTP=200，恢复部分 W′
  ];
  const hud = liveHudMetrics(samples, { ftp: 200, wPrimeKj: 20 });
  assert.ok(hud.np > 200 && hud.np < 250);
  assert.ok(hud.if > 1 && hud.if < 1.25);
  assert.ok(hud.tss > 2 && hud.tss < 5);
  assert.equal(Math.round(hud.workKj), 20); // (60*250 + 30*150)/1000 = 19.5 kJ
  assert.ok(hud.wbalKj < 20 && hud.wbalKj > 17, `W′bal 应消耗后部分恢复，实际 ${hud.wbalKj}`);
  assert.equal(hud.wPrimeDefault, false);

  // 音量与语音工具
  assert.equal(setVolume(80), 0.8);
  assert.equal(getVolume(), 0.8);
  assert.equal(setVolume(0.5), 0.5);
  assert.equal(setVoiceEnabled(true), true);
  assert.equal(isVoiceEnabled(), true);
  assert.equal(setVoiceEnabled(false), false);

  const s1 = formatStepSpeech({ label: '甜区', dur: 600 }, 200, { label: '恢复', dur: 180 }, [110, 110]);
  assert.ok(s1.includes('甜区') && s1.includes('200 瓦') && s1.includes('10 分钟') && s1.includes('110 瓦'));
  assert.ok(formatClimbSpeech(7.5, 3.2).includes('7.5') && formatClimbSpeech(7.5, 3.2).includes('3.2 公里'));
  assert.ok(formatRemainSpeech(1000).includes('1 公里'));
  assert.ok(formatRemainSpeech(500).includes('500 米'));
});

test('P2-7 积木课表构建器往返 + 3 套多周训练计划模板 + 复制整周 + 备份字段保留', () => {
  const blocks = [
    { type: 'ramp', dur: 600, unit: 'pct', a: 50, b: 75, label: '热身', intensity: 'warmup', cad: '85-95', cue: '逐步拉高心率' },
    { type: 'intervals', reps: 3, unit: 'pct', onDur: 240, onPct: 105, onLabel: '阈值发力', onCad: '95', offDur: 180, offPct: 55, offLabel: '轻松恢复', offCad: '', cue: '稳住踏频' },
    { type: 'steady', dur: 300, unit: 'pct', pct: 70, label: '有氧过渡', intensity: 'active', cad: '', cue: '' },
    { type: 'free', dur: 300, label: '自由骑放松', intensity: 'cooldown', cad: '', cue: '' },
  ];
  const steps = blocksToSteps(blocks);
  assert.equal(steps.length, 1 + 6 + 1 + 1);
  const dsl = blocksToText(blocks);
  assert.ok(dsl.includes('3x'), '间歇组应折叠为 3x 重复块');
  assert.ok(dsl.includes('ramp 50-75%'));
  assert.ok(dsl.includes('freeride'));

  const reparsed = parseWorkoutText(dsl);
  assert.deepEqual(reparsed.errors, []);
  assert.equal(reparsed.steps.length, steps.length);
  const backBlocks = stepsToBlocks(reparsed.steps);
  assert.equal(backBlocks.length, 4, '重解析再转回积木应保持 4 个积木块');
  assert.equal(backBlocks[1].type, 'intervals');
  assert.equal(backBlocks[1].reps, 3);
  assert.equal(backBlocks[3].type, 'free');

  // 3 套内置多周训练计划模板
  assert.equal(PLAN_TEMPLATES.length, 3);
  const builtinIds = new Set(BUILTIN_WORKOUTS.map((w) => w.id));
  for (const tpl of PLAN_TEMPLATES) {
    const generated = applyPlanTemplate(tpl.id, '2026-12-09'); // 周三，应自动对齐到周一 2026-12-07
    assert.equal(generated.length, tpl.sessions.length);
    assert.ok(generated.every((p) => builtinIds.has(p.workoutId)), `模板 ${tpl.id} 课表均须在内置库中`);
    const minDate = generated.map((p) => p.date).sort()[0];
    assert.ok(minDate >= weekStart('2026-12-09'));
  }

  // 复制整周到下周（清除 skipped 和 linkedRideId）
  const srcPlans = [
    { id: 'p1', date: '2026-12-08', workoutId: 'sweetspot-3x10', note: '周二课', skipped: true },
    { id: 'p2', date: '2026-12-10', workoutId: 'threshold-2x20', linkedRideId: 'r-done-1' },
    { id: 'p3', date: '2026-12-18', workoutId: 'endurance-45' }, // 非本周，不应复制
  ];
  const copied = copyWeekPlans(srcPlans, '2026-12-07', '2026-12-14');
  assert.equal(copied.length, 2);
  assert.deepEqual(copied.map((p) => p.date), ['2026-12-15', '2026-12-17']);
  assert.equal(copied[0].skipped, undefined);
  assert.equal(copied[1].linkedRideId, undefined);
  assert.equal(copied[0].note, '周二课');

  // validateBackup 保留新增设置项（first-person、csc、audioVolume、voice、advHud）
  const clean = validateBackup({
    schema: 'velorealm.backup/1',
    settings: {
      camera: 'first-person',
      audioVolume: 85,
      voice: true,
      advHud: false,
      devices: { csc: { id: 'csc-1', name: 'Magene S3+' } },
    },
  });
  assert.equal(clean.settings.camera, 'first-person');
  assert.equal(clean.settings.audioVolume, 85);
  assert.equal(clean.settings.voice, true);
  assert.equal(clean.settings.advHud, false);
  assert.deepEqual(clean.settings.devices.csc, { id: 'csc-1', name: 'Magene S3+' });
});

test('P2-R1 回归：瓦片白名单收紧、祖先瓦片断网裁剪回退、超限截断标记与 QuotaExceededError', async () => {
  // P1-2: 拒绝端口、凭据和同域非白名单路径
  assert.equal(fromVeloTileUrl('velotile://https://s3.amazonaws.com/other-bucket/secret.png'), null);
  assert.equal(fromVeloTileUrl('velotile://https://server.arcgisonline.com/evil/tile/1/2/3'), null);
  assert.equal(fromVeloTileUrl('velotile://https://server.arcgisonline.com:8443/ArcGIS/rest/services/World_Imagery/MapServer/tile/12/1/2'), null);
  assert.equal(fromVeloTileUrl('velotile://https://user:pass@server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/12/1/2'), null);
  assert.ok(fromVeloTileUrl('velotile://https://s3.amazonaws.com/elevation-tiles-prod/terrarium/14/13474/6209.png'));

  // P0-1: 祖先瓦片裁剪坐标计算（z17 -> z15，scale=4，块宽 64 px）
  const childUrl = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/17/24837/53898';
  const parsed = parseTileUrlCoords(childUrl);
  assert.deepEqual({ kind: parsed.kind, z: parsed.z, x: parsed.x, y: parsed.y }, { kind: 'esri', z: 17, x: 53898, y: 24837 });
  const crop = ancestorTileCrop(17, 53898, 24837, 15);
  assert.deepEqual({ z: crop.z, x: crop.x, y: crop.y, sw: crop.sw, sh: crop.sh }, { z: 15, x: 13474, y: 6209, sw: 64, sh: 64 });
  assert.equal(crop.sx, (53898 - (13474 << 2)) * 64);
  assert.equal(crop.sy, (24837 - (6209 << 2)) * 64);

  // 断网请求 z17 命中已缓存 z15 祖先瓦片并执行裁剪回调
  const cache = createTileCache(createMemoryTileBackend());
  const parentUrl = parsed.buildUrl(15, 13474, 6209);
  await cache.putTile(parentUrl, new Uint8Array([1, 2, 3, 4]).buffer, 'image/png', 'r1');
  let capturedCrop = null;
  const fallback = await cache.fetchAndCacheTile(childUrl, {
    fetchFn: async () => { throw new Error('offline'); },
    cropFn: async (_bytes, _ct, c) => { capturedCrop = c; return new Uint8Array([9, 8, 7]).buffer; },
  });
  assert.equal(fallback.fromCache, true);
  assert.equal(fallback.ancestorFallback, true);
  assert.equal(capturedCrop.z, 15);
  assert.equal(capturedCrop.sw, 64);

  // P0-1: 触发 maxBasemapTiles 截断时必须标 truncated: true, complete: false
  const route = syntheticRoute().json;
  const plan = planRouteTiles(route, [12, 13, 14, 15], { padTiles: 1, maxTiles: 10 });
  assert.equal(plan.truncated, true);
  assert.equal(plan.tiles.length, 10);
  const bmTpl = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  const truncRes = await cache.precacheRoute(route, {
    basemap: 'satellite', basemapTemplate: bmTpl, demTemplate: null,
    zooms: [12, 13, 14, 15], maxBasemapTiles: 10,
    fetchFn: async () => ({ ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => new Uint8Array(16).buffer }),
  });
  assert.equal(truncRes.truncated, true);
  assert.equal(truncRes.complete, false);
  const meta = await cache.getRouteCacheStatus(route.id);
  assert.equal(meta.truncated, true);
  assert.equal(meta.complete, false);

  // P1-2: QuotaExceededError 中止预缓存且绝不标 complete: true
  const tinyCache = createTileCache(createMemoryTileBackend({ maxBytes: 40 }));
  const qRes = await tinyCache.precacheRoute(route, {
    basemap: 'satellite', basemapTemplate: bmTpl, demTemplate: null,
    zooms: [12], padTiles: 1, concurrency: 1,
    fetchFn: async () => ({ ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => new Uint8Array(30).buffer }),
  });
  assert.equal(qRes.quotaExceeded, true);
  assert.equal(qRes.complete, false);
  assert.ok(qRes.error);

  // P2: 取消时不把中止项计入 done
  const ac = new AbortController();
  const abortRes = await cache.precacheRoute({ ...route, id: 'abort-r' }, {
    basemap: 'satellite', basemapTemplate: bmTpl, demTemplate: null,
    zooms: [13], padTiles: 1, concurrency: 1, signal: ac.signal,
    fetchFn: async () => { ac.abort(); const e = new Error('aborted'); e.name = 'AbortError'; throw e; },
  });
  assert.equal(abortRes.aborted, true);
  assert.equal(abortRes.done, 0);
});

test('P2-R2 回归：积木编辑器无损检测、DSL 首目标隔离与指导语 0s 保护', () => {
  // 无损课表
  const cleanSteps = parseWorkoutText('- 10m ramp 50-75% 热身\n\n3x\n- 4m 105% 阈值\n- 2m 55% 恢复\n\n- 5m freeride 放松').steps;
  assert.equal(isLosslessInBlocks(cleanSteps), true);

  // 各类不可无损表达场景均应返回 false
  assert.equal(isLosslessInBlocks(parseWorkoutText('- 10m 80-90% 范围目标').steps), false, 'range 目标');
  assert.equal(isLosslessInBlocks(parseWorkoutText('- 10m Z2 耐力').steps), false, 'Z2 区间');
  assert.equal(isLosslessInBlocks(parseWorkoutText('- 10m 250w 绝对瓦数').steps), false, 'unit=w');
  assert.equal(isLosslessInBlocks(parseWorkoutText('- 10m 90% 多提示\n> 0s 第一条\n> 30s 第二条').steps), false, '多条 cues');
  assert.equal(isLosslessInBlocks(parseWorkoutText('- 10m 90% 定时提示\n> 30s 提速').steps), false, '非零 offset cue');
  assert.equal(isLosslessInBlocks(parseWorkoutText('2x\n- 5m 100% 发力\n- 3m 55% 恢复\n> 准备下一组').steps), false, '恢复段 cues');
  assert.equal(isLosslessInBlocks(parseWorkoutText('2x\n- 5m 82% 节奏\n- 3m 90% 甜区\n- 2m 55% 恢复').steps), false, '3 步重复组');
  assert.equal(isLosslessInBlocks(parseWorkoutText('- 3s 150% 超短').steps), false, '<5s');
  assert.equal(isLosslessInBlocks(parseWorkoutText('- 1m 350% 超高').steps), false, '>300%');

  // 标签含 "100% 冲刺" 不得篡改 85% 目标，指导语 "30s 后提速" 不得误拆为 offset=30
  const trickyDsl = blocksToText([
    { type: 'steady', dur: 300, unit: 'pct', pct: 85, label: '100% 冲刺', intensity: 'active', cad: '', cue: '30s 后提速' },
    { type: 'steady', dur: 180, unit: 'w', pct: 320, label: '绝对瓦数测试', intensity: 'active', cad: '95', cue: '' },
  ]);
  const parsed = parseWorkoutText(trickyDsl);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.steps[0].a, 85, '标签中的 100% 不得覆盖目标 85%');
  assert.equal(parsed.steps[0].label, '100% 冲刺');
  assert.equal(parsed.steps[0].cues[0].offset, 0, '0s 保护使 30s 不被误拆为 offset');
  assert.equal(parsed.steps[0].cues[0].text, '30s 后提速');
  assert.equal(parsed.steps[1].unit, 'w');
  assert.equal(parsed.steps[1].a, 320);
});

test('P2-R3 回归：BLE CSC 双模交替包独立槽、>55s 回绕防尖刺与静止看门狗归零', async () => {
  let fakeNow = 10_000;
  const cscChar = new MockChar(UUID.CSC_MEASUREMENT);
  const cscDev = new EventTarget();
  cscDev.id = 'csc-dual-1';
  cscDev.name = 'Dual CSC';
  cscDev.gatt = {
    connected: false,
    async connect() {
      this.connected = true;
      return { getPrimaryService: async () => ({ getCharacteristic: async () => cscChar }) };
    },
    disconnect() { this.connected = false; cscDev.dispatchEvent(new Event('gattserverdisconnected')); },
  };
  Object.defineProperty(globalThis.navigator, 'bluetooth', {
    configurable: true,
    value: { requestDevice: async () => cscDev },
  });

  const csc = new CadenceSpeedSensor({ staleMs: 80, nowFn: () => fakeNow });
  const events = [];
  csc.addEventListener('data', (e) => events.push(e.detail));
  await csc.connect();

  // 交替发包：曲柄1 -> 车轮1 -> 曲柄2 -> 车轮2，互不覆盖基线
  cscChar.push(encodeCscMeasurement({ crankRevs: 10, crankEventTime: 1000 }));
  fakeNow += 300;
  cscChar.push(encodeCscMeasurement({ wheelRevs: 100, wheelEventTime: 2000 }));
  fakeNow += 400;
  cscChar.push(encodeCscMeasurement({ crankRevs: 11, crankEventTime: 1683 })); // ~90 rpm
  fakeNow += 300;
  cscChar.push(encodeCscMeasurement({ wheelRevs: 105, wheelEventTime: 3024 })); // 5 revs in 1 s -> ~37.7 km/h
  assert.equal(events.length, 2);
  assert.ok(events[0].cadence > 88 && events[0].cadence < 92, `交替包踏频应约 90 rpm，实际 ${events[0].cadence}`);
  assert.ok(events[1].speedKmh > 37 && events[1].speedKmh < 38.5, `交替包速度应约 37.7 km/h，实际 ${events[1].speedKmh}`);

  // 静止看门狗：停发包超过 staleMs (80 ms) 自动归零
  await new Promise((r) => setTimeout(r, 130));
  assert.equal(events.at(-1).cadence, 0, '停踩停发包后看门狗必须主动推 cadence=0');

  // >55s 挂钟间隔防 16-bit 回绕假尖刺：只重设基线不吐假踏频
  const countBefore = events.length;
  fakeNow += 60_000;
  cscChar.push(encodeCscMeasurement({ crankRevs: 12, crankEventTime: 2366 }));
  assert.equal(events.length, countBefore, '超过 55 秒后的首包应重设基线而不产生假踏频');

  csc.disconnect();
});

test('P2-R4 回归：LiveMetricsTracker 增量 O(1) 一致性与 route-build 布尔过滤/时间排序/防漂移 OOM', async () => {
  // P1-4: 增量累加器与全量结果完全一致
  const tracker = new LiveMetricsTracker();
  const samples = [];
  for (let i = 0; i < 120; i++) {
    samples.push({ power: i < 60 ? 260 : 140 });
    const inc = tracker.update(samples, { ftp: 200, wPrimeKj: 18 });
    if (i === 29 || i === 59 || i === 119) {
      const batch = liveHudMetrics(samples, { ftp: 200, wPrimeKj: 18 });
      assert.ok(Math.abs((inc.np ?? 0) - (batch.np ?? 0)) < 1e-9);
      assert.ok(Math.abs((inc.tss ?? 0) - (batch.tss ?? 0)) < 1e-9);
      assert.ok(Math.abs(inc.wbalKj - batch.wbalKj) < 1e-9);
    }
  }
  // FTP 变更自动重算
  const changedFtp = tracker.update(samples, { ftp: 240, wPrimeKj: 18 });
  const batchFtp = liveHudMetrics(samples, { ftp: 240, wPrimeKj: 18 });
  assert.ok(Math.abs(changedFtp.tss - batchFtp.tss) < 1e-9);

  // P2: buildRouteFromRidePackage 拦截布尔坐标并按 time 升序排序
  const unorderedPts = [];
  for (let i = 40; i >= 0; i--) {
    unorderedPts.push({
      time: new Date(Date.parse('2026-12-10T08:00:00Z') + i * 2000).toISOString(),
      lat: 39.9 + (i * 25) / 111320,
      lon: 116.05,
      elevation_m: 100 + i * 1.5,
    });
  }
  unorderedPts.push({ time: '2026-12-10T08:00:01Z', lat: true, lon: false, elevation_m: true });
  const sortedRoute = await buildRouteFromRidePackage({
    format: 'velotrace.ride-package',
    format_version: 1,
    activity: { id: 'act-sort', name: '乱序与布尔点测试' },
    points: unorderedPts,
  });
  assert.ok(sortedRoute.summary.net_m > 50, `按时间排序后应为上坡净爬升 +60 m，实际 ${sortedRoute.summary.net_m}`);

  // P2: resample 遇到超长漂移点提前抛出，防止内存爆炸
  assert.throws(
    () => resample([{ lat: 39.9, lon: 116.0, ele: 100 }, { lat: 0, lon: 0, ele: 0 }]),
    /路线太长/,
  );
});
