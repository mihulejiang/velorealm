// FIT 活动文件编码（Garmin FIT 协议，小端序）。只实现导出骑行记录用到的消息：
// file_id →（有课表时）workout + workout_step×N → event(start) → record×N → event(stop) → lap×N → session → activity。
// 字段编号与缩放按 FIT SDK Profile（已用 fitdecode 0.11 的 profile 核对）；sub_sport=virtual_activity，Strava 识别为虚拟骑行。
// session 写入 NP / TSS / IF / 阈值功率，导入方（如 VeloTrace）可直接采用，不必自己补算。
import { rideStats, normalizedPower } from './stats.js';
import { t } from './i18n.js';

const FIT_EPOCH_S = 631065600; // 1989-12-31T00:00:00Z
const SEMI = 2 ** 31 / 180;

// 基础类型：[编号, 字节数, 无效值]
const T = {
  enum: [0x00, 1, 0xff], uint8: [0x02, 1, 0xff], uint16: [0x84, 2, 0xffff], uint32: [0x86, 4, 0xffffffff],
  sint32: [0x85, 4, 0x7fffffff], uint32z: [0x8c, 4, 0], string: [0x07, 0, 0],
};

// 消息定义：全局编号与字段 [字段号, 类型, 名称, 字符串字节数]
const MSG = {
  file_id: [0, [[0, 'enum', 'type'], [1, 'uint16', 'manufacturer'], [2, 'uint16', 'product'], [3, 'uint32z', 'serial_number'], [4, 'uint32', 'time_created']]],
  device_info: [23, [[253, 'uint32', 'timestamp'], [0, 'uint8', 'device_index'], [1, 'uint8', 'device_type'], [2, 'uint16', 'manufacturer'],
    [3, 'uint32z', 'serial_number'], [4, 'uint16', 'product'], [5, 'uint16', 'software_version'], [25, 'enum', 'source_type'],
    [27, 'string', 'product_name', 16]]],
  event: [21, [[253, 'uint32', 'timestamp'], [0, 'enum', 'event'], [1, 'enum', 'event_type']]],
  record: [20, [[253, 'uint32', 'timestamp'], [0, 'sint32', 'position_lat'], [1, 'sint32', 'position_long'], [2, 'uint16', 'altitude'],
    [3, 'uint8', 'heart_rate'], [4, 'uint8', 'cadence'], [5, 'uint32', 'distance'], [6, 'uint16', 'speed'], [7, 'uint16', 'power']]],
  lap: [19, [[253, 'uint32', 'timestamp'], [0, 'enum', 'event'], [1, 'enum', 'event_type'], [2, 'uint32', 'start_time'],
    [3, 'sint32', 'start_position_lat'], [4, 'sint32', 'start_position_long'], [5, 'sint32', 'end_position_lat'], [6, 'sint32', 'end_position_long'],
    [7, 'uint32', 'total_elapsed_time'], [8, 'uint32', 'total_timer_time'], [9, 'uint32', 'total_distance'], [11, 'uint16', 'total_calories'],
    [13, 'uint16', 'avg_speed'], [14, 'uint16', 'max_speed'], [15, 'uint8', 'avg_heart_rate'], [16, 'uint8', 'max_heart_rate'],
    [17, 'uint8', 'avg_cadence'], [18, 'uint8', 'max_cadence'], [19, 'uint16', 'avg_power'], [20, 'uint16', 'max_power'],
    [21, 'uint16', 'total_ascent'], [22, 'uint16', 'total_descent'], [24, 'enum', 'lap_trigger'], [25, 'enum', 'sport'],
    [33, 'uint16', 'normalized_power'], [71, 'uint16', 'wkt_step_index']]],
  session: [18, [[253, 'uint32', 'timestamp'], [0, 'enum', 'event'], [1, 'enum', 'event_type'], [2, 'uint32', 'start_time'],
    [3, 'sint32', 'start_position_lat'], [4, 'sint32', 'start_position_long'], [5, 'enum', 'sport'], [6, 'enum', 'sub_sport'],
    [7, 'uint32', 'total_elapsed_time'], [8, 'uint32', 'total_timer_time'], [9, 'uint32', 'total_distance'], [11, 'uint16', 'total_calories'],
    [14, 'uint16', 'avg_speed'], [15, 'uint16', 'max_speed'], [16, 'uint8', 'avg_heart_rate'], [17, 'uint8', 'max_heart_rate'],
    [18, 'uint8', 'avg_cadence'], [19, 'uint8', 'max_cadence'], [20, 'uint16', 'avg_power'], [21, 'uint16', 'max_power'],
    [22, 'uint16', 'total_ascent'], [23, 'uint16', 'total_descent'], [25, 'uint16', 'first_lap_index'], [26, 'uint16', 'num_laps'],
    [34, 'uint16', 'normalized_power'], [35, 'uint16', 'training_stress_score'], [36, 'uint16', 'intensity_factor'], [45, 'uint16', 'threshold_power'],
    [48, 'uint32', 'total_work']]],
  workout: [26, [[4, 'enum', 'sport'], [11, 'enum', 'sub_sport'], [6, 'uint16', 'num_valid_steps'], [8, 'string', 'wkt_name', 64]]],
  workout_step: [27, [[254, 'uint16', 'message_index'], [0, 'string', 'wkt_step_name', 32], [1, 'enum', 'duration_type'], [2, 'uint32', 'duration_value'],
    [3, 'enum', 'target_type'], [4, 'uint32', 'target_value'], [5, 'uint32', 'custom_target_value_low'], [6, 'uint32', 'custom_target_value_high'],
    [7, 'enum', 'intensity'], [8, 'string', 'notes', 64]]],
  activity: [34, [[253, 'uint32', 'timestamp'], [0, 'uint32', 'total_timer_time'], [1, 'uint16', 'num_sessions'], [2, 'enum', 'type'],
    [3, 'enum', 'event'], [4, 'enum', 'event_type'], [5, 'uint32', 'local_timestamp']]],
};

