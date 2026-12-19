// 骑行状态：路线定位、物理推进、骑行台坡度、分段计时、1 Hz 记录与 TCX 导出。
import { step, DEFAULTS } from './physics.js';
import { t } from './i18n.js';

export const TRAINER_GRADE_MIN = -10;
export const TRAINER_GRADE_MAX = 20;
export const AUTO_PAUSE_SPEED = 0.5; // m/s，约 1.8 km/h

export class Route {
  constructor(json) {
    this.json = json;
    this.id = json.id;
    this.name = json.name;
    const f = json.points.fields;
    const idx = (k) => f.indexOf(k);
    const [iD, iLat, iLon, iEle, iG] = ['d', 'lat', 'lon', 'ele', 'grade'].map(idx);
    const data = json.points.data;
    this.d = data.map((r) => r[iD]);
    this.lat = data.map((r) => r[iLat]);
    this.lon = data.map((r) => r[iLon]);
    this.ele = data.map((r) => r[iEle]);
    this.grade = data.map((r) => r[iG]);
    this.length = this.d[this.d.length - 1];
    this.segments = json.segments || [];
    this.isLoop = isLoopRoute(json);
  }

  /** 距离 d 处的插值：{lat, lon, ele, grade, i} */
  at(dist) {
    const d = this.d;
    const x = Math.max(0, Math.min(this.length, dist));
    let lo = 0, hi = d.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (d[mid] <= x) lo = mid; else hi = mid;
    }
    const t = d[hi] > d[lo] ? (x - d[lo]) / (d[hi] - d[lo]) : 0;
    const lerp = (a) => a[lo] + (a[hi] - a[lo]) * t;
    return { lat: lerp(this.lat), lon: lerp(this.lon), ele: lerp(this.ele), grade: lerp(this.grade), i: lo };
  }

  /**
   * 映射任意累计距离到路线位置（用于课表比路线长时的无缝续骑）：
   * 环线按圈取模循环；单向线在终点折返（三角波），坡度随方向取反，避免地图瞬移。
   */
  atTrack(dist) {
    const L = this.length;
    if (!(L > 0) || dist <= L) return { ...this.at(dist), routeDist: Math.max(0, Math.min(L, dist)), dir: 1 };
    if (this.isLoop) {
      const m = dist % L;
      return { ...this.at(m), routeDist: m, dir: 1 };
    }
    const leg = Math.floor(dist / L);
    const rem = dist - leg * L;
    const dir = leg % 2 === 0 ? 1 : -1;
    const routeDist = dir === 1 ? rem : L - rem;
    const p = this.at(routeDist);
    return { ...p, grade: dir === 1 ? p.grade : -p.grade, routeDist, dir };
  }
}

/** 环线：类型为 loop，或起终点相距 150 m 以内 */
export function isLoopRoute(json) {
  const f = json.points.fields, data = json.points.data;
  const iLat = f.indexOf('lat'), iLon = f.indexOf('lon');
  const a = data[0], b = data[data.length - 1];
  const dy = (b[iLat] - a[iLat]) * 111320, dx = (b[iLon] - a[iLon]) * 111320 * Math.cos((a[iLat] * Math.PI) / 180);
  return json.type === 'loop' || Math.hypot(dx, dy) < 150;
}

/**
 * 环线重复 n 圈：点位按圈接续（后续每圈去掉与上一圈终点重合的首点），
 * 原有分段按圈复制；整圈只有一个分段时直接命名为“第 k 圈”。id 变为 `<id>@<n>`。
 */
export function repeatRouteJson(json, n) {
  if (!(n > 1)) return json;
  const f = json.points.fields, iD = f.indexOf('d');
  const data = json.points.data, L = data[data.length - 1][iD];
  const out = [];
  for (let k = 0; k < n; k++) {
    for (let i = k ? 1 : 0; i < data.length; i++) {
      const row = data[i].slice();
      row[iD] = Math.round((row[iD] + k * L) * 10) / 10;
      out.push(row);
    }
  }
  const segs = json.segments || [];
  const whole = segs.length === 1 && segs[0].start_m <= 1 && segs[0].end_m >= L - 1;
  const segments = [];
  for (let k = 0; k < n; k++) {
    for (const s of segs) {
      segments.push({ ...s, id: `${s.id}${k + 1}`, name: whole ? t`第 ${k + 1} 圈` : t`第 ${k + 1} 圈 · ${s.name}`,
        start_m: s.start_m + k * L, end_m: s.end_m + k * L });
    }
  }
  return { ...json, id: `${json.id}@${n}`, base_id: json.id, laps: n, name: t`${json.name} ×${n} 圈`,
    points: { ...json.points, data: out }, segments };
}

