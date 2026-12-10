// 优先级 1 + 优先级 2 功能完善度新增单元测试：
// 深链解析、ERG 低踏频保护与 4s 软斜坡、FTMS 0x04 固定阻力与 CPS 功率计、跨会话设备重连、
// 内置 FTP 课表与新 FTP 侦测、课表 ZWO/ERG/MRC 导出与 textevent/CadenceLow-High、
// 训练计划备注/跳过/补练关联、手动记圈与 FIT 修复、Pacer 领骑、历史元数据与汇总、TCX/FIT 路线导入与反转。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDeepLink } from '../js/deep-link.js';
import {
  UUID, encodeTargetResistance, parseResistanceRange,
  parseCyclingPowerMeasurement, encodeCyclingPowerMeasurement, computeCrankCadence, hex,
} from '../js/ftms-codec.js';
import {
  FtmsTrainer, CyclingPowerMeter, clampTargetResistance, percentToResistanceLevel,
} from '../js/devices.js';
import {
  Route, Ride, isErgLowCadenceSpiral, shouldSuspendErg, ergRampStartWatts, computeErgRampTarget,
} from '../js/ride.js';
import { rideToFit, fitCrc } from '../js/fit.js';
import {
  BUILTIN_WORKOUTS, parseWorkoutText, workoutToText, parseZwo, activeWorkoutCue,
  exportWorkoutZwo, exportWorkoutErg, exportWorkoutMrc, parseErgMrc,
} from '../js/workout.js';
import { estimateFtpFromRide, aggregateRides } from '../js/analysis.js';
import { planWeek, pendingPlanFor, weekStart } from '../js/plan.js';
import { Pacer, historyRecord } from '../js/history.js';
import { rideMd, buildAiContext } from '../js/ai-export.js';
import {
  parseTcx, parseFitRoute, buildRouteFromTcx, buildRouteFromFit, buildRouteFromFile, reverseRouteJson,
} from '../js/route-build.js';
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

test('A1 parseDeepLink 解析 route / training / workout / open 全路径', () => {
  assert.deepEqual(parseDeepLink('velorealm://route/jietaisi'), { kind: 'route', routeId: 'jietaisi', workoutId: null, tab: null });
  assert.deepEqual(parseDeepLink('velorealm://training/library'), { kind: 'training', routeId: null, workoutId: null, tab: 'library' });
  assert.deepEqual(parseDeepLink('velorealm://training'), { kind: 'training', routeId: null, workoutId: null, tab: 'plan' });
  assert.deepEqual(parseDeepLink('velorealm://workout/ftp-ramp'), { kind: 'workout', routeId: null, workoutId: 'ftp-ramp', tab: null });
  assert.deepEqual(
    parseDeepLink('velorealm://open?route=miaofengshan&workout=ftp-20m&tab=athlete'),
    { kind: 'open', routeId: 'miaofengshan', workoutId: 'ftp-20m', tab: 'athlete' },
  );
  assert.equal(parseDeepLink('velorealm://unknown/123'), null);
  assert.equal(parseDeepLink('https://velorealm/route/jietaisi'), null);
  assert.equal(parseDeepLink('velorealm://workout/'), null);
});

