// 用模拟的 Web Bluetooth GATT 验证 FtmsTrainer 的握手、指令应答、控制权恢复与断线重连。
// 这不能替代真机测试：真机的时序、特性组合与固件差异只能在实际骑行台上验证。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FtmsTrainer } from '../js/devices.js';
import { UUID, encodeIndoorBikeData, hex } from '../js/ftms-codec.js';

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
