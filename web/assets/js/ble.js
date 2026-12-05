// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// Web Bluetooth 传输层：扫描 / 连接 / GATT 发现 / CMD 分片写入 / EVT 通知 / 断连处理
//
// 与固件 RobotController::setupBLE() 的约定（见 firmware/src/RobotController.cpp）：
//   广播名 CDR01v2、Service b4a00001-…、CMD 可写、EVT 通知、连接后先收 READY，
//   此后每 1000ms 一条 HB 心跳。断开后固件会自动重新广播，网页可再次连接。
//
// 浏览器限制：Chrome 不暴露协商后的 MTU，所以这里按 ATT 默认 MTU（23）的净荷
// 上限 20 字节分片写入。固件 V2Transport 是流式解析器，分片会被正确拼接。

import {
  encodeCmd, decodeStream, chunkForMtu, parseEvent,
  SIDE_BOTH, SIDE_LEFT, SIDE_RIGHT,
} from './protocol.js';

export const UUID = {
  service: 'b4a00001-3f21-4c8e-9d5a-6b7e0f1a2c3d',
  cmd: 'b4a00002-3f21-4c8e-9d5a-6b7e0f1a2c3d',
  evt: 'b4a00003-3f21-4c8e-9d5a-6b7e0f1a2c3d',
};

export const DEVICE_NAME = 'CDR01v2';

