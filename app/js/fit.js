// FIT 活动文件编码（Garmin FIT 协议，小端序）。只实现导出骑行记录用到的消息：
// file_id → event(start) → record×N → event(stop) → lap → session → activity。
// 字段编号与缩放按 FIT SDK Profile；sub_sport=virtual_activity，Strava 识别为虚拟骑行。

const FIT_EPOCH_S = 631065600; // 1989-12-31T00:00:00Z
const SEMI = 2 ** 31 / 180;

// 基础类型：[编号, 字节数, 无效值]
const T = {
  enum: [0x00, 1, 0xff], uint8: [0x02, 1, 0xff], uint16: [0x84, 2, 0xffff], uint32: [0x86, 4, 0xffffffff],
  sint32: [0x85, 4, 0x7fffffff], uint32z: [0x8c, 4, 0],
};

// 消息定义：全局编号与字段 [字段号, 类型, 名称]
const MSG = {
  file_id: [0, [[0, 'enum', 'type'], [1, 'uint16', 'manufacturer'], [2, 'uint16', 'product'], [3, 'uint32z', 'serial_number'], [4, 'uint32', 'time_created']]],
  event: [21, [[253, 'uint32', 'timestamp'], [0, 'enum', 'event'], [1, 'enum', 'event_type']]],
  record: [20, [[253, 'uint32', 'timestamp'], [0, 'sint32', 'position_lat'], [1, 'sint32', 'position_long'], [2, 'uint16', 'altitude'],
    [3, 'uint8', 'heart_rate'], [4, 'uint8', 'cadence'], [5, 'uint32', 'distance'], [6, 'uint16', 'speed'], [7, 'uint16', 'power']]],
  lap: [19, [[253, 'uint32', 'timestamp'], [0, 'enum', 'event'], [1, 'enum', 'event_type'], [2, 'uint32', 'start_time'],
    [3, 'sint32', 'start_position_lat'], [4, 'sint32', 'start_position_long'], [5, 'sint32', 'end_position_lat'], [6, 'sint32', 'end_position_long'],
    [7, 'uint32', 'total_elapsed_time'], [8, 'uint32', 'total_timer_time'], [9, 'uint32', 'total_distance'], [11, 'uint16', 'total_calories'],
    [13, 'uint16', 'avg_speed'], [14, 'uint16', 'max_speed'], [15, 'uint8', 'avg_heart_rate'], [16, 'uint8', 'max_heart_rate'],
    [17, 'uint8', 'avg_cadence'], [18, 'uint8', 'max_cadence'], [19, 'uint16', 'avg_power'], [20, 'uint16', 'max_power'],
    [21, 'uint16', 'total_ascent'], [22, 'uint16', 'total_descent'], [24, 'enum', 'lap_trigger'], [25, 'enum', 'sport']]],
  session: [18, [[253, 'uint32', 'timestamp'], [0, 'enum', 'event'], [1, 'enum', 'event_type'], [2, 'uint32', 'start_time'],
    [3, 'sint32', 'start_position_lat'], [4, 'sint32', 'start_position_long'], [5, 'enum', 'sport'], [6, 'enum', 'sub_sport'],
    [7, 'uint32', 'total_elapsed_time'], [8, 'uint32', 'total_timer_time'], [9, 'uint32', 'total_distance'], [11, 'uint16', 'total_calories'],
    [14, 'uint16', 'avg_speed'], [15, 'uint16', 'max_speed'], [16, 'uint8', 'avg_heart_rate'], [17, 'uint8', 'max_heart_rate'],
    [18, 'uint8', 'avg_cadence'], [19, 'uint8', 'max_cadence'], [20, 'uint16', 'avg_power'], [21, 'uint16', 'max_power'],
    [22, 'uint16', 'total_ascent'], [23, 'uint16', 'total_descent'], [25, 'uint16', 'first_lap_index'], [26, 'uint16', 'num_laps']]],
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
      if (id > 15) throw new Error('本地消息编号用尽');
      this.local.set(name, id);
      this.u8(0x40 | id); this.u8(0); this.u8(0); // 定义头、保留、小端
      this.u8(global & 0xff); this.u8(global >> 8); this.u8(fields.length);
      for (const [num, type] of fields) { this.u8(num); this.u8(T[type][1]); this.u8(T[type][0]); }
    }
    this.u8(this.local.get(name));
    for (const [, type, key] of fields) this.put(type, values[key]);
  }
}

