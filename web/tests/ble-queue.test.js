// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// BLE 发送队列单测：node web/tests/ble-queue.test.js
//
// 覆盖：顺序、积压丢弃、TTL 过期、断线清空。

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

/** 造一个"已连接但写入很慢"的 CdrBle，便于制造积压 */
async function makeBle({ writeDelay = 15 } = {}) {
  const { CdrBle } = await import('../assets/js/ble.js');
  const ble = new CdrBle();

  const written = [];
  ble.state = 'connected';
  ble.device = { gatt: { connected: true } };
  ble.cmdChar = {
    async writeValueWithoutResponse(bytes) {
      await sleep(writeDelay);
      written.push(Array.from(bytes));
    },
  };
  return { ble, written };
}

console.log('\n[1] 队列顺序与统计');

await test('消息按入队顺序写出', async () => {
  const { ble, written } = await makeBle({ writeDelay: 2 });
  await ble.send('STOP', 0);
  await ble.send('VERSION', 0);
  assert.equal(written.length, 2);
  assert.ok(ble.stats.sent >= 2);
  assert.equal(ble.stats.failed, 0);
});

await test('未连接时直接拒绝，不入队', async () => {
  const { ble } = await makeBle();
  ble.state = 'disconnected';
  await assert.rejects(() => ble.send('STOP', 0), /未连接/);
  assert.equal(ble.queueLength, 0);
});

console.log('\n[2] 积压与过期');

await test('超过队列上限时丢弃最旧的动作', async () => {
  const { ble } = await makeBle({ writeDelay: 20 });
  const tasks = [];
  for (let i = 0; i < 40; i++) {
    tasks.push(ble.send(`VIBRATE ${i}`, 0).catch(() => 'dropped'));
  }
  // 阻塞写入期间队列堆积，必然触发丢弃
  assert.ok(ble.stats.dropped > 0, `dropped=${ble.stats.dropped}`);
  assert.ok(ble.queueLength <= 24);
  await Promise.all(tasks);
});

await test('TTL 过期的动作不会发出', async () => {
  const { ble, written } = await makeBle({ writeDelay: 30 });
  // 第一条先占住写入通道
  const first = ble.send('STOP', 0);
  // 第二条带 1ms TTL，等它出队时必然已过期
  const second = ble.send('VINTAGE', 0, { ttlMs: 1 }).catch(() => 'expired');
  await Promise.all([first, second]);
  assert.equal(await second, 'expired');
  assert.ok(ble.stats.dropped >= 1);
  assert.equal(written.length, 1, '过期动作不应写出去');
});

await test('clearQueue 清空并拒绝排队中的动作', async () => {
  const { ble } = await makeBle({ writeDelay: 25 });
  const pendings = [];
  for (let i = 0; i < 6; i++) {
    pendings.push(ble.send(`POINT 0 0 0 ${i}`, 0).catch(() => 'rejected'));
  }
  await sleep(5);
  const cleared = ble.clearQueue('测试清空');
  assert.ok(cleared > 0);
  assert.equal(ble.queueLength, 0);
  await Promise.all(pendings);
});

console.log('\n[3] 断线保护');

await test('断线后新发送被拒绝', async () => {
  const { ble } = await makeBle({ writeDelay: 2 });
  ble.state = 'disconnected';
  ble.device.gatt.connected = false;
  await assert.rejects(() => ble.send('STOP', 0), /未连接/);
});

await test('stats 暴露队列与失败计数', async () => {
  const { ble } = await makeBle({ writeDelay: 2 });
  await ble.send('STOP', 0);
  const st = ble.stats;
  for (const key of ['sent', 'failed', 'dropped', 'queue', 'lastError', 'lastSentAt']) {
    assert.ok(key in st, `缺少字段 ${key}`);
  }
});

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
if (failed) {
  for (const f of failures) console.error(`\n[${f.name}]\n${f.err.stack}`);
  process.exitCode = 1;
}
