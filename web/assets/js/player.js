// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// CSV 动作调度器
//
// 职责边界（重要）：
//   - 这里只做"根据给定时间推进游标"，不读钟、不碰 DOM、不发 BLE。
//   - 时间由调用方计算好（媒体时钟 - 偏移）后传进来，方便单测。
//   - UI 渲染频率与调度频率彻底分离：调度由独立定时器驱动，不用 rAF。
//
// 关键语义：
//   - 游标 cursor 单调前进，天然去重，不会重复发送已执行动作。
//   - 正常播放时按 CSV 原始顺序逐条下发。
//   - 检测到"超长时间跳跃"（切后台 / 大幅拖动）时进入 skip 模式：
//     直接把游标推到当前时间，不补发历史动作。

export const SIDE_LEFT = 1;
export const SIDE_RIGHT = 2;

/** 超过这个间隔就认为不是正常调度延迟，而是跳变 */
export const SKIP_THRESHOLD_MS = 800;

export class CsvPlayer {
  /**
   * @param {{onCommand:(side:number,text:string)=>void,
   *          onProgress?:(info:object)=>void,
   *          onEnd?:()=>void,
   *          onSeek?:(info:{left:string,right:string},jumpMs:number)=>void,
   *          onSkip?:(info:{from:number,to:number,skipped:number})=>void}} opts
   */
  constructor(opts = {}) {
    this.onCommand = opts.onCommand || (() => {});
    this.onProgress = opts.onProgress || (() => {});
    this.onEnd = opts.onEnd || (() => {});
    this.onSeek = opts.onSeek || (() => {});
    this.onSkip = opts.onSkip || (() => {});

    this.rows = [];
    this.cursor = 0;
    this.running = false;
    this.executed = 0;
    this.lastTickMs = 0;
    this.startedAtMs = 0;
  }

  load(rows) {
    this.rows = Array.isArray(rows) ? rows.slice() : [];
    this.cursor = 0;
    this.executed = 0;
    this.running = false;
    this.lastTickMs = 0;
  }

  get total() {
    return this.rows.length;
  }

  get duration() {
    return this.rows.length ? this.rows[this.rows.length - 1].t : 0;
  }

  get pending() {
    return Math.max(0, this.total - this.cursor);
  }

  /** 开始/继续调度。fromMs 用于建立"上一次 tick 时间"基准 */
  start(fromMs = 0) {
    if (!this.rows.length) return false;
    this.running = true;
    this.lastTickMs = fromMs;
    this.startedAtMs = fromMs;
    return true;
  }

  pause() {
    this.running = false;
  }

  stop() {
    this.running = false;
    this.cursor = 0;
    this.executed = 0;
    this.lastTickMs = 0;
  }

  /**
   * 推进到 effectiveMs（已含偏移）。
   * @returns {number} 本次下发的动作数
   */
  tick(effectiveMs) {
    if (!this.running) return 0;
    const now = Number.isFinite(effectiveMs) ? effectiveMs : 0;
    const gap = now - this.lastTickMs;

    // 跳变（切后台回来 / 大幅 seek 后未重置）：跳过历史，不补发
    if (gap > SKIP_THRESHOLD_MS) {
      const before = this.cursor;
      this.cursor = this._firstIndexAtOrAfter(now);
      const skipped = this.cursor - before;
      this.lastTickMs = now;
      if (skipped > 0) {
        this.onSkip({ from: before, to: this.cursor, skipped });
      }
      this.onProgress(this.info(now));
      if (this.cursor >= this.total) this._finish();
      return 0;
    }

    if (gap < 0) {
      // 时间倒流（偏移调小或媒体回退）：不回退游标，只重置基准
      this.lastTickMs = now;
      return 0;
    }

    this.lastTickMs = now;

    let dispatched = 0;
    while (this.cursor < this.total && this.rows[this.cursor].t <= now) {
      const row = this.rows[this.cursor++];
      // 同一时间戳内先左后右，保持 CSV 原始顺序
      if (row.left) this.onCommand(SIDE_LEFT, row.left);
      if (row.right) this.onCommand(SIDE_RIGHT, row.right);
      this.executed++;
      dispatched++;
    }

    this.onProgress(this.info(now));

    if (this.cursor >= this.total) this._finish();
    return dispatched;
  }

  _finish() {
    this.running = false;
    this.onEnd();
  }

  /**
   * 跳转：把游标移到第一个 >= targetMs 的行。
   * 只重算位置，不下发任何历史动作。
   * @returns {{left:string,right:string}} 跳转前最近的左右命令（供"重新对齐"补发姿态）
   */
  seek(targetMs) {
    const target = Math.max(0, Math.trunc(targetMs || 0));
    this.cursor = this._firstIndexAtOrAfter(target);
    this.lastTickMs = target;
    this.onProgress(this.info(target));
    return this.lastCommandsBefore(this.cursor);
  }

  _firstIndexAtOrAfter(t) {
    let lo = 0;
    let hi = this.rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.rows[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  lastCommandsBefore(index) {
    let left = '';
    let right = '';
    for (let i = index - 1; i >= 0; i--) {
      const row = this.rows[i];
      if (!left && row.left) left = row.left;
      if (!right && row.right) right = row.right;
      if (left && right) break;
    }
    return { left, right };
  }

  info(nowMs = 0) {
    return {
      nowMs,
      cursor: this.cursor,
      total: this.total,
      executed: this.executed,
      pending: this.pending,
      running: this.running,
    };
  }
}

export function formatTime(ms) {
  const total = Math.max(0, Math.trunc(ms || 0));
  const m = Math.floor(total / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const d = Math.floor((total % 1000) / 100);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${d}`;
}
