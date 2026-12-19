import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Ride, Route } from '../js/ride.js';
import { LiveMetricsTracker, rideStats } from '../js/stats.js';
import { historyRecord, bests } from '../js/history.js';
import { rideToFit } from '../js/fit.js';

for (const id of ['jietaisi', 'shisanling']) {
  test(`两小时加速骑行 · ${id} · 续骑、断点恢复、实时负荷与导出`, () => {
    const route = new Route(JSON.parse(readFileSync(new URL(`../../routes/${id}/route.json`, import.meta.url))));
    let ride = new Ride(route);
    const live = new LiveMetricsTracker();
    for (let sec = 0; sec < 7200; sec++) {
      if (sec === 3600) {
        const snapshot = structuredClone(ride.snapshot());
        ride = Ride.restore(route, snapshot);
        live.reset();
      }
      ride.continueAfterEnd = true;
      ride.setInput({ power: 175 + (sec % 100), cadence: 85 + sec % 12, heartRate: 130 }, true);
      const last = ride.dist;
      for (let step = 0; step < 10; step++) ride.update(0.1);
      assert.ok(Number.isFinite(ride.dist) && ride.dist >= last);
      live.update(ride.samples);
    }
    assert.equal(ride.extended, true);
    assert.equal(ride.finishNow(), true);
    assert.ok(Math.abs(ride.elapsed - 7200) < 1e-5);
    assert.ok(Math.abs(ride.samples.length - 7200) <= 1);
    const stats = rideStats(ride.samples, 200);
    const result = live.update(ride.samples);
    assert.ok(Math.abs(stats.tss - result.tss) < 1e-6);
    assert.ok(Math.abs(stats.np - result.np) < 1e-6);
    assert.equal(live.ring.length, 30);
    const rec = historyRecord(ride, id, route.name);
    assert.equal(rec.simulated, true);
    assert.equal(bests([rec]).best, null);
    assert.ok(rideToFit(ride, { ftp: 200 }).byteLength > 7200);
    assert.match(ride.toTcx(), /<TrainingCenterDatabase/);
  });
}
