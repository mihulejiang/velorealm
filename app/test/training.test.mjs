// 训练模块：课表文本 / 文件导入、分析指标、计划周视图、FIT 课表与分圈
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDuration, parseWorkoutText, workoutToText, importWorkoutFile, BUILTIN_WORKOUTS,
  timeline, workoutAt, estimateWorkout, stepWatts,
} from '../js/workout.js';
import { decoupling, wbal, compliance, powerCurve, analyzeRide } from '../js/analysis.js';
import { setFtpOn, ftpOn, hrBasis, hrZoneOf } from '../js/athlete.js';
import { weekStart, planWeek, pendingPlanFor } from '../js/plan.js';
import { buildAiContext } from '../js/ai-export.js';
import { Route, Ride } from '../js/ride.js';
import { rideToFit, fitCrc } from '../js/fit.js';

test('时长解析', () => {
  assert.equal(parseDuration('10m'), 600);
  assert.equal(parseDuration('1h30m'), 5400);
  assert.equal(parseDuration('1m30'), 90);
  assert.equal(parseDuration('45s'), 45);
  assert.equal(parseDuration('90'), null, '纯数字不是时长');
  assert.equal(parseDuration('1h30'), null, '有歧义');
});

test('文本课表：重复组、区间、ramp、瓦数、自由骑、踏频与默认名称', () => {
  const { steps, errors } = parseWorkoutText('热身\n- 10m ramp 50-75%\n\n主课 3x\n- 4m 105-110% 95rpm\n- 2m 50%\n\n- 5m 200w\n- 3m Z2\n- 2m freeride');
  assert.deepEqual(errors, []);
  assert.equal(steps.length, 1 + 6 + 3);
  assert.deepEqual([steps[0].kind, steps[0].intensity, steps[0].label], ['ramp', 'warmup', '热身']);
  assert.deepEqual([steps[1].kind, steps[1].a, steps[1].b, steps[1].cad, steps[1].label], ['range', 105, 110, [95, 95], '主课']);
  assert.deepEqual([steps[2].intensity, steps[2].label], ['rest', '恢复'], '重复组里的低强度步骤默认为恢复');
  assert.deepEqual([steps[7].unit, steps[7].a], ['w', 200]);
  assert.deepEqual([steps[8].a, steps[8].b], [56, 75], 'Z2 = 56–75%');
  assert.deepEqual([steps[9].kind, steps[9].label], ['free', '自由骑']);
});

test('文本课表：错误按行报告', () => {
  const { errors } = parseWorkoutText('- 10m\n- 90%\n- 5m 500%\n60x\n- 1m 90%');
  assert.deepEqual(errors.map((e) => e.line), [1, 2, 3, 4]);
  assert.match(errors[0].msg, /缺少目标/);
  assert.match(errors[1].msg, /缺少时长/);
});

test('课表文本往返：内置课表转文本再解析，步骤不变', () => {
  for (const w of BUILTIN_WORKOUTS) {
    const text = workoutToText(w.steps);
    const back = parseWorkoutText(text);
    assert.deepEqual(back.errors, [], w.name);
    const key = (s) => [s.dur, s.kind, s.unit, s.a, s.b, s.intensity].join('|');
    assert.deepEqual(back.steps.map(key), w.steps.map(key), w.name);
  }
  assert.match(workoutToText(BUILTIN_WORKOUTS.find((w) => w.id === 'sweetspot-3x10').steps), /^3x$/m, '重复步骤折叠为 Nx');
});