test('A2 ERG 低踏频螺旋死锁保护与 4 秒软斜坡恢复', () => {
  assert.equal(isErgLowCadenceSpiral({ cadence: 38, power: 130, targetWatts: 250 }), true);
  assert.equal(isErgLowCadenceSpiral({ cadence: 38, power: 235, targetWatts: 250 }), false, '高扭力训练输出接近目标不误触发');
  assert.equal(isErgLowCadenceSpiral({ cadence: 50, power: 120, targetWatts: 250 }), false, '踏频达标不触发');
  assert.equal(isErgLowCadenceSpiral({ cadence: 35, power: 50, targetWatts: 90 }), false, '低目标功率不触发');

  assert.equal(shouldSuspendErg({ started: true, lowCadenceMs: 4900, targetWatts: 250, cadence: 36, power: 140 }), false);
  assert.equal(shouldSuspendErg({ started: true, lowCadenceMs: 5000, targetWatts: 250, cadence: 36, power: 140 }), true);
  assert.equal(shouldSuspendErg({ started: true, lowCadenceMs: 6000, targetWatts: 250, cadence: 36, power: 240 }), false);

  assert.equal(ergRampStartWatts(20, 240), 60, '低功率起步按 60 W 兜底');
  assert.equal(ergRampStartWatts(180, 240), 120, '不高于目标的 50%');
  assert.equal(ergRampStartWatts(30, 50), 50, '目标低于 60 W 时不反超目标');

  const r0 = computeErgRampTarget({ targetWatts: 240, startWatts: 100, elapsedMs: 0, rampMs: 4000 });
  const rMid = computeErgRampTarget({ targetWatts: 240, startWatts: 100, elapsedMs: 2000, rampMs: 4000 });
  const rEnd = computeErgRampTarget({ targetWatts: 240, startWatts: 100, elapsedMs: 4000, rampMs: 4000 });
  assert.deepEqual(r0, { watts: 100, ramping: true, progress: 0 });
  assert.deepEqual(rMid, { watts: 170, ramping: true, progress: 0.5 });
  assert.deepEqual(rEnd, { watts: 240, ramping: false, progress: 1 });
});

