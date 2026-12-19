// 设备层：蓝牙 FTMS 骑行台、蓝牙心率带、独立蓝牙功率计（CPS 0x1818）、独立踏频/速度计（CSC 0x1816）、键盘模拟骑行台。统一事件接口：
//   'data'           detail: { power?, cadence?, speedKmh?, heartRate? }
//   'status'         detail: { state: 'connecting'|'connected'|'reconnecting'|'disconnected'|'error', text }
//   'machine-status' detail: parseMachineStatus() 结果（如 Spindown 校准引导）
//   'log'            detail: { dir: 'tx'|'rx'|'info'|'err', text }
import {
  UUID, OP, encodeRequestControl, encodeStart, encodeSimulation, encodeTargetPower, encodeTargetResistance,
  encodeSpinDownStart, encodeSpinDownIgnore,
  parseControlResponse, parseMachineStatus, parseFeature, parsePowerRange, parseResistanceRange, parseIndoorBikeData, encodeIndoorBikeData,
  parseHeartRate, parseCyclingPowerMeasurement, computeCrankCadence, parseCscMeasurement, computeCscMetrics, hex,
} from './ftms-codec.js';
import { t } from './i18n.js';

const OP_NAME = { 0x00: t`请求控制`, 0x04: t`目标阻力`, 0x05: t`目标功率`, 0x07: t`开始`, 0x11: t`坡度模拟`, 0x13: t`Spindown 校准` };

class Device extends EventTarget {
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  log(dir, text) { this.emit('log', { dir, text }); }
  status(state, text) { this.state = state; this.emit('status', { state, text }); }
}

/** 每种读数单独计时。速度包、踏频包不能延长功率或心率的有效期。 */
export class RideInputs {
  sources = new Map();
  waitForStop = false;

  update(kind, packet, now) {
    let source = this.sources.get(kind);
    if (!source) this.sources.set(kind, source = {});
    for (const field of ['power', 'cadence', 'heartRate']) {
      const value = packet[field];
      if (!Number.isFinite(value)) continue;
      if (field === 'heartRate' && value <= 0) delete source[field];
      else source[field] = { kind, value: Math.max(0, value), at: now };
    }
  }

  disconnect(kind) {
    this.sources.delete(kind);
    if ((kind === 'pm' || kind === 'ftms') && !this.sources.has('pm') && !this.sources.has('ftms')) this.waitForStop = false;
  }

  reset(afterRide, now) {
    const { power } = this.read(now);
    // 完赛后仍在踩踏时，先等到一次停踩。切路线或重开不能将旧功率计入新骑行。
    if (afterRide && power?.kind !== 'sim' && power?.value > 0) this.waitForStop = true;
    this.sources.clear();
  }

  read(now) {
    const fresh = (kind, field, maxAge) => {
      const sample = this.sources.get(kind)?.[field];
      return sample && now - sample.at <= maxAge ? sample : null;
    };
    // 明确开启模拟时由键盘控制，避免实体功率计让 0 W 的模拟试骑自动出发。
    const sim = this.sources.has('sim');
    const power = sim ? fresh('sim', 'power', 3000)
      : fresh('pm', 'power', 3000) ?? fresh('ftms', 'power', 3000);
    const cadence = sim ? fresh('sim', 'cadence', 3500)
      : fresh('csc', 'cadence', 3500) ?? fresh('pm', 'cadence', 3500) ?? fresh('ftms', 'cadence', 3500);
    const hr = fresh('hr', 'heartRate', 5000) ?? fresh('ftms', 'heartRate', 5000);
    if (power && (power.value === 0 || sim)) this.waitForStop = false;
    const sawCadence = sim || ['csc', 'pm', 'ftms'].some(kind => !!this.sources.get(kind)?.cadence);
    return { power: this.waitForStop ? null : power, cadence, hr, sawCadence };
  }
}

/** 只有当前会话、当前指令的回执能改变仪表。重复下发同一已确认目标时保留已知值。 */
export class TrainerFeedback {
  pending = null;
  confirmed = null;
  failed = false;

  reset() {
    this.pending = null;
    this.confirmed = null;
    this.failed = false;
  }

  async send(key, command, current) {
    const token = this.pending = { key };
    const active = () => this.pending === token && current();
    if (key !== this.confirmed?.key) this.confirmed = null;
    this.failed = false;
    let response;
    try { response = await command(active); }
    catch { response = null; }
    const valid = active();
    if (this.pending === token) this.pending = null;
    if (!valid) return null;
    this.failed = !response?.ok;
    this.confirmed = this.failed ? null : { key, ...response.setting };
    return response ?? { ok: false };
  }
}

export const bluetoothAvailable = () => typeof navigator !== 'undefined' && !!navigator.bluetooth;
export const rememberedBluetoothAvailable = () => typeof navigator !== 'undefined' && typeof navigator.bluetooth?.getDevices === 'function';