/** 保守的分片 MTU：ATT 23 - 3 字节头 = 20 字节净荷 */
const CHUNK_MTU = 23;
/** 分片之间留一点间隔，避免连续写把固件收包队列打满 */
const CHUNK_GAP_MS = 4;
/** 超过这个时间没有任何 EVT（含 HB）判定链路异常 */
const HEARTBEAT_TIMEOUT_MS = 3000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CdrBle {
  constructor() {
    this.device = null;
    this.server = null;
    this.cmdChar = null;
    this.evtChar = null;
    this.state = 'disconnected'; // disconnected | connecting | connected
    this.deviceName = '';
    this.lastEventAt = 0;
    this.lastEventRaw = '';
    this._carry = new Uint8Array(0);
    this._listeners = new Map();
    this._hbTimer = null;
    this._linkLost = false;
    this._onDisconnected = this._onDisconnected.bind(this);
    this._onCharacteristic = this._onCharacteristic.bind(this);
  }

  // ---------------------------------------------------------------- 事件
  on(name, fn) {
    if (!this._listeners.has(name)) this._listeners.set(name, []);
    this._listeners.get(name).push(fn);
    return () => this.off(name, fn);
  }

  off(name, fn) {
    const arr = this._listeners.get(name);
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }

  _emit(name, payload) {
    for (const fn of this._listeners.get(name) || []) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[ble] listener ${name} 抛错`, err);
      }
    }
  }

  _setState(state) {
    if (this.state === state) return;
    this.state = state;
    this._emit('state', state);
  }

  get connected() {
    return this.state === 'connected';
  }

  // ---------------------------------------------------------------- 连接
  /**
   * 弹出浏览器设备选择器并连接。
   * 必须在用户手势（点击）里调用，否则 requestDevice 会抛 SecurityError。
   */
  async connect() {
    if (!navigator.bluetooth) {
      throw new Error('当前浏览器不支持 Web Bluetooth（需要 Android Chrome + HTTPS）');
    }

    this._setState('connecting');
    try {
      const device = await navigator.bluetooth.requestDevice({
        // 两个过滤器是"或"关系：广播名或服务 UUID 命中任一即可
        filters: [{ namePrefix: DEVICE_NAME }, { services: [UUID.service] }],
        optionalServices: [UUID.service],
      });

      this.device = device;
      this.deviceName = device.name || DEVICE_NAME;
      device.removeEventListener('gattserverdisconnected', this._onDisconnected);
      device.addEventListener('gattserverdisconnected', this._onDisconnected);

      await this._openGatt();
      this._setState('connected');
      this._startHeartbeatWatch();
      this._emit('device', this.deviceName);
      return this.deviceName;
    } catch (err) {
      await this._teardown();
      this._setState('disconnected');
      throw err;
    }
  }

  async _openGatt() {
    const server = await this.device.gatt.connect();
    this.server = server;

    const service = await server.getPrimaryService(UUID.service);
    this.cmdChar = await service.getCharacteristic(UUID.cmd);
    this.evtChar = await service.getCharacteristic(UUID.evt);

    // 订阅 EVT：固件连接后先发 READY，之后 1Hz HB
    this.evtChar.removeEventListener('characteristicvaluechanged', this._onCharacteristic);
    this.evtChar.addEventListener('characteristicvaluechanged', this._onCharacteristic);
    await this.evtChar.startNotifications();
  }

  /** 主动断开。固件在 onDisconnect 里会重新广播，可再次连接。 */
  async disconnect() {
    await this._teardown();
    this._setState('disconnected');
  }

  async _teardown() {
    this._stopHeartbeatWatch();
    this._carry = new Uint8Array(0);
    try {
      if (this.evtChar) {
        this.evtChar.removeEventListener('characteristicvaluechanged', this._onCharacteristic);
        await this.evtChar.stopNotifications().catch(() => {});
      }
    } catch (_) {
      /* 设备已断开时 stopNotifications 会抛，忽略 */
    }
    try {
      if (this.device && this.device.gatt && this.device.gatt.connected) {
        this.device.gatt.disconnect();
      }
    } catch (_) {
      /* 同上 */
    }
    this.cmdChar = null;
    this.evtChar = null;
    this.server = null;
  }

  _onDisconnected() {
    const wasConnected = this.state === 'connected';
    this._stopHeartbeatWatch();
    this.cmdChar = null;
    this.evtChar = null;
    this.server = null;
    this._carry = new Uint8Array(0);
    this._setState('disconnected');
    this._emit('disconnected', { unexpected: wasConnected });
  }

  // ---------------------------------------------------------------- 收
  _onCharacteristic(event) {
    const view = event.target.value;
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const { frames, rest } = decodeStream(bytes, this._carry);
    this._carry = rest;

    for (const frame of frames) {
      this.lastEventAt = Date.now();
      this.lastEventRaw = frame.payload;
      this._linkLost = false;
      const parsed = parseEvent(frame.payload);
      parsed.type = frame.field;
      this._emit('evt', parsed);
    }
  }

  // ---------------------------------------------------------------- 发
  /**
   * 发送一条 ASCII 命令。
   * @param {string} text 例如 "POINT 0 0 0 300"
   * @param {number} side SIDE_BOTH / SIDE_LEFT / SIDE_RIGHT
   */
  async send(text, side = SIDE_BOTH) {
    if (!this.connected || !this.cmdChar) throw new Error('未连接');
    const frame = encodeCmd(side, text);
    const chunks = chunkForMtu(frame, CHUNK_MTU);
    for (let i = 0; i < chunks.length; i++) {
      await this._writeChunk(chunks[i]);
      if (i < chunks.length - 1) await sleep(CHUNK_GAP_MS);
    }
    return frame.length;
  }

  async _writeChunk(chunk) {
    const payload = chunk.slice(); // Chrome 要求 ArrayBuffer / BufferSource，复制避免视图复用问题
    if (this.cmdChar.writeValueWithoutResponse) {
      try {
        await this.cmdChar.writeValueWithoutResponse(payload);
        return;
      } catch (err) {
        // 某些实现不支持无响应写，回退到有响应写
      }
    }
    await this.cmdChar.writeValueWithResponse(payload);
  }

  // ---------------------------------------------------------------- 心跳
  _startHeartbeatWatch() {
    this._stopHeartbeatWatch();
    this.lastEventAt = Date.now();
    this._linkLost = false;
    this._hbTimer = setInterval(() => {
      const silentFor = Date.now() - this.lastEventAt;
      if (silentFor > HEARTBEAT_TIMEOUT_MS && !this._linkLost) {
        this._linkLost = true;
        this._emit('link-lost', { silentFor });
      }
      this._emit('heartbeat-tick', {
        silentFor,
        healthy: silentFor <= HEARTBEAT_TIMEOUT_MS,
      });
    }, 1000);
  }

  _stopHeartbeatWatch() {
    if (this._hbTimer) {
      clearInterval(this._hbTimer);
      this._hbTimer = null;
    }
  }
}

export { SIDE_BOTH, SIDE_LEFT, SIDE_RIGHT };
