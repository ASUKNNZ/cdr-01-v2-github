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
//   connected → reconnecting → connected         （异常断开后按 1/2/4/8/10s 退避重连）
//   reconnecting → disconnected                   （用户取消或超过重试上限）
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
/** 发送队列上限：超过说明已经跟不上，丢弃最旧的动作 */
const MAX_QUEUE = 24;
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
  /**
   * @param {{backoff?:number[], maxAttempts?:number, autoReconnect?:boolean}} options
   *   backoff 单位 ms，默认 [1000,2000,4000,8000,10000]
   */
  constructor(options = {}) {
    this._backoff = options.backoff || [1000, 2000, 4000, 8000, 10000];
    this._maxReconnectAttempts = options.maxAttempts ?? 10;
    this._autoReconnect = options.autoReconnect !== false;

    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._wantConnection = false;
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
    // 显式发送队列（替代原来的 promise 链）：
    // 可以统计积压、丢弃过期动作、在断线时统一清空。
    this._queue = [];
    this._draining = false;
    this._stats = { sent: 0, failed: 0, dropped: 0, lastError: '', lastSentAt: 0 };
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

  /** 是否正在等待重连 */
  get reconnecting() {
    return this._reconnectTimer !== null;
  }

  /** 关闭/开启自动重连（关闭会同时取消已排队的重连） */
  setAutoReconnect(on) {
    this._autoReconnect = Boolean(on);
    if (!this._autoReconnect) this.cancelReconnect();
  }

  /** 取消排队中的重连，并把状态落到 disconnected */
  cancelReconnect() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._reconnectAttempt = 0;
    if (this.state === 'reconnecting') this._setState('disconnected');
  }

  /**
   * 排一次重连。
   * 防重复：已有定时器时直接返回，不会叠加多个 timer。
   */
  _scheduleReconnect() {
    if (this._reconnectTimer) return;
    if (!this._autoReconnect || !this._wantConnection) {
      this._setState('disconnected');
      return;
    }
    if (this._reconnectAttempt >= this._maxReconnectAttempts) {
      this._reconnectAttempt = 0;
      this._setState('disconnected');
      this._emit('reconnect-gave-up', { attempts: this._maxReconnectAttempts });
      return;
    }

    const delay = this._backoff[Math.min(this._reconnectAttempt, this._backoff.length - 1)];
    this._setState('reconnecting', { attempt: this._reconnectAttempt + 1, delayMs: delay });
    this._log(`将在 ${Math.round(delay / 1000)}s 后重连（第 ${this._reconnectAttempt + 1} 次）`);

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._reconnect();
    }, delay);
  }

  /** 用已有 device 重新建立 GATT 连接（不需要用户手势） */
  async _reconnect() {
    if (!this.device || !this.device.gatt) {
      this._setState('disconnected');
      return;
    }
    this._reconnectAttempt++;

    try {
      const server = await withTimeout(this.device.gatt.connect(), 15000, 'GATT 重连');
      if (!this.device.gatt.connected) throw new Error('GATT 未建立');
      this.server = server;

      this._setState('connected');
      this._startHeartbeatWatch();
      this._log('重连成功，重新订阅通知…');

      // 重新发现服务 + 订阅 EVT（_discover 内部会 startNotifications）
      this._discover().catch(() => {});
      this._reconnectAttempt = 0;
      this._emit('reconnected', { deviceName: this.deviceName });
    } catch (err) {
      this._log(`重连失败：${err.message || err}`);
      this._scheduleReconnect();
    }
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

    this._wantConnection = true;
    this._reconnectAttempt = 0;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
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
    if (this.state === 'disconnected' || this.state === 'disconnecting') {
      // 即使已经在断开中，也要把重连意图清掉
      this._wantConnection = false;
      this.cancelReconnect();
      return;
    }
    this._wantConnection = false;
    this.cancelReconnect();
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
    // 停止心跳 + 清空发送队列：断线期间不允许有任何命令残留
    this.clearQueue('BLE 已断开');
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

    const unexpected = wasConnected && !manual;
    this._emit('disconnected', { unexpected });

    // 异常断开 → 自动重连；主动断开不重连
    if (unexpected && this._wantConnection) {
      this._scheduleReconnect();
    }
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
  /**
   * 入队一条命令并返回 Promise。
   * @param {string} text
   * @param {number} side
   * @param {{ttlMs?:number}} options ttlMs>0 时，超过时限的积压动作会被丢弃
   */
  send(text, side = SIDE_BOTH, options = {}) {
    return new Promise((resolve, reject) => {
      if (!this.connected) {
        reject(new Error('未连接'));
        return;
      }
      this._queue.push({
        text,
        side,
        ts: Date.now(),
        ttlMs: options.ttlMs || 0,
        resolve,
        reject,
      });

      // 积压保护：动作有时效性，堆太多说明已经跟不上，丢最旧的
      while (this._queue.length > MAX_QUEUE) {
        const dropped = this._queue.shift();
        this._stats.dropped++;
        dropped.reject(new Error('队列积压，已丢弃过期动作'));
      }

      this._drain();
    });
  }

  get queueLength() {
    return this._queue.length;
  }

  get stats() {
    return { ...this._stats, queue: this._queue.length };
  }

  /** 断线/停止时清空队列，避免向不存在的连接继续发送 */
  clearQueue(reason = '队列已清空') {
    const items = this._queue.splice(0, this._queue.length);
    for (const item of items) {
      this._stats.dropped++;
      item.reject(new Error(reason));
    }
    return items.length;
  }

  async _drain() {
    if (this._draining) return;
    this._draining = true;

    try {
      while (this._queue.length) {
        const item = this._queue[0];

        if (!this.connected || !this.cmdChar) {
          this._queue.shift();
          this._stats.failed++;
          this._stats.lastError = '连接不可用';
          item.reject(new Error('连接不可用'));
          continue;
        }

        if (item.ttlMs && Date.now() - item.ts > item.ttlMs) {
          this._queue.shift();
          this._stats.dropped++;
          item.reject(new Error('动作已过期'));
          continue;
        }

        this._queue.shift();
        try {
          const frame = encodeCmd(item.side, item.text);
          const chunks = chunkForMtu(frame, CHUNK_MTU);
          for (let i = 0; i < chunks.length; i++) {
            await this._writeChunk(chunks[i]);
            if (i < chunks.length - 1) await sleep(CHUNK_GAP_MS);
          }
          this._stats.sent++;
          this._stats.lastSentAt = Date.now();
          item.resolve(frame.length);
        } catch (err) {
          this._stats.failed++;
          this._stats.lastError = err.message || String(err);
          item.reject(err);
        }
      }
    } finally {
      this._draining = false;
    }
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