/**
 * 发给骑行台的坡度：实际坡度 × 难度系数（下坡再乘下坡系数），限制在骑行台常见范围内。
 * 下坡系数 0 表示下坡时骑行台按平路给阻力（部分骑行台不支持负坡度或下坡体感过空）。
 */
export function trainerGrade(realGrade, difficulty, descent = 1) {
  const g = realGrade * difficulty * (realGrade < 0 ? descent : 1);
  return Math.max(TRAINER_GRADE_MIN, Math.min(TRAINER_GRADE_MAX, Math.round(g * 10) / 10)) + 0; // + 0：把 -0 规整为 0
}

/** 功率区间（Coggan 7 区，按 FTP 百分比） */
export const POWER_ZONES = [
  { z: 1, name: t`恢复`, max: 0.55, color: '#9ca3af' },
  { z: 2, name: t`耐力`, max: 0.75, color: '#378add' },
  { z: 3, name: t`节奏`, max: 0.90, color: '#22c55e' },
  { z: 4, name: t`阈值`, max: 1.05, color: '#eab308' },
  { z: 5, name: t`最大摄氧`, max: 1.20, color: '#f97316' },
  { z: 6, name: t`无氧`, max: 1.50, color: '#ef4444' },
  { z: 7, name: t`神经肌肉`, max: Infinity, color: '#a855f7' },
];
export function powerZone(watts, ftp) {
  if (!(ftp > 0) || !(watts > 0)) return null;
  const r = watts / ftp;
  return POWER_ZONES.find((z) => r <= z.max);
}

/**
 * 功率滑动平滑器（码表常用 3 秒平均）：消除个位数剧烈跳动，同时不影响底层物理与 1 Hz 记录。
 * 停踩归零超过 1.5 s 直接显示 0，避免数字拖尾。
 */
export class PowerSmoother {
  constructor(windowMs = 3000) {
    this.windowMs = windowMs;
    this.buf = []; // { t, w }
    this.zeroSince = null;
  }
  reset() { this.buf = []; this.zeroSince = null; }
  push(watts, nowMs) {
    const w = Math.max(0, Number(watts) || 0);
    if (w > 0) this.zeroSince = null;
    else if (this.zeroSince == null) this.zeroSince = nowMs;
    this.buf.push({ t: nowMs, w });
    this.prune(nowMs);
  }
  prune(nowMs) {
    const cutoff = nowMs - Math.max(100, this.windowMs);
    while (this.buf.length > 1 && this.buf[0].t < cutoff) this.buf.shift();
  }
  value(nowMs) {
    this.prune(nowMs);
    if (!this.buf.length) return 0;
    if (this.windowMs <= 0) return this.buf.at(-1).w;
    // 连续 0 W 持续满 1.5 s 才快速归零，避免 1 Hz 骑行台单个 0 W 包被过早归零
    if (this.zeroSince != null && this.buf.at(-1).w === 0 && nowMs - this.zeroSince >= 1500) return 0;
    let sum = 0;
    for (const x of this.buf) sum += x.w;
    return sum / this.buf.length;
  }
}

/**
 * 计算前方 count 段（默认 10 × 100 m = 1 km）的平均坡度。
 * 续骑模式沿 atTrack 采样（环线绕圈、单向线折返）；普通模式越出路线边界返回 null（不计入均值）。
 */
