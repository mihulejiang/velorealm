import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  blocksToText, combineWorkoutParts, completedWorkout, convertBlockUnit, makeWorkout,
  importWorkoutFile, parseWorkoutText, resolveWorkoutPart, timeline, workoutAt,
} from '../js/workout.js';
import { aggregateRides, compliance } from '../js/analysis.js';
import { isPlanRideCompleted, pendingPlanFor, planWeek, weekStart } from '../js/plan.js';
import { buildAiContext } from '../js/ai-export.js';

const workout = makeWorkout({ id: 'one', name: 'A', text: '- 1m 75%\n- 30s 110%\n- 2m freeride' });
const library = [workout];
const date = '2026-12-08';
const plans = [{ id: 'p1', date, workoutId: 'one' }, { id: 'p2', date, workoutId: 'one' }];
const ride = {
  id: 'r1', startWall: date + 'T12:00:00', routeName: 'private-test-route', samples: [{ power: 200 }],
  workout, workoutCompleted: true, elapsed: 1,
};

test('积木稳态、斜坡、间歇组按 FTP 换算，瓦数文本可往返，超范围不改变原值', () => {
  const steady = convertBlockUnit({ type: 'steady', unit: 'pct', pct: 85, dur: 60 }, 'w', 250);
  assert.equal(steady.pct, 213);
  const ramp = convertBlockUnit({ type: 'ramp', unit: 'pct', a: 45, b: 65, dur: 60 }, 'w', 200);
  assert.deepEqual([ramp.a, ramp.b], [90, 130]);
  const work = { type: 'intervals', unit: 'w', reps: 2, onPct: 210, offPct: 90, onDur: 30, offDur: 60 };
  const pair = convertBlockUnit(work, 'pct', 200);
  assert.deepEqual([pair.onPct, pair.offPct], [105, 45]);
  assert.deepEqual(convertBlockUnit(pair, 'w', 200), work);
  const { steps, errors } = parseWorkoutText(blocksToText([steady, ramp, pair]));
  assert.deepEqual(errors, []);
  assert.deepEqual(steps.map((s) => s.a), [213, 90, 105, 45, 105, 45]);
  assert.throws(() => convertBlockUnit(work, 'pct', 50));
  assert.equal(work.onPct, 210);
});

test('损坏的导入步骤标明源文件行号，不拼接错误前后的步骤', () => {
  const zwo = '<workout_file>\n<workout>\n<SteadyState Duration="60" Power="0.5"/>\n<Warmup Duration="90" PowerLow="bad" PowerHigh="0.7"/>\n</workout>\n</workout_file>';
  assert.throws(() => importWorkoutFile('ride.zwo', zwo), /第 4 行/);
  const erg = '[COURSE DATA]\n0 150\n1 incorrect\n5 200\n[END COURSE DATA]';
  assert.throws(() => importWorkoutFile('ride.erg', erg), /第 3 行/);
  assert.throws(() => importWorkoutFile('ride.mrc', erg), /第 3 行/);
  assert.throws(() => importWorkoutFile('ride.txt', '- 1m 50%\n- 1m oops'), /第 2 行/);
});

test('调强度只改变当前及以后目标，复盘从实际记录提取区间和均值', () => {
  const tl = timeline(workout);
  const wk = { workout, tl, scale: 1.1, varied: true };
  const samples = [
    { st: 0, tw: workoutAt(tl, 20, 200).watts, power: 150 },
    { st: 1, tw: workoutAt(tl, 61, 200).watts, power: 220 },
    { st: 1, tw: workoutAt(tl, 62, 200, 1.1).watts, power: 242 },
  ];
  const part = resolveWorkoutPart(wk, samples, 260);
  assert.equal(part.scale, null);
  assert.deepEqual(part.steps.map((s) => s.watts), [[150, 150], [220, 242], null]);
  const rows = compliance(samples, part.steps);
  assert.equal(rows[1].targetAvg, 231);
  assert.equal(rows[1].ratio, 1);
});

test('中途换课或取消保留已执行步骤，后续课表的序号互不混淆', () => {
  const samples = [{ st: 0, tw: 150, power: 150 }, { st: 1, tw: 220, power: 200 }];
  const first = { workout, tl: timeline(workout), scale: 1 };
  const old = resolveWorkoutPart(first, samples, 200, true);
  assert.equal(old.steps.length, 2);
  assert.equal(old.steps[1].dur, 1);
  assert.equal(old.steps[1].plannedSec, 30);
  assert.equal(combineWorkoutParts([old, null]), old);
  const next = makeWorkout({ id: 'two', name: 'B', text: '- 1m 50%' });
  const second = { workout: next, tl: timeline(next), scale: 1, offset: old.steps.length };
  assert.equal(resolveWorkoutPart(second, samples, 200, true), null);
  samples.push({ st: second.offset, tw: 100, power: 102 });
  const record = combineWorkoutParts([old, resolveWorkoutPart(second, samples, 200)]);
  assert.equal(record.id, 'two');
  assert.deepEqual(record.steps.map((s) => s.watts), [[150, 150], [220, 220], [100, 100]]);
  assert.deepEqual(compliance(samples, record.steps).map((r) => r.power), [150, 200, 102]);
});

test('跳过步骤不标记为已完成，包括延长后再跳过和恢复旧快照', () => {
  assert.equal(completedWorkout({ done: false }), false);
  assert.equal(completedWorkout({ done: true, adjust: { 1: -3 } }), false);
  assert.equal(completedWorkout({ done: true, adjust: { 1: 8 }, skipped: true }), false);
  assert.equal(completedWorkout({ done: true, adjust: { 1: 60 } }), true);
});

test('同日重复计划每次骑行只匹配一份，日历和自动选择一致', () => {
  const rendered = planWeek({ monday: weekStart(date), plans, rides: [ride], library, ftpHistory: [], ftp: 200 });
  assert.equal(rendered.totals.doneN, 1);
  assert.equal(pendingPlanFor(date, plans, [ride], library).id, 'p2');
  assert.equal(pendingPlanFor(date, [plans[0], { ...plans[1], linkedRideId: ride.id }], [ride], library).id, 'p1');
});

test('模拟记录不进入周计划、正式累计、AI 文本和手动关联', () => {
  const simulated = { ...ride, simulated: true };
  const linked = [{ ...plans[0], linkedRideId: ride.id }];
  assert.equal(isPlanRideCompleted(simulated), false);
  assert.equal(pendingPlanFor(date, linked, [simulated], library).id, 'p1');
  const rendered = planWeek({ monday: weekStart(date), plans: linked, rides: [simulated], library, ftpHistory: [], ftp: 200 });
  assert.equal(rendered.totals.doneN, 0);
  assert.equal(aggregateRides([simulated]).total.count, 0);
  const text = buildAiContext({ athlete: { ftp: 200, riderKg: 65 }, ride: simulated, recent: [simulated] });
  assert.doesNotMatch(text, /private-test-route/);
});
