// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// 预设动作库：可编辑、可导入导出 CSV、存在手机本地（localStorage）。
//
// 内置条目全部来自 docs/00 §5 与固件 DeltaRobot.h:133-159 的真实命令，
// 没有编造任何参数。用户可自行增删改，不涉及固件改动。

export const SIDE_BOTH = 0;
export const SIDE_LEFT = 1;
export const SIDE_RIGHT = 2;

const SIDE_NAME = { 0: '双侧', 1: '左', 2: '右' };
const SIDE_VALUE = { 双侧: 0, 左: 1, 右: 2, both: 0, left: 1, right: 2 };

/** 默认动作库（可用"恢复默认"找回） */
export const DEFAULT_PRESETS = [
  { id: 'home', name: '归位', command: 'POINT 0 0 0 200', side: SIDE_BOTH },
  { id: 'center', name: '中位', command: 'JOINT 90 90 90 200', side: SIDE_BOTH },
  { id: 'standby', name: '待机位', command: 'LINE 0 0 50 500', side: SIDE_BOTH },
  { id: 'circle', name: '测试圆', command: 'REPEAT_CIRCLE 0 0 0 75 2000', side: SIDE_BOTH },
  { id: 'random', name: '随机（默认 4 条）', command: 'REPEAT_RANDOM', side: SIDE_BOTH },
  { id: 'weak', name: '弱档随机', command: 'REPEAT_RANDOM_WEAK', side: SIDE_BOTH },
  { id: 'strong', name: '强档随机', command: 'REPEAT_RANDOM_STRONG', side: SIDE_BOTH },
  { id: 'zlong', name: '竖直推拉 18mm', command: 'REPEAT_LINE 0 0 -70 0 0 50 900', side: SIDE_BOTH },
  { id: 'ysweep', name: '横向扫掠', command: 'REPEAT_LINE 0 -80 -50 0 80 -50 800', side: SIDE_BOTH },
  { id: 'xsweep', name: '纵向小幅', command: 'REPEAT_LINE -20 0 -75 20 0 -75 400', side: SIDE_BOTH },
  { id: 'circleBig', name: '大圆 20mm', command: 'REPEAT_CIRCLE 0 0 -25 100 3000', side: SIDE_BOTH },
  { id: 'stop', name: '停止', command: 'STOP', side: SIDE_BOTH },
];

/** 生成短 id */
function newId() {
  return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/**
 * 极简 CSV 记录切分（支持引号转义、CRLF、BOM），只用于预设文件。
 * @returns {string[][]}
 */
export function splitCsv(text) {
  let src = String(text);
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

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
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      continue;
    }
    if (ch === '\r') continue;
    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      continue;
    }
    field += ch;
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** 把预设导出成 CSV 文本：名称,命令,目标侧 */
export function exportPresetsCsv(presets) {
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = ['名称,命令,目标侧'];
  for (const p of presets) {
    lines.push([esc(p.name), esc(p.command), esc(SIDE_NAME[p.side] ?? '双侧')].join(','));
  }
  return lines.join('\n');
}

/**
 * 解析预设 CSV。容忍没有表头、多列、未知侧。
 * @returns {{presets:Array, warnings:string[]}}
 */
export function importPresetsCsv(text) {
  const rows = splitCsv(text).filter((r) => r.some((c) => c.trim() !== ''));
  const presets = [];
  const warnings = [];

  for (let i = 0; i < rows.length; i++) {
    const [nameRaw, commandRaw, sideRaw] = rows[i];
    const name = (nameRaw || '').trim();
    const command = (commandRaw || '').trim();

    // 跳过表头
    if (i === 0 && /^(名称|name)$/i.test(name)) continue;

    if (!command) {
      warnings.push(`第 ${i + 1} 行没有命令，已跳过`);
      continue;
    }
    const side = SIDE_VALUE[(sideRaw || '双侧').trim().toLowerCase()] ?? SIDE_BOTH;
    presets.push({
      id: newId(),
      name: name || command.split(' ')[0],
      command,
      side,
    });
  }
  return { presets, warnings };
}

/**
 * 预设仓库。storage 可注入（浏览器传 localStorage，测试传内存对象）。
 */
export class PresetStore {
  constructor(storage, key = 'cdr01v2.presets') {
    this.storage = storage;
    this.key = key;
    this.items = [];
  }

  _read() {
    try {
      const raw = this.storage.getItem(this.key);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!Array.isArray(data)) return null;
      return data.filter((p) => p && p.command);
    } catch (_) {
      return null;
    }
  }

  load() {
    const saved = this._read();
    this.items = saved && saved.length ? saved : DEFAULT_PRESETS.map((p) => ({ ...p }));
    return this.items;
  }

  save() {
    try {
      this.storage.setItem(this.key, JSON.stringify(this.items));
    } catch (_) {
      /* 隐私模式写不进去时静默降级 */
    }
  }

  add({ name, command, side = SIDE_BOTH }) {
    const item = { id: newId(), name: String(name).trim() || command, command: String(command).trim(), side };
    this.items.push(item);
    this.save();
    return item;
  }

  update(id, patch) {
    const item = this.items.find((p) => p.id === id);
    if (!item) return null;
    Object.assign(item, patch);
    this.save();
    return item;
  }

  remove(id) {
    const before = this.items.length;
    this.items = this.items.filter((p) => p.id !== id);
    if (this.items.length !== before) this.save();
    return this.items.length !== before;
  }

  reset() {
    this.items = DEFAULT_PRESETS.map((p) => ({ ...p }));
    this.save();
    return this.items;
  }

  replaceAll(items) {
    this.items = items.map((p) => ({ ...p }));
    this.save();
    return this.items;
  }
}