export function aheadGrades(route, dist, continueAfterEnd = false, count = 10, stepM = 100) {
  const out = [];
  if (!route || !(route.length > 0)) return Array.from({ length: count }, () => null);
  if (continueAfterEnd || dist > route.length) {
    const sub = 5;
    const subStep = stepM / sub;
    for (let k = 0; k < count; k++) {
      let gSum = 0;
      for (let j = 0; j < sub; j++) gSum += route.atTrack(dist + k * stepM + (j + 0.5) * subStep).grade;
      out.push(gSum / sub);
    }
    return out;
  }
  const trk = route.atTrack(dist);
  for (let k = 0; k < count; k++) {
    const a = trk.routeDist + k * stepM * trk.dir;
    if ((trk.dir > 0 && a >= route.length) || (trk.dir < 0 && a <= 0)) { out.push(null); continue; }
    const b = trk.dir > 0 ? Math.min(route.length, a + stepM) : Math.max(0, a - stepM);
    const span = Math.abs(b - a);
    if (span < 5) { out.push(null); continue; }
    out.push(((route.at(b).ele - route.at(a).ele) / span) * 100);
  }
  return out;
}

/** 判断当前是否处于 ERG 低踏频螺旋死锁风险态（高目标功率下踏频持续过低且输出明显掉出目标） */
export function isErgLowCadenceSpiral({
  cadence = null,
  power = null,
  targetWatts = 0,
  lowCadenceRpm = 42,
  highTargetWatts = 120,
  powerDeficitRatio = 0.75,
} = {}) {
  if (!(targetWatts >= highTargetWatts)) return false;
  if (!(cadence > 0 && cadence < lowCadenceRpm)) return false;
  if (power == null) return true;
  return power < targetWatts * powerDeficitRatio;
}

/**
 * ERG 防锁死保护（螺旋死锁）：
 * - 暂停、自动暂停、未出发、数据超时或踏频归零超 3 s 时卸力保护；
 * - 目标功率较高且持续超低踏频（默认 < 42 rpm 且实际功率低于目标 75%）满 5 s 时触发卸力保护。
 */
export function shouldSuspendErg({
  paused = false,
  autoPaused = false,
  started = false,
  dataAgeMs = 0,
  zeroCadenceMs = 0,
  lowCadenceMs = 0,
  targetWatts = 0,
  power = null,
  cadence = null,
  lowCadenceRpm = 42,
  lowCadenceTriggerMs = 5000,
  highTargetWatts = 120,
  powerDeficitRatio = 0.75,
} = {}) {
  if (paused || autoPaused || !started) return true;
  if (dataAgeMs > 3000 || zeroCadenceMs > 3000) return true;
  if (lowCadenceMs >= lowCadenceTriggerMs) {
    if (targetWatts > 0) {
      if (isErgLowCadenceSpiral({ cadence, power, targetWatts, lowCadenceRpm, highTargetWatts, powerDeficitRatio })) return true;
    } else if (cadence == null || (cadence > 0 && cadence < lowCadenceRpm)) {
      return true;
    }
  }
  return false;
}

/** ERG 恢复软斜坡起始功率：从较低基线拉起，避免解除暂停/卸力后瞬间砸回 100% 目标瓦数 */
export function ergRampStartWatts(currentPower, targetWatts) {
  const tgt = Math.max(0, Math.round(Number(targetWatts) || 0));
  const cur = Math.max(0, Number(currentPower) || 0);
  return Math.min(tgt, Math.round(Math.max(60, Math.min(cur, tgt * 0.5))));
}

/** 计算 ERG 软斜坡恢复（默认 4 s 线性拉升）在 elapsedMs 时的目标功率 */
export function computeErgRampTarget({ targetWatts, startWatts, elapsedMs = 0, rampMs = 4000 } = {}) {
  const tgt = Math.max(0, Math.round(Number(targetWatts) || 0));
  const base = Math.min(tgt, Math.max(0, Math.round(Number(startWatts) || 0)));
  if (!(rampMs > 0) || elapsedMs >= rampMs || base >= tgt) {
    return { watts: tgt, ramping: false, progress: 1 };
  }
  const progress = Math.max(0, Math.min(1, elapsedMs / rampMs));
  const watts = Math.round(base + (tgt - base) * progress);
  return { watts, ramping: true, progress };
}

const escapeXml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

