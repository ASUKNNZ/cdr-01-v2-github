// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// 脚本体检单测：node web/tests/health.test.js

import assert from 'node:assert/strict';
import { analyzeScript, checkCommandWorkspace } from '../assets/js/health.js';

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

console.log('\n[1] 坐标检查');

test('正常 POINT 无问题', () => {
  assert.deepEqual(checkCommandWorkspace('POINT 50 50 -25 300'), []);
});

test('POINT 半径超限', () => {
  const p = checkCommandWorkspace('POINT 90 90 0 300');
  assert.equal(p.length, 1);
  assert.ok(p[0].includes('超出工作空间'));
});

test('POINT z 超限', () => {
  const p = checkCommandWorkspace('POINT 0 0 150 300');
  assert.equal(p.length, 1);
  assert.ok(p[0].includes('高度范围'));
});

test('圆的最大伸展按 中心+半径 计算', () => {
  // 中心 (60,0)，半径 60 → 最大 120%
  const p = checkCommandWorkspace('REPEAT_CIRCLE 60 0 -25 60 2000');
  assert.equal(p.length, 1);
  assert.ok(p[0].includes('最大伸到 120%'));
});

test('圆在范围内不报警', () => {
  assert.deepEqual(checkCommandWorkspace('REPEAT_CIRCLE 0 0 -25 100 3000'), []);
});

test('REPEAT_LINE 两端点都检查', () => {
  const p = checkCommandWorkspace('REPEAT_LINE 0 0 0 0 150 0 800');
  assert.equal(p.length, 1);
  assert.ok(p[0].includes('150'));
});

test('REPEAT_TRIANGLE 三个顶点都检查', () => {
  const p = checkCommandWorkspace('REPEAT_TRIANGLE 0 0 0 0 0 0 0 0 150 400 0 200 0');
  assert.equal(p.length, 1);
});

console.log('\n[2] 整体体检');

test('空脚本报 error', () => {
  const r = analyzeScript([]);
  assert.equal(r.issues[0].level, 'error');
  assert.equal(r.summary.events, 0);
});

test('正常脚本只有 STOP 缺失提示', () => {
  const rows = [
    { t: 0, left: 'POINT 0 0 0 300', right: 'POINT 0 0 0 300' },
    { t: 5000, left: 'REPEAT_CIRCLE 0 0 -25 75 2000', right: 'REPEAT_CIRCLE 0 0 -25 75 2000' },
  ];
  const r = analyzeScript(rows);
  assert.equal(r.summary.events, 2);
  assert.equal(r.summary.durationMs, 5000);
  assert.equal(r.summary.left, 2);
  assert.equal(r.summary.right, 2);
  assert.equal(r.issues.filter((i) => i.level === 'error').length, 0);
  assert.ok(r.issues.some((i) => i.level === 'info' && i.message.includes('STOP')));
});

test('周期过快被标出并记录最快项', () => {
  const rows = [
    { t: 0, left: 'REPEAT_LINE -15 0 -75 15 0 -90 67', right: '' },
    { t: 500, left: 'STOP', right: 'STOP' },
  ];
  const r = analyzeScript(rows);
  assert.ok(r.issues.some((i) => i.level === 'warn' && i.message.includes('67ms')));
  assert.equal(r.summary.fastest.period, 67);
});

test('周期刚好 250ms 不报警', () => {
  const rows = [{ t: 0, left: 'REPEAT_LINE 0 0 0 0 0 0 250', right: '' }];
  const r = analyzeScript(rows);
  assert.equal(r.issues.filter((i) => i.level === 'warn' && i.message.includes('周期')).length, 0);
});

test('间隔过近被标出', () => {
  const rows = [
    { t: 0, left: 'POINT 0 0 0 300', right: '' },
    { t: 40, left: 'POINT 10 0 0 300', right: '' },
  ];
  const r = analyzeScript(rows);
  assert.ok(r.issues.some((i) => i.message.includes('只有 40ms')));
});

test('结尾有 STOP 就不提示', () => {
  const rows = [{ t: 0, left: 'STOP', right: 'STOP' }];
  const r = analyzeScript(rows);
  assert.ok(!r.issues.some((i) => i.message.includes('结尾没有 STOP')));
});

test('左右皆空的行被计数', () => {
  const rows = [
    { t: 0, left: '', right: '' },
    { t: 100, left: 'STOP', right: 'STOP' },
  ];
  const r = analyzeScript(rows);
  assert.ok(r.issues.some((i) => i.level === 'warn' && i.message.includes('左右都为空')));
  assert.ok(r.issues.some((i) => i.level === 'info' && i.message.includes('1 行左右皆空')));
});

test('全单侧命令给出提示', () => {
  const rows = [
    { t: 0, left: 'POINT 0 0 0 300', right: '' },
    { t: 1000, left: 'STOP', right: '' },
  ];
  const r = analyzeScript(rows);
  assert.ok(r.issues.some((i) => i.message.includes('全部为单侧')));
});

test('问题按 error → warn → info 排序', () => {
  const rows = [
    { t: 0, left: 'POINT 0 0 0 300', right: '' },
    { t: 50, left: 'REPEAT_LINE 0 0 0 0 0 0 100', right: '' },
    { t: 100, left: 'POINT 150 0 0 300', right: '' },
  ];
  const r = analyzeScript(rows);
  const levels = r.issues.map((i) => i.level);
  const rank = { error: 0, warn: 1, info: 2 };
  for (let i = 1; i < levels.length; i++) {
    assert.ok(rank[levels[i - 1]] <= rank[levels[i]], `排序错误：${levels.join(',')}`);
  }
});

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
if (failed) {
  for (const f of failures) console.error(`\n[${f.name}]\n${f.err.stack}`);
  process.exitCode = 1;
}
