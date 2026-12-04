// 骑行历史：完赛记录、个人最好成绩、幽灵骑手（按用时回放最好那次的位置）。纯函数，不依赖 DOM。

/** 完赛后生成历史记录；id 由路线与出发时间决定，重复保存（如恢复后再次完赛）只会覆盖 */
export function historyRecord(ride, routeKey, routeName) {
  const segments = {};
  for (const s of ride.route.segments) {
    const r = s.timed && ride.segmentResult(s.id);
    if (r?.done) segments[s.id] = r.time;
  }
  const startWall = (ride.startWall ?? new Date()).toISOString();
  let gain = 0;
  for (let i = 1; i < ride.samples.length; i++) gain += Math.max(0, ride.samples[i].ele - ride.samples[i - 1].ele);
  return {
    id: `${routeKey}|${startWall}`, routeId: routeKey, routeName, startWall,
    elapsed: ride.elapsed, moving: ride.moving, dist: ride.dist, avgPower: ride.avgPower, energyJ: ride.energyJ, gain,
    rider: ride.rider, segments, samples: ride.samples,
  };
}

/** 个人最好：整条路线最快一次，以及各计时段最快用时 */
export function bests(records) {
  let best = null;
  const seg = {};
  for (const r of records) {
    if (!best || r.elapsed < best.elapsed) best = r;
    for (const [id, t] of Object.entries(r.segments || {})) if (!(seg[id] <= t)) seg[id] = t;
  }
  return { best, seg };
}

/** 幽灵骑手：按记录点（t 递增、d 不减）插值 */
export class Ghost {
  constructor(samples) {
    this.t = samples.map((s) => s.t);
    this.d = samples.map((s) => s.d);
    this.end = this.t.at(-1) ?? 0;
  }
  static interp(xs, ys, x) {
    const n = xs.length;
    if (!n) return 0;
    if (x <= xs[0]) return ys[0];
    if (x >= xs[n - 1]) return ys[n - 1];
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xs[m] <= x) lo = m; else hi = m; }
    const span = xs[hi] - xs[lo];
    return span > 0 ? ys[lo] + ((ys[hi] - ys[lo]) * (x - xs[lo])) / span : ys[hi];
  }
  /** 幽灵在用时 t 时骑到的距离 */
  distAt(t) { return Ghost.interp(this.t, this.d, t); }
  /** 幽灵到达距离 d 时的用时（原地停顿时取离开的时刻） */
  timeAt(d) { return Ghost.interp(this.d, this.t, d); }
  /** 与幽灵的时间差（秒）：正数表示落后 */
  gap(dist, elapsed) { return elapsed - this.timeAt(dist); }
}
