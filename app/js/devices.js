// 设备层：蓝牙 FTMS 骑行台、蓝牙心率带、键盘模拟骑行台。统一事件接口：
//   'data'   detail: { power, cadence, speedKmh, heartRate? }
//   'status' detail: { state: 'connecting'|'connected'|'reconnecting'|'disconnected'|'error', text }
//   'log'    detail: { dir: 'tx'|'rx'|'info'|'err', text }
import {
  UUID, OP, encodeRequestControl, encodeStart, encodeSimulation, encodeTargetPower,
  parseControlResponse, parseFeature, parsePowerRange, parseIndoorBikeData, encodeIndoorBikeData,
  parseHeartRate, hex,
} from './ftms-codec.js';

const OP_NAME = { 0x00: '请求控制', 0x05: '目标功率', 0x07: '开始', 0x11: '坡度模拟' };

class Device extends EventTarget {
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  log(dir, text) { this.emit('log', { dir, text }); }
  status(state, text) { this.state = state; this.emit('status', { state, text }); }
}

export const bluetoothAvailable = () => typeof navigator !== 'undefined' && !!navigator.bluetooth;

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
    commands.push({ setting: { grade: 0 }, send: () => trainer.setSimulation({ grade: 0, crr, cw: 0.51 }) });
  }
  if (trainer.features?.powerTarget !== false) {
    commands.push({ setting: { watts }, send: () => trainer.setTargetPower(watts) });
  }
  for (let attempt = 0; attempt < 2 && commands.length; attempt++) {
    for (const command of [...commands]) {
      if (!isCurrent() || trainer.state !== 'connected') return null;
      let result;
      try { result = await command.send(); } catch { /* A failed write may be retried. */ }
      if (result?.ok) return command.setting;
      if (result?.result === 0x02) commands.splice(commands.indexOf(command), 1);
    }
    if (!attempt && commands.length) await new Promise(resolve => setTimeout(resolve, 350));
  }
  return null;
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

  async connect() {
    this.userDisconnect = false;
    this._devAc?.abort();
    this._devAc = null;
    this.status('connecting', '选择骑行台…');
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [UUID.FTMS_SERVICE] }],
      optionalServices: [UUID.FTMS_SERVICE],
    });
    this.name = this.device.name || '骑行台';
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

  async setup() {
    this._ac?.abort();
    this._ac = new AbortController();
    const { signal } = this._ac;
    this.status('connecting', `连接 ${this.name}…`);
    const server = await this.device.gatt.connect();
    const svc = await server.getPrimaryService(UUID.FTMS_SERVICE);
    this.cp = await svc.getCharacteristic(UUID.CONTROL_POINT);
    const bikeData = await svc.getCharacteristic(UUID.INDOOR_BIKE_DATA);

    try {
      this.features = parseFeature(await (await svc.getCharacteristic(UUID.FTMS_FEATURE)).readValue());
      this.log('info', `特性：坡度模拟${this.features.simulation ? '✓' : '✗'} 目标功率${this.features.powerTarget ? '✓' : '✗'} 功率测量${this.features.powerMeasurement ? '✓' : '✗'}`);
    } catch (e) { this.log('err', `读取特性失败：${e.message}`); }
    try {
      this.powerRange = parsePowerRange(await (await svc.getCharacteristic(UUID.SUPPORTED_POWER)).readValue());
      this.log('info', `功率范围 ${this.powerRange.min}–${this.powerRange.max} W${this.powerRange.step > 1 ? `（步进 ${this.powerRange.step} W）` : ''}`);
    } catch { /* 可选特征 */ }

    this.cp.addEventListener('characteristicvaluechanged', (e) => this.onControlResponse(e.target.value), { signal });
    await this.cp.startNotifications();
    bikeData.addEventListener('characteristicvaluechanged', (e) => {
      try {
        const d = parseIndoorBikeData(e.target.value);
        if (d.power != null || d.cadence != null || d.speedKmh != null) this.emit('data', d);
      } catch (err) {
        this.log('err', `解析骑行数据失败：${err.message}`);
      }
    }, { signal });
    await bikeData.startNotifications();

    const ctl = await this.command(encodeRequestControl());
    if (!ctl) throw new Error('骑行台未响应控制请求（超时或写入失败）');
    if (!ctl.ok) throw new Error(`骑行台拒绝控制：${ctl.text}`);
    await this.command(encodeStart());
    this.status('connected', this.name);
  }

  /** 串行写控制点（排队）；控制权丢失时重新请求控制并重发一次原指令 */
  command(bytes) {
    const run = async () => {
      if (!this.cp || this.state === 'disconnected') return null;
      const res = await this.send(bytes);
      if (res && res.result === 0x05 && bytes[0] !== OP.REQUEST_CONTROL) {
        this.log('info', '控制权丢失，重新请求');
        const ctl = await this.send(encodeRequestControl());
        if (ctl?.ok) return this.send(bytes);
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
      this.pending = { op, resolve, timer: setTimeout(() => { this.log('err', `${OP_NAME[op] ?? op} 无应答`); this.pending = null; resolve(null); }, 2500) };
    });
    try {
      await (this.cp.writeValueWithResponse ? this.cp.writeValueWithResponse(bytes) : this.cp.writeValue(bytes));
    } catch (e) {
      clearTimeout(this.pending?.timer);
      this.pending = null;
      this.log('err', `写入失败：${e.message}`);
      return null;
    }
    return reply;
  }

  onControlResponse(dv) {
    const r = parseControlResponse(dv);
    if (!r) return;
    this.log(r.ok ? 'rx' : 'err', `应答 ${OP_NAME[r.requestOp] ?? r.requestOp}：${r.text}`);
    if (this.pending && this.pending.op === r.requestOp) {
      clearTimeout(this.pending.timer);
      const { resolve } = this.pending;
      this.pending = null;
      resolve(r);
    }
  }

  setSimulation(params) {
    if (this.features && !this.features.simulation) return Promise.resolve(null);
    return this.command(encodeSimulation(params));
  }
  setTargetPower(watts) {
    if (this.features && !this.features.powerTarget) return Promise.resolve(null);
    const clamped = clampTargetPower(watts, this.powerRange);
    return this.command(encodeTargetPower(clamped));
  }

  async onDisconnected() {
    this._ac?.abort();
    this._clearPending();
    this.cp = null;
    const devSignal = this._devAc?.signal;
    if (this.userDisconnect || !devSignal || devSignal.aborted) {
      this._devAc?.abort();
      this._devAc = null;
      this.status('disconnected', '已断开');
      return;
    }
    if (this._reconnecting) return;
    this._reconnecting = true;
    try {
      for (let i = 1; i <= 5; i++) {
        this.status('reconnecting', `连接中断，重连第 ${i} 次…`);
        await waitCancelable(1000 * i, devSignal);
        if (this.userDisconnect || !devSignal || devSignal.aborted) { this.status('disconnected', '已断开'); return; }
        try { await this.setup(); return; } catch (e) { this.log('err', `重连失败：${e.message}`); }
        if (this.userDisconnect || !devSignal || devSignal.aborted) { this.status('disconnected', '已断开'); return; }
      }
      this._devAc?.abort();
      this._devAc = null;
      this.status('disconnected', '重连失败');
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
    this.status('disconnected', '已断开');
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
  async connect() {
    this.userDisconnect = false;
    this._devAc?.abort();
    this._devAc = null;
    this.status('connecting', '选择心率带…');
    this.device = await navigator.bluetooth.requestDevice({ filters: [{ services: [UUID.HR_SERVICE] }] });
    this.name = this.device.name || '心率带';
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
  async setup() {
    this._ac?.abort();
    this._ac = new AbortController();
    const { signal } = this._ac;
    this.status('connecting', `连接 ${this.name}…`);
    const svc = await (await this.device.gatt.connect()).getPrimaryService(UUID.HR_SERVICE);
    const ch = await svc.getCharacteristic(UUID.HR_MEASUREMENT);
    ch.addEventListener('characteristicvaluechanged', (e) => {
      try {
        if (e.target.value?.byteLength >= 2) this.emit('data', { heartRate: parseHeartRate(e.target.value) });
      } catch (err) { this.log('err', `解析心率失败：${err.message}`); }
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
      this.status('disconnected', '已断开');
      return;
    }
    if (this._reconnecting) return;
    this._reconnecting = true;
    try {
      for (let i = 1; i <= 5; i++) {
        this.status('reconnecting', `心率带中断，重连第 ${i} 次…`);
        await waitCancelable(1000 * i, devSignal);
        if (this.userDisconnect || !devSignal || devSignal.aborted) { this.status('disconnected', '已断开'); return; }
        try { await this.setup(); return; } catch (e) { this.log('err', `心率带重连失败：${e.message}`); }
        if (this.userDisconnect || !devSignal || devSignal.aborted) { this.status('disconnected', '已断开'); return; }
      }
      this._devAc?.abort();
      this._devAc = null;
      this.status('disconnected', '心率带重连失败');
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
    this.status('disconnected', '已断开');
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
    this.name = '键盘模拟器';
    this.state = 'disconnected';
    this.targetWatts = 200;
    this.grade = 0;
    this.speedKmh = 0;
  }
  async connect() {
    this.status('connected', this.name);
    this.log('info', '模拟器已启动：↑/↓ 调整功率 ±10 W（Shift ±50 W），0 停止踩踏');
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
    this.log('tx', `坡度模拟  ${hex(encodeSimulation(params))}`);
    return Promise.resolve({ ok: true });
  }
  setTargetPower(watts) { this.targetWatts = watts; this.log('tx', `目标功率  ${hex(encodeTargetPower(watts))}`); return Promise.resolve({ ok: true }); }
  disconnect() { clearInterval(this.timer); this.status('disconnected', '已停止'); }
}
