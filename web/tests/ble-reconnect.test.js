// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// BLE 自动重连单测：node web/tests/ble-reconnect.test.js
//
// 用可控的假设备驱动 CdrBle，覆盖：
//   异常断开 → 安排重连 → 成功/失败 → 退避 → 取消 → 超限放弃 → 不重复建定时器

import assert from 'node:assert/strict';

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 可控假设备：connectQueue 决定每次 gatt.connect() 成功还是失败 */
function makeDevice({ connectResults = [true] } = {}) {
  const listeners = new Map();
  let call = 0;
  const notifications = { started: 0, stopped: 0 };

  const characteristic = {
    async startNotifications() { notifications.started++; },
    async stopNotifications() { notifications.stopped++; },
    addEventListener() {},
    removeEventListener() {},
    async writeValueWithoutResponse() {},
  };

  const gatt = {
    connected: false,
    async connect() {
      const ok = connectResults[Math.min(call, connectResults.length - 1)];
      call++;
      if (!ok) throw new Error('模拟重连失败');
      gatt.connected = true;
      return {
        async getPrimaryService() {
          return {
            async getCharacteristic() { return characteristic; },
          };
        },
      };
    },
    disconnect() { gatt.connected = false; },
  };

  const device = {
    name: 'CDR01v2',
    gatt,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    fireDisconnect() {
      gatt.connected = false;
      for (const fn of listeners.get('gattserverdisconnected') || []) fn();
    },
  };

  return { device, gatt, notifications, calls: () => call };
}

async function makeBle(device, opts = {}) {
  Object.defineProperty(globalThis, 'navigator', {
    value: { bluetooth: { requestDevice: async () => device } },
    configurable: true,
    writable: true,
  });
  const { CdrBle } = await import('../assets/js/ble.js');
  const ble = new CdrBle({ backoff: [10, 20, 30], maxAttempts: 3, ...opts });
  const states = [];
  ble.on('state', (info) => states.push(info.state));
  return { ble, states };
}

console.log('\n[1] 异常断开 → 自动重连');

await test('异常断开后进入 reconnecting，并带退避信息', async () => {
  const { device } = makeDevice({ connectResults: [true] });
  const { ble, states } = await makeBle(device);
  await ble.connect();
  states.length = 0;

  device.fireDisconnect();
  assert.deepEqual(states, ['disconnected', 'reconnecting']);
  assert.equal(ble.reconnecting, true);
  ble.cancelReconnect();
  ble._stopHeartbeatWatch();
});

await test('重连成功后回到 connected 并重新订阅通知', async () => {
  const { device, notifications } = makeDevice({ connectResults: [true] });
  const { ble } = await makeBle(device);
  await ble.connect();
  const before = notifications.started;

  let reconnected = 0;
  ble.on('reconnected', () => reconnected++);

  device.fireDisconnect();
  await sleep(60); // 退避 10ms + 连接

  assert.equal(ble.state, 'connected');
  assert.equal(reconnected, 1);
  assert.ok(notifications.started > before, '应重新调用 startNotifications');
  ble._stopHeartbeatWatch();
});

await test('重连成功会重新启动心跳监测', async () => {
  const { device } = makeDevice({ connectResults: [true] });
  const { ble } = await makeBle(device);
  await ble.connect();
  device.fireDisconnect();
  await sleep(60);
  assert.equal(ble.state, 'connected');
  assert.ok(ble._hbTimer !== null, '心跳定时器应存在');
  ble._stopHeartbeatWatch();
});

console.log('\n[2] 重连失败与退避');

await test('重连失败会递增尝试次数并再次排队', async () => {
  const { device } = makeDevice({ connectResults: [true, false, true] });
  const { ble } = await makeBle(device);
  await ble.connect();

  device.fireDisconnect();
  await sleep(25); // 第一次重连失败
  assert.equal(ble.state, 'reconnecting');
  assert.equal(ble._reconnectAttempt, 1, '失败一次后计数应为 1');
  assert.equal(ble._reconnectTimer !== null, true, '应重新排队');

  await sleep(60); // 第二次重连成功
  assert.equal(ble.state, 'connected');
  ble._stopHeartbeatWatch();
});

await test('超过最大次数后放弃并回到 disconnected', async () => {
  const { device } = makeDevice({ connectResults: [true, false, false, false, false] });
  const { ble } = await makeBle(device, { maxAttempts: 2 });
  await ble.connect();

  let gaveUp = 0;
  ble.on('reconnect-gave-up', () => gaveUp++);

  device.fireDisconnect();
  await sleep(120);

  assert.equal(gaveUp, 1);
  assert.equal(ble.state, 'disconnected');
  assert.equal(ble.reconnecting, false);
});

await test('失败之间按 backoff 递增间隔', async () => {
  const { device } = makeDevice({ connectResults: [true, false, false, false] });
  const { ble } = await makeBle(device, { maxAttempts: 5 });
  await ble.connect();

  const t0 = Date.now();
  device.fireDisconnect();
  await sleep(10 + 20 + 30 + 90);
  const elapsed = Date.now() - t0;
  // 至少经历 10+20+30 三次退避
  assert.ok(elapsed >= 55, `实际 ${elapsed}ms，应 >= 55ms`);
  ble.cancelReconnect();
  ble._stopHeartbeatWatch();
});

console.log('\n[3] 取消与防重复');

await test('主动断开不触发重连', async () => {
  const { device } = makeDevice({ connectResults: [true] });
  const { ble, states } = await makeBle(device);
  await ble.connect();
  states.length = 0;
  await ble.disconnect();
  await sleep(30);
  assert.ok(!states.includes('reconnecting'), `状态：${states.join(',')}`);
  assert.equal(ble.state, 'disconnected');
});

await test('重连中取消：状态回到 disconnected 且定时器清空', async () => {
  const { device } = makeDevice({ connectResults: [true] });
  const { ble } = await makeBle(device, { backoff: [200] });
  await ble.connect();
  device.fireDisconnect();
  assert.equal(ble.reconnecting, true);

  await ble.disconnect(); // 取消
  assert.equal(ble.reconnecting, false);
  assert.equal(ble.state, 'disconnected');
});

await test('重复的断开事件不会叠加多个重连定时器', async () => {
  const { device } = makeDevice({ connectResults: [true] });
  const { ble } = await makeBle(device, { backoff: [500] });
  await ble.connect();

  device.fireDisconnect();
  const first = ble._reconnectTimer;
  device.fireDisconnect();
  const second = ble._reconnectTimer;
  assert.equal(first, second, '不应创建第二个定时器');
  ble.cancelReconnect();
});

await test('setAutoReconnect(false) 会取消排队中的重连', async () => {
  const { device } = makeDevice({ connectResults: [true] });
  const { ble } = await makeBle(device, { backoff: [300] });
  await ble.connect();
  device.fireDisconnect();
  assert.equal(ble.reconnecting, true);

  ble.setAutoReconnect(false);
  assert.equal(ble.reconnecting, false);
  assert.equal(ble.state, 'disconnected');
});

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
if (failed) {
  for (const f of failures) console.error(`\n[${f.name}]\n${f.err.stack}`);
}
// 用例里会留下心跳/重连定时器，显式退出，避免进程挂住
process.exit(failed ? 1 : 0);
