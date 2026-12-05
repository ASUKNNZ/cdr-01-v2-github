// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// Web Bluetooth 传输层：扫描 / 连接 / GATT 发现 / CMD 分片写入 / EVT 通知 / 断连处理
//
// 与固件 RobotController::setupBLE() 的约定（见 firmware/src/RobotController.cpp）：
//   广播名 CDR01v2、Service b4a00001-…、CMD 可写、EVT 通知、连接后先收 READY，
//   此后每 1000ms 一条 HB 心跳。断开后固件会自动重新广播，网页可再次连接。
//
// 状态机（关键）：
//   disconnected → connecting → connected        （GATT 连上即算 connected）
//   connected 之后才异步做服务发现，完成后发 'ready'
//   安卓 Chrome 上 startNotifications() 偶尔会长时间不返回，所以绝不能让它
//   阻塞“已连接”状态，否则界面会一直卡在“连接中…”。
//
// 浏览器限制：Chrome 不暴露协商后的 MTU，所以按 ATT 默认 MTU（23）的净荷
// 上限 20 字节分片写入。固件 V2Transport 是流式解析器，分片会被正确拼接。

import {
  encodeCmd, decodeStream, chunkForMtu, parseEvent,
  SIDE_BOTH, SIDE_LEFT, SIDE_RIGHT,
} from './protocol.js?v=15';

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
/** 服务发现超过这个时间就给用户一个提示（不改变连接状态） */
const DISCOVERY_SLOW_MS = 4000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 给可能挂住的 Web Bluetooth 调用加超时，避免界面无限等待 */
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}超时（${ms}ms）`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class CdrBle {
  constructor() {
    this.device = null;
    this.server = null;
    this.cmdChar = null;
    this.evtChar = null;
    // 单一状态源：disconnected | connecting | connected | disconnecting | error
    this.state = 'disconnected';
    this.lastError = '';
    this._manualDisconnect = false;
    this.ready = false; // 服务发现 + EVT 订阅是否完成
    this.deviceName = '';
    this.lastEventAt = 0;
    this.lastEventRaw = '';
    this._carry = new Uint8Array(0);
    this._listeners = new Map();
    this._hbTimer = null;
    this._linkLost = false;
    this._sendChain = Promise.resolve(); // 串行化所有写入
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

  /**
   * 唯一的状态写入口。所有 UI 都必须监听 'state' 事件，不许自己判断。
   * @param {'disconnected'|'connecting'|'connected'|'disconnecting'|'error'} state
   * @param {{error?:string}} detail
   */
  _setState(state, detail = {}) {
    const changed = this.state !== state || (detail.error || '') !== this.lastError;
    this.state = state;
    this.lastError = detail.error || '';
    if (!changed) return;
    this._emit('state', { state, error: this.lastError, deviceName: this.deviceName });
  }

  _log(msg) {
    this._emit('log', msg);
  }

  _warn(msg) {
    this._emit('warn', msg);
  }

  get connected() {
    return this.state === 'connected';
  }

  // ---------------------------------------------------------------- 连接
  /**
   * 弹出浏览器设备选择器并连接。
   * 必须在用户手势（点击）里调用，否则 requestDevice 会抛 SecurityError。
   * 注意：GATT 连上就返回，服务发现异步进行；慢的订阅不会阻塞界面。
   */
  async connect() {
    if (!navigator.bluetooth) {
      throw new Error('当前浏览器不支持 Web Bluetooth（需要 Android Chrome + HTTPS）');
    }

    if (this.state === 'connecting' || this.state === 'connected') return this.deviceName;

    this._manualDisconnect = false;
    this._setState('connecting');
    this._log('打开设备选择器…');

    let device;
    try {
      device = await navigator.bluetooth.requestDevice({
        // 两个过滤器是"或"关系：广播名或服务 UUID 命中任一即可
        filters: [{ namePrefix: DEVICE_NAME }, { services: [UUID.service] }],
        optionalServices: [UUID.service],
      });
    } catch (err) {
      // 用户在系统弹窗里取消：回到未连接，不算错误
      this._setState('disconnected');
      throw err;
    }

    this.device = device;
    this.deviceName = device.name || DEVICE_NAME;
    device.removeEventListener('gattserverdisconnected', this._onDisconnected);
    device.addEventListener('gattserverdisconnected', this._onDisconnected);

    this._log(`已选择 ${this.deviceName}，正在建立 GATT 连接…`);

    let server;
    try {
      server = await withTimeout(device.gatt.connect(), 15000, 'GATT 连接');
      if (!device.gatt.connected) throw new Error('GATT 未建立');
    } catch (err) {
      await this._teardown();
      this._setState('error', { error: err.message || String(err) });
      throw err;
    }

    this.server = server;

    // ★ 只有 gatt.connect() 成功返回且 gatt.connected 为真才算已连接
    this._setState('connected');
    this._emit('device', this.deviceName);
    this._startHeartbeatWatch();
    this._log('GATT 已连接');

    // 服务发现在后台跑，失败只告警，不推翻"已连接"
    this._discover().catch(() => {});
    return this.deviceName;
  }

  /**
   * 发现服务 / 取特征 / 订阅通知。慢或失败都不影响已连接状态。
   */
  async _discover() {
    const startedAt = Date.now();
    const slowTimer = setTimeout(() => {
      if (!this.ready && this.connected) {
        this._warn('服务发现较慢（超过 4 秒），仍在等待…');
      }
    }, DISCOVERY_SLOW_MS);

    try {
      this._log('发现服务…');
      const service = await withTimeout(this.server.getPrimaryService(UUID.service), 10000, '获取服务');

      this._log('获取 CMD 特征…');
      this.cmdChar = await withTimeout(service.getCharacteristic(UUID.cmd), 8000, '获取 CMD 特征');

      this._log('获取 EVT 特征…');
      const evt = await withTimeout(service.getCharacteristic(UUID.evt), 8000, '获取 EVT 特征');
      this.evtChar = evt;
      evt.removeEventListener('characteristicvaluechanged', this._onCharacteristic);
      evt.addEventListener('characteristicvaluechanged', this._onCharacteristic);

      this._log('订阅 EVT 通知…');
      await withTimeout(evt.startNotifications(), 10000, '订阅通知');

      this.ready = true;
      this._log(`通道就绪（${Date.now() - startedAt}ms）`);
      this._emit('ready');
    } catch (err) {
      this._warn(`服务发现失败：${err.message || err}（可断开后重连）`);
    } finally {
      clearTimeout(slowTimer);
    }
  }

  /** 主动断开：先进入 disconnecting，等 GATT 真的断开后再置 disconnected。 */
  async disconnect() {
    if (this.state === 'disconnected' || this.state === 'disconnecting') return;
    this._manualDisconnect = true;
    this._setState('disconnecting');
    this._log('正在断开…');

    await this._teardown();

    // 等 gattserverdisconnected 回调或超时，确保 gatt.connected 已经为 false
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const stillConnected = this.device && this.device.gatt && this.device.gatt.connected;
      if (!stillConnected) break;
      await sleep(50);
    }

    this._stopHeartbeatWatch();
    this.ready = false;
    this._setState('disconnected');
    this._log('已断开');

    // 若浏览器没有触发 gattserverdisconnected（例如已经断开），这里补发一次，
    // 保证"用户主动断开"也一定产生 disconnected 事件。
    if (this._manualDisconnect) {
      this._manualDisconnect = false;
      this._emit('disconnected', { unexpected: false });
    }
  }

  async _teardown() {
    this._stopHeartbeatWatch();
    this._carry = new Uint8Array(0);
    this.ready = false;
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
    const wasConnected = this.state === 'connected' || this.state === 'connecting';
    const manual = this._manualDisconnect;
    this._stopHeartbeatWatch();
    this.cmdChar = null;
    this.evtChar = null;
    this.server = null;
    this._carry = new Uint8Array(0);
    this.ready = false;
    this._manualDisconnect = false;
    this._setState('disconnected');
    this._emit('disconnected', { unexpected: wasConnected && !manual });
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
   * 所有发送串行通过 _sendChain：分片写入是多次 await，如果两条命令并发，
   * 它们的 20 字节分片会交错，固件收到的是乱码帧。必须排队。
   * @param {string} text 例如 "POINT 0 0 0 300"
   * @param {number} side SIDE_BOTH / SIDE_LEFT / SIDE_RIGHT
   */
  send(text, side = SIDE_BOTH) {
    const run = async () => {
      if (!this.connected) throw new Error('未连接');
      if (!this.cmdChar) throw new Error('CMD 特征尚未就绪，请稍等一秒再试');
      const frame = encodeCmd(side, text);
      const chunks = chunkForMtu(frame, CHUNK_MTU);
      for (let i = 0; i < chunks.length; i++) {
        await this._writeChunk(chunks[i]);
        if (i < chunks.length - 1) await sleep(CHUNK_GAP_MS);
      }
      return frame.length;
    };

    const task = this._sendChain.then(run, run);
    // 链上只保留"吞掉错误"的版本，避免一次失败卡死后续所有发送
    this._sendChain = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  async _writeChunk(chunk) {
    const payload = chunk.slice(); // Chrome 要求 BufferSource，复制避免视图复用问题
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
