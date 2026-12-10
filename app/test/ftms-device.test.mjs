// 用模拟的 Web Bluetooth GATT 验证 FtmsTrainer 的握手、指令应答、控制权恢复与断线重连。
// 这不能替代真机测试：真机的时序、特性组合与固件差异只能在实际骑行台上验证。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FtmsTrainer, HeartRateMonitor, clampTargetPower, releaseTrainerLoad } from '../js/devices.js';
import { UUID, encodeIndoorBikeData, parseIndoorBikeData, hex } from '../js/ftms-codec.js';

const dvOf = (bytes) => new DataView(new Uint8Array(bytes).buffer);

class MockChar extends EventTarget {
  constructor(uuid, { value, onWrite } = {}) {
    super();
    this.uuid = uuid;
    this.value = value ? dvOf(value) : null;
    this.onWrite = onWrite;
    this.notifying = false;
  }
  async readValue() { if (!this.value) throw new Error('not readable'); return this.value; }
  async startNotifications() { this.notifying = true; return this; }
  async writeValueWithResponse(bytes) { await this.onWrite?.(Uint8Array.from(bytes)); }
  push(bytes) { this.value = bytes instanceof DataView ? bytes : dvOf(bytes); this.dispatchEvent(new Event('characteristicvaluechanged')); }
}

function makeTrainer({ features = [0x02, 0x40, 0, 0, 0x0c, 0x20, 0, 0], respond = () => 0x01 } = {}) {
  const writes = [];
  const cp = new MockChar(UUID.CONTROL_POINT, {
    onWrite: (bytes) => {
      writes.push(hex(bytes));
      const result = respond(bytes, writes.length);
      if (result != null) setTimeout(() => cp.push([0x80, bytes[0], result]), 5);
    },
  });
  const chars = {
    [UUID.CONTROL_POINT]: cp,
    [UUID.INDOOR_BIKE_DATA]: new MockChar(UUID.INDOOR_BIKE_DATA),
    [UUID.FTMS_FEATURE]: new MockChar(UUID.FTMS_FEATURE, { value: features }),
    [UUID.SUPPORTED_POWER]: new MockChar(UUID.SUPPORTED_POWER, { value: [0, 0, 0xd0, 0x07, 1, 0] }),
  };
  const device = new EventTarget();
  device.name = 'Mock KICKR';
  device.connects = 0;
  device.failConnects = 0;
  device.gatt = {
    connected: false,
    async connect() {
      device.connects++;
      if (device.failConnects > 0) { device.failConnects--; throw new Error('mock connect fail'); }
      this.connected = true;
      return { getPrimaryService: async (uuid) => { assert.equal(uuid, UUID.FTMS_SERVICE); return { getCharacteristic: async (u) => { if (!chars[u]) throw new Error('no char'); return chars[u]; } }; } };
    },
    disconnect() { this.connected = false; device.dispatchEvent(new Event('gattserverdisconnected')); },
  };
  Object.defineProperty(globalThis.navigator, 'bluetooth', { configurable: true, value: { requestDevice: async (opts) => { assert.deepEqual(opts.filters, [{ services: [UUID.FTMS_SERVICE] }]); return device; } } });
  return { writes, chars, device, cp };
}

test('连接：读特性、开通知、请求控制→开始，状态变为 connected', async () => {
  const { writes, chars } = makeTrainer();
  const t = new FtmsTrainer();
  const statuses = [];
  t.addEventListener('status', (e) => statuses.push(e.detail.state));
  await t.connect();
  assert.deepEqual(writes, ['00', '07']);
  assert.equal(t.state, 'connected');
  assert.ok(t.features.simulation && t.features.powerTarget);
  assert.deepEqual(t.powerRange, { min: 0, max: 2000, step: 1 });
  assert.ok(chars[UUID.CONTROL_POINT].notifying && chars[UUID.INDOOR_BIKE_DATA].notifying);
  assert.deepEqual(statuses.slice(-1), ['connected']);
});