test('文件导入：ZWO、ERG、MRC 与无效文件', () => {
  const zwo = `<workout_file><name>测试 &amp; ZWO</name><description>说明</description><workout>
    <Warmup Duration="600" PowerLow="0.5" PowerHigh="0.75"/>
    <IntervalsT Repeat="2" OnDuration="60" OffDuration="30" OnPower="1.2" OffPower="0.5" Cadence="100"/>
    <SteadyState Duration="300" Power="0.9"/><FreeRide Duration="120"/>
    <Cooldown Duration="300" PowerLow="0.6" PowerHigh="0.4"/></workout></workout_file>`;
  const z = importWorkoutFile('a.zwo', zwo);
  assert.equal(z.name, '测试 & ZWO');
  assert.equal(z.steps.length, 1 + 4 + 1 + 1 + 1);
  assert.deepEqual([z.steps[0].kind, z.steps[0].a, z.steps[0].b, z.steps[0].intensity], ['ramp', 50, 75, 'warmup']);
  assert.deepEqual([z.steps[1].a, z.steps[1].cad, z.steps[2].intensity], [120, [100, 100], 'rest']);
  assert.equal(z.steps[6].kind, 'free');
  assert.equal(z.steps.at(-1).intensity, 'cooldown');
  assert.deepEqual(parseWorkoutText(z.text).errors, [], '导入结果可转成合法文本');

  const erg = importWorkoutFile('b.erg', '[COURSE HEADER]\nUNITS = ENGLISH\nDESCRIPTION = ERG 测试\nMINUTES WATTS\n[END COURSE HEADER]\n[COURSE DATA]\n0 100\n5 200\n5 250\n10 250\n[END COURSE DATA]');
  assert.equal(erg.name, 'ERG 测试');
  assert.deepEqual(erg.steps.map((s) => [s.dur, s.kind, s.unit, s.a, s.b]), [[300, 'ramp', 'w', 100, 200], [300, 'fixed', 'w', 250, 250]]);

  const mrc = importWorkoutFile('c.mrc', '[COURSE HEADER]\nMINUTES PERCENT\n[END COURSE HEADER]\n[COURSE DATA]\n0 50\n10 50\n10 90\n20 90\n[END COURSE DATA]');
  assert.equal(mrc.name, 'c');
  assert.deepEqual(mrc.steps.map((s) => [s.unit, s.a, s.intensity]), [['pct', 50, 'warmup'], ['pct', 90, 'active']]);

  assert.throws(() => importWorkoutFile('x.zwo', '<xml/>'), /ZWO/);
  assert.throws(() => importWorkoutFile('x.txt', '- 10m'), /第 1 行/);
});

test('训练中调整：延长 / 跳过改时间轴，强度系数改瓦数，预估随之变化', () => {
  const w = BUILTIN_WORKOUTS.find((x) => x.id === 'threshold-2x20');
  const base = timeline(w), adj = timeline(w, { 1: 60, 2: -9999 });
  assert.equal(adj.total, base.total + 60 - 300);
  assert.equal(adj.steps[2].dur, 0);
  assert.equal(workoutAt(adj, 600 + 1260, 200).step.index, 3, '跳过的步骤不再出现');
  assert.equal(workoutAt(base, 900, 200, 1.1).watts, Math.round(194 * 1.1));
  assert.deepEqual(stepWatts(w.steps[0], 200), [100, 160], 'ramp 保持方向');
  const e = estimateWorkout(w, 200), e2 = estimateWorkout(w, 200, 1.05);
  assert.equal(e.total, 65 * 60);
  assert.ok(e.if > 0.8 && e.if < 0.95, `IF ${e.if}`);
  assert.ok(e2.tss > e.tss);
});

test('FTP 历史与心率区间', () => {
  let h = setFtpOn([], '2026-12-01', 200);
  h = setFtpOn(h, '2026-12-10', 220);
  h = setFtpOn(h, '2026-12-10', 225);
  assert.deepEqual(h, [{ date: '2026-12-01', ftp: 200 }, { date: '2026-12-10', ftp: 225 }]);
  assert.equal(ftpOn(h, '2026-12-05', 180), 200);
  assert.equal(ftpOn(h, '2026-12-10', 180), 225);
  assert.equal(ftpOn(h, '2026-11-01', 180), 200, '早于全部历史时取最早一条');
  assert.equal(ftpOn([], '2026-12-05', 180), 180);
  const lt = hrBasis({ lthr: 170, maxHr: 190 });
  assert.equal(lt.kind, 'lthr');
  assert.deepEqual([115, 140, 159, 178, 179].map((x) => hrZoneOf(x, lt)), [1, 2, 3, 4, 5]);
  assert.equal(hrBasis({ maxHr: 190 }).kind, 'max');
  assert.equal(hrBasis({}), null);
});