export class Ride {
  constructor(route, rider = {}) {
    this.route = route;
    this.rider = { ...DEFAULTS, ...rider };
    this.dist = 0;
    this.speed = 0; // m/s
    this.moving = 0; // 移动时间 s
    this.elapsed = 0;
    this.wallElapsed = 0; // 含自动暂停/手动暂停在内的挂钟总耗时 s
    this.started = false;
    this.finished = false;
    this.routeCompleted = false; // 是否已至少骑完一次路线
    this.routeFinishElapsed = null; // 首次通过路线终点时的用时（s），供 PB 比较
    this.extended = false; // 已在续骑模式下越过终点，之后不再自动结束或截断距离
    this.continueAfterEnd = false; // 课表未结束时，到达路线终点不强制完赛而是无缝续骑
    this.eleGain = 0; // 累计爬升（含续骑阶段）
    this.startWall = null;
    this.endWall = null;
    this.samples = [];
    this.nextSampleAt = 0;
    this.segmentTimes = {}; // id -> { start, end }
    this.lapIndex = 0;
    this.lapMarks = []; // 手动记圈分界：{ lap, startT, t, startD, d, dur, dist }
    this.input = { power: 0, cadence: 0, heartRate: null };
    this.simulatedInput = false;
    this.simulated = false;
    this.energyJ = 0;
    this.autoPause = true; // 不踩且几乎停下时停表、不记录
    this.autoPaused = false;
    this.target = null; // 训练进行中：{ st: 步骤序号, tw: 目标瓦数|null }，随记录点保存
  }

  setInput(partial, simulated = false) {
    if (partial.power != null) this.simulatedInput = simulated;
    Object.assign(this.input, partial);
  }

  get position() { return this.route.atTrack(this.dist); }

  /** 推进 dt 秒 */
  update(dt) {
    if (this.finished) return;
    const { power } = this.input;
    if (!this.started) {
      if (power > 0) { this.started = true; this.startWall = new Date(); } else return;
    }
    if (this.autoPause && !(power > 0) && this.speed < AUTO_PAUSE_SPEED) {
      this.speed = 0;
      this.autoPaused = true;
      this.wallElapsed += dt;
      return;
    }
    this.autoPaused = false;
    // 仅记录实际用于推进本次骑行的来源。中途换回真机也保留模拟标记。
    if (this.simulatedInput) this.simulated = true;
    this.elapsed += dt;
    this.wallElapsed += dt;
    const pos = this.route.atTrack(this.dist);
    this.speed = step(this.speed, power, pos.grade, pos.ele, dt, this.rider);
    const prev = this.dist;
    const nextDist = Math.max(prev, this.dist + this.speed * dt);
    const keepGoing = this.continueAfterEnd || this.extended || (this.routeCompleted && prev >= this.route.length);
    this.dist = keepGoing ? nextDist : Math.min(this.route.length, nextDist);
    const nextPos = this.route.atTrack(this.dist);
    if (nextPos.ele > pos.ele) this.eleGain += nextPos.ele - pos.ele;
    if (this.speed > 0.3 || power > 0) this.moving += dt;
    this.energyJ += Math.max(0, power) * dt;

    for (const s of this.route.segments) {
      if (!s.timed) continue;
      const rec = (this.segmentTimes[s.id] ||= {});
      if (rec.start == null && prev <= s.start_m && this.dist >= s.start_m) rec.start = this.crossTime(prev, s.start_m, dt);
      if (rec.start != null && rec.end == null && this.dist >= s.end_m) rec.end = this.crossTime(prev, s.end_m, dt);
    }

    if (this.dist >= this.route.length) {
      if (this.routeFinishElapsed == null) this.routeFinishElapsed = this.crossTime(prev, this.route.length, dt);
      this.routeCompleted = true;
      if (keepGoing) {
        this.extended = true;
      } else {
        this.finished = true;
      }
    }

    if (this.elapsed >= this.nextSampleAt) {
      this.record();
      this.nextSampleAt += 1;
    }
    if (this.finished) {
      this.record(true);
    }
  }

  /** 手动暂停期间累计挂钟耗时，使导出 FIT 的 total_elapsed_time 准确区别于 total_timer_time */
  addPauseTime(dt) {
    if (!this.started || this.finished || !(dt > 0)) return;
    this.wallElapsed += dt;
  }