const CRC_TABLE = [0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401, 0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400];
export function fitCrc(bytes, crc = 0) {
  for (const b of bytes) {
    let t = CRC_TABLE[crc & 0xf]; crc = (crc >> 4) & 0x0fff; crc = crc ^ t ^ CRC_TABLE[b & 0xf];
    t = CRC_TABLE[crc & 0xf]; crc = (crc >> 4) & 0x0fff; crc = crc ^ t ^ CRC_TABLE[(b >> 4) & 0xf];
  }
  return crc;
}

class Writer {
  constructor() { this.buf = new Uint8Array(4096); this.len = 0; this.local = new Map(); }
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    const nb = new Uint8Array(Math.max(this.buf.length * 2, this.len + n));
    nb.set(this.buf.subarray(0, this.len)); this.buf = nb;
  }
  u8(v) { this.ensure(1); this.buf[this.len++] = v & 0xff; }
  /** UTF-8 字符串，按字符边界截断到 len−1 字节，末尾补 0 */
  str(v, len) {
    let b = new TextEncoder().encode(String(v ?? ''));
    if (b.length > len - 1) { let n = len - 1; while (n > 0 && (b[n] & 0xc0) === 0x80) n--; b = b.subarray(0, n); }
    this.ensure(len);
    this.buf.set(b, this.len); this.buf.fill(0, this.len + b.length, this.len + len);
    this.len += len;
  }
  put(type, v) {
    const [, size, invalid] = T[type];
    const x = v == null || !Number.isFinite(v) ? invalid : Math.round(v);
    this.ensure(size);
    const dv = new DataView(this.buf.buffer, this.len, size);
    if (size === 1) dv.setUint8(0, x);
    else if (size === 2) dv.setUint16(0, x, true);
    else if (type === 'sint32') dv.setInt32(0, x, true);
    else dv.setUint32(0, x >>> 0, true);
    this.len += size;
  }
  /** 写一条数据消息；首次出现时先写定义消息（每种消息占一个本地编号） */
  message(name, values) {
    const [global, fields] = MSG[name];
    if (!this.local.has(name)) {
      const id = this.local.size;
      if (id > 15) throw new Error(t`本地消息编号用尽`);
      this.local.set(name, id);
      this.u8(0x40 | id); this.u8(0); this.u8(0); // 定义头、保留、小端
      this.u8(global & 0xff); this.u8(global >> 8); this.u8(fields.length);
      for (const [num, type, , len] of fields) { this.u8(num); this.u8(type === 'string' ? len : T[type][1]); this.u8(T[type][0]); }
    }
    this.u8(this.local.get(name));
    for (const [, type, key, len] of fields) type === 'string' ? this.str(values[key], len) : this.put(type, values[key]);
  }
}

const clampInvalid = (v, max) => (v == null || !Number.isFinite(v) || v < 0 || v >= max ? null : v);

const INTENSITY_FIT = { active: 0, rest: 1, warmup: 2, cooldown: 3 };
const FIT_W = (w) => (w == null ? null : Math.round(w) + 1000); // 自定义功率目标：>1000 表示瓦数

