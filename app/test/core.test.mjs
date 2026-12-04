// 运行：node --test app/test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeSimulation, encodeTargetPower, encodeRequestControl, encodeStart, parseIndoorBikeData,
  encodeIndoorBikeData, parseControlResponse, parseFeature, parseHeartRate, parsePowerRange, hex,
} from '../js/ftms-codec.js';
import { steadySpeed, step, DEFAULTS } from '../js/physics.js';
import { Route, Ride, trainerGrade } from '../js/ride.js';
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
