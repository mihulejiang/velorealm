// 运行：node --test app/test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeSimulation, encodeTargetPower, encodeRequestControl, encodeStart, parseIndoorBikeData,
  encodeIndoorBikeData, parseControlResponse, parseFeature, parseHeartRate, parsePowerRange, hex,
} from '../js/ftms-codec.js';
import { steadySpeed, step, DEFAULTS } from '../js/physics.js';
import { Route, Ride, trainerGrade, powerZone } from '../js/ride.js';
import { rideToFit, fitCrc } from '../js/fit.js';

const dv = (...bytes) => new DataView(new Uint8Array(bytes).buffer);

test('0x11 坡度模拟：小端序、分辨率与默认 Crr/Cw', () => {
  assert.equal(hex(encodeSimulation({ grade: 5.25 })), '11 00 00 0d 02 28 33');
  assert.equal(hex(encodeSimulation({ grade: -3, crr: 0.005, cw: 0.4, windSpeed: 1.5 })), '11 dc 05 d4 fe 32 28');
  // 超出 uint8 的 Crr/Cw 被钳制
  assert.equal(hex(encodeSimulation({ grade: 0, crr: 1, cw: 10 })).slice(-5), 'ff ff');
});

test('其它控制指令', () => {
  assert.equal(hex(encodeRequestControl()), '00');
  assert.equal(hex(encodeStart()), '07');
  assert.equal(hex(encodeTargetPower(250)), '05 fa 00');
});

test('Indoor Bike Data：速度+踏频+功率', () => {
  // flags 0x0044：bit0=0 含速度，bit2 踏频，bit6 功率；27.00 km/h、90 rpm、250 W
  const d = parseIndoorBikeData(dv(0x44, 0x00, 0x8c, 0x0a, 0xb4, 0x00, 0xfa, 0x00));
  assert.equal(d.speedKmh, 27);
  assert.equal(d.cadence, 90);
  assert.equal(d.power, 250);
});

test('Indoor Bike Data：More Data 置位时不含速度，含距离与心率', () => {
  // flags = bit0 | bit4(距离 uint24) | bit6 | bit9 = 0x0251
  const d = parseIndoorBikeData(dv(0x51, 0x02, 0x10, 0x27, 0x00, 0x2c, 0x01, 0x8c));
  assert.equal(d.speedKmh, undefined);
  assert.equal(d.totalDistanceM, 10000);
  assert.equal(d.power, 300);
  assert.equal(d.heartRate, 140);
});

test('Indoor Bike Data 编码→解码往返', () => {
  const d = parseIndoorBikeData(encodeIndoorBikeData({ speedKmh: 31.4, cadence: 87.5, power: 233, heartRate: 151 }));
  assert.deepEqual([d.speedKmh, d.cadence, d.power, d.heartRate], [31.4, 87.5, 233, 151]);
});

test('控制点应答、特性、功率范围、心率', () => {
  assert.deepEqual(parseControlResponse(dv(0x80, 0x11, 0x01)), { requestOp: 0x11, result: 1, ok: true, text: '成功' });
  assert.equal(parseControlResponse(dv(0x80, 0x00, 0x05)).ok, false);
  assert.equal(parseControlResponse(dv(0x11, 0x00, 0x01)), null);
  const f = parseFeature(dv(0x02, 0x40, 0x00, 0x00, 0x0c, 0x20, 0x00, 0x00));
  assert.ok(f.cadence && f.powerMeasurement && f.powerTarget && f.simulation && f.resistanceTarget);
  assert.deepEqual(parsePowerRange(dv(0x00, 0x00, 0xb0, 0x04, 0x01, 0x00)), { min: 0, max: 1200, step: 1 });
  assert.equal(parseHeartRate(dv(0x00, 0x8c)), 140);
  assert.equal(parseHeartRate(dv(0x01, 0x2c, 0x01)), 300);
});

test('物理：稳态车速在合理范围', () => {
  const kmh = (w, g) => steadySpeed(w, g) * 3.6;
  assert.ok(kmh(250, 0) > 33 && kmh(250, 0) < 40, `平路 250 W = ${kmh(250, 0).toFixed(1)}`);
  assert.ok(kmh(250, 5) > 15 && kmh(250, 5) < 19, `5% 250 W = ${kmh(250, 5).toFixed(1)}`);
  assert.ok(kmh(0, 0) < 0.1);
  // 爬坡功率越大越快、坡越陡越慢
  assert.ok(kmh(300, 4) > kmh(200, 4) && kmh(200, 8) < kmh(200, 4));
});

test('物理：积分收敛到稳态车速', () => {
  let v = 0;
  for (let i = 0; i < 1200; i++) v = step(v, 220, 4, 300, 0.1, DEFAULTS);
  assert.ok(Math.abs(v - steadySpeed(220, 4, 300)) < 0.05);
});