  /** 手动记圈：记录当前分圈并递增圈序号（供非课表/课表骑行导出多条 FIT lap 与 TCX Lap） */
  lap() {
    if (!this.started || this.finished) return null;
    const prev = this.lapMarks.at(-1);
    const startT = prev ? prev.t : 0;
    const startD = prev ? prev.d : 0;
    const dur = this.elapsed - startT;
    if (dur < 1) return null;
    const idx = this.lapIndex;
    const lapPts = this.samples.filter((s) => (s.lap ?? 0) === idx);
    const avgPower = lapPts.length ? lapPts.reduce((a, s) => a + Math.max(0, s.power || 0), 0) / lapPts.length : Math.max(0, this.input.power || 0);
    const mark = {
      lap: idx + 1,
      startT,
      t: this.elapsed,
      startD,
      d: this.dist,
      dur,
      dist: Math.max(0, this.dist - startD),
      avgPower: Math.round(avgPower),
    };
    this.lapMarks.push(mark);
    this.lapIndex += 1;
    return mark;
  }

  /** 主动提前结束骑行（中途保存），确保末尾有最新记录点 */
  finishNow() {
    if (!this.started || this.finished) return false;
    this.finished = true;
    this.record(true);
    return true;
  }

  crossTime(prev, mark, dt) {
    const frac = this.dist > prev ? (mark - prev) / (this.dist - prev) : 1;
    return this.elapsed - dt + dt * frac;
  }

  record(replaceSameSec = false) {
    // 手动结束可在下一次物理步进前直接写入末次输入。
    if (this.simulatedInput) this.simulated = true;
    const p = this.route.atTrack(this.dist);
    const tg = this.target;
    const item = {
      t: Math.round(this.elapsed),
      d: this.dist, lat: p.lat, lon: p.lon, ele: p.ele,
      power: Math.max(0, Math.round(this.input.power || 0)),
      cadence: Math.max(0, Math.round(this.input.cadence || 0)),
      hr: this.input.heartRate ?? null,
      speed: this.speed,
      ...(tg ? { st: tg.st, tw: tg.tw } : {}),
      ...(this.lapIndex > 0 ? { lap: this.lapIndex } : {}),
    };
    if (replaceSameSec && this.samples.length && this.samples.at(-1).t === item.t) {
      this.samples[this.samples.length - 1] = item;
    } else {
      this.samples.push(item);
    }
  }

  segmentResult(id) {
    const r = this.segmentTimes[id];
    if (!r || r.start == null) return null;
    return { start: r.start, end: r.end ?? null, time: (r.end ?? this.elapsed) - r.start, done: r.end != null };
  }

  get avgPower() { return this.moving > 0 ? this.energyJ / this.moving : 0; }

  /** 可序列化的进度快照，用于意外关闭后恢复（不含实时输入） */
  snapshot() {
    return {
      v: 1, routeId: this.route.id, savedAt: Date.now(),
      rider: this.rider, dist: this.dist, speed: this.speed, moving: this.moving, elapsed: this.elapsed,
      wallElapsed: Math.max(this.elapsed, this.wallElapsed || 0),
      started: this.started, finished: this.finished, routeCompleted: this.routeCompleted, simulated: this.simulated,
      routeFinishElapsed: this.routeFinishElapsed, extended: this.extended, eleGain: this.eleGain,
      startWall: this.startWall?.toISOString() ?? null,
      lapIndex: this.lapIndex, lapMarks: this.lapMarks,
      samples: this.samples, nextSampleAt: this.nextSampleAt, segmentTimes: this.segmentTimes, energyJ: this.energyJ,
    };
  }

  static restore(route, snap) {
    if (snap?.v !== 1 || snap.routeId !== route.id) throw new Error(t`快照与路线不匹配`);
    if (!Number.isFinite(snap.dist) || !Number.isFinite(snap.elapsed) || !Array.isArray(snap.samples)) throw new Error(t`快照数据损坏`);
    const ride = new Ride(route, snap.rider);
    ride.simulated = !!snap.simulated;
    for (const k of ['dist', 'speed', 'moving', 'elapsed', 'started', 'finished', 'samples', 'nextSampleAt', 'segmentTimes', 'energyJ']) ride[k] = snap[k];
    ride.wallElapsed = Number.isFinite(snap.wallElapsed) ? Math.max(ride.elapsed, snap.wallElapsed) : ride.elapsed;
    ride.lapIndex = Number.isInteger(snap.lapIndex) && snap.lapIndex >= 0 ? snap.lapIndex : 0;
    ride.lapMarks = Array.isArray(snap.lapMarks) ? snap.lapMarks.slice() : [];
    ride.routeCompleted = !!snap.routeCompleted || ride.dist >= route.length;
    ride.extended = !!snap.extended || (ride.routeCompleted && ride.dist > route.length);
    ride.routeFinishElapsed = Number.isFinite(snap.routeFinishElapsed)
      ? snap.routeFinishElapsed
      : (ride.routeCompleted && !ride.extended ? ride.elapsed : null);
    if (Number.isFinite(snap.eleGain)) {
      ride.eleGain = snap.eleGain;
    } else {
      let g = 0;
      for (let i = 1; i < ride.samples.length; i++) g += Math.max(0, (ride.samples[i].ele || 0) - (ride.samples[i - 1].ele || 0));
      ride.eleGain = g;
    }
    ride.startWall = snap.startWall ? new Date(snap.startWall) : null;
    return ride;
  }

