// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// CSV 解析 + 播放调度器单测（Node 运行，无需浏览器）：
//   node web/tests/player.test.js

import assert from 'node:assert/strict';

import { parseCsv, summarize } from '../assets/js/csvloader.js';
import { CsvPlayer, formatTime, SIDE_LEFT, SIDE_RIGHT } from '../assets/js/player.js';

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
  assert.equal(rows[0].t, 77976);
  assert.equal(rows[0].left, '');
  assert.equal(rows[0].right, 'REPEAT_CIRCLE 0 0 -85 100 5000');
  assert.equal(rows[1].left, 'REPEAT_CIRCLE 0 0 -85 100 5000');
  assert.equal(rows[2].left, 'STOP');
});

test('BOM 被忽略', () => {
  const { rows } = parseCsv('\uFEFF100,STOP,STOP\n');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].t, 100);
});

test('CRLF 换行', () => {
  const { rows } = parseCsv('1,STOP,STOP\r\n2,POINT 0 0 0 300,\r\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].right, '');
});

test('RFC4180 引号转义（字段内含逗号）', () => {
  const { rows } = parseCsv('10,"POINT 1,2,3 300",""\n');
  assert.equal(rows[0].left, 'POINT 1,2,3 300');
});

test('双引号转义', () => {
  const { rows } = parseCsv('10,"A""B",X\n');
  assert.equal(rows[0].left, 'A"B');
});

test('第 4 列起忽略', () => {
  const { rows } = parseCsv('10,STOP,STOP,多余,列\n');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].left, 'STOP');
});

test('乱序自动按时间排序', () => {
  const { rows } = parseCsv('300,C,C\n100,A,A\n200,B,B\n');
  assert.deepEqual(rows.map((r) => r.t), [100, 200, 300]);
});

test('时间相同时保持原顺序（稳定）', () => {
  const { rows } = parseCsv('100,A1,\n100,A2,\n');
  assert.deepEqual(rows.map((r) => r.left), ['A1', 'A2']);
});

test('时间非法被跳过并给出警告', () => {
  const { rows, warnings, skipped } = parseCsv('abc,STOP,STOP\n100,STOP,STOP\n');
  assert.equal(rows.length, 1);
  assert.equal(skipped, 1);
  assert.ok(warnings[0].includes('不是非负整数'));
});

test('列数不足被跳过', () => {
  const { rows, skipped } = parseCsv('100,STOP\n');
  assert.equal(rows.length, 0);
  assert.equal(skipped, 1);
});

test('空行被忽略', () => {
  const { rows, skipped } = parseCsv('\n\n100,STOP,STOP\n\n');
  assert.equal(rows.length, 1);
  assert.equal(skipped, 0);
});

test('空文件', () => {
  const { rows } = parseCsv('');
  assert.equal(rows.length, 0);
});

test('摘要文案', () => {
  const { rows } = parseCsv('0,A,\n1000,,B\n');
  assert.ok(summarize(rows).includes('2 条事件'));
  assert.ok(summarize(rows).includes('时长 1.0s'));
});

// ---------------------------------------------------------------- 播放调度
console.log('\n[2] 播放调度');

function makePlayer() {
  const sent = [];
  let ended = 0;
  const p = new CsvPlayer({
    onCommand: (side, text) => sent.push([side, text]),
    onEnd: () => ended++,
  });
  return { p, sent, ended: () => ended };
}

test('按时间顺序下发，先左后右', () => {
  const { p, sent } = makePlayer();
  p.load(parseCsv('0,A1,B1\n100,A2,B2\n').rows);
  p.play(0);
  p.update(0);
  assert.deepEqual(sent, [[SIDE_LEFT, 'A1'], [SIDE_RIGHT, 'B1']]);
  p.update(50);
  assert.equal(sent.length, 2, '未到期不应下发');
  p.update(120);
  assert.deepEqual(sent.slice(2), [[SIDE_LEFT, 'A2'], [SIDE_RIGHT, 'B2']]);
});

test('空单元格不发对应侧', () => {
  const { p, sent } = makePlayer();
  p.load(parseCsv('0,,ONLY_RIGHT\n').rows);
  p.play(0);
  p.update(10);
  assert.deepEqual(sent, [[SIDE_RIGHT, 'ONLY_RIGHT']]);
});

test('播放结束触发 onEnd 且停止', () => {
  const { p, ended } = makePlayer();
  p.load(parseCsv('0,STOP,\n').rows);
  p.play(0);
  p.update(10);
  assert.equal(ended(), 1);
  assert.equal(p.playing, false);
});

test('暂停后 update 不再下发', () => {
  const { p, sent } = makePlayer();
  p.load(parseCsv('0,A,\n100,B,\n').rows);
  p.play(0);
  p.update(0);
  p.pause();
  p.update(1000);
  assert.equal(sent.length, 1);
});

test('seek 定位到第一个 >= 目标的行', () => {
  const { p } = makePlayer();
  p.load(parseCsv('0,A,\n100,B,\n200,C,\n').rows);
  const idx = p.seek(150);
  assert.equal(idx, 2);
  assert.equal(p.index, 2);
});

test('seek 跨度大时回调补发两侧最近命令', () => {
  const seeks = [];
  const p = new CsvPlayer({
    onCommand: () => {},
    onSeek: (info, jump) => seeks.push([info, jump]),
  });
  p.load(parseCsv('0,L1,R1\n100,L2,R2\n5000,L3,R3\n').rows);
  p.seek(5000, 0);
  assert.equal(seeks.length, 1);
  assert.deepEqual(seeks[0][0], { left: 'L2', right: 'R2' });
  assert.ok(seeks[0][1] >= 5000);
});

test('seek 跨度小时不补发', () => {
  const seeks = [];
  const p = new CsvPlayer({ onCommand: () => {}, onSeek: (i, j) => seeks.push(j) });
  p.load(parseCsv('0,L1,\n1000,L2,\n').rows);
  p.seek(500, 0);
  assert.equal(seeks.length, 0);
});

test('lastCommandsBefore 取最近的非空命令', () => {
  const p = new CsvPlayer();
  p.load(parseCsv('0,L1,\n100,,R1\n200,L2,\n').rows);
  assert.deepEqual(p.lastCommandsBefore(3), { left: 'L2', right: 'R1' });
});

test('duration 与 progress', () => {
  const p = new CsvPlayer();
  p.load(parseCsv('0,A,\n2500,B,\n').rows);
  assert.equal(p.duration, 2500);
  p.play(0);
  p.update(0);
  assert.deepEqual(p.progress, { index: 1, total: 2 });
});

test('formatTime', () => {
  assert.equal(formatTime(0), '00:00.0');
  assert.equal(formatTime(1234), '00:01.2');
  assert.equal(formatTime(61234), '01:01.2');
});

// ---------------------------------------------------------------- 汇总
console.log(`\n===== ${passed} passed, ${failed} failed =====`);
if (failed) {
  for (const f of failures) console.error(`\n[${f.name}]\n${f.err.stack}`);
  process.exitCode = 1;
}