/** 一段记录点的汇总（lap / session 共用）：区分挂钟 total_elapsed_time 与有效计时 total_timer_time */
function totalsOf(pts, timerSec, dist, elapsedSec = timerSec) {
  timerSec = Math.max(0, timerSec || 0);
  elapsedSec = Math.max(timerSec, elapsedSec || 0);
  dist = Math.max(0, dist || 0);
  let asc = 0, desc = 0, maxSpd = 0, maxP = 0, maxHr = 0, maxCad = 0, hrSum = 0, hrN = 0, cadSum = 0, cadN = 0, pSum = 0;
  pts.forEach((p, i) => {
    if (i) { const de = p.ele - pts[i - 1].ele; if (de > 0) asc += de; else desc -= de; }
    maxSpd = Math.max(maxSpd, p.speed || 0); maxP = Math.max(maxP, p.power || 0); pSum += Math.max(0, p.power || 0);
    if (p.hr) { maxHr = Math.max(maxHr, p.hr); hrSum += p.hr; hrN++; }
    if (p.cadence) { maxCad = Math.max(maxCad, p.cadence); cadSum += p.cadence; cadN++; }
  });
  return {
    total_elapsed_time: elapsedSec * 1000, total_timer_time: timerSec * 1000, total_distance: dist * 100,
    avg_speed: timerSec > 0 ? (dist / timerSec) * 1000 : null, max_speed: maxSpd * 1000,
    avg_heart_rate: hrN ? hrSum / hrN : null, max_heart_rate: maxHr || null,
    avg_cadence: cadN ? cadSum / cadN : null, max_cadence: maxCad || null,
    avg_power: pts.length ? pSum / pts.length : null, max_power: maxP, total_ascent: asc, total_descent: desc,
  };
}

/** 按课表步骤（st）或手动记圈（lap）把记录点切成连续分段；两者均无时整段一圈 */
function lapGroups(s, byStep, byManualLap) {
  if (!byStep && !byManualLap) return [{ st: null, lap: 0, pts: s }];
  const groups = [];
  for (const p of s) {
    const st = byStep ? (p.st ?? null) : null;
    const lap = byManualLap ? (p.lap ?? 0) : 0;
    const cur = groups.at(-1);
    if (!cur || cur.st !== st || cur.lap !== lap) groups.push({ st, lap, pts: [] });
    groups.at(-1).pts.push(p);
  }
  return groups;
}

/**
 * 把骑行记录编码成 FIT 活动文件。
 * @param {{startWall: Date, elapsed: number, dist: number, energyJ: number, samples: Array}} ride Ride 实例或同结构对象
 * @param {{ftp?: number, workout?: {name: string, steps: {label: string, intensity: string, kind: string, dur: number, watts: number[]|null}[]}|null}} [opts]
 *   ftp：写入阈值功率并计算 NP/IF/TSS；workout：骑行中执行的课表（写 workout_step，并按步骤分圈）
 * @returns {Uint8Array}
 */