  /** 导出 TCX（Strava/Garmin 可导入，含功率扩展与多圈支持） */
  toTcx() {
    const t0 = this.startWall ?? new Date();
    const iso = (s) => new Date(t0.getTime() + s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const hasManualLaps = this.samples.some((s) => (s.lap ?? 0) > 0);
    const groups = [];
    if (hasManualLaps) {
      for (const s of this.samples) {
        const lap = s.lap ?? 0;
        if (!groups.length || groups.at(-1).lap !== lap) groups.push({ lap, pts: [] });
        groups.at(-1).pts.push(s);
      }
    } else {
      groups.push({ lap: 0, pts: this.samples });
    }
    let startT = 0, startD = 0;
    const lapXml = groups.map((g, k) => {
      const nextFirst = groups[k + 1]?.pts[0];
      const endT = Math.max(startT, nextFirst ? nextFirst.t : this.elapsed);
      const endD = Math.max(startD, nextFirst ? nextFirst.d : this.dist);
      const lapSec = groups.length === 1 ? this.elapsed : Math.max(0, endT - startT);
      const lapDist = groups.length === 1 ? this.dist : Math.max(0, endD - startD);
      const avgP = g.pts.length ? g.pts.reduce((a, p) => a + Math.max(0, p.power || 0), 0) / g.pts.length : 0;
      const calories = groups.length === 1 ? Math.round(this.energyJ / 4184 / 0.24) : Math.round((avgP * lapSec) / 4184 / 0.24);
      const lapStartIso = iso(startT);
      const pts = g.pts.map((s) => [
        '<Trackpoint>',
        `<Time>${iso(s.t)}</Time>`,
        `<Position><LatitudeDegrees>${s.lat.toFixed(7)}</LatitudeDegrees><LongitudeDegrees>${s.lon.toFixed(7)}</LongitudeDegrees></Position>`,
        `<AltitudeMeters>${s.ele.toFixed(1)}</AltitudeMeters>`,
        `<DistanceMeters>${s.d.toFixed(1)}</DistanceMeters>`,
        s.hr ? `<HeartRateBpm><Value>${s.hr}</Value></HeartRateBpm>` : '',
        `<Cadence>${s.cadence}</Cadence>`,
        `<Extensions><ns3:TPX><ns3:Speed>${s.speed.toFixed(2)}</ns3:Speed><ns3:Watts>${s.power}</ns3:Watts></ns3:TPX></Extensions>`,
        '</Trackpoint>',
      ].join('')).join('\n');
      startT = endT;
      startD = endD;
      return `<Lap StartTime="${lapStartIso}"><TotalTimeSeconds>${lapSec.toFixed(1)}</TotalTimeSeconds><DistanceMeters>${lapDist.toFixed(1)}</DistanceMeters><Calories>${calories}</Calories><Intensity>Active</Intensity><TriggerMethod>Manual</TriggerMethod>\n<Track>\n${pts}\n</Track></Lap>`;
    }).join('\n');
    const notes = this.simulated
      ? t`VeloRealm 模拟试骑：${escapeXml(this.route.name)}`
      : t`VeloRealm 虚拟骑行：${escapeXml(this.route.name)}`;
    return `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2" xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2">
<Activities><Activity Sport="Biking"><Id>${iso(0)}</Id>
${lapXml}
<Notes>${notes}</Notes>
</Activity></Activities></TrainingCenterDatabase>`;
  }
}