function notifyDesktopChooserRole(role) {
  try {
    if (typeof window !== 'undefined') window.velorealmDesktop?.setBluetoothChooserRole?.(role);
  } catch { /* 非桌面壳环境忽略 */ }
}

/** 从浏览器已授权蓝牙设备中查找上次记住的设备（需要支持 navigator.bluetooth.getDevices） */
export async function findRememberedBluetoothDevice(pref) {
  if (!pref || (!pref.id && !pref.name) || !rememberedBluetoothAvailable()) return null;
  try {
    const list = await navigator.bluetooth.getDevices();
    if (!Array.isArray(list) || !list.length) return null;
    if (pref.id) {
      const byId = list.find((d) => d && d.id === pref.id);
      if (byId) return byId;
    }
    if (pref.name) {
      const byName = list.find((d) => d && d.name === pref.name);
      if (byName) return byName;
    }
  } catch { /* 权限或上下文不支持 getDevices，回退手动选择 */ }
  return null;
}

/** 按骑行台上报的 Supported Power Range 裁剪并按步进对齐目标功率 */
export function clampTargetPower(watts, powerRange) {
  let w = Math.round(watts);
  if (!powerRange || !(powerRange.max > powerRange.min)) return w;
  w = Math.max(powerRange.min, Math.min(powerRange.max, w));
  if (powerRange.step > 1) {
    w = powerRange.min + Math.round((w - powerRange.min) / powerRange.step) * powerRange.step;
    w = Math.max(powerRange.min, Math.min(powerRange.max, w));
  }
  return w;
}

/** Return the acknowledged setting, or null if the trainer did not confirm reducing resistance. */
export async function releaseTrainerLoad(trainer, crr, isCurrent) {
  const watts = clampTargetPower(0, trainer.powerRange);
  const commands = [];
  if (trainer.features?.simulation !== false) {
    commands.push({ setting: { grade: 0 }, send: () => trainer.setSimulation({ grade: 0, crr, cw: 0.51 }, isCurrent) });
  }
  if (trainer.features?.powerTarget !== false) {
    commands.push({ setting: { watts }, send: () => trainer.setTargetPower(watts, isCurrent) });
  }
  // 没有设备上报的阻力范围时，不能假定 0 档就是最低挡。
  if (trainer.features?.resistanceTarget && trainer.resistanceRange?.max > trainer.resistanceRange?.min) {
    const level = percentToResistanceLevel(0, trainer.resistanceRange);
    commands.push({ setting: { level }, send: () => trainer.setTargetResistance(level, isCurrent) });
  }
  for (let attempt = 0; attempt < 2 && commands.length; attempt++) {
    for (const command of [...commands]) {
      if (!isCurrent() || trainer.state !== 'connected') return null;
      let result;
      try { result = await command.send(); } catch { /* A failed write may be retried. */ }
      if (!isCurrent() || trainer.state !== 'connected') return null;
      if (result?.ok) return command.setting;
      if (result?.result === 0x02) commands.splice(commands.indexOf(command), 1);
    }
    if (!attempt && commands.length) await new Promise(resolve => setTimeout(resolve, 350));
  }
  return null;
}

/** 按骑行台上报的 Supported Resistance Level Range（0x2AD6）裁剪并按步进对齐目标阻力挡 */
export function clampTargetResistance(level, resistanceRange) {
  let v = Number(level);
  if (!Number.isFinite(v)) v = 0;
  if (!resistanceRange || !(resistanceRange.max > resistanceRange.min)) {
    return Math.round(Math.max(0, Math.min(100, v)) * 10) / 10;
  }
  v = Math.max(resistanceRange.min, Math.min(resistanceRange.max, v));
  if (resistanceRange.step > 0) {
    v = resistanceRange.min + Math.round((v - resistanceRange.min) / resistanceRange.step) * resistanceRange.step;
    v = Math.max(resistanceRange.min, Math.min(resistanceRange.max, v));
  }
  return Math.round(v * 10) / 10;
}

/** 将 UI 阻力百分比（0–100%）映射到骑行台阻力范围 */
export function percentToResistanceLevel(pct, resistanceRange) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  if (!resistanceRange || !(resistanceRange.max > resistanceRange.min)) return Math.round(p);
  const raw = resistanceRange.min + (p / 100) * (resistanceRange.max - resistanceRange.min);
  return clampTargetResistance(raw, resistanceRange);
}

function waitCancelable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(t); resolve(); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 蓝牙 FTMS 骑行台 */
export class FtmsTrainer extends Device {
  constructor() {
    super();
    this.kind = 'ftms';
    this.state = 'disconnected';
    this.queue = Promise.resolve();
    this.pending = null; // { op, resolve, timer }
    this.features = null;
    this.powerRange = null;
    this.resistanceRange = null;
    this.userDisconnect = false;
    this._ac = null;
    this._devAc = null;
    this._reconnecting = false;
  }

