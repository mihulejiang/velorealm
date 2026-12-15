// FTMS（Fitness Machine Service, 0x1826）、心率（0x180D）、独立功率计 CPS（0x1818）与踏频速度计 CSC（0x1816）的纯编解码函数，不依赖浏览器，可在 Node 中测试。
// 规范：Bluetooth SIG FTMS v1.0（Indoor Bike Data 4.9；Control Point 4.16；Machine Status 4.17；Feature 4.3）；CPS v1.1（0x2A63）；CSC v1.0（0x2A5B）。
import { t } from './i18n.js';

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
  CSC_SERVICE: 0x1816,
  CSC_MEASUREMENT: 0x2a5b,
};

export const OP = {
  REQUEST_CONTROL: 0x00,
  RESET: 0x01,
  SET_TARGET_RESISTANCE: 0x04,
  SET_TARGET_POWER: 0x05,
  START_RESUME: 0x07,
  STOP_PAUSE: 0x08,
  SET_INDOOR_BIKE_SIMULATION: 0x11,
  SPIN_DOWN_CONTROL: 0x13,
  RESPONSE: 0x80,
};

export const SPIN_DOWN_STATUS = {
  0x01: t`已请求 Spindown 校准，请加速至目标速度`,
  0x02: t`Spindown 校准成功`,
  0x03: t`Spindown 校准失败，请重试`,
  0x04: t`已达目标速度，请立即停止踩踏并让飞轮自由滑行`,
};

export const MACHINE_STATUS_OP = {
  RESET: 0x01,
  STOPPED_OR_PAUSED: 0x02,
  STARTED_OR_RESUMED: 0x04,
  TARGET_SPEED_CHANGED: 0x05,
  TARGET_INCLINE_CHANGED: 0x06,
  TARGET_RESISTANCE_CHANGED: 0x07,
  TARGET_POWER_CHANGED: 0x08,
  SIMULATION_CHANGED: 0x12,
  SPIN_DOWN_STATUS: 0x14,
  CONTROL_LOST: 0xff,
};

export const RESULT = { 0x01: t`成功`, 0x02: t`不支持该指令`, 0x03: t`参数无效`, 0x04: t`执行失败`, 0x05: t`未获得控制权` };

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

/** 0x13 启动 Spindown 校准（0x01 = Start） */
export const encodeSpinDownStart = () => new Uint8Array([OP.SPIN_DOWN_CONTROL, 0x01]);
/** 0x13 忽略/取消 Spindown 校准（0x02 = Ignore） */
export const encodeSpinDownIgnore = () => new Uint8Array([OP.SPIN_DOWN_CONTROL, 0x02]);

/** 解析控制点应答：0x80, 请求 opcode, 结果码；Spindown 成功时附加目标速度上下限（0.01 km/h） */
export function parseControlResponse(dv) {
  if (!dv || dv.byteLength < 3 || dv.getUint8(0) !== OP.RESPONSE) return null;
  const requestOp = dv.getUint8(1);
  const result = dv.getUint8(2);
  const out = { requestOp, result, ok: result === 0x01, text: RESULT[result] ?? t`未知(${result})` };
  if (requestOp === OP.SPIN_DOWN_CONTROL && result === 0x01 && dv.byteLength >= 7) {
    out.targetSpeedLowKmh = dv.getUint16(3, true) / 100;
    out.targetSpeedHighKmh = dv.getUint16(5, true) / 100;
  }
  return out;
}

/**
 * 解析 Fitness Machine Status（0x2ADA）。
 * 重点覆盖 Spindown 校准状态（0x14：0x01 请求 / 0x02 成功 / 0x03 失败 / 0x04 停踩滑行）及常见状态通知。
 */
