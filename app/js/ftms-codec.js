// FTMS（Fitness Machine Service, 0x1826）、心率（0x180D）与独立功率计 CPS（0x1818）的纯编解码函数，不依赖浏览器，可在 Node 中测试。
// 规范：Bluetooth SIG FTMS v1.0（Indoor Bike Data 4.9；Control Point 4.16；Feature 4.3）；CPS v1.1（0x2A63）。

export const UUID = {
  FTMS_SERVICE: 0x1826,
  FTMS_FEATURE: 0x2acc,
  INDOOR_BIKE_DATA: 0x2ad2,
  TRAINING_STATUS: 0x2ad3,
  SUPPORTED_RESISTANCE: 0x2ad6,
  SUPPORTED_POWER: 0x2ad8,
  CONTROL_POINT: 0x2ad9,
  MACHINE_STATUS: 0x2ada,
  HR_SERVICE: 0x180d,
  HR_MEASUREMENT: 0x2a37,
  CPS_SERVICE: 0x1818,
  CPS_MEASUREMENT: 0x2a63,
};

export const OP = {
  REQUEST_CONTROL: 0x00,
  RESET: 0x01,
  SET_TARGET_RESISTANCE: 0x04,
  SET_TARGET_POWER: 0x05,
  START_RESUME: 0x07,
  STOP_PAUSE: 0x08,
  SET_INDOOR_BIKE_SIMULATION: 0x11,
  RESPONSE: 0x80,
};

export const RESULT = { 0x01: '成功', 0x02: '不支持该指令', 0x03: '参数无效', 0x04: '执行失败', 0x05: '未获得控制权' };

const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));

/** 0x00 请求控制权 */
export const encodeRequestControl = () => new Uint8Array([OP.REQUEST_CONTROL]);
/** 0x07 开始/恢复 */
export const encodeStart = () => new Uint8Array([OP.START_RESUME]);

/** 0x04 目标阻力挡，单位 0.1，sint16 */
export function encodeTargetResistance(level) {
  const b = new DataView(new ArrayBuffer(3));
  b.setUint8(0, OP.SET_TARGET_RESISTANCE);
  b.setInt16(1, clampInt((Number(level) || 0) * 10, -32768, 32767), true);
  return new Uint8Array(b.buffer);
}

/** 0x05 目标功率（ERG），单位 W，sint16 */
export function encodeTargetPower(watts) {
  const b = new DataView(new ArrayBuffer(3));
  b.setUint8(0, OP.SET_TARGET_POWER);
  b.setInt16(1, clampInt(watts, -32768, 32767), true);
  return new Uint8Array(b.buffer);
}

/**
 * 0x11 室内骑行模拟参数。
 * @param {object} p
 * @param {number} p.grade 坡度 %，分辨率 0.01%
 * @param {number} [p.windSpeed=0] 风速 m/s，分辨率 0.001
 * @param {number} [p.crr=0.004] 滚阻系数，分辨率 0.0001
 * @param {number} [p.cw=0.51] 风阻系数 kg/m，分辨率 0.01
 */
export function encodeSimulation({ grade, windSpeed = 0, crr = 0.004, cw = 0.51 }) {
  const b = new DataView(new ArrayBuffer(7));
  b.setUint8(0, OP.SET_INDOOR_BIKE_SIMULATION);
  b.setInt16(1, clampInt(windSpeed * 1000, -32768, 32767), true);
  b.setInt16(3, clampInt(grade * 100, -32768, 32767), true);
  b.setUint8(5, clampInt(crr * 10000, 0, 255));
  b.setUint8(6, clampInt(cw * 100, 0, 255));
  return new Uint8Array(b.buffer);
}

/** 解析控制点应答：0x80, 请求 opcode, 结果码 */
export function parseControlResponse(dv) {
  if (dv.byteLength < 3 || dv.getUint8(0) !== OP.RESPONSE) return null;
  const result = dv.getUint8(2);
  return { requestOp: dv.getUint8(1), result, ok: result === 0x01, text: RESULT[result] ?? `未知(${result})` };
}

/** 解析 Fitness Machine Feature（两个 uint32） */
export function parseFeature(dv) {
  const machine = dv.getUint32(0, true);
  const target = dv.getUint32(4, true);
  return {
    machine,
    target,
    cadence: !!(machine & (1 << 1)),
    powerMeasurement: !!(machine & (1 << 14)),
    heartRate: !!(machine & (1 << 10)),
    resistanceTarget: !!(target & (1 << 2)),
    powerTarget: !!(target & (1 << 3)),
    simulation: !!(target & (1 << 13)),
  };
}

/** 解析 Supported Resistance Level Range（0x2AD6：sint16 min, sint16 max, uint16 step，单位 0.1） */
export function parseResistanceRange(dv) {
  if (!dv || dv.byteLength < 6) return null;
  return {
    min: dv.getInt16(0, true) / 10,
    max: dv.getInt16(2, true) / 10,
    step: dv.getUint16(4, true) / 10,
  };
}

/** 解析 Supported Power Range（sint16 min, sint16 max, uint16 step） */
export function parsePowerRange(dv) {
  return { min: dv.getInt16(0, true), max: dv.getInt16(2, true), step: dv.getUint16(4, true) };
}

/**
 * 解析 Indoor Bike Data（0x2AD2）。注意 bit0 “More Data”为 0 时才包含瞬时速度。
 * 返回值中仅包含本包携带的字段。
 */