  _clearPending() {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    const { resolve } = this.pending;
    this.pending = null;
    resolve(null);
  }

  async _attachAndSetup(device) {
    this.device = device;
    this.name = this.device.name || t`骑行台`;
    this._devAc = new AbortController();
    this.device.addEventListener('gattserverdisconnected', () => this.onDisconnected(), { signal: this._devAc.signal });
    try {
      await this.setup();
    } catch (e) {
      this.userDisconnect = true;
      this._ac?.abort();
      this._devAc?.abort();
      this._devAc = null;
      this._clearPending();
      this.cp = null;
      try { if (this.device?.gatt?.connected) this.device.gatt.disconnect(); } catch { /* ignore */ }
      throw e;
    }
  }

  async connect() {
    this.userDisconnect = false;
    this._devAc?.abort();
    this._devAc = null;
    this.status('connecting', t`选择骑行台…`);
    notifyDesktopChooserRole('ftms');
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [UUID.FTMS_SERVICE] }],
      optionalServices: [UUID.FTMS_SERVICE],
    });
    await this._attachAndSetup(device);
  }

  /** 尝试静默自动重连上次保存的骑行台；不可用或失败时返回 false，由调用方优雅回退 */
  async connectRemembered(pref) {
    const device = await findRememberedBluetoothDevice(pref);
    if (!device) return false;
    this.userDisconnect = false;
    this._devAc?.abort();
    this._devAc = null;
    try {
      await this._attachAndSetup(device);
      return true;
    } catch (e) {
      this.log('info', t`自动重连上次骑行台失败（将回退手动选择）：${e.message}`);
      this.status('disconnected', t`已断开`);
      return false;
    }
  }

  async setup() {
    this._ac?.abort();
    this._ac = new AbortController();
    const { signal } = this._ac;
    this.status('connecting', t`连接 ${this.name}…`);
    const server = await this.device.gatt.connect();
    const svc = await server.getPrimaryService(UUID.FTMS_SERVICE);
    this.cp = await svc.getCharacteristic(UUID.CONTROL_POINT);
    const bikeData = await svc.getCharacteristic(UUID.INDOOR_BIKE_DATA);

    try {
      this.features = parseFeature(await (await svc.getCharacteristic(UUID.FTMS_FEATURE)).readValue());
      const mark = (on) => (on ? '✓' : '✗');
      this.log('info', t`特性：坡度模拟${mark(this.features.simulation)} 目标功率${mark(this.features.powerTarget)} 阻力挡${mark(this.features.resistanceTarget)} 功率测量${mark(this.features.powerMeasurement)}`);
    } catch (e) { this.log('err', t`读取特性失败：${e.message}`); }
    try {
      this.powerRange = parsePowerRange(await (await svc.getCharacteristic(UUID.SUPPORTED_POWER)).readValue());
      this.log('info', this.powerRange.step > 1
        ? t`功率范围 ${this.powerRange.min}–${this.powerRange.max} W（步进 ${this.powerRange.step} W）`
        : t`功率范围 ${this.powerRange.min}–${this.powerRange.max} W`);
    } catch { /* 可选特征 */ }
    try {
      this.resistanceRange = parseResistanceRange(await (await svc.getCharacteristic(UUID.SUPPORTED_RESISTANCE)).readValue());
      if (this.resistanceRange) {
        this.log('info', t`阻力范围 ${this.resistanceRange.min}–${this.resistanceRange.max}（步进 ${this.resistanceRange.step}）`);
      }
    } catch { /* 可选特征 */ }

    this.cp.addEventListener('characteristicvaluechanged', (e) => this.onControlResponse(e.target.value), { signal });
    await this.cp.startNotifications();
    bikeData.addEventListener('characteristicvaluechanged', (e) => {
      try {
        const d = parseIndoorBikeData(e.target.value);
        if (d.power != null || d.cadence != null || d.speedKmh != null || d.heartRate != null) this.emit('data', d);
      } catch (err) {
        this.log('err', t`解析骑行数据失败：${err.message}`);
      }
    }, { signal });
    await bikeData.startNotifications();
    try {
      const machineStatus = await svc.getCharacteristic(UUID.MACHINE_STATUS);
      machineStatus.addEventListener('characteristicvaluechanged', (e) => {
        try {
          const st = parseMachineStatus(e.target.value);
          if (!st) return;
          this.log('rx', t`设备状态：${st.text}`);
          this.emit('machine-status', st);
        } catch (err) {
          this.log('err', t`解析设备状态失败：${err.message}`);
        }
      }, { signal });
      await machineStatus.startNotifications();
    } catch { /* 可选特征 0x2ADA */ }

    const ctl = await this.command(encodeRequestControl());
    if (!ctl) throw new Error(t`骑行台未响应控制请求（超时或写入失败）`);
    if (!ctl.ok) throw new Error(t`骑行台拒绝控制：${ctl.text}`);
    await this.command(encodeStart());
    this.status('connected', this.name);
  }

  /** 串行写控制点（排队）；控制权丢失时重新请求控制并重发一次原指令 */
  command(bytes, isCurrent = () => true) {
    const session = this._ac;
    const active = () => session === this._ac && !session?.signal.aborted && isCurrent();
    const run = async () => {
      if (!this.cp || this.state === 'disconnected' || !active()) return null;
      const res = await this.send(bytes);
      if (res && res.result === 0x05 && bytes[0] !== OP.REQUEST_CONTROL && active()) {
        this.log('info', t`控制权丢失，重新请求`);
        const ctl = await this.send(encodeRequestControl());
        if (ctl?.ok && active()) return this.send(bytes);
      }
      return res;
    };
    this.queue = this.queue.then(run, run);
    return this.queue;
  }

  /** 写一条指令并等待应答（超时 2.5 s 视为无应答）；只能在队列内调用 */
  async send(bytes) {
    const op = bytes[0];
    this.log('tx', `${OP_NAME[op] ?? op.toString(16)}  ${hex(bytes)}`);
    const reply = new Promise((resolve) => {
      this.pending = { op, resolve, timer: setTimeout(() => { this.log('err', t`${OP_NAME[op] ?? op} 无应答`); this.pending = null; resolve(null); }, 2500) };
    });
    try {
      await (this.cp.writeValueWithResponse ? this.cp.writeValueWithResponse(bytes) : this.cp.writeValue(bytes));
    } catch (e) {
      clearTimeout(this.pending?.timer);
      this.pending = null;
      this.log('err', t`写入失败：${e.message}`);
      return null;
    }
    return reply;
  }

  onControlResponse(dv) {
    const r = parseControlResponse(dv);
    if (!r) return;
    this.log(r.ok ? 'rx' : 'err', t`应答 ${OP_NAME[r.requestOp] ?? r.requestOp}：${r.text}`);
    if (this.pending && this.pending.op === r.requestOp) {
      clearTimeout(this.pending.timer);
      const { resolve } = this.pending;
      this.pending = null;
      resolve(r);
    }
  }

  supports(mode) {
    if (!this.features) return true;
    if (mode === 'sim') return !!this.features.simulation;
    if (mode === 'erg') return !!this.features.powerTarget;
    if (mode === 'res') return !!this.features.resistanceTarget;
    return false;
  }

  setSimulation(params, isCurrent) {
    if (this.features && !this.features.simulation) return Promise.resolve(null);
    return this.command(encodeSimulation(params), isCurrent);
  }
  setTargetPower(watts, isCurrent) {
    if (this.features && !this.features.powerTarget) return Promise.resolve(null);
    const clamped = clampTargetPower(watts, this.powerRange);
    return this.command(encodeTargetPower(clamped), isCurrent).then((res) => res?.ok ? { ...res, setting: { watts: clamped } } : res);
  }
  setTargetResistance(level, isCurrent) {
    if (this.features && !this.features.resistanceTarget) return Promise.resolve(null);
    const clamped = clampTargetResistance(level, this.resistanceRange);
    return this.command(encodeTargetResistance(clamped), isCurrent).then((res) => res?.ok ? { ...res, setting: { level: clamped } } : res);
  }
  startSpinDown() {
    return this.command(encodeSpinDownStart());
  }
  ignoreSpinDown() {
    return this.command(encodeSpinDownIgnore());
  }

  async onDisconnected() {
    this._ac?.abort();
    this._clearPending();
    this.cp = null;
    const devSignal = this._devAc?.signal;
    if (this.userDisconnect || !devSignal || devSignal.aborted) {
      this._devAc?.abort();
      this._devAc = null;
      this.status('disconnected', t`已断开`);
      return;
    }
    if (this._reconnecting) return;
    this._reconnecting = true;
    try {
      for (let i = 1; i <= 5; i++) {
        this.status('reconnecting', t`连接中断，重连第 ${i} 次…`);
        await waitCancelable(1000 * i, devSignal);
        if (this.userDisconnect || !devSignal || devSignal.aborted) { this.status('disconnected', t`已断开`); return; }
        try { await this.setup(); return; } catch (e) { this.log('err', t`重连失败：${e.message}`); }
        if (this.userDisconnect || !devSignal || devSignal.aborted) { this.status('disconnected', t`已断开`); return; }
      }
      this._devAc?.abort();
      this._devAc = null;
      this.status('disconnected', t`重连失败`);
    } finally {
      this._reconnecting = false;
    }
  }

  disconnect() {
    this.userDisconnect = true;
    this._ac?.abort();
    this._devAc?.abort();
    this._devAc = null;
    this._clearPending();
    this.cp = null;
    this.device?.gatt?.connected && this.device.gatt.disconnect();
    this.status('disconnected', t`已断开`);
  }
}

