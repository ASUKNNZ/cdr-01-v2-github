// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// 预设动作库单测：node web/tests/presets.test.js

import assert from 'node:assert/strict';

import {
  DEFAULT_PRESETS, PresetStore, splitCsv,
  exportPresetsCsv, importPresetsCsv,
  SIDE_BOTH, SIDE_LEFT, SIDE_RIGHT,
} from '../assets/js/presets.js';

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

// 内存版 localStorage
function memStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _dump: () => map,
  };
}

console.log('\n[1] CSV 工具');

test('splitCsv 基本切分', () => {
  assert.deepEqual(splitCsv('a,b,c\n1,2,3'), [['a', 'b', 'c'], ['1', '2', '3']]);
});

test('splitCsv 处理引号内逗号与转义', () => {
  const rows = splitCsv('"a,1","b""2"\n');
  assert.deepEqual(rows, [['a,1', 'b"2']]);
});

test('splitCsv 处理 CRLF 与 BOM', () => {
  const rows = splitCsv('\uFEFFx,y\r\n1,2\r\n');
  assert.deepEqual(rows, [['x', 'y'], ['1', '2']]);
});

console.log('\n[2] 导入导出');

test('默认预设非空且命令都合法', () => {
  assert.ok(DEFAULT_PRESETS.length >= 10);
  for (const p of DEFAULT_PRESETS) {
    assert.ok(p.id && p.name && p.command, `预设字段不完整：${JSON.stringify(p)}`);
    assert.ok([0, 1, 2].includes(p.side));
  }
});

test('导出再导入保持条数与命令一致', () => {
  const csv = exportPresetsCsv(DEFAULT_PRESETS);
  const { presets } = importPresetsCsv(csv);
  assert.equal(presets.length, DEFAULT_PRESETS.length);
  assert.deepEqual(presets.map((p) => p.command), DEFAULT_PRESETS.map((p) => p.command));
});

test('导出带表头，导入时跳过表头', () => {
  const csv = exportPresetsCsv([{ name: '归位', command: 'POINT 0 0 0 200', side: SIDE_BOTH }]);
  assert.ok(csv.startsWith('名称,命令,目标侧'));
  const { presets } = importPresetsCsv(csv);
  assert.equal(presets.length, 1);
  assert.equal(presets[0].command, 'POINT 0 0 0 200');
});

test('导入时命令含逗号也能还原', () => {
  const csv = '名称,命令,目标侧\n怪命令,"LINE 1,2,3 300",左\n';
  const { presets } = importPresetsCsv(csv);
  assert.equal(presets[0].command, 'LINE 1,2,3 300');
  assert.equal(presets[0].side, SIDE_LEFT);
});

test('导入时缺命令的行被跳过并告警', () => {
  const csv = '有名字,,双侧\n好命令,STOP,右\n';
  const { presets, warnings } = importPresetsCsv(csv);
  assert.equal(presets.length, 1);
  assert.equal(presets[0].command, 'STOP');
  assert.equal(presets[0].side, SIDE_RIGHT);
  assert.equal(warnings.length, 1);
});

test('未知侧回落到双侧', () => {
  const { presets } = importPresetsCsv('名称,命令,目标侧\nx,STOP,中间\n');
  assert.equal(presets[0].side, SIDE_BOTH);
});

test('没有名称时用命令首词兜底', () => {
  const { presets } = importPresetsCsv(',REPEAT_CIRCLE 0 0 0 50 2000,\n');
  assert.equal(presets[0].name, 'REPEAT_CIRCLE');
});

console.log('\n[3] PresetStore');

test('首次加载得到默认预设', () => {
  const store = new PresetStore(memStorage());
  const items = store.load();
  assert.equal(items.length, DEFAULT_PRESETS.length);
});

test('add 之后持久化，新实例能读回', () => {
  const s = memStorage();
  const a = new PresetStore(s);
  a.load();
  a.add({ name: '测试', command: 'STOP', side: SIDE_BOTH });

  const b = new PresetStore(s);
  const items = b.load();
  assert.equal(items.length, DEFAULT_PRESETS.length + 1);
  assert.ok(items.some((p) => p.name === '测试'));
});

test('update 修改名称与命令', () => {
  const store = new PresetStore(memStorage());
  store.load();
  const target = store.items[0];
  store.update(target.id, { name: '改过', command: 'STOP' });
  assert.equal(store.items[0].name, '改过');
  assert.equal(store.items[0].command, 'STOP');
});

test('remove 删除指定项', () => {
  const store = new PresetStore(memStorage());
  store.load();
  const id = store.items[0].id;
  assert.equal(store.remove(id), true);
  assert.ok(!store.items.some((p) => p.id === id));
  assert.equal(store.remove('不存在'), false);
});

test('reset 恢复默认', () => {
  const store = new PresetStore(memStorage());
  store.load();
  store.items = [];
  store.reset();
  assert.equal(store.items.length, DEFAULT_PRESETS.length);
});

test('replaceAll 覆盖全部', () => {
  const store = new PresetStore(memStorage());
  store.load();
  store.replaceAll([{ id: 'a', name: 'x', command: 'STOP', side: 0 }]);
  assert.equal(store.items.length, 1);
});

test('存储内容损坏时回落默认，不抛异常', () => {
  const s = memStorage();
  s.setItem('cdr01v2.presets', '{不是JSON');
  const store = new PresetStore(s);
  assert.equal(store.load().length, DEFAULT_PRESETS.length);
});

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
if (failed) {
  for (const f of failures) console.error(`\n[${f.name}]\n${f.err.stack}`);
  process.exitCode = 1;
}