test('骑行数据通知转为 data 事件', async () => {
  const { chars } = makeTrainer();
  const t = new FtmsTrainer();
  await t.connect();
  const got = new Promise((r) => t.addEventListener('data', (e) => r(e.detail), { once: true }));
  chars[UUID.INDOOR_BIKE_DATA].push(encodeIndoorBikeData({ speedKmh: 30, cadence: 90, power: 245 }));
  const d = await got;
  assert.deepEqual([d.power, d.cadence, d.speedKmh], [245, 90, 30]);
});

test('坡度指令串行发送并等待应答', async () => {
  const { writes } = makeTrainer();
  const t = new FtmsTrainer();
  await t.connect();
  const rs = await Promise.all([t.setSimulation({ grade: 4 }), t.setSimulation({ grade: 4.5 }), t.setTargetPower(200)]);
  assert.deepEqual(writes.slice(2), ['11 00 00 90 01 28 33', '11 00 00 c2 01 28 33', '05 c8 00']);
  assert.ok(rs.every((r) => r.ok));
});

test('不支持坡度模拟的骑行台不发 0x11', async () => {
  const { writes } = makeTrainer({ features: [0, 0, 0, 0, 0x08, 0, 0, 0] });
  const t = new FtmsTrainer();
  await t.connect();
  assert.equal(await t.setSimulation({ grade: 3 }), null);
  assert.deepEqual(writes, ['00', '07']);
});

test('骑行台拒绝控制时连接失败', async () => {
  makeTrainer({ respond: (b) => (b[0] === 0x00 ? 0x04 : 0x01) });
  const t = new FtmsTrainer();
  await assert.rejects(t.connect(), /拒绝控制/);
});

test('应答“未获得控制权”时自动重新请求控制', async () => {
  let lost = true;
  const { writes } = makeTrainer({ respond: (b) => { if (b[0] === 0x11 && lost) { lost = false; return 0x05; } return 0x01; } });
  const t = new FtmsTrainer();
  await t.connect();
  await t.setSimulation({ grade: 2 });
  assert.deepEqual(writes, ['00', '07', '11 00 00 c8 00 28 33', '00', '11 00 00 c8 00 28 33']);
});

test('无应答时超时继续，不阻塞后续指令', async () => {
  const { writes } = makeTrainer({ respond: (b) => (b[0] === 0x11 ? null : 0x01) });
  const t = new FtmsTrainer();
  await t.connect();
  const start = Date.now();
  const r = await t.setSimulation({ grade: 1 });
  assert.equal(r, null);
  assert.ok(Date.now() - start >= 2400);
  await t.setTargetPower(150);
  assert.equal(writes.at(-1), '05 96 00');
});

test('意外断线后自动重连并重新握手；主动断开不重连', async () => {
  const { writes, device } = makeTrainer();
  const t = new FtmsTrainer();
  await t.connect();
  device.failConnects = 1; // 第一次重连失败
  const back = new Promise((r) => t.addEventListener('status', (e) => e.detail.state === 'connected' && r(), { once: false }));
  device.gatt.disconnect();
  await back;
  assert.equal(device.connects, 3);
  assert.deepEqual(writes, ['00', '07', '00', '07']);
  t.disconnect();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(t.state, 'disconnected');
  assert.equal(device.connects, 3);
});