/** 蓝牙心率带（支持意外断线自动重连） */
export class HeartRateMonitor extends Device {
  constructor() {
    super();
    this.kind = 'hr';
    this.state = 'disconnected';
    this.userDisconnect = false;
    this._ac = null;
    this._devAc = null;
    this._reconnecting = false;
  }
  async _attachAndSetup(device) {
    this.device = device;
    this.name = this.device.name || t`心率带`;
    this._devAc = new AbortController();
    this.device.addEventListener('gattserverdisconnected', () => this.onDisconnected(), { signal: this._devAc.signal });
    try {
      await this.setup();
    } catch (e) {
      this.userDisconnect = true;
      this._ac?.abort();
      this._devAc?.abort();
      this._devAc = null;
      try { if (this.device?.gatt?.connected) this.device.gatt.disconnect(); } catch { /* ignore */ }
      throw e;
    }
  }
  async connect() {
    this.userDisconnect = false;
    this._devAc?.abort();
    this._devAc = null;
    this.status('connecting', t`选择心率带…`);
    notifyDesktopChooserRole('hr');
    const device = await navigator.bluetooth.requestDevice({ filters: [{ services: [UUID.HR_SERVICE] }] });
    await this._attachAndSetup(device);
  }
  async connectRemembered(pref) {
    const device = await findRememberedBluetoothDevice(pref);
    if (!device) return false;
    this.userDisconnect = false;
    this._devAc?.abort();
    this._devAc = null;
    try {
      await this._attachAndSetup(device);
      return true;
    } catch (e) {
      this.log('info', t`自动重连上次心率带失败：${e.message}`);
      this.status('disconnected', t`已断开`);
      return false;
    }
  }
  async setup() {
    this._ac?.abort();
    this._ac = new AbortController();
    const { signal } = this._ac;
    this.status('connecting', t`连接 ${this.name}…`);
    const svc = await (await this.device.gatt.connect()).getPrimaryService(UUID.HR_SERVICE);
    const ch = await svc.getCharacteristic(UUID.HR_MEASUREMENT);
    ch.addEventListener('characteristicvaluechanged', (e) => {
      try {
        if (e.target.value?.byteLength >= 2) this.emit('data', { heartRate: parseHeartRate(e.target.value) });
      } catch (err) { this.log('err', t`解析心率失败：${err.message}`); }
    }, { signal });
    await ch.startNotifications();
    this.status('connected', this.name);
  }
  async onDisconnected() {
    this._ac?.abort();
    const devSignal = this._devAc?.signal;
    if (this.userDisconnect || !devSignal || devSignal.aborted) {
      this._devAc?.abort();
      this._devAc = null;
      this.status('disconnected', t`已断开`);
      return;
    }
    if (this._reconnecting) return;
    this._reconnecting = true;
    try {
      for (let i = 1; i <= 5; i++) {
        this.status('reconnecting', t`心率带中断，重连第 ${i} 次…`);
        await waitCancelable(1000 * i, devSignal);
        if (this.userDisconnect || !devSignal || devSignal.aborted) { this.status('disconnected', t`已断开`); return; }
        try { await this.setup(); return; } catch (e) { this.log('err', t`心率带重连失败：${e.message}`); }
        if (this.userDisconnect || !devSignal || devSignal.aborted) { this.status('disconnected', t`已断开`); return; }
      }
      this._devAc?.abort();
      this._devAc = null;
      this.status('disconnected', t`心率带重连失败`);
    } finally {
      this._reconnecting = false;
    }
  }
  disconnect() {
    this.userDisconnect = true;
    this._ac?.abort();
    this._devAc?.abort();
    this._devAc = null;
    this.device?.gatt?.connected && this.device.gatt.disconnect();
    this.status('disconnected', t`已断开`);
  }
}