test('分析：功率曲线、有氧解耦、W′bal、逐步完成率', () => {
  const n = 1800;
  // 前半程 200 W / 140 bpm，后半程 200 W / 150 bpm：解耦 ≈ 6.7%
  const samples = Array.from({ length: n }, (_, i) => ({ power: 200, hr: i < n / 2 ? 140 : 150, cadence: 90 }));
  const d = decoupling(samples);
  assert.ok(Math.abs(d.pct - (1 - 140 / 150) * 100) < 1e-9, `${d.pct}`);
  assert.equal(decoupling(samples.slice(0, 600)), null, '不足 20 分钟');
  assert.equal(decoupling(samples.map((s, i) => ({ ...s, hr: i % 2 ? 0 : s.hr }))), null, '心率覆盖不足');

  const curve = powerCurve(samples.map((s, i) => (i >= 100 && i < 160 ? 400 : s.power)));
  assert.equal(curve.find((p) => p.sec === 60).watts, 400);
  assert.equal(curve.at(-1).sec, 1800);

  // 60 s × 300 W，CP 200：消耗 6000 J；之后低于 CP 恢复
  const wb = wbal([...Array(60).fill(300), ...Array(600).fill(100)], 200, 20000);
  assert.equal(wb.min, 14000);
  assert.equal(wb.minAt, 59);
  assert.ok(wb.series.at(-1) > 19000 && wb.series.at(-1) < 20000);
  assert.equal(wbal([100], 0, 20000), null);

  const steps = [{ label: '热身', intensity: 'warmup', dur: 3, watts: [100, 140] }, { label: '主课', intensity: 'active', dur: 2, watts: [250, 250] }, { label: '自由骑', intensity: 'active', dur: 1, watts: null }];
  const ss = [
    { st: 0, tw: 100, power: 100, hr: 120 }, { st: 0, tw: 120, power: 120, hr: 0 }, { st: 0, tw: 140, power: 130, hr: 124 },
    { st: 1, tw: 250, power: 240, cadence: 95 }, { st: 1, tw: 250, power: 250, cadence: 95 },
    { st: 2, tw: null, power: 180 }, { power: 90 },
  ];
  const c = compliance(ss, steps);
  assert.equal(c.length, 3);
  assert.deepEqual([c[0].sec, c[0].targetAvg, c[0].hr], [3, 120, 122]);
  assert.ok(Math.abs(c[0].ratio - 350 / 360) < 1e-9);
  assert.deepEqual([c[1].power, c[1].ratio, c[1].cadence], [245, 0.98, 95]);
  assert.deepEqual([c[2].target, c[2].ratio], [null, null], '自由骑没有完成率');

  const an = analyzeRide(samples, { ftp: 250, lthr: 160, wPrimeKj: 20 });
  assert.equal(an.vi, 1);
  assert.ok(Math.abs(an.ef - 200 / 145) < 1e-9);
  assert.equal(an.hrZones.reduce((a, b) => a + b, 0), n);
  assert.equal(an.wbal.min, 20000, '一直低于 CP，W′ 不消耗');
});

test('计划周视图：按当天 FTP 预估、匹配完成骑行、额外骑行、待骑计划', () => {
  const monday = weekStart('2026-12-06');
  assert.equal(monday, '2026-11-30');
  const ride = (id, date, wid) => ({ id, startWall: `${date}T19:00:00`, ftp: 200, workout: wid ? { id: wid } : null, samples: Array.from({ length: 3600 }, () => ({ power: 200 })) });
  const plans = [
    { id: 'a', date: '2026-12-01', workoutId: 'endurance-45' },
    { id: 'b', date: '2026-12-03', workoutId: 'threshold-2x20' },
    { id: 'c', date: '2026-12-03', workoutId: 'sweetspot-3x10' },
    { id: 'd', date: '2026-12-08', workoutId: 'endurance-45' },
  ];
  const rides = [ride('r1', '2026-12-03', 'threshold-2x20'), ride('r2', '2026-12-04', null)];
  const ftpHistory = [{ date: '2026-11-01', ftp: 200 }, { date: '2026-12-02', ftp: 250 }];
  const wk = planWeek({ monday, plans, rides, library: BUILTIN_WORKOUTS, ftpHistory, ftp: 300 });
  assert.equal(wk.days.length, 7);
  assert.deepEqual(wk.days.map((d) => d.ftp), [200, 200, 250, 250, 250, 250, 250]);
  const thu = wk.days[3];
  assert.deepEqual(thu.items.map((i) => i.ride?.id ?? null), ['r1', null]);
  assert.deepEqual(wk.days[4].extra.map((x) => x.ride.id), ['r2']);
  assert.equal(wk.totals.plannedN, 3, '下周的计划不计入');
  assert.equal(wk.totals.doneN, 2);
  assert.equal(wk.totals.doneSec, 7200);
  assert.ok(Math.abs(wk.totals.doneTss - 200) < 0.5, '两次 1 小时 IF 1.0 = 200 TSS');
  const thr = BUILTIN_WORKOUTS.find((w) => w.id === 'threshold-2x20');
  assert.equal(thu.items[0].est.tss, estimateWorkout(thr, 250).tss);
  assert.equal(pendingPlanFor('2026-12-03', plans, rides, BUILTIN_WORKOUTS).id, 'c');
  assert.equal(pendingPlanFor('2026-12-05', plans, rides, BUILTIN_WORKOUTS), null);
});