test('FTMS 防御：截断包不抛错、功率范围裁剪对齐、重连不重复监听', async () => {
  // 截断的 Indoor Bike Data 包（flags 声明带踏频和功率，但只有 4 字节）
  const truncated = parseIndoorBikeData(dvOf([0x44, 0x00, 0xb8, 0x0b]));
  assert.equal(truncated.speedKmh, 30);
  assert.equal(truncated.cadence, undefined);
  assert.equal(truncated.power, undefined);
  assert.deepEqual(parseIndoorBikeData(dvOf([0x00])), { flags: 0 });

  // clampTargetPower 裁剪与步进对齐
  assert.equal(clampTargetPower(30, { min: 50, max: 1200, step: 5 }), 50);
  assert.equal(clampTargetPower(1500, { min: 50, max: 1200, step: 5 }), 1200);
  assert.equal(clampTargetPower(153, { min: 50, max: 1200, step: 5 }), 155);

  // FtmsTrainer 按 powerRange 裁剪下发，且不支持 powerTarget 时不发 0x05
  const { writes, chars, device } = makeTrainer();
  chars[UUID.SUPPORTED_POWER].value = dvOf([50, 0, 0x20, 0x03, 5, 0]); // min 50, max 800, step 5
  const t = new FtmsTrainer();
  await t.connect();
  await t.setTargetPower(20); // 应裁剪为 50 (0x0032)
  assert.equal(writes.at(-1), '05 32 00');
  await t.setTargetPower(999); // 应裁剪为 800 (0x0320)
  assert.equal(writes.at(-1), '05 20 03');

  // 断线重连后只应收到 1 次 data 事件（无重复监听器）
  const back = new Promise((r) => t.addEventListener('status', (e) => e.detail.state === 'connected' && r(), { once: false }));
  device.gatt.disconnect();
  await back;
  let count = 0;
  t.addEventListener('data', () => count++);
  chars[UUID.INDOOR_BIKE_DATA].push(encodeIndoorBikeData({ speedKmh: 28, cadence: 85, power: 210 }));
  assert.equal(count, 1);
  t.disconnect();

  // 不支持 powerTarget 时跳过 0x05
  const noErg = makeTrainer({ features: [0, 0, 0, 0, 0x00, 0x20, 0, 0] });
  const t2 = new FtmsTrainer();
  await t2.connect();
  assert.equal(await t2.setTargetPower(200), null);
  assert.deepEqual(noErg.writes, ['00', '07']);
  t2.disconnect();
});

test('心率带：数据解析、意外断线自动重连、主动断开不重连', async () => {
  const hrChar = new MockChar(UUID.HR_MEASUREMENT);
  const dev = new EventTarget();
  dev.name = 'Polar H10';
  dev.connects = 0;
  dev.gatt = {
    connected: false,
    async connect() {
      dev.connects++;
      this.connected = true;
      return { getPrimaryService: async (u) => { assert.equal(u, UUID.HR_SERVICE); return { getCharacteristic: async () => hrChar }; } };
    },
    disconnect() { this.connected = false; dev.dispatchEvent(new Event('gattserverdisconnected')); },
  };
  Object.defineProperty(globalThis.navigator, 'bluetooth', { configurable: true, value: { requestDevice: async () => dev } });

  const hr = new HeartRateMonitor();
  await hr.connect();
  const hrs = [];
  hr.addEventListener('data', (e) => hrs.push(e.detail.heartRate));
  hrChar.push([0x00, 148]);
  assert.deepEqual(hrs, [148]);

  const back = new Promise((r) => hr.addEventListener('status', (e) => e.detail.state === 'connected' && r()));
  dev.gatt.disconnect();
  await back;
  assert.equal(dev.connects, 2);
  hrChar.push([0x00, 152]);
  assert.deepEqual(hrs, [148, 152]);

  hr.disconnect();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(hr.state, 'disconnected');
  assert.equal(dev.connects, 2);

  // 主动断开后再次触发 gattserverdisconnected 不得复活重连（无僵尸监听器）
  dev.dispatchEvent(new Event('gattserverdisconnected'));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(hr.state, 'disconnected');
  assert.equal(dev.connects, 2);
});