/** 独立蓝牙功率计（Cycling Power Service 0x1818 / 0x2A63；支持瞬时功率与可选曲柄踏频推算） */
export class CyclingPowerMeter extends Device {
  constructor() {
    super();
    this.kind = 'pm';
    this.state = 'disconnected';
    this.userDisconnect = false;
    this._ac = null;
    this._devAc = null;
    this._reconnecting = false;
    this._lastCrank = null;
    this._lastCrankChangedAt = 0;
    this._lastCadence = null;
  }
  async _attachAndSetup(device) {
    this.device = device;
    this.name = this.device.name || t`功率计`;
    this._devAc = new AbortController();
    this.device.addEventListener('gattserverdisconnected', () => this.onDisconnected(), { signal: this._devAc.signal });
    try {
      await this.setup();
    } catch (e) {
      this.userDisconnect = true;
      this._ac?.abort();
      this._devAc?.abort();
      this._devAc = null;
      try { if (this.device?.gatt?.connected) this.device.gatt.disconnect(); } catch { /* ignore */ }
      throw e;
    }
  }
  async connect() {
    this.userDisconnect = false;
    this._devAc?.abort();
    this._devAc = null;
    this.status('connecting', t`选择功率计…`);
    notifyDesktopChooserRole('pm');
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [UUID.CPS_SERVICE] }],
      optionalServices: [UUID.CPS_SERVICE],
    });
    await this._attachAndSetup(device);
  }
  async connectRemembered(pref) {
    const device = await findRememberedBluetoothDevice(pref);
    if (!device) return false;
    this.userDisconnect = false;
    this._devAc?.abort();
    this._devAc = null;
    try {
      await this._attachAndSetup(device);
      return true;
    } catch (e) {
      this.log('info', t`自动重连上次功率计失败：${e.message}`);
      this.status('disconnected', t`已断开`);
      return false;
    }
  }
  async setup() {
    this._ac?.abort();
    this._ac = new AbortController();
    this._lastCrank = null;
    this._lastCrankChangedAt = 0;
    this._lastCadence = null;
    const { signal } = this._ac;
    this.status('connecting', t`连接 ${this.name}…`);
    const svc = await (await this.device.gatt.connect()).getPrimaryService(UUID.CPS_SERVICE);
    const ch = await svc.getCharacteristic(UUID.CPS_MEASUREMENT);
    ch.addEventListener('characteristicvaluechanged', (e) => {
      try {
        const d = parseCyclingPowerMeasurement(e.target.value);
        if (!d) return;
        const now = Date.now();
        const out = { power: Math.max(0, d.power) };
        if (d.crankRevs != null && d.crankEventTime != null) {
          if (this._lastCrank) {
            const rpm = computeCrankCadence(this._lastCrank, d);
            if (rpm != null) {
              this._lastCadence = rpm;
              this._lastCrankChangedAt = now;
              out.cadence = rpm;
            } else if (now - this._lastCrankChangedAt >= 2500) {
              this._lastCadence = 0;
              out.cadence = 0;
            } else if (this._lastCadence != null) {
              out.cadence = this._lastCadence;
            }
          } else {
            this._lastCrankChangedAt = now;
          }
          this._lastCrank = { crankRevs: d.crankRevs, crankEventTime: d.crankEventTime };
        }
        this.emit('data', out);
      } catch (err) {
        this.log('err', t`解析功率计数据失败：${err.message}`);
      }
    }, { signal });
    await ch.startNotifications();
    this.status('connected', this.name);
  }
  async onDisconnected() {
    this._ac?.abort();
    const devSignal = this._devAc?.signal;
    if (this.userDisconnect || !devSignal || devSignal.aborted) {
      this._devAc?.abort();
      this._devAc = null;
      this.status('disconnected', t`已断开`);
      return;
    }
    if (this._reconnecting) return;
    this._reconnecting = true;
    try {
      for (let i = 1; i <= 5; i++) {
        this.status('reconnecting', t`功率计中断，重连第 ${i} 次…`);
        await waitCancelable(1000 * i, devSignal);
        if (this.userDisconnect || !devSignal || devSignal.aborted) { this.status('disconnected', t`已断开`); return; }
        try { await this.setup(); return; } catch (e) { this.log('err', t`功率计重连失败：${e.message}`); }
        if (this.userDisconnect || !devSignal || devSignal.aborted) { this.status('disconnected', t`已断开`); return; }
      }
      this._devAc?.abort();
      this._devAc = null;
      this.status('disconnected', t`功率计重连失败`);
    } finally {
      this._reconnecting = false;
    }
  }
  disconnect() {
    this.userDisconnect = true;
    this._ac?.abort();
    this._devAc?.abort();
    this._devAc = null;
    this.device?.gatt?.connected && this.device.gatt.disconnect();
    this.status('disconnected', t`已断开`);
  }
}

