// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// CSV 播放调度器：与 host/cdr01v2_host/player.py 的语义对齐。
//
// 时间轴由外部时钟驱动：
//   - 有视频时 = video.currentTime * 1000（视频是主时钟）
//   - 无视频时 = performance.now() - 起始时刻
//
// 每帧调用 update(nowMs)，把到期的行按时间顺序下发；同一行左右两侧
// 分别发 SIDE=1 / SIDE=2 两帧（与 docs/01 §7.3、docs/07 §4 一致）。

export const SIDE_LEFT = 1;
export const SIDE_RIGHT = 2;

export class CsvPlayer {
  /**
   * @param {{onCommand:(side:number,text:string)=>void,
   *          onProgress?:(now:number,index:number,total:number)=>void,
   *          onEnd?:()=>void,
   *          onSeek?:(info:{left:string,right:string},jumpMs:number)=>void}} opts
   */
  constructor(opts = {}) {
    this.onCommand = opts.onCommand || (() => {});
    this.onProgress = opts.onProgress || (() => {});
    this.onEnd = opts.onEnd || (() => {});
    this.onSeek = opts.onSeek || (() => {});

    this.rows = [];
    this.index = 0;
    this.playing = false;
    this.startedAt = 0;
    this.baseMs = 0; // 无视频时钟时，起播时的位置
  }

  load(rows) {
    this.rows = Array.isArray(rows) ? rows.slice() : [];
    this.index = 0;
    this.playing = false;
    this.baseMs = 0;
  }

  get duration() {
    return this.rows.length ? this.rows[this.rows.length - 1].t : 0;
  }

  get progress() {
    return { index: this.index, total: this.rows.length };
  }

  play(nowMs) {
    if (!this.rows.length) return false;
    this.playing = true;
    this.baseMs = nowMs;
    this.startedAt = nowMs;
    return true;
  }

  pause() {
    this.playing = false;
  }

  stop() {
    this.playing = false;
    this.index = 0;
    this.baseMs = 0;
  }

  /** 每帧调用：nowMs 为当前时间轴位置（视频或本地时钟） */
  update(nowMs) {
    if (!this.playing) return;
    let dispatched = 0;

    while (this.index < this.rows.length && this.rows[this.index].t <= nowMs) {
      const row = this.rows[this.index++];
      // 同一 tick 内先左后右（与文档 §7.3 一致）
      if (row.left) this.onCommand(SIDE_LEFT, row.left);
      if (row.right) this.onCommand(SIDE_RIGHT, row.right);
      dispatched++;
    }

    this.onProgress(nowMs, this.index, this.rows.length);

    if (this.index >= this.rows.length) {
      this.playing = false;
      this.onEnd();
    }
    return dispatched;
  }

  /**
   * 跳转到 targetMs：把游标移到第一个 >= targetMs 的行。
   * 若跨度 > resendThresholdMs，回调 onSeek 让调用方补发两侧最近命令，
   * 保持姿态连续（docs/07 §4.3）。
   */
  seek(targetMs, currentMs = 0, resendThresholdMs = 1200) {
    const target = Math.max(0, Math.trunc(targetMs || 0));
    const jump = Math.abs(target - currentMs);

    let lo = 0;
    let hi = this.rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.rows[mid].t < target) lo = mid + 1;
      else hi = mid;
    }
    this.index = lo;
    this.baseMs = target;

    if (jump > resendThresholdMs) {
      const last = this.lastCommandsBefore(lo);
      if (last.left || last.right) this.onSeek(last, jump);
    }
    return lo;
  }

  /** 找 index 之前最近一条左侧/右侧命令（用于 seek 补发） */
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
}

/**
 * 把目标毫秒格式化成 mm:ss.S
 */
export function formatTime(ms) {
  const total = Math.max(0, Math.trunc(ms || 0));
  const m = Math.floor(total / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const d = Math.floor((total % 1000) / 100);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${d}`;
}