test('骑行台坡度：难度缩放与钳制', () => {
  assert.equal(trainerGrade(6, 0.5), 3);
  assert.equal(trainerGrade(-4, 0.5), -2);
  assert.equal(trainerGrade(30, 1), 20);
  assert.equal(trainerGrade(-25, 1), -10);
  assert.equal(trainerGrade(4.26, 1), 4.3);
});

function syntheticRoute() {
  // 2 km：前 1 km 平路，后 1 km 5% 爬坡计时段
  const data = [];
  for (let d = 0; d <= 2000; d += 10) {
    const ele = d <= 1000 ? 100 : 100 + (d - 1000) * 0.05;
    data.push([d, 39.9 + d * 1e-6, 116.0, ele, d < 1000 ? 0 : 5]);
  }
  return new Route({
    id: 't', name: '测试', points: { fields: ['d', 'lat', 'lon', 'ele', 'grade'], data },
    segments: [{ id: 'climb', name: '爬坡', timed: true, start_m: 1000, end_m: 2000 }],
  });
}

test('Route.at 插值', () => {
  const r = syntheticRoute();
  const p = r.at(1505);
  assert.ok(Math.abs(p.ele - 125.25) < 1e-6);
  assert.equal(r.at(-5).ele, 100);
  assert.equal(r.at(99999).ele, 150);
});

test('Ride：踩踏才开始、完成、分段计时、1 Hz 记录与 TCX', () => {
  const ride = new Ride(syntheticRoute());
  ride.update(1);
  assert.equal(ride.started, false, '无功率不出发');
  ride.setInput({ power: 250, cadence: 90, heartRate: 150 });
  let guard = 0;
  while (!ride.finished && guard++ < 100000) ride.update(0.1);
  assert.ok(ride.finished);
  assert.ok(Math.abs(ride.dist - 2000) < 1e-9);
  const seg = ride.segmentResult('climb');
  assert.ok(seg.done);
  // 1 km 5% @250 W 稳态约 17 km/h ≈ 210 s 左右（含起步加速前已在平路）
  const expect = 1000 / steadySpeed(250, 5);
  assert.ok(Math.abs(seg.time - expect) / expect < 0.08, `计时 ${seg.time.toFixed(1)} s vs 稳态 ${expect.toFixed(1)} s`);
  assert.ok(Math.abs(ride.samples.length - ride.elapsed) <= 2, `记录点 ${ride.samples.length} vs 用时 ${ride.elapsed.toFixed(0)}`);
  assert.ok(Math.abs(ride.avgPower - 250) < 1);
  const tcx = ride.toTcx();
  assert.match(tcx, /<ns3:Watts>250<\/ns3:Watts>/);
  assert.match(tcx, /<HeartRateBpm><Value>150<\/Value><\/HeartRateBpm>/);
  assert.equal((tcx.match(/<Trackpoint>/g) || []).length, ride.samples.length);
});

test('Ride 快照：序列化后恢复，继续骑完结果与不中断一致', () => {
  const run = (interrupt) => {
    let ride = new Ride(syntheticRoute(), { riderKg: 65 });
    ride.setInput({ power: 250, cadence: 90 });
    for (let i = 0; i < 3000 && !ride.finished; i++) {
      ride.update(0.1);
      if (interrupt && i === 1500) {
        const snap = JSON.parse(JSON.stringify(ride.snapshot())); // 比 IndexedDB 结构化克隆更严格
        ride = Ride.restore(syntheticRoute(), snap);
        ride.setInput({ power: 250, cadence: 90 });
      }
    }
    return ride;
  };
  const a = run(false), b = run(true);
  assert.ok(a.finished && b.finished);
  assert.equal(b.rider.riderKg, 65);
  assert.ok(Math.abs(a.elapsed - b.elapsed) < 1e-6);
  assert.equal(a.samples.length, b.samples.length);
  assert.ok(Math.abs(a.segmentResult('climb').time - b.segmentResult('climb').time) < 1e-6);
  assert.ok(b.startWall instanceof Date && !Number.isNaN(b.startWall.getTime()));
  assert.throws(() => Ride.restore(new Route({ ...syntheticRoute().json, id: 'other' }), b.snapshot()), /不匹配/);
});

/** 极简 FIT 遍历：返回 [{global, fields: {num: value}}]（只支持本编码器用到的定长基础类型） */
function walkFit(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hs = dv.getUint8(0), size = dv.getUint32(4, true);
  const defs = {}, out = [];
  let o = hs;
  while (o < hs + size) {
    const h = dv.getUint8(o++), local = h & 0xf;
    if (h & 0x40) {
      const global = dv.getUint16(o + 2, true), n = dv.getUint8(o + 4); o += 5;
      const fields = [];
      for (let i = 0; i < n; i++, o += 3) fields.push([dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2)]);
      defs[local] = { global, fields };
    } else {
      const d = defs[local], f = {};
      for (const [num, sz, bt] of d.fields) {
        f[num] = sz === 1 ? dv.getUint8(o) : sz === 2 ? dv.getUint16(o, true) : bt === 0x85 ? dv.getInt32(o, true) : dv.getUint32(o, true);
        o += sz;
      }
      out.push({ global: d.global, fields: f });
    }
  }
  return out;
}