/** 独立蓝牙踏频/速度传感器（Cycling Speed and Cadence Service 0x1816 / 0x2A5B） */
export class CadenceSpeedSensor extends Device {
  constructor({ wheelCircMm = 2096, staleMs = 2600, nowFn = () => Date.now() } = {}) {
    super();
    this.kind = 'csc';
    this.wheelCircMm = wheelCircMm;
    this._staleMs = Math.max(50, Number(staleMs) || 2600);
    this._now = nowFn;
    this.state = 'disconnected';
    this.userDisconnect = false;
    this._ac = null;
    this._devAc = null;
    this._reconnecting = false;
    this._lastCrank = null;
    this._lastWheel = null;
    this._lastCrankChangedAt = 0;
    this._lastCadence = null;
    this._watchdog = null;
  }
  _clearWatchdog() {
    if (this._watchdog != null) {
      clearTimeout(this._watchdog);
      this._watchdog = null;
    }
  }
  _armWatchdog() {
    this._clearWatchdog();
    this._watchdog = setTimeout(() => {
      this._watchdog = null;
      if (this.state === 'connected' && (this._lastCadence ?? 0) > 0) {
        this._lastCadence = 0;
        this.emit('data', { cadence: 0 });
      }
    }, this._staleMs);
  }
  async _attachAndSetup(device) {
    this.device = device;
    this.name = this.device.name || t`踏频/速度计`;
    this._devAc = new AbortController();
    this.device.addEventListener('gattserverdisconnected', () => this.onDisconnected(), { signal: this._devAc.signal });
    try {
      await this.setup();
    } catch (e) {
      this.userDisconnect = true;
      this._clearWatchdog();
      this._ac?.abort();
      this._devAc?.abort();
      this._devAc = null;
      try { if (this.device?.gatt?.connected) this.device.gatt.disconnect(); } catch { /* ignore */ }
      throw e;
    }
  }
  async connect() {
    this.userDisconnect = false;
    this._devAc?.abort();
    this._devAc = null;
    this.status('connecting', t`选择踏频/速度计…`);
    notifyDesktopChooserRole('csc');
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [UUID.CSC_SERVICE] }],
      optionalServices: [UUID.CSC_SERVICE],
    });
    await this._attachAndSetup(device);
  }
  async connectRemembered(pref) {
    const device = await findRememberedBluetoothDevice(pref);
    if (!device) return false;
    this.userDisconnect = false;
    this._devAc?.abort();
    this._devAc = null;
    try {
      await this._attachAndSetup(device);
      return true;
    } catch (e) {
      this.log('info', t`自动重连上次踏频/速度计失败：${e.message}`);
      this.status('disconnected', t`已断开`);
      return false;
    }
  }
  async setup() {
    this._clearWatchdog();
    this._ac?.abort();
    this._ac = new AbortController();
    this._lastCrank = null;
    this._lastWheel = null;
    this._lastCrankChangedAt = 0;
    this._lastCadence = null;
    const { signal } = this._ac;
    this.status('connecting', t`连接 ${this.name}…`);
    const svc = await (await this.device.gatt.connect()).getPrimaryService(UUID.CSC_SERVICE);
    const ch = await svc.getCharacteristic(UUID.CSC_MEASUREMENT);
    ch.addEventListener('characteristicvaluechanged', (e) => {
      try {
        const d = parseCscMeasurement(e.target.value);
        if (!d) return;
        const now = this._now();
        const out = {};
        // 独立处理曲柄包：双模传感器交替推送轮圈包与曲柄包时互不覆盖基线
        if (d.crankRevs != null && d.crankEventTime != null) {
          if (this._lastCrank) {
            const wallGap = now - this._lastCrank.wallMs;
            if (wallGap > 55000) {
              // 超过 55 s 防 16-bit 64 s 计时器回绕产出假尖刺，仅重设基线
              this._lastCrankChangedAt = now;
            } else {
              const m = computeCscMetrics(this._lastCrank, d, this.wheelCircMm);
              if (m.cadence != null) {
                this._lastCadence = m.cadence;
                this._lastCrankChangedAt = now;
                out.cadence = m.cadence;
                this._armWatchdog();
              } else if (now - this._lastCrankChangedAt >= this._staleMs) {
                this._lastCadence = 0;
                out.cadence = 0;
                this._clearWatchdog();
              } else if (this._lastCadence != null) {
                out.cadence = this._lastCadence;
              }
            }
          } else {
            this._lastCrankChangedAt = now;
          }
          this._lastCrank = { crankRevs: d.crankRevs, crankEventTime: d.crankEventTime, wallMs: now };
        }
        // 独立处理车轮包
        if (d.wheelRevs != null && d.wheelEventTime != null) {
          if (this._lastWheel && now - this._lastWheel.wallMs <= 55000) {
            const m = computeCscMetrics(this._lastWheel, d, this.wheelCircMm);
            if (m.speedKmh != null) out.speedKmh = m.speedKmh;
          }
          this._lastWheel = { wheelRevs: d.wheelRevs, wheelEventTime: d.wheelEventTime, wallMs: now };
        }
        if (Object.keys(out).length) this.emit('data', out);
      } catch (err) {
        this.log('err', t`解析踏频/速度计失败：${err.message}`);
      }
    }, { signal });
    await ch.startNotifications();
    this.status('connected', this.name);
  }
  async onDisconnected() {
    this._clearWatchdog();
    this._ac?.abort();
    const devSignal = this._devAc?.signal;
    if (this.userDisconnect || !devSignal || devSignal.aborted) {
      this._devAc?.abort();
      this._devAc = null;
      this.status('disconnected', t`已断开`);
      return;
    }
    if (this._reconnecting) return;
    this._reconnecting = true;
    try {
      for (let i = 1; i <= 5; i++) {
        this.status('reconnecting', t`踏频/速度计中断，重连第 ${i} 次…`);
        await waitCancelable(1000 * i, devSignal);
        if (this.userDisconnect || !devSignal || devSignal.aborted) { this.status('disconnected', t`已断开`); return; }
        try { await this.setup(); return; } catch (e) { this.log('err', t`踏频/速度计重连失败：${e.message}`); }
        if (this.userDisconnect || !devSignal || devSignal.aborted) { this.status('disconnected', t`已断开`); return; }
      }
      this._devAc?.abort();
      this._devAc = null;
      this.status('disconnected', t`踏频/速度计重连失败`);
    } finally {
      this._reconnecting = false;
    }
  }
  disconnect() {
    this.userDisconnect = true;
    this._clearWatchdog();
    this._ac?.abort();
    this._devAc?.abort();
    this._devAc = null;
    this.device?.gatt?.connected && this.device.gatt.disconnect();
    this.status('disconnected', t`已断开`);
  }
}