export function parseIndoorBikeData(dv) {
  if (!dv || dv.byteLength < 2) return { flags: 0 };
  const flags = dv.getUint16(0, true);
  let o = 2;
  const len = dv.byteLength;
  const out = { flags };
  const has = (bit) => (flags & (1 << bit)) !== 0;
  if (!has(0) && o + 2 <= len) { out.speedKmh = dv.getUint16(o, true) / 100; o += 2; }
  if (has(1) && o + 2 <= len) { out.avgSpeedKmh = dv.getUint16(o, true) / 100; o += 2; }
  if (has(2) && o + 2 <= len) { out.cadence = dv.getUint16(o, true) / 2; o += 2; }
  if (has(3) && o + 2 <= len) { out.avgCadence = dv.getUint16(o, true) / 2; o += 2; }
  if (has(4) && o + 3 <= len) { out.totalDistanceM = dv.getUint16(o, true) | (dv.getUint8(o + 2) << 16); o += 3; }
  if (has(5) && o + 2 <= len) { out.resistance = dv.getInt16(o, true); o += 2; }
  if (has(6) && o + 2 <= len) { out.power = dv.getInt16(o, true); o += 2; }
  if (has(7) && o + 2 <= len) { out.avgPower = dv.getInt16(o, true); o += 2; }
  if (has(8) && o + 5 <= len) { out.energyKcal = dv.getUint16(o, true); o += 5; }
  if (has(9) && o + 1 <= len) { out.heartRate = dv.getUint8(o); o += 1; }
  if (has(10) && o + 1 <= len) { o += 1; }
  if (has(11) && o + 2 <= len) { out.elapsedS = dv.getUint16(o, true); o += 2; }
  if (has(12) && o + 2 <= len) { out.remainingS = dv.getUint16(o, true); o += 2; }
  return out;
}

/** 构造 Indoor Bike Data 包（供模拟设备与测试使用）：速度、踏频、功率、可选心率 */
export function encodeIndoorBikeData({ speedKmh, cadence, power, heartRate }) {
  let flags = (1 << 2) | (1 << 6);
  if (heartRate != null) flags |= 1 << 9;
  const len = 2 + 2 + 2 + 2 + (heartRate != null ? 1 : 0);
  const b = new DataView(new ArrayBuffer(len));
  let o = 0;
  b.setUint16(o, flags, true); o += 2;
  b.setUint16(o, clampInt(speedKmh * 100, 0, 65535), true); o += 2;
  b.setUint16(o, clampInt(cadence * 2, 0, 65535), true); o += 2;
  b.setInt16(o, clampInt(power, -32768, 32767), true); o += 2;
  if (heartRate != null) b.setUint8(o, clampInt(heartRate, 0, 255));
  return b;
}

/** 解析心率测量（0x2A37） */
export function parseHeartRate(dv) {
  const flags = dv.getUint8(0);
  return (flags & 1) ? dv.getUint16(1, true) : dv.getUint8(1);
}

/**
 * 解析标准蓝牙功率计 Cycling Power Measurement（0x2A63）。
 * 必含：flags (uint16) + instantaneousPower (sint16 W)；可选曲柄圈数（bit 5）用于推算踏频。
 */
export function parseCyclingPowerMeasurement(dv) {
  if (!dv || dv.byteLength < 4) return null;
  const flags = dv.getUint16(0, true);
  const power = dv.getInt16(2, true);
  const len = dv.byteLength;
  const out = { flags, power };
  let o = 4;
  if ((flags & (1 << 0)) && o + 1 <= len) { out.balancePct = dv.getUint8(o) / 2; o += 1; }
  if ((flags & (1 << 2)) && o + 2 <= len) { out.accumulatedTorque = dv.getUint16(o, true) / 32; o += 2; }
  if ((flags & (1 << 4)) && o + 6 <= len) {
    out.wheelRevs = dv.getUint32(o, true);
    out.wheelEventTime = dv.getUint16(o + 4, true);
    o += 6;
  }
  if ((flags & (1 << 5)) && o + 4 <= len) {
    out.crankRevs = dv.getUint16(o, true);
    out.crankEventTime = dv.getUint16(o + 2, true);
    o += 4;
  }
  return out;
}

/** 构造 Cycling Power Measurement 包（供测试使用） */
export function encodeCyclingPowerMeasurement({ power = 0, crankRevs = null, crankEventTime = null } = {}) {
  const hasCrank = crankRevs != null && crankEventTime != null;
  const flags = hasCrank ? (1 << 5) : 0;
  const b = new DataView(new ArrayBuffer(hasCrank ? 8 : 4));
  b.setUint16(0, flags, true);
  b.setInt16(2, clampInt(power, -32768, 32767), true);
  if (hasCrank) {
    b.setUint16(4, crankRevs & 0xffff, true);
    b.setUint16(6, crankEventTime & 0xffff, true);
  }
  return b;
}

/** 由相邻两次 CPS 曲柄事件推算踏频（rpm），处理 16 位无符号回绕 */
export function computeCrankCadence(prev, curr) {
  if (!prev || !curr || prev.crankRevs == null || curr.crankRevs == null || prev.crankEventTime == null || curr.crankEventTime == null) return null;
  const dRevs = (curr.crankRevs - prev.crankRevs) & 0xffff;
  const dTime = (curr.crankEventTime - prev.crankEventTime) & 0xffff;
  if (dRevs === 0 || dTime === 0) return null;
  const rpm = (dRevs / (dTime / 1024)) * 60;
  if (!Number.isFinite(rpm) || rpm < 0 || rpm > 250) return null;
  return Math.round(rpm * 10) / 10;
}

export const hex = (u8) => Array.from(u8, (x) => x.toString(16).padStart(2, '0')).join(' ');
