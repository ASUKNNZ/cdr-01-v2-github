// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// CSV 解析 + 调度器单测：node web/tests/player.test.js

import assert from 'node:assert/strict';

import { parseCsv, summarize, isKnownCommand, looksLikeTCode } from '../assets/js/csvloader.js';
import { CsvPlayer, formatTime, SKIP_THRESHOLD_MS, SIDE_LEFT, SIDE_RIGHT } from '../assets/js/player.js';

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

// ---------------------------------------------------------------- CSV 解析
console.log('\n[1] CSV 解析');

test('标准三列', () => {
  const { rows } = parseCsv(
    '77976,,REPEAT_CIRCLE 0 0 -85 100 5000\n' +
    '78023,REPEAT_CIRCLE 0 0 -85 100 5000,\n' +
    '151882,STOP,STOP\n'
  );
  assert.equal(rows.length, 3);
  assert.equal(rows[0].left, '');
  assert.equal(rows[0].right, 'REPEAT_CIRCLE 0 0 -85 100 5000');
});

test('空文件给出致命错误', () => {
  const r = parseCsv('');
  assert.equal(r.rows.length, 0);
  assert.ok(r.errors[0].includes('空'));
});

test('BOM / CRLF / 引号转义', () => {
  const r = parseCsv('\uFEFF1,"LINE 1,2,3 300",X\r\n');
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].left, 'LINE 1,2,3 300');
});

test('负数时间被跳过并告警', () => {
  const r = parseCsv('-100,STOP,STOP\n200,STOP,STOP\n');
  assert.equal(r.rows.length, 1);
  assert.ok(r.warnings[0].includes('负数'));
});

test('非整数时间被跳过', () => {
  const r = parseCsv('abc,STOP,STOP\n');
  assert.equal(r.rows.length, 0);
  assert.equal(r.skipped, 1);
});

test('列数不足被跳过', () => {
  const r = parseCsv('100,STOP\n');
  assert.equal(r.rows.length, 0);
  assert.equal(r.skipped, 1);
});

test('重复时间戳被统计且保留原始顺序', () => {
  const r = parseCsv('100,A1,\n100,A2,\n');
  assert.equal(r.stats.duplicates, 1);
  assert.deepEqual(r.rows.map((x) => x.left), ['A1', 'A2']);
});

test('乱序被排序并统计', () => {
  const r = parseCsv('300,C,\n100,A,\n200,B,\n');
  assert.deepEqual(r.rows.map((x) => x.t), [100, 200, 300]);
  assert.equal(r.stats.unsorted, 1); // 300→100 这一处倒序
});

test('未知命令被标记但不删除', () => {
  const r = parseCsv('1,FLY 1 2 3,\n2,STOP,STOP\n');
  assert.equal(r.rows.length, 2);
  assert.equal(r.stats.unknown, 1);
});

test('T-Code 行视为已知命令', () => {
  assert.ok(isKnownCommand('L0 50 L1 25'));
  assert.ok(isKnownCommand('DSTOP'));
  assert.ok(looksLikeTCode('L099'));
});

test('左右都空被统计', () => {
  const r = parseCsv('1,,\n2,STOP,STOP\n');
  assert.equal(r.stats.emptyBoth, 1);
});

test('摘要文案', () => {
  const r = parseCsv('0,A,\n1000,,B\n');
  assert.ok(summarize(r.rows).includes('2 条事件'));
});

// ---------------------------------------------------------------- 调度器
console.log('\n[2] 调度器');

function makePlayer() {
  const sent = [];
  let ended = 0;
  const skipped = [];
  const p = new CsvPlayer({
    onCommand: (side, text) => sent.push([side, text]),
    onEnd: () => ended++,
    onSkip: (info) => skipped.push(info),
  });
  return { p, sent, ended: () => ended, skipped };
}

const rowsOf = (csv) => parseCsv(csv).rows;

test('按时间顺序下发，先左后右', () => {
  const { p, sent } = makePlayer();
  p.load(rowsOf('0,A1,B1\n100,A2,B2\n'));
  p.start(0);
  p.tick(0);
  assert.deepEqual(sent, [[SIDE_LEFT, 'A1'], [SIDE_RIGHT, 'B1']]);
  p.tick(50);
  assert.equal(sent.length, 2);
  p.tick(120);
  assert.deepEqual(sent.slice(2), [[SIDE_LEFT, 'A2'], [SIDE_RIGHT, 'B2']]);
});