test('A3 FTMS 0x04 阻力挡编解码、CPS 0x1818 独立功率计与记住设备自动重连', async () => {
  // 0x04 encode & 0x2AD6 parse
  assert.equal(hex(encodeTargetResistance(12.5)), '04 7d 00');
  assert.equal(hex(encodeTargetResistance(-2.5)), '04 e7 ff');
  const range = parseResistanceRange(dv(0x00, 0x00, 0xe8, 0x03, 0x05, 0x00)); // 0 .. 100.0 step 0.5
  assert.deepEqual(range, { min: 0, max: 100, step: 0.5 });
  assert.equal(clampTargetResistance(50.3, range), 50.5);
  assert.equal(percentToResistanceLevel(50, { min: 0, max: 20, step: 0.5 }), 10);

  // CPS 0x2A63 decode + crank cadence + 16-bit wraparound
  const pkt1 = encodeCyclingPowerMeasurement({ power: 245, crankRevs: 65535, crankEventTime: 65000 });
  const pkt2 = encodeCyclingPowerMeasurement({ power: 260, crankRevs: 0, crankEventTime: 268 }); // dRevs=1, dTime=804 (0.785s -> ~76.4 rpm)
  const d1 = parseCyclingPowerMeasurement(pkt1);
  const d2 = parseCyclingPowerMeasurement(pkt2);
  assert.equal(d1.power, 245);
  assert.equal(d2.power, 260);
  const rpm = computeCrankCadence(d1, d2);
  assert.ok(rpm > 75 && rpm < 78, `16-bit 回绕踏频应约 76.4 rpm，实际 ${rpm}`);
  assert.equal(parseCyclingPowerMeasurement(dv(0x00, 0x00)), null, '截断包安全返回 null');

  // FtmsTrainer setTargetResistance + supports() + connectRemembered()
  const writes = [];
  const cp = new MockChar(UUID.CONTROL_POINT, {
    onWrite: (b) => { writes.push(hex(b)); setTimeout(() => cp.push([0x80, b[0], 0x01]), 5); },
  });
  const chars = {
    [UUID.CONTROL_POINT]: cp,
    [UUID.INDOOR_BIKE_DATA]: new MockChar(UUID.INDOOR_BIKE_DATA),
    [UUID.FTMS_FEATURE]: new MockChar(UUID.FTMS_FEATURE, { value: [0x02, 0x40, 0, 0, 0x0c, 0x20, 0, 0] }),
    [UUID.SUPPORTED_POWER]: new MockChar(UUID.SUPPORTED_POWER, { value: [0, 0, 0xd0, 0x07, 1, 0] }),
    [UUID.SUPPORTED_RESISTANCE]: new MockChar(UUID.SUPPORTED_RESISTANCE, { value: [0, 0, 0xc8, 0x00, 5, 0] }), // 0..20.0 step 0.5
  };
  const ftmsDev = new EventTarget();
  ftmsDev.id = 'ftms-saved-1';
  ftmsDev.name = 'Saved Trainer';
  ftmsDev.gatt = {
    connected: false,
    async connect() {
      this.connected = true;
      return { getPrimaryService: async () => ({ getCharacteristic: async (u) => { if (!chars[u]) throw new Error('no char'); return chars[u]; } }) };
    },
    disconnect() { this.connected = false; ftmsDev.dispatchEvent(new Event('gattserverdisconnected')); },
  };

  // CPS mock device
  const cpsChar = new MockChar(UUID.CPS_MEASUREMENT);
  const cpsDev = new EventTarget();
  cpsDev.id = 'pm-saved-1';
  cpsDev.name = 'Assioma Duo';
  cpsDev.gatt = {
    connected: false,
    async connect() {
      this.connected = true;
      return { getPrimaryService: async (u) => { assert.equal(u, UUID.CPS_SERVICE); return { getCharacteristic: async () => cpsChar }; } };
    },
    disconnect() { this.connected = false; cpsDev.dispatchEvent(new Event('gattserverdisconnected')); },
  };

  Object.defineProperty(globalThis.navigator, 'bluetooth', {
    configurable: true,
    value: {
      getDevices: async () => [ftmsDev, cpsDev],
      requestDevice: async () => cpsDev,
    },
  });

  const trainer = new FtmsTrainer();
  assert.equal(await trainer.connectRemembered({ id: 'ftms-saved-1', name: 'Saved Trainer' }), true);
  assert.equal(trainer.supports('res'), true);
  assert.equal(trainer.supports('erg'), true);
  assert.deepEqual(trainer.resistanceRange, { min: 0, max: 20, step: 0.5 });
  await trainer.setTargetResistance(12.3); // snaps to 12.5 -> 125 (0x007d)
  assert.equal(writes.at(-1), '04 7d 00');
  trainer.disconnect();

  const pm = new CyclingPowerMeter();
  assert.equal(await pm.connectRemembered({ id: 'pm-saved-1' }), true);
  const pmEvents = [];
  pm.addEventListener('data', (e) => pmEvents.push(e.detail));
  cpsChar.push(encodeCyclingPowerMeasurement({ power: 220, crankRevs: 10, crankEventTime: 1000 }));
  cpsChar.push(encodeCyclingPowerMeasurement({ power: 230, crankRevs: 11, crankEventTime: 1683 })); // 683/1024 s -> ~90 rpm
  assert.equal(pmEvents.length, 2);
  assert.equal(pmEvents[0].power, 220);
  assert.equal(pmEvents[1].power, 230);
  assert.ok(pmEvents[1].cadence > 88 && pmEvents[1].cadence < 92, `CPS 踏频 ${pmEvents[1].cadence}`);
  pm.disconnect();
});

