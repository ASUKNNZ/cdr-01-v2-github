// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// 协议层单测（Node 运行，不需要浏览器）：
//   node web/tests/protocol.test.js
//
// 覆盖三类来源的测试向量：
//   1) docs/01-通信协议规范.md §3.6 的 5 条官方向量（硬编码，证明与文档一致）
//   2) web/tests/vectors.json —— 由 host/cdr01v2_host/protocol.py 生成，
//      证明 JS 与 Python 上位机逐字节一致（Python 与 C++ 共用同一套 CRC/帧规则）
//   3) 分片 / 流式 / MTU 切分 / 事件解析等边界行为

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  crc16, encodeCmd, encodeEvt, decode, decodeStream, chunkForMtu,
  parseEvent, toHex, fromHex, FrameError,
  SIDE_BOTH, SIDE_LEFT, SIDE_RIGHT, EVT_RESPONSE, EVT_HEARTBEAT, MAX_PAYLOAD,
} from '../assets/js/protocol.js';

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(join(here, 'vectors.json'), 'utf8'));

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

// ---------------------------------------------------------------- 1. 文档官方向量
const DOC_VECTORS = [
  { side: SIDE_BOTH, text: 'STOP', hex: 'CD 01 00 04 00 53 54 4F 50 81 DC' },
  {
    side: SIDE_LEFT, text: 'POINT 0 0 0 300',
    hex: 'CD 01 01 0F 00 50 4F 49 4E 54 20 30 20 30 20 30 20 33 30 30 94 43',
  },
  {
    side: SIDE_RIGHT, text: 'REPEAT_LINE -50 0 -25 50 0 -25 700',
    hex: 'CD 01 02 22 00 52 45 50 45 41 54 5F 4C 49 4E 45 20 2D 35 30 20 30 20 2D 32 35 20 35 30 20 30 20 2D 32 35 20 37 30 30 30 11',
  },
  { side: EVT_HEARTBEAT, text: 'HB', hex: 'CD 01 02 02 00 48 42 04 54', isEvt: true },
  {
    side: EVT_RESPONSE, text: '[L] OK POINT started',
    hex: 'CD 01 01 14 00 5B 4C 5D 20 4F 4B 20 50 4F 49 4E 54 20 73 74 61 72 74 65 64 B2 14',
    isEvt: true,
  },
];

console.log('\n[1] docs/01 §3.6 官方测试向量');

for (const v of DOC_VECTORS) {
  test(`encode ${v.isEvt ? 'EVT' : 'CMD'} ${JSON.stringify(v.text)}`, () => {
    const frame = v.isEvt ? encodeEvt(v.side, v.text) : encodeCmd(v.side, v.text);
    assert.equal(toHex(frame), v.hex);
  });
  test(`decode ${JSON.stringify(v.text)}`, () => {
    const { field, payload } = decode(fromHex(v.hex));
    assert.equal(field, v.side);
    assert.equal(payload, v.text);
  });
}

// ---------------------------------------------------------------- 2. Python 生成的向量
console.log('\n[2] 与 Python 上位机逐字节一致（vectors.json）');

for (const v of vectors.cmd) {
  test(`CMD side=${v.side} ${v.text.slice(0, 40)}`, () => {
    assert.equal(toHex(encodeCmd(v.side, v.text), ''), v.hex);
    const back = decode(fromHex(v.hex));
    assert.equal(back.field, v.side);
    assert.equal(back.payload, v.text);
  });
}

for (const v of vectors.evt) {
  test(`EVT type=${v.type} ${JSON.stringify(v.text)}`, () => {
    assert.equal(toHex(encodeEvt(v.type, v.text), ''), v.hex);
    const back = decode(fromHex(v.hex));
    assert.equal(back.field, v.type);
    assert.equal(back.payload, v.text);
  });
}

// ---------------------------------------------------------------- 3. CRC 已知答案
console.log('\n[3] CRC 与边界');

test('CRC16("STOP") 帧体 = 0xDC81（低字节 0x81 在前）', () => {
  // 覆盖 FIELD=0 + LEN=04 00 + "STOP"
  const body = Uint8Array.from([0x00, 0x04, 0x00, 0x53, 0x54, 0x4f, 0x50]);
  assert.equal(crc16(body), 0xdc81);
});

test('空 payload 抛 RangeError（固件同样拒绝 LEN=0）', () => {
  assert.throws(() => encodeCmd(SIDE_BOTH, ''), RangeError);
});

test('payload 超过 240 字节抛 RangeError', () => {
  assert.throws(() => encodeCmd(SIDE_BOTH, 'A'.repeat(MAX_PAYLOAD + 1)), RangeError);
});

test('payload 正好 240 字节可用，总长 247', () => {
  const frame = encodeCmd(SIDE_BOTH, 'A'.repeat(MAX_PAYLOAD));
  assert.equal(frame.length, 247);
  assert.equal(decode(frame).payload.length, MAX_PAYLOAD);
});

test('CRC 错误必须抛 FrameError', () => {
  const frame = encodeCmd(SIDE_LEFT, 'STOP');
  frame[frame.length - 1] ^= 0xff;
  assert.throws(() => decode(frame), FrameError);
});

