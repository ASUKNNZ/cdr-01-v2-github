// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// BLE 状态机单测：node web/tests/ble-state.test.js
//
// 用假的 navigator.bluetooth / BluetoothDevice 驱动 CdrBle，
// 验证"唯一状态源"的五个状态与事件顺序。

import assert from 'node:assert/strict';

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ok   ${name}`);
    })
    .catch((err) => {
      failed++;
      failures.push({ name, err });
      console.log(`  FAIL ${name}\n       ${err.message}`);
    });
}

// ---------------------------------------------------------------- 假设备
function makeDevice({ connectOk = true } = {}) {
  const listeners = new Map();
  const gatt = {
    connected: false,
    async connect() {
      if (!connectOk) throw new Error('模拟连接失败');
      gatt.connected = true;
      return {
        async getPrimaryService() {
          throw new Error('测试环境无服务');
        },
      };
    },
    disconnect() {
      gatt.connected = false;
    },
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
    fire(type) {
      for (const fn of listeners.get(type) || []) fn();
    },
  };
  return device;
}

async function withBle(device, fn) {
  // Node 24 的 navigator 是只读 getter，必须用 defineProperty 覆盖
  Object.defineProperty(globalThis, 'navigator', {
    value: { bluetooth: { requestDevice: async () => device } },
    configurable: true,
    writable: true,
  });
  const { CdrBle } = await import('../assets/js/ble.js');
  const ble = new CdrBle();
  const states = [];
  ble.on('state', (info) => states.push(info.state));
  try {
    await fn(ble, states);
  } finally {
    ble.cancelReconnect();
    ble._stopHeartbeatWatch();
  }
}

console.log('\n[1] 连接流程');

await test('初始状态是 disconnected', async () => {
  const dev = makeDevice();
  await withBle(dev, async (ble) => {
    assert.equal(ble.state, 'disconnected');
    assert.equal(ble.connected, false);
  });
});

await test('连接成功：connecting → connected', async () => {
  const dev = makeDevice();
  await withBle(dev, async (ble, states) => {
    await ble.connect();
    assert.deepEqual(states, ['connecting', 'connected']);
    assert.equal(ble.state, 'connected');
    assert.equal(ble.connected, true);
  });
});

await test('连接失败：connecting → error，且不是 connected', async () => {
  const dev = makeDevice({ connectOk: false });
  await withBle(dev, async (ble, states) => {
    await assert.rejects(() => ble.connect(), /模拟连接失败/);
    assert.deepEqual(states, ['connecting', 'error']);
    assert.equal(ble.state, 'error');
    assert.equal(ble.connected, false);
    assert.ok(ble.lastError.includes('模拟连接失败'));
  });
});

await test('连接中重复点击不会重复进入 connecting', async () => {
  const dev = makeDevice();
  await withBle(dev, async (ble, states) => {
    const p1 = ble.connect();
    const p2 = ble.connect(); // 应被忽略
    await Promise.all([p1, p2]);
    assert.deepEqual(states, ['connecting', 'connected']);
  });
});

console.log('\n[2] 断开流程');

await test('主动断开：disconnecting → disconnected', async () => {
  const dev = makeDevice();
  await withBle(dev, async (ble, states) => {
    await ble.connect();
    states.length = 0;
    await ble.disconnect();
    assert.deepEqual(states, ['disconnecting', 'disconnected']);
    assert.equal(ble.connected, false);
  });
});

await test('主动断开不产生"意外断开"事件', async () => {
  const dev = makeDevice();
  await withBle(dev, async (ble) => {
    await ble.connect();
    let unexpected = null;
    ble.on('disconnected', (info) => {
      unexpected = info.unexpected;
    });
    await ble.disconnect();
    assert.equal(unexpected, false);
  });
});

await test('设备断电（意外断开）→ disconnected 后自动进入重连', async () => {
  const dev = makeDevice();
  await withBle(dev, async (ble, states) => {
    await ble.connect();
    states.length = 0;
    let unexpected = null;
    ble.on('disconnected', (info) => {
      unexpected = info.unexpected;
    });
    dev.gatt.connected = false;
    ble._onDisconnected(); // 等同 gattserverdisconnected 回调
    // 新行为：异常断开会紧接着安排自动重连
    assert.deepEqual(states, ['disconnected', 'reconnecting']);
    assert.equal(unexpected, true);
    ble.cancelReconnect();
    assert.equal(ble.state, 'disconnected');
  });
});

await test('断开后可以再次连接', async () => {
  const dev = makeDevice();
  await withBle(dev, async (ble, states) => {
    await ble.connect();
    await ble.disconnect();
    states.length = 0;
    await ble.connect();
    assert.deepEqual(states, ['connecting', 'connected']);
  });
});

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
if (failed) {
  for (const f of failures) console.error(`\n[${f.name}]\n${f.err.stack}`);
}
process.exit(failed ? 1 : 0);