test('P1 FtmsTrainer：无僵尸重连监听器、请求控制超时报错、断线立即清理在途指令计时器', async () => {
  // 1) 主动 disconnect 后再触发 gattserverdisconnected 不会触发僵尸重连
  const m1 = makeTrainer();
  const t1 = new FtmsTrainer();
  await t1.connect();
  assert.equal(m1.device.connects, 1);
  t1.disconnect();
  m1.device.dispatchEvent(new Event('gattserverdisconnected'));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(t1.state, 'disconnected');
  assert.equal(m1.device.connects, 1, '主动断开后不应产生僵尸重连');

  // 2) 在途指令无应答时发生断线：pending 立即清理并返回 null，不卡住 2.5s
  const m2 = makeTrainer({ respond: (b) => (b[0] === 0x11 ? null : 0x01) });
  const t2 = new FtmsTrainer();
  await t2.connect();
  const tStart = Date.now();
  const pendingCmd = t2.setSimulation({ grade: 5 });
  await new Promise((r) => setTimeout(r, 20));
  const reconnected = new Promise((r) => t2.addEventListener('status', (e) => e.detail.state === 'connected' && r()));
  m2.device.gatt.disconnect();
  const res = await pendingCmd;
  assert.equal(res, null);
  assert.ok(Date.now() - tStart < 1000, '断线应立即清理 pending 计时器');
  await reconnected;
  t2.disconnect();

  // 3) 请求控制 (0x00) 超时无应答：setup() 必须报错而非静默假连接
  const m3 = makeTrainer({ respond: (b) => (b[0] === 0x00 ? null : 0x01) });
  const t3 = new FtmsTrainer();
  await assert.rejects(t3.connect(), /未响应控制请求/);
  assert.notEqual(t3.state, 'connected');
  assert.equal(m3.device.gatt.connected, false);

  // 4) 握手期突然断线（gattserverdisconnected 在 setup() 抛错前触发）：不得启动僵尸重连循环
  const m4 = makeTrainer({ respond: () => null });
  m4.cp.onWrite = async () => {
    m4.device.gatt.disconnect();
    throw new Error('GATT disconnected during handshake');
  };
  const t4 = new FtmsTrainer();
  const states4 = [];
  t4.addEventListener('status', (e) => states4.push(e.detail.state));
  await assert.rejects(t4.connect(), /未响应控制请求|GATT disconnected/);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(m4.device.connects, 1, '握手期断线不得启动僵尸重连');
  assert.equal(t4.state, 'disconnected');

  // 5) 心率带握手期突然断线也不得启动僵尸重连循环
  const hrChar5 = new MockChar(UUID.HR_MEASUREMENT);
  const dev5 = new EventTarget();
  dev5.name = 'Polar Flaky';
  dev5.connects = 0;
  dev5.gatt = {
    connected: false,
    async connect() {
      dev5.connects++;
      this.connected = true;
      return {
        getPrimaryService: async () => ({
          getCharacteristic: async () => {
            this.disconnect();
            throw new Error('HR disconnected during handshake');
          },
        }),
      };
    },
    disconnect() { this.connected = false; dev5.dispatchEvent(new Event('gattserverdisconnected')); },
  };
  Object.defineProperty(globalThis.navigator, 'bluetooth', { configurable: true, value: { requestDevice: async () => dev5 } });
  const hr5 = new HeartRateMonitor();
  await assert.rejects(hr5.connect(), /HR disconnected/);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(dev5.connects, 1, '心率带握手期断线不得启动僵尸重连');
  assert.equal(hr5.state, 'disconnected');
  assert.ok(hrChar5);
});

test('完赛卸载按设备能力发命令，负应答后重试、失败不确认', async () => {
  const onlyPower = [0, 0, 0, 0, 8, 0, 0, 0];
  let failures = 1;
  const mock = makeTrainer({ features: onlyPower, respond: b => b[0] === 5 && failures-- > 0 ? 0x04 : 1 });
  const t = new FtmsTrainer();
  await t.connect();
  t.powerRange = { min: 40, max: 900, step: 5 };
  assert.deepEqual(await releaseTrainerLoad(t, .004, () => true), { watts: 40 });
  assert.deepEqual(mock.writes.slice(2), ['05 28 00', '05 28 00']);
  const broken = makeTrainer({ respond: b => b[0] === 0x11 || b[0] === 5 ? 0x04 : 1 });
  const t2 = new FtmsTrainer();
  await t2.connect();
  assert.equal(await releaseTrainerLoad(t2, .004, () => true), null);
  assert.deepEqual(broken.writes.slice(2).map(w => w.slice(0,2)), ['11','05','11','05']);
  // A newer ride must not receive an outstanding retry from the previous finish.
  let active = true;
  const skip = makeTrainer({ features: onlyPower, respond: b => { if (b[0] === 5) active = false; return b[0] === 5 ? 4 : 1; } });
  const t3 = new FtmsTrainer();
  await t3.connect();
  assert.equal(await releaseTrainerLoad(t3, .004, () => active), null);
  assert.equal(skip.writes.filter(w => w.startsWith('05')).length, 1);
});
