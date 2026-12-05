// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// CDR01 v2 协议层（浏览器端）
//
// 与以下两处实现逐字节对齐，改动前请先看它们：
//   firmware/src/V2Protocol.cpp           （C++，固件）
//   host/cdr01v2_host/protocol.py         （Python，Windows 上位机）
//
// 帧布局（总长 = 7 + LEN）：
//   CD 01 | FIELD(1) | LEN(2B LE) | payload[LEN] | CRC16(2B LE)
//   FIELD：CMD 帧 = SIDE（0 双侧 / 1 左 / 2 右）
//          EVT 帧 = TYPE（1 响应 / 2 心跳）
//   CRC ：CRC-16/CCITT-FALSE（poly 0x1021，init 0xFFFF，不反转），
//         覆盖 FIELD + LEN(2B) + payload，即 3 + LEN 字节。

export const MAGIC_0 = 0xcd;
export const MAGIC_1 = 0x01;

export const SIDE_BOTH = 0x00;
export const SIDE_LEFT = 0x01;
export const SIDE_RIGHT = 0x02;

export const EVT_RESPONSE = 0x01;
export const EVT_HEARTBEAT = 0x02;

export const MAX_PAYLOAD = 240;
export const MIN_FRAME_LEN = 7 + 1;

// BLE 单次写入的 ATT 开销（3 字节头）。Web Bluetooth 的 writeValue 一次最多
// 传 (mtu - 3) 字节，超过会被浏览器静默截断或抛错，所以要按此分片。
export const ATT_HEADER = 3;

export class FrameError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FrameError';
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false });

/** CRC-16/CCITT-FALSE。参数与固件 `V2Protocol::crc16` 完全一致。 */
export function crc16(bytes) {
  let c = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
    }
  }
  return c;
}

function encodeFrame(field, payloadBytes) {
  const len = payloadBytes.length;
  if (len === 0 || len > MAX_PAYLOAD) {
    throw new RangeError(`payload 长度必须在 1..${MAX_PAYLOAD}，实际 ${len}`);
  }
  const out = new Uint8Array(7 + len);
  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out[2] = field & 0xff;
  out[3] = len & 0xff;
  out[4] = (len >> 8) & 0xff;
  out.set(payloadBytes, 5);

  const crc = crc16(out.subarray(2, 5 + len)); // FIELD + LEN + payload
  out[5 + len] = crc & 0xff;
  out[6 + len] = (crc >> 8) & 0xff;
  return out;
}

/** 构造 CMD 帧（上位机 → 下位机）。text 为原始命令文本，如 "POINT 0 0 0 300"。 */
export function encodeCmd(side, text) {
  return encodeFrame(side, encoder.encode(text));
}

/** 构造 EVT 帧。网页侧一般只用于单测，不发送。 */
export function encodeEvt(evtType, text) {
  return encodeFrame(evtType, encoder.encode(text));
}

/**
 * 解析单个完整帧。
 * @returns {{field:number, payload:string}}
 * @throws {FrameError}
 */
export function decode(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length < MIN_FRAME_LEN) throw new FrameError('帧过短');
  if (bytes[0] !== MAGIC_0 || bytes[1] !== MAGIC_1) throw new FrameError('帧头错误');

  const len = bytes[3] | (bytes[4] << 8);
  if (len === 0 || len > MAX_PAYLOAD) throw new FrameError('长度非法');
  if (bytes.length < 7 + len) throw new FrameError('帧被截断');

  const crc = bytes[5 + len] | (bytes[6 + len] << 8);
  if (crc16(bytes.subarray(2, 5 + len)) !== crc) throw new FrameError('CRC 校验失败');

  return {
    field: bytes[2],
    payload: decoder.decode(bytes.subarray(5, 5 + len)),
  };
}

/**
 * 流式解析：把任意长度的字节流切成完整帧，返回剩余不完整字节。
 * BLE 通知通常一次一帧，但 Read / 分片写入场景下可能不完整，统一走这里。
 * @returns {{frames:Array<{field:number,payload:string}>, rest:Uint8Array}}
 */