const clampInvalid = (v, max) => (v == null || !Number.isFinite(v) || v < 0 || v >= max ? null : v);

/**
 * 把骑行记录编码成 FIT 活动文件。
 * @param {{startWall: Date, elapsed: number, dist: number, energyJ: number, samples: Array}} ride Ride 实例或同结构对象
 * @returns {Uint8Array}
 */
export function rideToFit(ride) {
  const s = ride.samples;
  if (!s.length) throw new Error('没有记录点');
  const t0 = Math.floor((ride.startWall ?? new Date()).getTime() / 1000) - FIT_EPOCH_S;
  const ts = (t) => t0 + Math.round(t);
  const semi = (deg) => (deg == null ? null : deg * SEMI);
  const tEnd = ts(ride.elapsed);
  const w = new Writer();

  w.message('file_id', { type: 4, manufacturer: 255, product: 0, serial_number: (t0 >>> 0) || 1, time_created: t0 });
  w.message('event', { timestamp: t0, event: 0, event_type: 0 }); // timer start
  let asc = 0, desc = 0, maxSpd = 0, maxP = 0, maxHr = 0, maxCad = 0, hrSum = 0, hrN = 0, cadSum = 0, cadN = 0;
  s.forEach((p, i) => {
    if (i) { const de = p.ele - s[i - 1].ele; if (de > 0) asc += de; else desc -= de; }
    maxSpd = Math.max(maxSpd, p.speed || 0); maxP = Math.max(maxP, p.power || 0);
    if (p.hr) { maxHr = Math.max(maxHr, p.hr); hrSum += p.hr; hrN++; }
    if (p.cadence) { maxCad = Math.max(maxCad, p.cadence); cadSum += p.cadence; cadN++; }
    w.message('record', {
      timestamp: ts(p.t), position_lat: semi(p.lat), position_long: semi(p.lon),
      altitude: p.ele == null ? null : (p.ele + 500) * 5, heart_rate: clampInvalid(p.hr || null, 255), cadence: clampInvalid(p.cadence, 255),
      distance: p.d * 100, speed: clampInvalid((p.speed || 0) * 1000, 65535), power: clampInvalid(p.power, 65535),
    });
  });
  w.message('event', { timestamp: tEnd, event: 0, event_type: 4 }); // timer stop_all

  const first = s[0], last = s[s.length - 1];
  const elapsedMs = ride.elapsed * 1000;
  const totals = {
    timestamp: tEnd, start_time: t0, start_position_lat: semi(first.lat), start_position_long: semi(first.lon),
    total_elapsed_time: elapsedMs, total_timer_time: elapsedMs, total_distance: ride.dist * 100,
    total_calories: ride.energyJ / 4184 / 0.24, // 与 TCX 相同：机械功 ÷ 约 24% 人体效率
    avg_speed: ride.elapsed > 0 ? (ride.dist / ride.elapsed) * 1000 : null, max_speed: maxSpd * 1000,
    avg_heart_rate: hrN ? hrSum / hrN : null, max_heart_rate: maxHr || null,
    avg_cadence: cadN ? cadSum / cadN : null, max_cadence: maxCad || null,
    avg_power: ride.avgPower ?? null, max_power: maxP, total_ascent: asc, total_descent: desc,
  };
  w.message('lap', { ...totals, event: 9, event_type: 1, end_position_lat: semi(last.lat), end_position_long: semi(last.lon), lap_trigger: 7, sport: 2 });
  w.message('session', { ...totals, event: 8, event_type: 1, sport: 2, sub_sport: 58, first_lap_index: 0, num_laps: 1 });
  const tzOffset = -new Date().getTimezoneOffset() * 60;
  w.message('activity', { timestamp: tEnd, total_timer_time: elapsedMs, num_sessions: 1, type: 0, event: 26, event_type: 1, local_timestamp: tEnd + tzOffset });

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