test('游标单调：同一动作不会重复发送', () => {
  const { p, sent } = makePlayer();
  p.load(rowsOf('0,A,\n'));
  p.start(0);
  p.tick(0);
  p.tick(10);
  p.tick(20);
  assert.equal(sent.length, 1);
});

test('空单元格不发对应侧', () => {
  const { p, sent } = makePlayer();
  p.load(rowsOf('0,,ONLY_RIGHT\n'));
  p.start(0);
  p.tick(10);
  assert.deepEqual(sent, [[SIDE_RIGHT, 'ONLY_RIGHT']]);
});

test('播完触发 onEnd 并停止', () => {
  const { p, ended } = makePlayer();
  p.load(rowsOf('0,STOP,\n'));
  p.start(0);
  p.tick(10);
  assert.equal(ended(), 1);
  assert.equal(p.running, false);
});

test('暂停后 tick 不下发', () => {
  const { p, sent } = makePlayer();
  p.load(rowsOf('0,A,\n100,B,\n'));
  p.start(0);
  p.tick(0);
  p.pause();
  p.tick(1000);
  assert.equal(sent.length, 1);
});

test('超大间隔走 skip：不补发历史', () => {
  const { p, sent, skipped } = makePlayer();
  p.load(rowsOf('0,A,\n100,B,\n200,C,\n300,D,\n'));
  p.start(0);
  p.tick(0); // 发 A
  sent.length = 0;
  p.tick(SKIP_THRESHOLD_MS + 350); // 直接跳到 1150ms
  assert.equal(sent.length, 0, '跳变时不应补发');
  assert.equal(skipped.length, 1);
  assert.ok(skipped[0].skipped >= 2);
  assert.equal(p.cursor, 4);
});

test('正常小间隔不触发 skip', () => {
  const { p, skipped, sent } = makePlayer();
  p.load(rowsOf('0,A,\n100,B,\n'));
  p.start(0);
  p.tick(0);
  p.tick(100);
  assert.equal(skipped.length, 0);
  assert.equal(sent.length, 2);
});

test('seek 只重算游标，不下发', () => {
  const { p, sent } = makePlayer();
  p.load(rowsOf('0,A,\n100,B,\n200,C,\n'));
  p.seek(150);
  assert.equal(p.cursor, 2);
  assert.equal(sent.length, 0, 'seek 不应发送任何历史动作');
});

test('seek 返回跳转前最近命令', () => {
  const p = new CsvPlayer();
  p.load(rowsOf('0,L1,R1\n100,L2,R2\n5000,L3,R3\n'));
  const last = p.seek(5000);
  assert.deepEqual(last, { left: 'L2', right: 'R2' });
});

test('向前跳过后继续播放不会补发历史', () => {
  const { p, sent } = makePlayer();
  p.load(rowsOf('0,A,\n100,B,\n200,C,\n'));
  p.start(0);
  p.seek(200);
  p.tick(200);
  assert.deepEqual(sent, [[SIDE_LEFT, 'C']]);
});

test('时间倒流时不回退游标', () => {
  const { p } = makePlayer();
  p.load(rowsOf('0,A,\n100,B,\n'));
  p.start(0);
  p.tick(100);
  const before = p.cursor;
  p.tick(50);
  assert.equal(p.cursor, before);
});

test('info 统计字段', () => {
  const { p } = makePlayer();
  p.load(rowsOf('0,A,\n2500,B,\n'));
  p.start(0);
  p.tick(0);
  const info = p.info(0);
  assert.equal(info.total, 2);
  assert.equal(info.executed, 1);
  assert.equal(info.pending, 1);
});

test('formatTime', () => {
  assert.equal(formatTime(0), '00:00.0');
  assert.equal(formatTime(1234), '00:01.2');
  assert.equal(formatTime(61234), '01:01.2');
});

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
if (failed) {
  for (const f of failures) console.error(`\n[${f.name}]\n${f.err.stack}`);
  process.exitCode = 1;
}
