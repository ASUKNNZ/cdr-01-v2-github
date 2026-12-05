// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// 原作者格式 CSV 解析 + 播放前检查
//
// 格式（docs/01 §8、docs/07 §3）：
//   时间ms,左命令,右命令
//   - 恰好 3 列，第 4 列起忽略；无表头
//   - 第 1 列非负整数毫秒，允许乱序（导入时稳定排序）
//   - 空单元格 = 该侧不动作
//   - UTF-8，容忍 BOM；RFC4180 引号；LF / CRLF

/** 固件支持的裸命令（不含 T-Code 行） */
export const KNOWN_COMMANDS = new Set([
  'POINT', 'LINE', 'JOINT', 'CIRCLE', 'CIRCLE3D', 'LISSAJOUS', 'ROSE',
  'REPEAT_POINT', 'REPEAT_LINE', 'REPEAT_TRIANGLE', 'REPEAT_CIRCLE',
  'REPEAT_CIRCLE3D', 'REPEAT_LISSAJOUS', 'REPEAT_ROSE',
  'REPEAT_RANDOM', 'REPEAT_RANDOM_WEAK', 'REPEAT_RANDOM_STRONG',
  'VIBRATE', 'BATTERY', 'STOP', 'VERSION',
  'TCODE_AXIS', 'TCODE_STATUS', 'TCODE_SAVE', 'TCODE_RESET', 'TCODE_DEBUG',
  'LED_STATUS', 'LED_BRIGHTNESS', 'LED_MODE', 'LED_TEST',
]);

/** T-Code 行：L0/DSTOP/$/D1 等，交给固件解析 */
export function looksLikeTCode(text) {
  const t = String(text || '').trim();
  return /^\$/.test(t) || /^DSTOP\b/i.test(t) || /^D\d*\b/.test(t) || /^[A-Za-z]\d/.test(t);
}

export function isKnownCommand(text) {
  const name = String(text || '').trim().split(/\s+/)[0].toUpperCase();
  if (!name) return false;
  return KNOWN_COMMANDS.has(name) || looksLikeTCode(text);
}

/**
 * @returns {{rows:Array<{t:number,left:string,right:string}>,
 *            warnings:string[], errors:string[], skipped:number,
 *            stats:{parsed:number,duplicates:number,unsorted:number,unknown:number,emptyBoth:number}}}
 */
export function parseCsv(text) {
  const warnings = [];
  const errors = [];
  let src = String(text ?? '');
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);

  if (!src.trim()) {
    return {
      rows: [], warnings, errors: ['文件是空的'], skipped: 0,
      stats: { parsed: 0, duplicates: 0, unsorted: 0, unknown: 0, emptyBoth: 0 },
    };
  }

  const records = [];
  let record = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') { inQuotes = true; continue; }
    if (ch === ',') { record.push(field); field = ''; continue; }
    if (ch === '\r') continue;
    if (ch === '\n') { record.push(field); records.push(record); record = []; field = ''; continue; }
    field += ch;
  }
  if (field.length > 0 || record.length > 0) { record.push(field); records.push(record); }

  const rows = [];
  const seenTimes = new Set();
  const stats = { parsed: 0, duplicates: 0, unsorted: 0, unknown: 0, emptyBoth: 0 };
  let skipped = 0;
  let lastTime = -1;

  records.forEach((cols, idx) => {
    const lineNo = idx + 1;
    if (cols.length === 1 && cols[0].trim() === '') return; // 空行

    if (cols.length < 3) {
      warnings.push(`第 ${lineNo} 行只有 ${cols.length} 列，已跳过`);
      skipped++;
      return;
    }

    const raw = cols[0].trim();
    if (!/^\d+$/.test(raw)) {
      const why = /^-\d+$/.test(raw) ? '时间为负数' : '时间不是整数';
      warnings.push(`第 ${lineNo} 行${why}「${raw}」，已跳过`);
      skipped++;
      return;
    }

    const t = Number(raw);
    const left = cols[1].trim();
    const right = cols[2].trim();

    if (!left && !right) {
      stats.emptyBoth++;
      warnings.push(`第 ${lineNo} 行左右都为空`);
    }

    for (const [side, cmd] of [['左', left], ['右', right]]) {
      if (cmd && !isKnownCommand(cmd)) {
        stats.unknown++;
        warnings.push(`第 ${lineNo} 行${side}侧命令无法识别：「${cmd.slice(0, 40)}」`);
      }
    }

    if (seenTimes.has(t)) {
      stats.duplicates++;
    } else {
      seenTimes.add(t);
    }

    if (t < lastTime) stats.unsorted++;
    lastTime = t;

    rows.push({ t, left, right, line: lineNo });
    stats.parsed++;
  });

  // 稳定排序：同时间戳保持原始行顺序
  rows.sort((a, b) => a.t - b.t);

  if (stats.duplicates) {
    warnings.push(`存在 ${stats.duplicates} 个重复时间戳（保留原始行顺序）`);
  }
  if (stats.unsorted) {
    warnings.push(`有 ${stats.unsorted} 处时间戳倒序，已按时间重新排序`);
  }
  if (!rows.length) {
    errors.push('没有解析到任何有效动作行');
  }

  return { rows, warnings, errors, skipped, stats };
}

/** 播放前检查：返回阻止播放的致命问题列表 */
export function checkPlayable(rows, errors) {
  const problems = [...(errors || [])];
  if (!rows || !rows.length) problems.push('CSV 没有有效动作');
  return problems;
}

export function summarize(rows) {
  if (!rows.length) return '0 条事件';
  const left = rows.filter((r) => r.left).length;
  const right = rows.filter((r) => r.right).length;
  const dur = rows[rows.length - 1].t;
  return `${rows.length} 条事件（左 ${left} / 右 ${right}，时长 ${(dur / 1000).toFixed(1)}s）`;
}
