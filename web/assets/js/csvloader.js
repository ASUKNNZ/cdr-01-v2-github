// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// 原作者格式 CSV 解析（与 host/cdr01v2_host/csvloader.py 行为对齐）。
//
// 格式（见 docs/01-通信协议规范.md §8、docs/07-上位机使用手册.md §3）：
//   时间ms,左命令,右命令
//   77976,,REPEAT_CIRCLE 0 0 -85 100 5000
//   78023,REPEAT_CIRCLE 0 0 -85 100 5000,
//   151882,STOP,STOP
//
// 规则：
//   - 恰好 3 列，第 4 列起忽略；无表头
//   - 第 1 列是整数毫秒（升序，允许相等；导入时按时间稳定排序）
//   - 空单元格 = 该侧不动作（保持当前动作，REPEAT 继续）
//   - UTF-8，容忍 BOM；RFC4180 引号转义；LF / CRLF 都接受

/**
 * @returns {{rows: Array<{t:number,left:string,right:string}>, warnings: string[], skipped: number}}
 */
export function parseCsv(text) {
  const warnings = [];
  let src = String(text);
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1); // BOM

  const records = [];
  let record = [];
  let field = '';
  let inQuotes = false;
  let sawQuote = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];

    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      sawQuote = true;
      continue;
    }
    if (ch === ',') {
      record.push(field);
      field = '';
      continue;
    }
    if (ch === '\r') continue; // CRLF
    if (ch === '\n') {
      record.push(field);
      records.push(record);
      record = [];
      field = '';
      continue;
    }
    field += ch;
  }
  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }

  const rows = [];
  let skipped = 0;

  records.forEach((cols, lineNo) => {
    // 完全空行跳过
    if (cols.length === 1 && cols[0].trim() === '') return;

    if (cols.length < 3) {
      warnings.push(`第 ${lineNo + 1} 行只有 ${cols.length} 列，已跳过`);
      skipped++;
      return;
    }

    const tRaw = cols[0].trim();
    const t = Number(tRaw);
    if (!Number.isFinite(t) || t < 0 || !/^\d+$/.test(tRaw)) {
      warnings.push(`第 ${lineNo + 1} 行时间「${tRaw}」不是非负整数，已跳过`);
      skipped++;
      return;
    }

    rows.push({
      t: Math.trunc(t),
      left: cols[1].trim(),
      right: cols[2].trim(),
    });
  });

  rows.sort((a, b) => a.t - b.t); // 稳定排序（V8 对对象数组使用稳定排序）

  if (sawQuote) {
    // 有引号转义过，属于正常情况，不算警告
  }

  return { rows, warnings, skipped };
}

/** 把解析结果格式化成可读摘要，用于日志 */
export function summarize(rows) {
  if (!rows.length) return '0 条事件';
  const left = rows.filter((r) => r.left).length;
  const right = rows.filter((r) => r.right).length;
  const dur = rows[rows.length - 1].t;
  return `${rows.length} 条事件（左 ${left} / 右 ${right}，时长 ${(dur / 1000).toFixed(1)}s）`;
}