test('B4 内置 FTP 测试课表兼容与完赛新 FTP 侦测', () => {
  const ids = BUILTIN_WORKOUTS.map((w) => w.id);
  for (const oldId of ['erg-try', 'endurance-45', 'sweetspot-3x10', 'threshold-2x20', 'vo2-5x3']) {
    assert.ok(ids.includes(oldId), `保留原有课表 ID: ${oldId}`);
  }
  for (const newId of ['ftp-ramp', 'ftp-20m', 'recovery-30', 'tempo-sweetspot-climb', 'neuromuscular-sprints']) {
    assert.ok(ids.includes(newId), `新增内置课表 ID: ${newId}`);
  }

  // Ramp Test: 最佳 1 分钟 320 W -> 320 * 0.75 = 240 W
  const rampSamples = [...Array(60).fill({ power: 180 }), ...Array(60).fill({ power: 320 })];
  const rampEst = estimateFtpFromRide(rampSamples, { workout: { id: 'ftp-ramp', name: 'Ramp Test' }, currentFtp: 220 });
  assert.equal(rampEst.method, 'ramp_1m');
  assert.equal(rampEst.estimatedFtp, 240);
  assert.equal(rampEst.delta, 20);
  assert.equal(rampEst.isNew, true);

  // 20 分钟测试：最佳 20 分钟 260 W -> 260 * 0.95 = 247 W
  const s20 = Array.from({ length: 1200 }, () => ({ power: 260 }));
  const est20 = estimateFtpFromRide(s20, { workout: { id: 'ftp-20m', name: '20 分钟 FTP 测试' }, currentFtp: 245 });
  assert.equal(est20.method, '20m');
  assert.equal(est20.estimatedFtp, 247);
  assert.equal(est20.isNew, false, '仅高于 2 W 不应触发更新提醒（阈值 >= 3 W）');
  const est20New = estimateFtpFromRide(s20, { workout: { id: 'ftp-20m', name: '20 分钟 FTP 测试' }, currentFtp: 240 });
  assert.equal(est20New.isNew, true);
});

test('B5 课表导出 ZWO/ERG/MRC + ZWO CadenceLow/High 与 textevent 提示语 + 计划备注/跳过/补练关联', () => {
  const zwoIn = `<workout_file><name>提示测试</name><description>带踏频范围与文字提示</description><workout>
    <Warmup Duration="120" PowerLow="0.5" PowerHigh="0.7" CadenceLow="85" CadenceHigh="95">
      <textevent timeoffset="10" message="放松肩膀"/>
    </Warmup>
    <IntervalsT Repeat="2" OnDuration="60" OffDuration="30" OnPower="1.1" OffPower="0.5" CadenceLow="95" CadenceHigh="105" CadenceResting="80">
      <textevent timeoffset="5" message="第一组发力"/>
      <textevent timeoffset="95" message="第二组继续保持"/>
    </IntervalsT>
  </workout></workout_file>`;
  const parsed = parseZwo(zwoIn);
  assert.deepEqual(parsed.steps[0].cad, [85, 95]);
  assert.equal(parsed.steps[0].cues[0].text, '放松肩膀');
  assert.deepEqual(parsed.steps[1].cad, [95, 105]);
  assert.equal(parsed.steps[1].cues[0].text, '第一组发力');
  assert.equal(parsed.steps[3].cues[0].text, '第二组继续保持');
  assert.equal(parsed.steps[3].cues[0].offset, 5);
  assert.equal(activeWorkoutCue(parsed.steps[0], 12)?.text, '放松肩膀');
  assert.equal(activeWorkoutCue(parsed.steps[0], 30), null);

  // 文本往返保留 cues
  const txt = workoutToText(parsed.steps);
  const backTxt = parseWorkoutText(txt);
  assert.deepEqual(backTxt.errors, []);
  assert.equal(backTxt.steps[0].cues[0].text, '放松肩膀');

  // 导出 ZWO / ERG / MRC 并往返解析
  const zwoOut = exportWorkoutZwo(parsed, 200);
  const zwoBack = parseZwo(zwoOut);
  assert.equal(zwoBack.steps.length, parsed.steps.length);
  assert.deepEqual(zwoBack.steps[0].cad, [85, 95]);
  assert.equal(zwoBack.steps[0].cues[0].text, '放松肩膀');

  const ergOut = exportWorkoutErg(parsed, 250);
  const ergBack = parseErgMrc(ergOut, { ext: 'erg' });
  assert.equal(ergBack.steps.length, parsed.steps.length);
  assert.equal(ergBack.steps[1].a, 275); // 110% of 250 W

  const mrcOut = exportWorkoutMrc(parsed, 250);
  const mrcBack = parseErgMrc(mrcOut, { ext: 'mrc' });
  assert.equal(mrcBack.steps.length, parsed.steps.length);
  assert.equal(mrcBack.steps[1].a, 110);

  // 计划备注、跳过、补练手动关联
  const monday = weekStart('2026-12-06');
  const plans = [
    { id: 'p-skip', date: '2026-12-01', workoutId: 'endurance-45', skipped: true, note: '下雨休息' },
    { id: 'p-link', date: '2026-12-03', workoutId: 'sweetspot-3x10', linkedRideId: 'r-makeup', note: '周五补练' },
  ];
  const rides = [
    { id: 'r-makeup', startWall: '2026-12-04T19:00:00', ftp: 200, workout: null, samples: Array.from({ length: 1800 }, () => ({ power: 190 })) },
  ];
  const wk = planWeek({ monday, plans, rides, library: BUILTIN_WORKOUTS, ftpHistory: [], ftp: 200 });
  assert.equal(wk.days[1].items[0].skipped, true);
  assert.equal(wk.days[1].items[0].plan.note, '下雨休息');
  assert.equal(wk.totals.plannedN, 1, '跳过的计划不计入计划次数');
  assert.equal(wk.days[3].items[0].ride.id, 'r-makeup');
  assert.equal(wk.days[3].items[0].linked, true);
  assert.equal(wk.days[3].items[0].makeup, true);
  assert.equal(pendingPlanFor('2026-12-01', plans, rides, BUILTIN_WORKOUTS), null);
  assert.equal(pendingPlanFor('2026-12-03', plans, rides, BUILTIN_WORKOUTS), null);
});