export function rideToFit(ride, { ftp = null, workout = null, utcOffsetMinutes = ride.utcOffsetMinutes } = {}) {
  const s = ride.samples;
  if (!s.length) throw new Error(t`没有记录点`);
  const t0 = Math.floor((ride.startWall ?? new Date()).getTime() / 1000) - FIT_EPOCH_S;
  const ts = (t) => t0 + Math.round(t);
  const semi = (deg) => (deg == null ? null : deg * SEMI);
  const timerSec = Math.max(0, ride.elapsed || 0);
  const wallFromDates = ride.startWall && ride.endWall
    ? (new Date(ride.endWall).getTime() - new Date(ride.startWall).getTime()) / 1000
    : null;
  const totalElapsedSec = Math.max(
    timerSec,
    Number.isFinite(ride.wallElapsed) ? ride.wallElapsed : 0,
    Number.isFinite(wallFromDates) ? wallFromDates : 0,
  );
  const pauseExtraSec = Math.max(0, totalElapsedSec - timerSec);
  const tEnd = ts(totalElapsedSec);
  const serial = (t0 >>> 0) || 1;
  const w = new Writer();
  const steps = workout?.steps?.length ? workout.steps : null;

  w.message('file_id', { type: 4, manufacturer: 255, product: 0, serial_number: serial, time_created: t0 });
  w.message('device_info', { timestamp: t0, device_index: 0, device_type: 0, manufacturer: 255, serial_number: serial, product: 0, software_version: 10, source_type: 5, product_name: 'VeloRealm' });
  if (steps) {
    w.message('workout', { sport: 2, sub_sport: 58, num_valid_steps: steps.length, wkt_name: workout.name });
    steps.forEach((st, i) => {
      const free = st.kind === 'free' || !st.watts;
      const range = free ? t`自由骑` : st.watts[0] === st.watts[1] ? `${st.watts[0]} W` : `${st.watts[0]}–${st.watts[1]} W`;
      w.message('workout_step', {
        message_index: i, wkt_step_name: st.label, duration_type: 0, duration_value: st.dur * 1000,
        target_type: free ? 2 : 4, target_value: 0,
        custom_target_value_low: free ? null : FIT_W(Math.min(...st.watts)), custom_target_value_high: free ? null : FIT_W(Math.max(...st.watts)),
        intensity: INTENSITY_FIT[st.intensity] ?? 0, notes: `${st.label} · ${range}`,
      });
    });
  }
  w.message('event', { timestamp: t0, event: 0, event_type: 0 }); // timer start
  for (const p of s) {
    w.message('record', {
      timestamp: ts(p.t), position_lat: semi(p.lat), position_long: semi(p.lon),
      altitude: p.ele == null ? null : (p.ele + 500) * 5, heart_rate: clampInvalid(p.hr || null, 255), cadence: clampInvalid(p.cadence, 255),
      distance: Math.max(0, p.d || 0) * 100, speed: clampInvalid((p.speed || 0) * 1000, 65535), power: clampInvalid(p.power, 65535),
    });
  }
  w.message('event', { timestamp: tEnd, event: 0, event_type: 4 }); // timer stop_all

  // 圈：有课表时按步骤分圈，有手动记圈时按记圈分段（两者同时存在时并集分圈），否则整段一圈
  const byStep = !!steps && s.some((p) => p.st != null);
  const byManualLap = s.some((p) => (p.lap ?? 0) > 0);
  const groups = lapGroups(s, byStep, byManualLap);
  let startT = 0, startD = 0;
  groups.forEach((g, k) => {
    const nextFirst = groups[k + 1]?.pts[0];
    const endT = Math.max(startT, nextFirst ? nextFirst.t : timerSec);
    const endD = Math.max(startD, nextFirst ? nextFirst.d : ride.dist);
    const lapSec = Math.max(0, endT - startT);
    const lapDist = Math.max(0, endD - startD);
    const lapElapsed = k === groups.length - 1 ? lapSec + pauseExtraSec : lapSec;
    const first = g.pts[0], last = g.pts.at(-1);
    const tot = totalsOf(g.pts, lapSec, lapDist, lapElapsed);
    w.message('lap', {
      ...tot, timestamp: k === groups.length - 1 ? tEnd : ts(endT), start_time: ts(startT), event: 9, event_type: 1,
      start_position_lat: semi(first.lat), start_position_long: semi(first.lon), end_position_lat: semi(last.lat), end_position_long: semi(last.lon),
      total_calories: ((tot.avg_power || 0) * lapSec) / 4184 / 0.24,
      lap_trigger: nextFirst ? 0 : 7, sport: 2,
      normalized_power: normalizedPower(g.pts.map((p) => Math.max(0, p.power || 0))), wkt_step_index: g.st,
    });
    startT = endT; startD = endD;
  });

  const st = ftp > 0 ? rideStats(s, ftp) : null;
  const totalWorkJ = Math.max(
    0,
    Math.round(Number.isFinite(ride.energyJ) ? ride.energyJ : s.reduce((a, p) => a + Math.max(0, p.power || 0), 0)),
  );
  const totals = {
    ...totalsOf(s, timerSec, ride.dist, totalElapsedSec),
    timestamp: tEnd, start_time: t0, start_position_lat: semi(s[0].lat), start_position_long: semi(s[0].lon),
    total_calories: ride.energyJ / 4184 / 0.24, // 与 TCX 相同：机械功 ÷ 约 24% 人体效率
    avg_power: ride.avgPower ?? null,
    total_work: totalWorkJ,
  };
  w.message('session', {
    ...totals, event: 8, event_type: 1, sport: 2, sub_sport: 58, first_lap_index: 0, num_laps: groups.length,
    normalized_power: st?.np ?? normalizedPower(s.map((p) => Math.max(0, p.power || 0))),
    training_stress_score: st?.tss == null ? null : st.tss * 10, intensity_factor: st?.if == null ? null : st.if * 1000,
    threshold_power: ftp > 0 ? ftp : null,
  });
  const timerMs = timerSec * 1000;
  // Keep a finished ride's bytes stable across DST and travel, including idempotent uploads.
  w.message('activity', { timestamp: tEnd, total_timer_time: timerMs, num_sessions: 1, type: 0, event: 26, event_type: 1, local_timestamp: Number.isFinite(utcOffsetMinutes) ? tEnd + utcOffsetMinutes * 60 : null });

  const data = w.buf.subarray(0, w.len);
  const out = new Uint8Array(14 + data.length + 2);
  const hv = new DataView(out.buffer);
  hv.setUint8(0, 14); hv.setUint8(1, 0x20); hv.setUint16(2, 2132, true); hv.setUint32(4, data.length, true);
  out.set([0x2e, 0x46, 0x49, 0x54], 8); // ".FIT"
  hv.setUint16(12, fitCrc(out.subarray(0, 12)), true);
  out.set(data, 14);
  hv.setUint16(14 + data.length, fitCrc(out.subarray(0, 14 + data.length)), true);
  return out;
}