export function decodeStream(chunk, carry = new Uint8Array(0)) {
  const merged = new Uint8Array(carry.length + chunk.length);
  merged.set(carry, 0);
  merged.set(chunk, carry.length);

  const frames = [];
  let offset = 0;

  while (offset < merged.length) {
    // 找帧头
    if (merged.length - offset < 2) break;
    if (merged[offset] !== MAGIC_0 || merged[offset + 1] !== MAGIC_1) {
      offset += 1;
      continue;
    }
    if (merged.length - offset < 5) break; // FIELD + LEN 还没到齐

    const len = merged[offset + 3] | (merged[offset + 4] << 8);
    if (len === 0 || len > MAX_PAYLOAD) {
      offset += 2; // 丢弃帧头重同步，与固件 _drop(2) 行为一致
      continue;
    }
    if (merged.length - offset < 7 + len) break; // 等更多数据

    try {
      frames.push(decode(merged.subarray(offset, offset + 7 + len)));
      offset += 7 + len;
    } catch (err) {
      offset += 2; // CRC 失败：丢帧头重同步
    }
  }

  return { frames, rest: merged.slice(offset) };
}

/**
 * 按 BLE MTU 把一帧拆成多次写入。
 * 固件 V2Transport 是流式解析器，分片写会被正确拼接，无需额外协议。
 * @param {Uint8Array} frame
 * @param {number} mtu 连接协商后的 MTU（Chrome/Android 通常 512 或 247）
 * @returns {Uint8Array[]}
 */
export function chunkForMtu(frame, mtu) {
  const max = Math.max(1, (mtu || 23) - ATT_HEADER);
  if (frame.length <= max) return [frame];
  const chunks = [];
  for (let i = 0; i < frame.length; i += max) {
    chunks.push(frame.subarray(i, Math.min(i + max, frame.length)));
  }
  return chunks;
}

/**
 * 解析 EVT 文本，得到结构化事件。
 * 形如：READY / OK ... / [L] OK ... / ERR CODE msg / VALUE key value / HB
 * 标签来源见 RobotController::sendOk / DeltaRobot::sendOk。
 */
export function parseEvent(text) {
  const raw = String(text);
  let body = raw.trim();
  let side = 'both';

  const tag = body.match(/^\[([LR])\]\s*/);
  if (tag) {
    side = tag[1] === 'L' ? 'left' : 'right';
    body = body.slice(tag[0].length);
  }

  if (body === 'READY') return { kind: 'ready', side: 'device', raw };
  if (body === 'HB') return { kind: 'heartbeat', side: 'device', raw };

  if (body.startsWith('OK')) {
    return { kind: 'ok', side, message: body.slice(2).trim(), raw };
  }
  if (body.startsWith('ERR')) {
    const rest = body.slice(3).trim();
    // errCode 形如 CRC / FRAME / WORKSPACE / POSITION_UNKNOWN …
    const m = rest.match(/^([A-Z][A-Z0-9_]*)\s*(.*)$/);
    return {
      kind: 'error',
      side,
      code: m ? m[1] : '',
      message: m ? m[2].trim() : rest,
      raw,
    };
  }
  if (body.startsWith('VALUE')) {
    const rest = body.slice(5).trim();
    const sp = rest.indexOf(' ');
    return {
      kind: 'value',
      side,
      key: sp < 0 ? rest : rest.slice(0, sp),
      value: sp < 0 ? '' : rest.slice(sp + 1).trim(),
      raw,
    };
  }
  return { kind: 'unknown', side, raw };
}

export function toHex(bytes, sep = ' ') {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(sep);
}

export function fromHex(text) {
  const clean = String(text).replace(/0x/gi, '').replace(/[\s,]/g, '');
  if (clean.length % 2 !== 0) throw new FrameError('hex 长度必须是偶数');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return out;
}
