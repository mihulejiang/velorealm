import test from 'node:test';
import assert from 'node:assert/strict';
import { Ride, Route } from '../js/ride.js';
import { bests, historyRecord, recordRouteElapsed } from '../js/history.js';
import { FtmsTrainer, RideInputs, SimulatedTrainer, TrainerFeedback, releaseTrainerLoad } from '../js/devices.js';

const route = new Route({
  id: 'test', name: 'Test',
  points: { fields: ['d', 'lat', 'lon', 'ele', 'grade'], data: [[0, 30, 120, 0, 0], [1000, 30.01, 120, 0, 0]] },
});

test('功率、踏频、心率独立失效，切回最新备用值，不因速度包继续使用过期功率', () => {
  const input = new RideInputs();
  input.update('pm', { power: 210, cadence: 80 }, 100);
  input.update('csc', { cadence: 90 }, 100);
  input.update('hr', { heartRate: 150 }, 100);
  input.update('ftms', { power: 160, cadence: 70, heartRate: 135 }, 2850);
  input.update('pm', { speedKmh: 12 }, 3000);
  assert.equal(input.read(3000).power.kind, 'pm');
  assert.equal(input.read(3000).cadence.kind, 'csc');
  assert.equal(input.read(3000).hr.kind, 'hr');
  assert.equal(input.read(3101).power.value, 160);
  assert.equal(input.read(3601).cadence.value, 70);
  assert.equal(input.read(5101).hr.value, 135);
  input.update('ftms', { speedKmh: 21 }, 5700);
  assert.equal(input.read(5900).power, null);
  assert.equal(input.read(7900).cadence, null);
  assert.equal(input.read(7900).hr, null);
});

test('重连期间立即剔除掉线源，收到新值前不复活旧数据', () => {
  const input = new RideInputs();
  input.update('ftms', { power: 200, heartRate: 140 }, 0);
  input.update('pm', { power: 230 }, 10);
  input.update('hr', { heartRate: 149 }, 10);
  input.disconnect('pm');
  input.disconnect('hr');
  input.update('pm', { cadence: 88 }, 20);
  assert.equal(input.read(20).power.value, 200);
  assert.equal(input.read(20).hr.value, 140);
  input.disconnect('ftms');
  assert.equal(input.read(21).power, null);
  assert.equal(input.read(21).hr, null);
  input.update('pm', { power: 170 }, 25);
  assert.equal(input.read(25).power.value, 170);
});

test('真机重开先等停踩，切换路线不会绕过停踩，重新踩踏立即生效', () => {
  const input = new RideInputs();
  input.update('ftms', { power: 160 }, 10);
  input.reset(true, 20);
  input.update('ftms', { power: 120 }, 30);
  assert.equal(input.read(30).power, null);
  input.reset(false, 40);
  input.update('ftms', { power: 80 }, 45);
  assert.equal(input.read(45).power, null);
  input.update('ftms', { power: 0 }, 50);
  assert.equal(input.read(50).power.value, 0);
  input.update('ftms', { power: 100 }, 60);
  assert.equal(input.read(60).power.value, 100);
});

test('模拟初始 0 W 优先于功率计，不会自行起骑，停踩后 ERG 不自行恢复', async () => {
  const input = new RideInputs(), sim = new SimulatedTrainer(), ride = new Ride(route);
  input.update('pm', { power: 123 }, 0);
  sim.addEventListener('data', e => input.update('sim', e.detail, 10));
  sim.tick();
  const power = input.read(10).power;
  assert.equal(power.kind, 'sim');
  assert.equal(power.value, 0);
  ride.setInput({ power: power.value }, true);
  ride.update(.1);
  assert.equal(ride.started, false);
  assert.equal(ride.simulated, false);
  sim.adjust(200);
  await sim.setTargetPower(160);
  assert.equal(sim.targetWatts, 160);
  sim.adjust(-160);
  await sim.setTargetPower(220);
  assert.equal(sim.targetWatts, 0);
  input.disconnect('sim');
  assert.equal(input.read(15).power.value, 123);
});

test('仅对当前指令的正回执展示实际控制值，旧连接和超时不得确认', async () => {
  const feedback = new TrainerFeedback();
  const trainer = new FtmsTrainer();
  trainer.powerRange = { min: 50, max: 500, step: 10 };
  trainer.command = async () => ({ ok: true });
  let complete;
  const old = feedback.send('erg:100', () => new Promise(resolve => { complete = resolve; }), () => true);
  assert.equal(feedback.confirmed, null);
  feedback.reset();
  await feedback.send('erg:625', () => trainer.setTargetPower(625), () => true);
  complete({ ok: true });
  assert.equal(await old, null);
  assert.deepEqual(feedback.confirmed, { key: 'erg:625', watts: 500 });
  await feedback.send('erg:200', () => null, () => true);
  assert.equal(feedback.confirmed, null);
  assert.equal(feedback.failed, true);
  assert.equal(await feedback.send('res:2', () => ({ ok: true }), () => false), null);
  assert.equal(feedback.confirmed, null);
});

test('取消控制指令后，队列或控制权重试不能把旧目标写回骑行台', async () => {
  const trainer = new FtmsTrainer();
  trainer.cp = {};
  trainer.state = 'connected';
  let current = true;
  const writes = [];
  trainer.send = async bytes => {
    writes.push(bytes[0]);
    if (bytes[0] === 0) { current = false; return { ok: true }; }
    return { ok: false, result: 0x05 };
  };
  const first = trainer.setTargetPower(170, () => current);
  const queued = trainer.setTargetPower(200, () => current);
  await Promise.all([first, queued]);
  assert.deepEqual(writes, [0x05, 0x00]);
});

test('仅支持固定阻力时按最低挡卸力，途中断线的成功回执也不计为确认', async () => {
  const trainer = {
    state: 'connected',
    features: { simulation: false, powerTarget: false, resistanceTarget: true },
    resistanceRange: { min: 2.5, step: 0.5, max: 50 },
    setTargetResistance: async level => ({ ok: level === 2.5 }),
  };
  assert.deepEqual(await releaseTrainerLoad(trainer, .004, () => true), { level: 2.5 });
  trainer.setTargetResistance = async () => { trainer.state = 'disconnected'; return { ok: true }; };
  assert.equal(await releaseTrainerLoad(trainer, .004, () => true), null);
});

test('混合骑行的模拟标记随存档和记录保留，排除路线和分段最好成绩', () => {
  const ride = new Ride(route);
  ride.setInput({ power: 100 });
  ride.update(1);
  ride.setInput({ power: 250 }, true);
  ride.update(1);
  const restored = Ride.restore(route, ride.snapshot());
  restored.setInput({ power: 100 });
  restored.update(1);
  restored.finishNow();
  const rec = historyRecord(restored, route.id, route.name);
  assert.equal(rec.simulated, true);
  assert.equal(recordRouteElapsed(rec), null);
  assert.match(restored.toTcx(), /模拟试骑|simulated ride/);
  rec.segments = { A: 2 };
  const legacy = { elapsed: 300, segments: { A: 100 } };
  assert.deepEqual(bests([rec, legacy]), { best: legacy, bestTime: 300, seg: { A: 100 } });
  const early = new Ride(route);
  early.setInput({ power: 100 });
  early.update(.1);
  early.setInput({ power: 200 }, true);
  early.finishNow();
  assert.equal(early.simulated, true);
});