test('帧头错误必须抛 FrameError', () => {
  const frame = encodeCmd(SIDE_LEFT, 'STOP');
  frame[0] = 0x00;
  assert.throws(() => decode(frame), FrameError);
});

// ---------------------------------------------------------------- 4. 流式解析
console.log('\n[4] 流式解析（BLE 分片 / 通知拼接）');

for (const v of vectors.cmd) {
  const bytes = fromHex(v.hex);
  test(`两段切分 @${Math.floor(bytes.length / 2)} ${v.text.slice(0, 30)}`, () => {
    const cut = Math.max(1, Math.floor(bytes.length / 2));
    const first = decodeStream(bytes.subarray(0, cut));
    assert.equal(first.frames.length, 0);
    const second = decodeStream(bytes.subarray(cut), first.rest);
    assert.equal(second.frames.length, 1);
    assert.equal(second.frames[0].payload, v.text);
    assert.equal(second.rest.length, 0);
  });
}

test('逐字节喂入也能还原整帧', () => {
  const text = 'REPEAT_TRIANGLE 0 0 90 0 100 -50 0 -100 -50 400 0 200 0';
  const bytes = encodeCmd(SIDE_BOTH, text);
  let carry = new Uint8Array(0);
  const got = [];
  for (let i = 0; i < bytes.length; i++) {
    const r = decodeStream(bytes.subarray(i, i + 1), carry);
    carry = r.rest;
    got.push(...r.frames);
  }
  assert.equal(got.length, 1);
  assert.equal(got[0].payload, text);
});

test('粘连两帧可一次解析出两条', () => {
  const a = encodeCmd(SIDE_LEFT, 'STOP');
  const b = encodeCmd(SIDE_RIGHT, 'JOINT 90 90 90 200');
  const merged = new Uint8Array(a.length + b.length);
  merged.set(a, 0);
  merged.set(b, a.length);
  const { frames, rest } = decodeStream(merged);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].payload, 'STOP');
  assert.equal(frames[1].payload, 'JOINT 90 90 90 200');
  assert.equal(rest.length, 0);
});

test('前导垃圾字节会被丢弃并重同步（与固件 _drop(1) 行为一致）', () => {
  const frame = encodeCmd(SIDE_BOTH, 'STOP');
  const junk = Uint8Array.from([0x11, 0x22, 0x33]);
  const merged = new Uint8Array(junk.length + frame.length);
  merged.set(junk, 0);
  merged.set(frame, junk.length);
  const { frames } = decodeStream(merged);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].payload, 'STOP');
});

// ---------------------------------------------------------------- 5. MTU 分片
console.log('\n[5] MTU 分片');

test('MTU 23 时 22 字节帧拆成 2 片（20 + 2）', () => {
  const frame = encodeCmd(SIDE_LEFT, 'POINT 0 0 0 300'); // 7 + 15 = 22 字节
  assert.equal(frame.length, 22);
  const chunks = chunkForMtu(frame, 23);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, 20);
  assert.equal(chunks[1].length, 2);
});

test('MTU 247 时一帧一次写完', () => {
  const frame = encodeCmd(SIDE_LEFT, 'POINT 0 0 0 300');
  assert.equal(chunkForMtu(frame, 247).length, 1);
});

test('分片后按序重组与原帧一致', () => {
  const frame = encodeCmd(SIDE_BOTH, 'REPEAT_LISSAJOUS 0 0 -20 35 35 15 3 2 1 90 180 4000');
  const chunks = chunkForMtu(frame, 23);
  const parts = [];
  for (const c of chunks) parts.push(...c);
  assert.deepEqual(Uint8Array.from(parts), frame);
  assert.ok(chunks.length > 1, '该帧应被拆成多片');
});

// ---------------------------------------------------------------- 6. 事件解析
console.log('\n[6] EVT 文本解析');

test('READY', () => {
  assert.equal(parseEvent('READY').kind, 'ready');
});
test('HB', () => {
  assert.equal(parseEvent('HB').kind, 'heartbeat');
});
test('裸 OK', () => {
  const e = parseEvent('OK STOP');
  assert.equal(e.kind, 'ok');
  assert.equal(e.side, 'both');
  assert.equal(e.message, 'STOP');
});
test('[L] OK 带侧标签', () => {
  const e = parseEvent('[L] OK POINT started');
  assert.equal(e.kind, 'ok');
  assert.equal(e.side, 'left');
  assert.equal(e.message, 'POINT started');
});
test('ERR 带错误码', () => {
  const e = parseEvent('[R] ERR WORKSPACE Target out of workspace.');
  assert.equal(e.kind, 'error');
  assert.equal(e.side, 'right');
  assert.equal(e.code, 'WORKSPACE');
  assert.equal(e.message, 'Target out of workspace.');
});
test('VALUE 键值', () => {
  const e = parseEvent('VALUE version CDR01v2 firmware 0.1.0');
  assert.equal(e.kind, 'value');
  assert.equal(e.key, 'version');
  assert.equal(e.value, 'CDR01v2 firmware 0.1.0');
});

// ---------------------------------------------------------------- 汇总
console.log(`\n===== ${passed} passed, ${failed} failed =====`);
if (failed) {
  for (const f of failures) console.error(`\n[${f.name}]\n${f.err.stack}`);
  process.exitCode = 1;
}