export function parseMachineStatus(dv) {
  if (!dv || dv.byteLength < 1) return null;
  const op = dv.getUint8(0);
  if (op === MACHINE_STATUS_OP.SPIN_DOWN_STATUS) {
    const code = dv.byteLength >= 2 ? dv.getUint8(1) : 0;
    const kind = code === 0x01 ? 'requested' : code === 0x02 ? 'success' : code === 0x03 ? 'error' : code === 0x04 ? 'stop-pedaling' : 'unknown';
    return {
      op,
      kind: 'spindown',
      spinDownCode: code,
      spinDownState: kind,
      text: SPIN_DOWN_STATUS[code] ?? t`Spindown 状态(${code})`,
    };
  }
  if (op === MACHINE_STATUS_OP.RESET) return { op, kind: 'reset', text: t`设备已重置` };
  if (op === MACHINE_STATUS_OP.STOPPED_OR_PAUSED) {
    const reason = dv.byteLength >= 2 ? dv.getUint8(1) : 0;
    return { op, kind: 'stopped', reason, text: reason === 0x02 ? t`骑行台已暂停` : t`骑行台已停止` };
  }
  if (op === MACHINE_STATUS_OP.STARTED_OR_RESUMED) return { op, kind: 'started', text: t`骑行台已开始/恢复` };
  if (op === MACHINE_STATUS_OP.TARGET_POWER_CHANGED && dv.byteLength >= 3) {
    const watts = dv.getInt16(1, true);
    return { op, kind: 'target-power', watts, text: t`目标功率已变更为 ${watts} W` };
  }
  if (op === MACHINE_STATUS_OP.TARGET_RESISTANCE_CHANGED && dv.byteLength >= 3) {
    const level = dv.getInt16(1, true) / 10;
    return { op, kind: 'target-resistance', level, text: t`目标阻力已变更为 ${level}` };
  }
  if (op === MACHINE_STATUS_OP.SIMULATION_CHANGED) return { op, kind: 'simulation', text: t`坡度模拟参数已更新` };
  if (op === MACHINE_STATUS_OP.CONTROL_LOST) return { op, kind: 'control-lost', text: t`控制权已丢失` };
  return { op, kind: 'other', text: t`状态码 0x${op.toString(16).padStart(2, '0')}` };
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

/**
 * 解析标准蓝牙踏频/速度传感器 CSC Measurement（0x2A5B）。
 * flags bit0 = 车轮圈数（uint32）+ 车轮事件时间（uint16，1/1024 s）；
 * flags bit1 = 曲柄圈数（uint16）+ 曲柄事件时间（uint16，1/1024 s）。
 */
export function parseCscMeasurement(dv) {
  if (!dv || dv.byteLength < 1) return null;
  const flags = dv.getUint8(0);
  const len = dv.byteLength;
  const out = { flags };
  let o = 1;
  if (flags & 0x01) {
    if (o + 6 > len) return null;
    out.wheelRevs = dv.getUint32(o, true);
    out.wheelEventTime = dv.getUint16(o + 4, true);
    o += 6;
  }
  if (flags & 0x02) {
    if (o + 4 > len) return null;
    out.crankRevs = dv.getUint16(o, true);
    out.crankEventTime = dv.getUint16(o + 2, true);
    o += 4;
  }
  if (out.wheelRevs == null && out.crankRevs == null) return null;
  return out;
}

/** 构造 CSC Measurement 包（供测试使用） */
export function encodeCscMeasurement({ wheelRevs = null, wheelEventTime = null, crankRevs = null, crankEventTime = null } = {}) {
  const hasWheel = wheelRevs != null && wheelEventTime != null;
  const hasCrank = crankRevs != null && crankEventTime != null;
  let flags = 0;
  if (hasWheel) flags |= 0x01;
  if (hasCrank) flags |= 0x02;
  const len = 1 + (hasWheel ? 6 : 0) + (hasCrank ? 4 : 0);
  const b = new DataView(new ArrayBuffer(len));
  let o = 0;
  b.setUint8(o++, flags);
  if (hasWheel) {
    b.setUint32(o, wheelRevs >>> 0, true); o += 4;
    b.setUint16(o, wheelEventTime & 0xffff, true); o += 2;
  }
  if (hasCrank) {
    b.setUint16(o, crankRevs & 0xffff, true); o += 2;
    b.setUint16(o, crankEventTime & 0xffff, true); o += 2;
  }
  return b;
}

/**
 * 由相邻两次 CSC 测量推算踏频（rpm）与轮速（km/h），处理 16 位时间/曲柄与 32 位轮圈无符号回绕。
 * @param {object} prev 上一帧 parseCscMeasurement 结果
 * @param {object} curr 当前帧 parseCscMeasurement 结果
 * @param {number} [wheelCircMm=2096] 车轮周长（mm，默认 700×23c = 2096 mm）
 * @returns {{ cadence: number|null, speedKmh: number|null }}
 */
export function computeCscMetrics(prev, curr, wheelCircMm = 2096) {
  let cadence = null;
  let speedKmh = null;
  if (prev && curr) {
    cadence = computeCrankCadence(prev, curr);
    if (prev.wheelRevs != null && curr.wheelRevs != null && prev.wheelEventTime != null && curr.wheelEventTime != null && wheelCircMm > 0) {
      const dWheel = (curr.wheelRevs - prev.wheelRevs) >>> 0;
      const dTime = (curr.wheelEventTime - prev.wheelEventTime) & 0xffff;
      if (dWheel > 0 && dWheel < 1000 && dTime > 0) {
        const mps = (dWheel * (wheelCircMm / 1000)) / (dTime / 1024);
        const kmh = mps * 3.6;
        if (Number.isFinite(kmh) && kmh >= 0 && kmh <= 120) {
          speedKmh = Math.round(kmh * 10) / 10;
        }
      }
    }
  }
  return { cadence, speedKmh };
}

export const hex = (u8) => Array.from(u8, (x) => x.toString(16).padStart(2, '0')).join(' ');