test('AI 上下文：运动员、骑行、逐步完成情况与未来计划', () => {
  const samples = Array.from({ length: 1500 }, (_, i) => ({ power: 200, hr: 140, cadence: 90, st: i < 600 ? 0 : 1, tw: i < 600 ? 150 : 210 }));
  const rec = { id: 'r', routeName: '测试路线', startWall: '2026-12-06T08:00:00', elapsed: 1500, dist: 15000, gain: 100, ftp: 220, samples,
    workout: { id: 'x', name: '测试课表', scale: 1.05, steps: [{ label: '热身', dur: 600, watts: [150, 150] }, { label: '主课', dur: 900, watts: [210, 210] }] } };
  const md = buildAiContext({ athlete: { ftp: 220, riderKg: 70, ftpHistory: [{ date: '2026-12-01', ftp: 220 }], lthr: 165 }, ride: rec, recent: [rec],
    upcoming: [{ date: '2026-12-08', name: '阈值', sec: 3900, tss: 84 }], now: new Date('2026-12-06T10:00:00') });
  for (const s of ['FTP 220 W', '2026-12-01 220 W', '测试路线', '有氧解耦', '%LTHR', '测试课表（强度 105%）', '| 2 主课 | 15:00（实骑 15:00） | 210 | 200 | 95% |', '| 2026-12-08 | 阈值 | 1:05:00 | 84 |', '想请 AI 回答的问题']) {
    assert.ok(md.includes(s), `缺少：${s}`);
  }
});

// ---------- FIT：课表与分圈 ----------
function syntheticRoute() {
  const data = [];
  for (let d = 0; d <= 2000; d += 10) data.push([d, 39.9 + d * 1e-6, 116.0, 100, 0]);
  return new Route({ id: 't', name: '测试', points: { fields: ['d', 'lat', 'lon', 'ele', 'grade'], data }, segments: [] });
}
/** 极简 FIT 遍历（支持字符串字段） */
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
        if (bt === 0x07) { const raw = bytes.subarray(o, o + sz); f[num] = new TextDecoder().decode(raw.subarray(0, raw.indexOf(0) < 0 ? sz : raw.indexOf(0))); }
        else f[num] = sz === 1 ? dv.getUint8(o) : sz === 2 ? dv.getUint16(o, true) : bt === 0x85 ? dv.getInt32(o, true) : dv.getUint32(o, true);
        o += sz;
      }
      out.push({ global: d.global, fields: f });
    }
  }
  return out;
}