/**
 * 键盘模拟骑行台：骑手按设定功率输出（↑↓ 调节），踏频随坡度变化。
 * 收到的控制指令同样经过编码，并在日志中显示字节，便于对照真机。
 */
export class SimulatedTrainer extends Device {
  constructor() {
    super();
    this.kind = 'sim';
    this.name = t`键盘模拟器`;
    this.state = 'disconnected';
    this.targetWatts = 0;
    this.grade = 0;
    this.resistanceLevel = 0;
    this.speedKmh = 0;
  }
  supports() { return true; }
  async connect() {
    this.status('connected', this.name);
    this.log('info', t`模拟器已启动：↑/↓ 调整功率 ±10 W（Shift ±50 W），0 停止踩踏`);
    this.timer = setInterval(() => this.tick(), 250);
  }
  tick() {
    const w = Math.max(0, this.targetWatts);
    const cadence = w === 0 ? 0 : Math.max(55, Math.min(100, 92 - this.grade * 2.5 + (Math.random() - 0.5) * 3));
    const power = w === 0 ? 0 : Math.round(w + (Math.random() - 0.5) * 8);
    // 经过编码→解码，与真机同一条数据路径
    this.emit('data', parseIndoorBikeData(encodeIndoorBikeData({ speedKmh: this.speedKmh, cadence, power })));
  }
  adjust(delta) { this.targetWatts = Math.max(0, Math.min(1200, this.targetWatts + delta)); }
  setSimulation(params) {
    this.grade = params.grade;
    this.log('tx', t`坡度模拟  ${hex(encodeSimulation(params))}`);
    return Promise.resolve({ ok: true });
  }
  setTargetPower(watts) {
    // 停踩时仍可模拟下发 ERG，直到用户重新踩踏才恢复输出。
    if (this.targetWatts > 0) this.targetWatts = watts;
    this.log('tx', t`目标功率  ${hex(encodeTargetPower(watts))}`);
    return Promise.resolve({ ok: true, setting: { watts } });
  }
  setTargetResistance(level) {
    this.resistanceLevel = clampTargetResistance(level, null);
    this.log('tx', t`目标阻力  ${hex(encodeTargetResistance(this.resistanceLevel))}`);
    return Promise.resolve({ ok: true, setting: { level: this.resistanceLevel } });
  }
  startSpinDown() {
    this.log('tx', t`Spindown 校准  ${hex(encodeSpinDownStart())}`);
    this._clearSpinTimers();
    this._spinTimers = [
      setTimeout(() => this.emit('machine-status', { op: 0x14, kind: 'spindown', spinDownCode: 0x01, spinDownState: 'requested', text: t`已请求 Spindown 校准，请加速至目标速度` }), 200),
      setTimeout(() => this.emit('machine-status', { op: 0x14, kind: 'spindown', spinDownCode: 0x04, spinDownState: 'stop-pedaling', text: t`已达目标速度，请立即停止踩踏并让飞轮自由滑行` }), 2400),
      setTimeout(() => this.emit('machine-status', { op: 0x14, kind: 'spindown', spinDownCode: 0x02, spinDownState: 'success', text: t`Spindown 校准成功` }), 4800),
    ];
    return Promise.resolve({ ok: true, result: 0x01, text: t`成功`, targetSpeedLowKmh: 35, targetSpeedHighKmh: 38 });
  }
  ignoreSpinDown() {
    this._clearSpinTimers();
    this.log('tx', t`取消 Spindown  ${hex(encodeSpinDownIgnore())}`);
    return Promise.resolve({ ok: true, result: 0x01, text: t`成功` });
  }
  _clearSpinTimers() {
    for (const t of this._spinTimers || []) clearTimeout(t);
    this._spinTimers = [];
  }
  disconnect() { this._clearSpinTimers(); clearInterval(this.timer); this.status('disconnected', t`已停止`); }
}