test('FIT 导出：文件头、CRC、消息结构与关键字段', () => {
  const ride = new Ride(syntheticRoute());
  ride.setInput({ power: 250, cadence: 90, heartRate: 150 });
  let guard = 0;
  while (!ride.finished && guard++ < 100000) ride.update(0.1);
  ride.startWall = new Date('2026-12-04T08:00:00Z');
  const fit = rideToFit(ride);
  const dv = new DataView(fit.buffer);
  assert.equal(dv.getUint8(0), 14);
  assert.equal(String.fromCharCode(...fit.subarray(8, 12)), '.FIT');
  assert.equal(dv.getUint32(4, true), fit.length - 16);
  assert.equal(fitCrc(fit.subarray(0, 12)), dv.getUint16(12, true), '文件头 CRC');
  assert.equal(fitCrc(fit), 0, '整文件 CRC（含末尾 CRC）应为 0');

  const msgs = walkFit(fit);
  const by = (g) => msgs.filter((m) => m.global === g);
  assert.deepEqual([0, 21, 20, 19, 18, 34].map((g) => by(g).length), [1, 2, ride.samples.length, 1, 1, 1]);
  const FIT_EPOCH = 631065600, t0 = Date.parse('2026-12-04T08:00:00Z') / 1000 - FIT_EPOCH;
  const recs = by(20);
  assert.equal(recs[0].fields[253], t0);
  assert.equal(recs.at(-1).fields[5], Math.round(ride.dist * 100), '末点距离 cm');
  assert.ok(Math.abs(recs[10].fields[0] / (2 ** 31 / 180) - ride.samples[10].lat) < 1e-6, '纬度半圆单位');
  assert.equal(recs[10].fields[7], 250);
  assert.equal(recs[10].fields[3], 150);
  const ses = by(18)[0].fields;
  assert.equal(ses[5], 2, 'sport=cycling');
  assert.equal(ses[6], 58, 'sub_sport=virtual_activity');
  assert.equal(ses[9], Math.round(ride.dist * 100));
  assert.equal(ses[7], Math.round(ride.elapsed * 1000));
  assert.equal(ses[20], 250);
  assert.ok(Math.abs(ses[22] - 50) <= 1, `总爬升 ${ses[22]} m`);
  assert.throws(() => rideToFit(new Ride(syntheticRoute())), /没有记录点/);
});