test('FIT：写入课表步骤、按步骤分圈、会话 NP/TSS/IF/阈值功率', () => {
  const ride = new Ride(syntheticRoute());
  ride.setInput({ power: 200, cadence: 90, heartRate: 140 });
  const ends = [20, 40]; // 两步，之后为课表结束后的自由骑
  let guard = 0;
  while (!ride.finished && guard++ < 200000) {
    const t = ride.elapsed, st = ends.findIndex((e) => t < e);
    ride.target = st < 0 ? null : { st, tw: st === 0 ? 150 : 200 };
    ride.update(0.1);
  }
  ride.startWall = new Date('2026-12-06T08:00:00Z');
  const workout = { name: '测试课表', steps: [
    { label: '热身', intensity: 'warmup', kind: 'fixed', dur: 20, watts: [150, 150] },
    { label: '主课', intensity: 'active', kind: 'fixed', dur: 20, watts: [200, 200] },
  ] };
  const fit = rideToFit(ride, { ftp: 200, workout });
  assert.equal(fitCrc(fit), 0, '整文件 CRC');
  const msgs = walkFit(fit), by = (g) => msgs.filter((m) => m.global === g);
  assert.equal(by(26).length, 1);
  assert.equal(by(26)[0].fields[8], '测试课表', 'wkt_name');
  const steps = by(27);
  assert.equal(steps.length, 2);
  assert.deepEqual(steps.map((s) => [s.fields[254], s.fields[1], s.fields[2], s.fields[3], s.fields[7]]), [[0, 0, 20000, 4, 2], [1, 0, 20000, 4, 0]]);
  assert.deepEqual(steps.map((s) => [s.fields[5], s.fields[6]]), [[1150, 1150], [1200, 1200]], '自定义功率 = W + 1000');
  assert.match(steps[1].fields[8], /主课/);
  const laps = by(19);
  assert.equal(laps.length, 3, '两步 + 课表结束后一圈');
  assert.deepEqual(laps.map((l) => l.fields[71]), [0, 1, 0xffff], 'wkt_step_index（最后一圈无效值）');
  assert.deepEqual(laps.map((l) => l.fields[33]), [0xffff, 0xffff, 200], '每圈 NP（不足 30 s 的圈没有 NP，写无效值）');
  assert.deepEqual(laps.slice(0, 2).map((l) => l.fields[7]), [21000, 20000], '按步骤分圈的用时（ms）');
  const ses = by(18)[0].fields;
  assert.equal(ses[34], 200, 'NP');
  assert.equal(ses[36], 1000, 'IF ×1000');
  assert.equal(ses[45], 200, '阈值功率');
  assert.ok(Math.abs(ses[35] / 10 - (ride.elapsed / 36)) < 1, `TSS ${ses[35] / 10}`);

  const plain = walkFit(rideToFit(ride));
  assert.deepEqual([26, 27, 19].map((g) => plain.filter((m) => m.global === g).length), [0, 0, 1], '没有课表时不写课表、只有一圈');
});

test('P0 计划完成判定：提前结束短骑行不标绿，显式 workoutCompleted 与 80% 兼容逻辑及缓存清理', async () => {
  const { planWeek, pendingPlanFor, rideLoad, clearRideLoadCache, isPlanRideCompleted } = await import('../js/plan.js');
  const monday = weekStart('2026-12-06');
  const plans = [{ id: 'p1', date: '2026-12-06', workoutId: 'sweetspot-3x10' }]; // 60 分钟 = 3600 s
  const shortAbort = {
    id: 'r-short', startWall: '2026-12-06T09:00:00', ftp: 200, partial: true, workoutCompleted: false,
    elapsed: 30, workout: { id: 'sweetspot-3x10' }, samples: Array.from({ length: 30 }, () => ({ power: 180 })),
  };
  let wk = planWeek({ monday, plans, rides: [shortAbort], library: BUILTIN_WORKOUTS, ftpHistory: [], ftp: 200 });
  const sun = wk.days[6];
  assert.equal(sun.items[0].ride, null, '30 秒提前结束不应把 60 分钟计划标绿');
  assert.equal(sun.extra.length, 1, '未完成课表的骑行仍保留在当天额外骑行中计入负荷');
  assert.equal(pendingPlanFor('2026-12-06', plans, [shortAbort], BUILTIN_WORKOUTS)?.id, 'p1', '待完成计划仍应保留');

  // 即使 routeCompleted（partial 不为 true），只要 workoutCompleted === false 也不算完成计划
  assert.equal(isPlanRideCompleted({ workoutCompleted: false, samples: Array(3600).fill({ power: 180 }) }, 3600), false);
  // 显式完成课表（即使路线未骑完 partial: true）算完成计划
  const wkDone = { ...shortAbort, id: 'r-done', workoutCompleted: true };
  wk = planWeek({ monday, plans, rides: [wkDone], library: BUILTIN_WORKOUTS, ftpHistory: [], ftp: 200 });
  assert.equal(wk.days[6].items[0].ride?.id, 'r-done');
  assert.equal(pendingPlanFor('2026-12-06', plans, [wkDone], BUILTIN_WORKOUTS), null);

  // 旧记录无 workoutCompleted 且 partial: true：低于 80% 不算，>= 80% 算
  assert.equal(isPlanRideCompleted({ partial: true, samples: Array(1000).fill({ power: 180 }) }, 3600), false);
  assert.equal(isPlanRideCompleted({ partial: true, samples: Array(2900).fill({ power: 180 }) }, 3600), true);

  // clearRideLoadCache 使缓存失效
  const recA = { id: 'same', ftp: 200, samples: Array.from({ length: 60 }, () => ({ power: 200 })) };
  const recB = { id: 'same', ftp: 200, samples: Array.from({ length: 60 }, () => ({ power: 300 })) };
  const l1 = rideLoad(recA, 200);
  clearRideLoadCache();
  const l2 = rideLoad(recB, 200);
  assert.ok(l2.np > l1.np, '清缓存后同 ID 新记录应重新计算 NP');
});