test('B6 手动记圈 + FIT 挂钟耗时/device_info/total_work + Pacer 领骑 + 历史编辑与汇总', () => {
  const route = syntheticRoute();
  const ride = new Ride(route);
  ride.setInput({ power: 240, cadence: 90, heartRate: 148 });
  for (let i = 0; i < 100; i++) ride.update(0.1); // 10 s
  const lap1 = ride.lap();
  assert.equal(lap1.lap, 1);
  ride.addPauseTime(45); // 模拟手动暂停 45 s
  for (let i = 0; i < 150; i++) ride.update(0.1); // 15 s
  const lap2 = ride.lap();
  assert.equal(lap2.lap, 2);
  for (let i = 0; i < 100; i++) ride.update(0.1); // 10 s
  ride.finishNow();

  // 快照往返保留 wallElapsed 与 lapMarks
  const snap = JSON.parse(JSON.stringify(ride.snapshot()));
  const restored = Ride.restore(route, snap);
  assert.equal(restored.lapMarks.length, 2);
  assert.ok(restored.wallElapsed >= restored.elapsed + 44.5);

  // 多圈 TCX
  const tcx = ride.toTcx();
  assert.equal((tcx.match(/<Lap\b/g) || []).length, 3, '非课表骑行记 2 次圈应写出 3 段 TCX Lap');

  // FIT：多圈 + device_info (23) + total_work (48) + total_elapsed_time > total_timer_time
  const fit = rideToFit(ride, { ftp: 220 });
  assert.equal(fitCrc(fit), 0);
  const msgs = walkFit(fit);
  const by = (g) => msgs.filter((m) => m.global === g);
  assert.equal(by(23).length, 1, '包含 device_info (23)');
  assert.equal(by(19).length, 3, '包含 3 条手动记圈 lap');
  const ses = by(18)[0].fields;
  assert.ok(ses[7] - ses[8] >= 44000, `total_elapsed_time(${ses[7]}) 应比 total_timer_time(${ses[8]}) 多出 45s 暂停时间`);
  assert.equal(ses[48], Math.round(ride.energyJ), 'session.total_work (48) 单位 J');

  // Pacer 领骑员
  const pSlow = new Pacer(route, { wkg: 2.0, rider: { riderKg: 70 } });
  const pFast = new Pacer(route, { wkg: 4.0, rider: { riderKg: 70 } });
  assert.ok(pFast.end < pSlow.end, '4.0 W/kg 领骑员完赛时间应明显短于 2.0 W/kg');
  assert.ok(pFast.distAt(60) > pSlow.distAt(60));
  assert.ok(pFast.gap(500, pSlow.timeAt(500)) > 0);

  // 历史编辑元数据带入 AI Markdown 与备份校验
  const rec = historyRecord(ride, 't-route', '测试爬坡');
  rec.title = '周三间歇测试';
  rec.rpe = 8;
  rec.note = '后程爬坡手感扎实';
  rec.ftp = 220;
  const md = rideMd(rec, { ftp: 220, riderKg: 70 });
  assert.ok(md.includes('周三间歇测试'));
  assert.ok(md.includes('RPE：8/10'));
  assert.ok(md.includes('后程爬坡手感扎实'));
  const ctxMd = buildAiContext({ athlete: { ftp: 220, riderKg: 70 }, ride: rec, recent: [rec] });
  assert.ok(ctxMd.includes('RPE 8'));

  const clean = validateBackup({
    schema: 'velorealm.backup/1',
    settings: { pacerMode: 'wkg', pacerWkg: 3.2, controlMode: 'res', resistancePct: 45, devices: { ftms: { id: 'd1', name: 'KICKR' } } },
    rides: [rec, { ...rec, id: 'bad-rpe', rpe: 99 }],
  });
  assert.equal(clean.rides.length, 1);
  assert.equal(clean.skipped.rides, 1);
  assert.equal(clean.settings.pacerMode, 'wkg');
  assert.equal(clean.settings.pacerWkg, 3.2);
  assert.equal(clean.settings.controlMode, 'res');

  // 跨骑行汇总统计
  const rOld = { ...rec, id: 'old', startWall: '2026-10-01T08:00:00Z', dist: 10000, gain: 200, elapsed: 1800, energyJ: 360000 };
  const rNow = { ...rec, id: 'now', startWall: '2026-12-08T08:00:00Z', dist: 20000, gain: 450, elapsed: 3600, energyJ: 720000 };
  const agg = aggregateRides([rOld, rNow], new Date('2026-12-10T12:00:00'));
  assert.equal(agg.total.count, 2);
  assert.equal(agg.total.distM, 30000);
  assert.equal(agg.total.gainM, 650);
  assert.equal(agg.month.count, 1);
  assert.equal(agg.month.distM, 20000);
  assert.ok(agg.allTimeCurve.length >= 3);
});