test('下坡系数与功率区间', () => {
  assert.equal(trainerGrade(-6, 1), -6, '默认下坡不打折');
  assert.equal(trainerGrade(-6, 0.5, 0), 0, '下坡系数 0 → 平路');
  assert.equal(trainerGrade(-6, 0.5, 0.5), -1.5);
  assert.equal(trainerGrade(6, 0.5, 0), 3, '上坡不受下坡系数影响');
  assert.equal(powerZone(0, 250), null);
  assert.equal(powerZone(100, 0), null);
  assert.deepEqual([130, 180, 220, 250, 290, 360, 400].map((w) => powerZone(w, 250).z), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(powerZone(137.5, 250).z, 1, '55% 属于 Z1 上界');
});

test('自动暂停：停踩滑行到几乎静止后停表，再踩恢复；关闭后照常计时', () => {
  const run = (auto) => {
    const ride = new Ride(syntheticRoute());
    ride.autoPause = auto;
    ride.setInput({ power: 200 });
    for (let i = 0; i < 300; i++) ride.update(0.1); // 30 s 平路
    ride.setInput({ power: 0 });
    for (let i = 0; i < 1200; i++) ride.update(0.1); // 停踩 120 s
    const mid = { elapsed: ride.elapsed, paused: ride.autoPaused, n: ride.samples.length, dist: ride.dist };
    ride.setInput({ power: 200 });
    for (let i = 0; i < 50; i++) ride.update(0.1);
    return { mid, ride };
  };
  const a = run(true);
  assert.ok(a.mid.paused, '应进入自动暂停');
  assert.ok(a.mid.elapsed < 145, `滑行段计入、静止段不计（不暂停会是 150 s）：${a.mid.elapsed.toFixed(1)} s`);
  assert.ok(a.mid.elapsed > 31, '滑行仍计时');
  assert.ok(Math.abs(a.mid.n - a.mid.elapsed) <= 2, '暂停期间不记录');
  assert.ok(!a.ride.autoPaused && a.ride.dist > a.mid.dist, '再踩恢复前进');
  const b = run(false);
  assert.ok(Math.abs(b.mid.elapsed - 150) < 0.5, '关闭自动暂停则一直计时');
});

test('历史：记录、个人最好与幽灵骑手插值', async () => {
  const { historyRecord, bests, Ghost } = await import('../js/history.js');
  const ride = (watts) => {
    const r = new Ride(syntheticRoute());
    r.setInput({ power: watts });
    let g = 0;
    while (!r.finished && g++ < 100000) r.update(0.1);
    r.startWall = new Date(Date.UTC(2026, 11, 4, 8, watts % 60));
    return r;
  };
  const slow = historyRecord(ride(180), 't', '测试'), fast = historyRecord(ride(260), 't', '测试');
  assert.equal(slow.id, `t|${slow.startWall}`);
  assert.ok(slow.segments.climb > fast.segments.climb);
  assert.ok(Math.abs(fast.gain - 50) <= 1);
  const b = bests([slow, fast]);
  assert.equal(b.best, fast);
  assert.equal(b.seg.climb, fast.segments.climb);
  assert.equal(bests([]).best, null);

  const g = new Ghost(fast.samples);
  assert.equal(g.distAt(0), fast.samples[0].d);
  assert.equal(g.distAt(1e9), fast.samples.at(-1).d);
  const mid = fast.samples[100];
  assert.ok(Math.abs(g.distAt(mid.t) - mid.d) < 1e-9);
  assert.ok(Math.abs(g.timeAt(mid.d) - mid.t) < 1e-6);
  // 慢的那次在同一距离用时更多 → 相对快的幽灵落后（正数）
  const s100 = slow.samples[100];
  assert.ok(g.gap(s100.d, s100.t) > 0);
  assert.ok(new Ghost(slow.samples).gap(mid.d, mid.t) < 0);
});

test('历史记录可还原为可导出的骑行（FIT 与 TCX）', async () => {
  const { historyRecord } = await import('../js/history.js');
  const r = new Ride(syntheticRoute());
  r.setInput({ power: 220 });
  let g = 0;
  while (!r.finished && g++ < 100000) r.update(0.1);
  const rec = JSON.parse(JSON.stringify(historyRecord(r, 't', '测试'))); // 模拟存取
  const { avgPower, ...fields } = rec;
  const back = Object.assign(Object.create(Ride.prototype), fields, { startWall: new Date(rec.startWall), route: { name: rec.routeName, segments: [] } });
  assert.ok(Math.abs(back.avgPower - 220) < 1);
  assert.equal(rideToFit(back).length, rideToFit(r).length);
  assert.match(back.toTcx(), /<ns3:Watts>220<\/ns3:Watts>/);
});

test('环线多圈：点位接续、按圈计时、id 带圈数', async () => {
  const { isLoopRoute, repeatRouteJson } = await import('../js/ride.js');
  const data = [];
  for (let d = 0; d <= 1000; d += 10) { const a = (d / 1000) * 2 * Math.PI; data.push([d, 40 + 0.0015 * Math.sin(a), 116 + 0.0015 * (1 - Math.cos(a)), 100 + 5 * Math.sin(a), 0]); }
  const json = { id: 'ring', name: '小环', type: 'loop', points: { fields: ['d', 'lat', 'lon', 'ele', 'grade'], data },
    segments: [{ id: 'lap', name: '一圈', timed: true, start_m: 0, end_m: 1000 }] };
  assert.ok(isLoopRoute(json));
  assert.ok(!isLoopRoute({ ...json, type: 'climb', points: { ...json.points, data: data.slice(0, 50) } }), '起终点远离不算环线');
  assert.equal(repeatRouteJson(json, 1), json);
  const r3 = repeatRouteJson(json, 3);
  assert.equal(r3.id, 'ring@3');
  assert.equal(r3.base_id, 'ring');
  assert.equal(r3.points.data.length, data.length * 3 - 2);
  const route = new Route(r3);
  assert.equal(route.length, 3000);
  for (let i = 1; i < route.d.length; i++) assert.ok(route.d[i] > route.d[i - 1], `距离严格递增 @${i}`);
  assert.deepEqual(route.segments.map((s) => [s.id, s.name, s.start_m, s.end_m]), [['lap1', '第 1 圈', 0, 1000], ['lap2', '第 2 圈', 1000, 2000], ['lap3', '第 3 圈', 2000, 3000]]);
  assert.ok(Math.abs(route.at(1250).ele - route.at(250).ele) < 1e-9, '第二圈海拔与第一圈一致');
  const ride = new Ride(route);
  ride.setInput({ power: 250 });
  let g = 0;
  while (!ride.finished && g++ < 100000) ride.update(0.1);
  const laps = ['lap1', 'lap2', 'lap3'].map((id) => ride.segmentResult(id));
  assert.ok(laps.every((l) => l?.done));
  assert.ok(Math.abs(laps[2].time - laps[1].time) < 1, '稳态后两圈用时接近');
});

test('GPX 导入：与 Python 流程结果一致、无高程时取地形、路线点与环线识别', async () => {
  const { buildRouteFromGpx, parseGpx, gaussianSmooth, grades } = await import('../js/route-build.js');
  const { readFileSync } = await import('node:fs');
  const gpx = readFileSync(new URL('../../routes/jietaisi/route.gpx', import.meta.url), 'utf8');
  const ref = JSON.parse(readFileSync(new URL('../../routes/jietaisi/route.json', import.meta.url), 'utf8'));
  const j = await buildRouteFromGpx(gpx);
  assert.equal(j.schema, 'velorealm.route/1');
  assert.ok(Math.abs(j.summary.length_m - ref.summary.length_m) < 15, `长度 ${j.summary.length_m} vs ${ref.summary.length_m}`);
  // 输入已平滑过，再平滑一次爬升略降，应在 5% 以内
  assert.ok(Math.abs(j.summary.gain_m - ref.summary.gain_m) / ref.summary.gain_m < 0.05, `爬升 ${j.summary.gain_m} vs ${ref.summary.gain_m}`);
  assert.equal(j.processing.elevation, 'GPX 自带高程');
  assert.equal(j.type, 'custom');
  const route = new Route(j);
  for (let i = 1; i < route.d.length; i++) assert.ok(route.d[i] > route.d[i - 1]);

  // 无高程：没有地形函数报错；有则调用
  const noEle = gpx.replace(/<ele>[^<]*<\/ele>/g, '');
  await assert.rejects(buildRouteFromGpx(noEle), /没有高程/);
  let called = 0;
  const j2 = await buildRouteFromGpx(noEle, { demElevation: async (pts) => { called = pts.length; return pts.map((_, i) => 100 + i * 0.3); } });
  assert.ok(called > 600);
  assert.equal(j2.processing.elevation, 'Terrarium z14 地形瓦片');
  assert.ok(Math.abs(j2.points.data[300][4] - 3) < 0.2, '均匀 3% 坡');

  // rtept、CDATA 名称、环线、缺失高程插补
  const ring = [];
  for (let k = 0; k <= 60; k++) { const a = (k / 60) * 2 * Math.PI; ring.push(`<rtept lat="${40 + 0.004 * Math.sin(a)}" lon="${116 + 0.005 * (1 - Math.cos(a))}">${k % 7 ? `<ele>${50 + 10 * Math.sin(a)}</ele>` : ''}</rtept>`); }
  const rte = `<gpx><rte><name><![CDATA[湖边 & 小环]]></name>${ring.join('')}</rte></gpx>`;
  assert.equal(parseGpx(rte).name, '湖边 & 小环');
  const j3 = await buildRouteFromGpx(rte);
  assert.equal(j3.type, 'loop');
  assert.equal(j3.name, '湖边 & 小环');
  assert.ok(j3.points.data.every((r) => Number.isFinite(r[3])), '缺失高程已插补');
  await assert.rejects(buildRouteFromGpx('<gpx><trk><trkseg><trkpt lat="40" lon="116"/><trkpt lat="40.0001" lon="116"/></trkseg></trk></gpx>'), /太短/);
  await assert.rejects(buildRouteFromGpx('<gpx></gpx>'), /没有轨迹点/);
  // 平滑与坡度的基本性质
  const d = Array.from({ length: 100 }, (_, i) => i * 10);
  assert.deepEqual(gaussianSmooth(d.map(() => 5), d).map((v) => Math.round(v * 1e9) / 1e9), d.map(() => 5));
  assert.ok(grades(d.map((x) => x * 0.05), d).every((g) => Math.abs(g - 5) < 1e-9));
});

test('结构化训练：时间轴、爬升段插值、步进与完成', async () => {
  const { WORKOUTS, findWorkout, timeline, workoutAt } = await import('../js/workout.js');
  assert.ok(WORKOUTS.length >= 4);
  for (const w of WORKOUTS) {
    const tl = timeline(w);
    assert.equal(tl.steps[0].start, 0);
    tl.steps.forEach((s, i) => { assert.ok(s.dur > 0); if (i) assert.equal(s.start, tl.steps[i - 1].end); });
    assert.equal(tl.total, tl.steps.at(-1).end);
  }
  const ss = timeline(findWorkout('sweetspot-3x10'));
  assert.equal(ss.total, 60 * 60);
  // 热身 10 分钟 50→75%，5 分钟处 62.5%
  let w = workoutAt(ss, 300, 200);
  assert.equal(w.index, 0); assert.equal(w.watts, 125); assert.equal(w.stepLeft, 300);
  // 第一组甜区
  w = workoutAt(ss, 600, 200);
  assert.equal(w.step.label, '甜区'); assert.equal(w.watts, 180); assert.equal(w.next.label, '恢复'); assert.equal(w.totalLeft, 3000);
  assert.equal(workoutAt(ss, -5, 200).index, 0);
  // 完成
  w = workoutAt(ss, 3600, 200);
  assert.ok(w.done); assert.equal(w.step, null);
  // FTP 变化即时生效
  assert.equal(workoutAt(ss, 600, 300).watts, 270);
  assert.equal(findWorkout('nope'), null);
});

test('骑行统计：NP/IF/TSS、最佳功率、区间分布、心率踏频', async () => {
  const { rideStats, bestAverage, normalizedPower } = await import('../js/stats.js');
  // 恒定 200 W 一小时、FTP 200：NP=200，IF=1，TSS=100
  const flat = Array.from({ length: 3600 }, () => ({ power: 200, hr: 150, cadence: 90, speed: 10 }));
  let s = rideStats(flat, 200);
  assert.equal(Math.round(s.np), 200); assert.equal(s.if.toFixed(3), '1.000'); assert.equal(Math.round(s.tss), 100);
  assert.equal(s.zones[3], 3600); // 200/200 = 100% → Z4
  assert.equal(s.avgHr, 150); assert.equal(s.maxSpeedKmh, 36); assert.equal(Math.round(s.workKj), 720);
  // 间歇：30 s 400 W / 30 s 0 W 交替，均功 200，但 NP 明显更高
  const iv = Array.from({ length: 1200 }, (_, i) => ({ power: Math.floor(i / 30) % 2 ? 0 : 400, hr: null, cadence: 0, speed: 8 }));
  s = rideStats(iv, 250);
  assert.equal(Math.round(s.avgPower), 200);
  assert.ok(s.np > 260 && s.np < 340, `NP ${s.np}`);
  assert.equal(s.best[5], 400); assert.equal(s.best[60], 200); assert.equal(s.best[1200], 200); assert.equal(s.best[300], 200);
  assert.equal(s.avgHr, null); assert.equal(s.avgCadence, null);
  assert.equal(s.zones[0], 600); assert.equal(s.zones[6], 600); // 0 W 计 Z1，400/250=160% → Z7
  // 太短：NP 与长窗口为 null
  assert.equal(normalizedPower([100, 100]), null);
  assert.equal(bestAverage([100, 200, 300], 5), null);
  assert.equal(bestAverage([100, 200, 300, 50], 2), 250);
  s = rideStats([], 200);
  assert.equal(s.np, null); assert.equal(s.maxPower, 0);
});

test('功率平滑、长课表续骑折返/绕圈、提前结束与 TCX 转义', async () => {
  const { Route, Ride, PowerSmoother } = await import('../js/ride.js');
  // 3 秒平滑器：平抑个位跳动，停踩 1.5 s 快速归零，窗口 0 实时输出
  const sm = new PowerSmoother(3000);
  sm.push(180, 0);
  sm.push(210, 1000);
  sm.push(195, 2000);
  assert.equal(Math.round(sm.value(2000)), 195);
  sm.push(0, 3000);
  sm.push(0, 4600);
  assert.equal(sm.value(4600), 0);
  sm.windowMs = 0;
  sm.push(233, 5000);
  assert.equal(sm.value(5000), 233);

  // 单向爬坡路线：atTrack 越过终点时三角波折返，坡度取反
  const climbJson = {
    id: 'test-climb', name: 'A & B <爬坡>', type: 'climb',
    segments: [{ id: 's1', name: '全程', timed: true, start_m: 0, end_m: 500 }],
    points: {
      fields: ['d', 'lat', 'lon', 'ele', 'grade'],
      data: [[0, 40, 116, 100, 5], [250, 40.002, 116, 112.5, 5], [500, 40.004, 116, 125, 5]],
    },
  };
  const route = new Route(climbJson);
  const back = route.atTrack(600); // 越过 500 m 后折返 100 m → 位于 400 m，坡度 -5%
  assert.equal(back.dir, -1);
  assert.ok(Math.abs(back.routeDist - 400) < 1e-6);
  assert.ok(Math.abs(back.grade - (-5)) < 1e-6);

  // continueAfterEnd=true 时：越过终点不结束，距离继续单调递增，finishNow 可随时保存
  const ride = new Ride(route);
  ride.continueAfterEnd = true;
  ride.setInput({ power: 300, cadence: 90, heartRate: 150 });
  for (let i = 0; i < 1500; i++) ride.update(0.1); // 150 s，肯定超过 500 m
  assert.equal(ride.routeCompleted, true);
  assert.equal(ride.finished, false);
  assert.ok(ride.dist > 500);
  assert.equal(ride.finishNow(), true);
  assert.equal(ride.finished, true);
  // 末尾不会出现同时间戳重复记录点
  const n = ride.samples.length;
  assert.ok(n > 10 && ride.samples[n - 1].t >= ride.samples[n - 2].t);
  if (ride.samples[n - 1].t === ride.samples[n - 2].t) assert.fail('出现同时间戳重复样本');
  // TCX 转义路线名中的特殊 XML 字符
  const tcx = ride.toTcx();
  assert.ok(tcx.includes('A &amp; B &lt;爬坡&gt;'));
  assert.ok(!tcx.includes('<爬坡>'));
});

test('P0 续骑结束后不截断距离、不误自动完赛、FIT 无 uint32 下溢且持续累计爬升', async () => {
  const { Route, Ride } = await import('../js/ride.js');
  const climbJson = {
    id: 'short-climb', name: '短爬坡', type: 'climb',
    segments: [{ id: 's1', name: '全程', timed: true, start_m: 0, end_m: 300 }],
    points: {
      fields: ['d', 'lat', 'lon', 'ele', 'grade'],
      data: [[0, 40, 116, 100, 5], [150, 40.001, 116, 107.5, 5], [300, 40.002, 116, 115, 5]],
    },
  };
  const route = new Route(climbJson);
  const ride = new Ride(route);
  ride.continueAfterEnd = true;
  ride.setInput({ power: 260, cadence: 90, heartRate: 145 });
  // 骑超过 300 m（约 700 m，经过折返下坡再折返上坡）
  for (let i = 0; i < 1200; i++) {
    ride.target = i < 900 ? { st: 0, tw: 260 } : { st: 1, tw: 180 };
    ride.update(0.1);
  }
  assert.equal(ride.routeCompleted, true);
  assert.equal(ride.extended, true);
  assert.equal(ride.finished, false);
  assert.ok(ride.dist > 600, `应已续骑超 600 m，实际 ${ride.dist}`);
  assert.ok(ride.routeFinishElapsed > 0 && ride.routeFinishElapsed < ride.elapsed, '应记录首次过线用时');
  assert.ok(ride.eleGain > 15, `折返再上坡应继续累计爬升：${ride.eleGain}`);

  // 模拟课表结束/取消导致 continueAfterEnd 变为 false：绝不能把 dist 截断回 300 m 或强制完赛
  const distBefore = ride.dist;
  ride.continueAfterEnd = false;
  ride.target = null;
  for (let i = 0; i < 100; i++) ride.update(0.1);
  assert.equal(ride.finished, false, '续骑后课表结束不应自动完赛');
  assert.ok(ride.dist > distBefore, '距离必须保持单调递增，不可回退截断');
  for (let i = 1; i < ride.samples.length; i++) {
    assert.ok(ride.samples[i].d >= ride.samples[i - 1].d, `样本距离应单调不减 @${i}`);
  }
  assert.equal(ride.finishNow(), true);
  const workout = {
    name: '长课表',
    steps: [
      { label: '主课', intensity: 'active', kind: 'fixed', dur: 90, watts: [260, 260] },
      { label: '放松', intensity: 'cooldown', kind: 'fixed', dur: 30, watts: [180, 180] },
    ],
  };
  const fit = rideToFit(ride, { ftp: 250, workout });
  assert.equal(fitCrc(fit), 0, '整文件 CRC 应为 0');
  const laps = walkFit(fit).filter((m) => m.global === 19);
  assert.equal(laps.length, 3);
  for (const lap of laps) {
    assert.ok(lap.fields[9] >= 0 && lap.fields[9] <= Math.round(ride.dist * 100) + 100, `分圈距离异常（可能 uint32 下溢）：${lap.fields[9]}`);
  }

  // 防御性测试：即使传入异常回退距离的脏记录，FIT 也不会写出 uint32 下溢值
  const badRide = {
    startWall: new Date('2026-12-08T08:00:00Z'),
    elapsed: 10,
    dist: 50,
    energyJ: 2000,
    avgPower: 200,
    samples: [
      { t: 0, d: 0, lat: 40, lon: 116, ele: 100, power: 200, cadence: 90, hr: 140, speed: 10, st: 0, tw: 200 },
      { t: 5, d: 100, lat: 40, lon: 116, ele: 100, power: 200, cadence: 90, hr: 140, speed: 10, st: 1, tw: 200 },
      { t: 10, d: 50, lat: 40, lon: 116, ele: 100, power: 200, cadence: 90, hr: 140, speed: 10, st: 1, tw: 200 },
    ],
  };
  const safeFit = rideToFit(badRide, { ftp: 200, workout });
  assert.equal(fitCrc(safeFit), 0);
  const safeLaps = walkFit(safeFit).filter((m) => m.global === 19);
  assert.equal(safeLaps[1].fields[9], 0, '负距离差应钳制为 0 而非下溢');
});

test('P0 提前结束不污染 PB，续骑按 routeElapsed 参与 PB，无过线时间的旧续骑排除', async () => {
  const { bests, recordRouteElapsed } = await import('../js/history.js');
  const partialShort = { id: 'p1', elapsed: 30, partial: true, segments: {} };
  const fullNormal = { id: 'f1', elapsed: 420, segments: { climb: 200 } };
  const extendedTimed = { id: 'e1', elapsed: 1800, extended: true, routeElapsed: 390, segments: { climb: 185 } };
  const extendedLegacy = { id: 'e2', elapsed: 300, extended: true, segments: {} };

  assert.equal(recordRouteElapsed(partialShort), null);
  assert.equal(recordRouteElapsed(extendedLegacy), null);
  assert.equal(recordRouteElapsed(extendedTimed), 390);
  assert.equal(bests([partialShort]).best, null, '只有提前结束记录时不应产生 PB');
  assert.equal(bests([partialShort, fullNormal]).best.id, 'f1', '提前结束的短记录不应覆盖完赛 PB');
  assert.equal(bests([fullNormal, extendedTimed, extendedLegacy]).best.id, 'e1', '续骑应按 routeElapsed 参与 PB 比较');
  assert.equal(bests([fullNormal, extendedTimed]).seg.climb, 185);
});

test('P0 aheadGrades：非续骑越界返回 null 不出假绿条，续骑折返/绕圈准确采样', async () => {
  const { aheadGrades } = await import('../js/ride.js');
  const r = syntheticRoute(); // 0-1000m 0%, 1000-2000m +5%
  const nearEnd = aheadGrades(r, 1800, false, 10, 100);
  assert.equal(nearEnd.length, 10);
  assert.ok(Math.abs(nearEnd[0] - 5) < 0.2 && Math.abs(nearEnd[1] - 5) < 0.2);
  assert.deepEqual(nearEnd.slice(2), Array(8).fill(null), '超出路线终点的柱应返回 null');

  const cont = aheadGrades(r, 1800, true, 10, 100);
  assert.ok(cont.every((g) => g != null), '续骑模式前方 1 km 全部有效');
  assert.ok(cont[0] > 4 && cont[1] > 4, '到终点前仍是 +5% 上坡');
  assert.ok(cont[2] < -4 && cont[5] < -4, '折返后变为 -5% 下坡');
});

test('P1 PowerSmoother 1Hz 单零不误归零、负功率钳制、ERG 螺旋死锁保护与 GPX 实体反转义', async () => {
  const { PowerSmoother, shouldSuspendErg, Ride } = await import('../js/ride.js');
  const { parseGpx } = await import('../js/route-build.js');
  // 1 Hz 骑行台：t=0 200W, t=1000 200W, t=2000 0W → 在 t=2600（仅 0.6s）不可过早归零
  const sm = new PowerSmoother(3000);
  sm.push(200, 0);
  sm.push(200, 1000);
  sm.push(0, 2000);
  assert.equal(Math.round(sm.value(2600)), 133, '0.6s 单个 0W 不应归零，应为 3 点均值 133 W');
  assert.equal(sm.value(3400), 100, '1.4s 仍未满 1.5s，不应归零，应为窗口内 2 点均值 100 W');
  assert.equal(sm.value(3500), 0, '连续 0W 满 1.5s 归零');
  sm.push(220, 3600);
  assert.equal(sm.value(3600), 140, '恢复踩踏后立刻恢复平滑功率（3 点均值 140 W）');

  // 负功率/负踏频在 record() 钳制为 0
  const ride = new Ride(syntheticRoute());
  ride.setInput({ power: -35, cadence: -10 });
  ride.record();
  assert.equal(ride.samples[0].power, 0);
  assert.equal(ride.samples[0].cadence, 0);

  // ERG 螺旋死锁保护
  assert.equal(shouldSuspendErg({ started: true, paused: false, autoPaused: false, dataAgeMs: 500, zeroCadenceMs: 0 }), false);
  assert.equal(shouldSuspendErg({ started: false, paused: false, autoPaused: false, dataAgeMs: 0, zeroCadenceMs: 0 }), true);
  assert.equal(shouldSuspendErg({ started: true, paused: true, autoPaused: false, dataAgeMs: 0, zeroCadenceMs: 0 }), true);
  assert.equal(shouldSuspendErg({ started: true, paused: false, autoPaused: true, dataAgeMs: 0, zeroCadenceMs: 0 }), true);
  assert.equal(shouldSuspendErg({ started: true, paused: false, autoPaused: false, dataAgeMs: 3100, zeroCadenceMs: 0 }), true);
  assert.equal(shouldSuspendErg({ started: true, paused: false, autoPaused: false, dataAgeMs: 200, zeroCadenceMs: 3100 }), true);

  // GPX XML 实体单遍反转义（避免 &amp;lt; 被二次反转义成 <）
  const parsed = parseGpx('<gpx><trk><name>&amp;lt;坡&amp;gt; &quot;1&quot; &apos;A&apos;</name><trkseg><trkpt lat="40" lon="116"/><trkpt lat="40.01" lon="116"/></trkseg></trk></gpx>');
  assert.equal(parsed.name, '&lt;坡&gt; "1" \'A\'');
});