test('P1 ZWO 单引号属性与实体单遍反转义 + importBackup schema 校验', async () => {
  const { validateBackup } = await import('../js/store.js');
  const zwo = `<workout_file><name>&amp;lt;Single&amp;gt;</name><workout>
    <SteadyState Duration='300' Power='0.85' Cadence='92'/>
    <FreeRide Duration='60'/>
  </workout></workout_file>`;
  const parsed = importWorkoutFile('single.zwo', zwo);
  assert.equal(parsed.name, '&lt;Single&gt;');
  assert.equal(parsed.steps.length, 2);
  assert.deepEqual([parsed.steps[0].dur, parsed.steps[0].a, parsed.steps[0].cad], [300, 85, [92, 92]]);

  // validateBackup：合法项保留、异常项剔除计数、设置按白名单钳制、非法 schema 报错
  assert.throws(() => validateBackup({ schema: 'bad/1' }), /有效的 VeloRealm 备份/);
  assert.throws(() => validateBackup({ schema: 'velorealm.backup/1', rides: 'not-array' }), /格式无效/);
  const clean = validateBackup({
    schema: 'velorealm.backup/1',
    settings: { ftp: 9999, difficulty: -20, basemap: 'evil', camera: 'chase', terrain: true, unknownKey: 'x', ftpHistory: [{ date: '2026-12-01', ftp: 250 }, { date: 'bad', ftp: 250 }] },
    routes: [
      { id: 'r1', name: 'OK', summary: { length_m: 1000, gain_m: 20 }, points: { fields: ['d', 'lat', 'lon', 'ele', 'grade'], data: [[0, 40, 116, 50, 0], [1000, 40.01, 116, 70, 2]] } },
      { id: 'bad-route', name: 'Missing points' },
    ],
    workouts: [
      { id: 'w1', name: 'OK', steps: [{ dur: 60, kind: 'fixed', a: 90, b: 90 }, { dur: 30, kind: 'free', a: null, b: null }] },
      { id: 'w2', name: 'Zero dur', steps: [{ dur: 0, kind: 'fixed', a: 90, b: 90 }] },
      { id: 'w3', name: 'Bad target', steps: [{ dur: 60, kind: 'fixed', a: '<script>', b: 90 }] },
    ],
    plans: [
      { id: 'p1', date: '2026-12-08', workoutId: 'w1' },
      { id: 'p2', date: '2026/12/08', workoutId: 'w1' },
    ],
    rides: [
      {
        id: 'h1', routeId: 'r1', routeName: 'OK', startWall: '2026-12-08T08:00:00Z', elapsed: 60, dist: 500, ftp: 220,
        workout: { id: 'w1', name: 'OK', scale: 1, steps: [{ label: '热身', dur: 60, watts: [180, 180] }, { label: '自由', dur: 30, watts: null }] },
        samples: [{ t: 0, d: 0, lat: 40, lon: 116, ele: 50 }],
      },
      { id: 'h2', routeId: 'r1', routeName: 'Bad', startWall: 'not-a-date', elapsed: 60, dist: 500, samples: [] },
      { id: 'h3', routeId: 'r1', routeName: 'XSS FTP', startWall: '2026-12-08T08:10:00Z', elapsed: 60, dist: 500, ftp: '200"><img src=x onerror=alert(1)>', samples: [] },
      {
        id: 'h4', routeId: 'r1', routeName: 'XSS Watts', startWall: '2026-12-08T08:20:00Z', elapsed: 60, dist: 500, ftp: 200,
        workout: { id: 'w1', name: 'Evil', steps: [{ label: 'S', dur: 60, watts: ['<img src=x onerror=1>', 200] }] },
        samples: [],
      },
    ],
  });
  assert.equal(clean.routes.length, 1); assert.equal(clean.skipped.routes, 1);
  assert.equal(clean.workouts.length, 1); assert.equal(clean.skipped.workouts, 2);
  assert.equal(clean.plans.length, 1); assert.equal(clean.skipped.plans, 1);
  assert.equal(clean.rides.length, 1); assert.equal(clean.skipped.rides, 3);
  assert.equal(clean.settings.ftp, 600);
  assert.equal(clean.settings.difficulty, 0);
  assert.equal(clean.settings.basemap, undefined);
  assert.equal(clean.settings.unknownKey, undefined);
  assert.equal(clean.settings.camera, 'chase');
  assert.deepEqual(clean.settings.ftpHistory, [{ date: '2026-12-01', ftp: 250 }]);
});