test('B7 路线导入增强（TCX / FIT / preferDem）与双向反转路线', async () => {
  const route = syntheticRoute();
  const ride = new Ride(route);
  ride.setInput({ power: 250, cadence: 90 });
  let guard = 0;
  while (!ride.finished && guard++ < 100000) ride.update(0.1);

  // 1) TCX 解析与构建 + preferDem 强制地形高程
  const tcx = ride.toTcx();
  const parsedTcx = parseTcx(tcx);
  assert.ok(parsedTcx.points.length > 100);
  const rTcx = await buildRouteFromTcx(tcx, { fallbackName: '我的TCX' });
  assert.equal(rTcx.processing.elevation, 'TCX 自带高程');
  assert.ok(Math.abs(rTcx.summary.length_m - route.length) < 60);

  let demCalled = false;
  const rDem = await buildRouteFromFile('track.tcx', tcx, {
    preferDem: true,
    demElevation: async (pts) => { demCalled = true; return pts.map((_, i) => 200 + i * 0.4); },
  });
  assert.equal(demCalled, true, 'preferDem=true 即使文件自带高程也必须调用 DEM');
  assert.equal(rDem.processing.elevation, 'Terrarium z14 地形瓦片');

  // 2) FIT 二进制解析与构建（零外部依赖）
  const fitBytes = rideToFit(ride, { ftp: 220 });
  const parsedFit = parseFitRoute(fitBytes);
  assert.equal(parsedFit.points.length, ride.samples.length);
  const rFit = await buildRouteFromFit(fitBytes, { fallbackName: 'FIT路线' });
  assert.equal(rFit.processing.elevation, 'FIT 自带高程');
  assert.ok(Math.abs(rFit.summary.length_m - route.length) < 30);
  assert.ok(Math.abs(rFit.summary.gain_m - 50) < 8, `FIT 导入爬升应接近 50 m，实际 ${rFit.summary.gain_m}`);

  // 2b) FIT 大端序 + enhanced_altitude (78) + developer field 跳过验证
  const SEMI = 2 ** 31 / 180;
  const body = [];
  // Definition local=0, dev flag=1, arch=1 (big-endian), global=20 (record), 3 fields (lat 0/4, lon 1/4, enh_alt 78/4), 1 dev field (size 2)
  body.push(0x60, 0x00, 0x01, 0x00, 20, 3, 0, 4, 0x85, 1, 4, 0x85, 78, 4, 0x86, 1, 0, 2, 0);
  const pushBeRec = (lat, lon, ele) => {
    const buf = new ArrayBuffer(1 + 14);
    const view = new DataView(buf);
    view.setUint8(0, 0x00);
    view.setInt32(1, Math.round(lat * SEMI), false);
    view.setInt32(5, Math.round(lon * SEMI), false);
    view.setUint32(9, Math.round((ele + 500) * 5), false);
    view.setUint16(13, 0x1234, false); // dev field bytes
    body.push(...new Uint8Array(buf));
  };
  pushBeRec(39.9, 116.0, 120);
  pushBeRec(39.905, 116.0, 150);
  const beFit = new Uint8Array(14 + body.length + 2);
  const bhv = new DataView(beFit.buffer);
  bhv.setUint8(0, 14); bhv.setUint8(1, 0x20); bhv.setUint16(2, 2132, true); bhv.setUint32(4, body.length, true);
  beFit.set([0x2e, 0x46, 0x49, 0x54], 8);
  bhv.setUint16(12, fitCrc(beFit.subarray(0, 12)), true);
  beFit.set(body, 14);
  bhv.setUint16(14 + body.length, fitCrc(beFit.subarray(0, 14 + body.length)), true);
  const beParsed = parseFitRoute(beFit);
  assert.equal(beParsed.points.length, 2);
  assert.ok(Math.abs(beParsed.points[1].ele - 150) < 0.2, `大端 enhanced_altitude 解析应为 150 m，实际 ${beParsed.points[1].ele}`);

  await assert.rejects(buildRouteFromFile('bad.csv', '1,2,3'), /不支持的路线文件格式/);

  // 3) 反向路线：原路线净爬升 +50 m（前半平路、后半 +5% 爬坡），反转后变为前半 -5% 下坡、净变化 -50 m
  const rev = reverseRouteJson(route.json, { newId: true });
  assert.notEqual(rev.id, route.json.id);
  assert.ok(rev.name.endsWith('（反向）'));
  assert.ok(rev.summary.net_m < -45, `反向净高差应约 -50 m，实际 ${rev.summary.net_m}`);
  assert.ok(rev.summary.gain_m < 1, `反向爬升应接近 0 m，实际 ${rev.summary.gain_m}`);
  assert.equal(rev.points.data[0][4], -5, '反向起点坡度取反为 -5%');
  assert.deepEqual([rev.segments[0].start_m, rev.segments[0].end_m], [0, 1000], '爬坡分段反转到前 1000 m');
  // 再次反转恢复名称
  const rev2 = reverseRouteJson(rev, { newId: false });
  assert.equal(rev2.id, rev.id);
  assert.equal(rev2.name, route.json.name);
});