test('查看已结束课表优先读取原历史，保留完成状态、当时的 FTP 和目标瓦数', async () => {
  const { readFinishedRecord } = await import('../js/history.js');
  const { isPlanRideCompleted } = await import('../js/plan.js');
  const rec = { workoutCompleted: false, partial: true, ftp: 210, workout: { steps: [{ watts: [190, 210] }] } };
  const snap = { routeId: 'climb', startWall: '2020-01-01T00:00:00.000Z', workout: { done: true } };
  const read = async (key) => {
    assert.equal(key, 'climb|2020-01-01T00:00:00.000Z');
    return rec;
  };
  const fallback = () => { throw new Error('unexpected recovery'); };
  assert.equal(await readFinishedRecord(snap, read, fallback), rec);
  assert.equal(isPlanRideCompleted(rec), false);
  assert.equal(await readFinishedRecord({ ...snap, finishedRecord: rec }, async () => undefined, fallback), rec);
  assert.deepEqual(await readFinishedRecord(snap, async () => undefined, () => ({ partial: true })), { partial: true });
  const unavailable = async () => { throw Error('read failed'); };
  assert.equal(await readFinishedRecord({ ...snap, finishedRecord: rec }, unavailable, fallback), rec);
  await assert.rejects(readFinishedRecord(snap, unavailable, fallback), /read failed/);
});

test('FIT local_timestamp uses the original ride offset independently of the export timezone', () => {
  const sample = { t: 0, d: 0, lat: 0, lon: 0, ele: 0, power: 100, cadence: 80, speed: 0 };
  const ride = { startWall: new Date('2023-01-01T12:00:00Z'), elapsed: 1, dist: 0, energyJ: 100, samples: [sample], utcOffsetMinutes: 480 };
  const prior = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Shanghai';
    const first = rideToFit(ride);
    const legacy = { ...ride };
    delete legacy.utcOffsetMinutes;
    const unknownOffset = rideToFit(legacy);
    const activity = walkFit(unknownOffset).find((m) => m.global === 34);
    assert.equal(activity.fields[5], 0xffffffff); // optional FIT local timestamp is unknown
    assert.equal(activity.fields[253], Math.floor(ride.startWall.getTime() / 1000) + ride.elapsed - 631065600);
    process.env.TZ = 'America/Los_Angeles';
    assert.deepEqual(rideToFit(ride), first);
    assert.deepEqual(rideToFit(legacy), unknownOffset);
    assert.notDeepEqual(rideToFit({ ...ride, utcOffsetMinutes: -480 }), first);
  } finally {
    if (prior === undefined) delete process.env.TZ;
    else process.env.TZ = prior;
  }
});
