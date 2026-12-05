// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// 脚本体检：载入 CSV 后自动扫一遍，把"会在实机上出问题"的行挑出来。
//
// 不做任何自动生成 —— 只做静态检查，对应路线 A（PC 端制作、手机端播放）的校对环节。
//
// 检查项：
//   1. 坐标越界（工作空间 √(x²+y²) ≤ 20.1mm、|z| ≤ 15.1mm，换算成百分比）
//   2. 往复周期过短（SG90 跟不上，会堵转发热）
//   3. 相邻事件间隔过近（后一条会抢占前一条）
//   4. 结尾没有 STOP
//   5. 单侧独动比例异常
//   6. 空行（左右都空）

const WORKSPACE_RADIUS_PCT = 100; // 20mm / 20mm × 100
const WORKSPACE_HEIGHT_PCT = 100; // 15mm / 15mm × 100
const MIN_REPEAT_MS = 250; // 低于此周期的 REPEAT_* 视为过快
const MIN_GAP_MS = 100; // 相邻事件小于此间隔会互相抢占

/** 取命令名（首 token 大写） */
function cmdName(text) {
  return (text || '').trim().split(/\s+/)[0] || '';
}

function numbers(text) {
  return (text || '')
    .trim()
    .split(/\s+/)
    .slice(1)
    .map(Number)
    .filter((n) => Number.isFinite(n));
}

/** 把百分比坐标换算成是否越界，返回违反说明或 null */
function checkPoint(x, y, z) {
  if (![x, y, z].every((v) => v === undefined || Number.isFinite(v))) return null;
  const r = Math.hypot(x || 0, y || 0);
  if (r > WORKSPACE_RADIUS_PCT + 0.5) {
    return `半径 ${r.toFixed(0)}% 超出工作空间（上限 ${WORKSPACE_RADIUS_PCT}%）`;
  }
  if (z !== undefined && Math.abs(z) > WORKSPACE_HEIGHT_PCT + 0.5) {
    return `z=${z.toFixed(0)}% 超出高度范围（±${WORKSPACE_HEIGHT_PCT}%）`;
  }
  return null;
}

/**
 * 检查单条命令的坐标合法性。
 * 参数顺序见 docs/01-通信协议规范.md §4.3。
 */
export function checkCommandWorkspace(text) {
  const name = cmdName(text);
  const v = numbers(text);
  const problems = [];

  const push = (msg) => {
    if (msg) problems.push(msg);
  };

  switch (name) {
    case 'POINT':
    case 'LINE':
      push(checkPoint(v[0], v[1], v[2]));
      break;
    case 'REPEAT_POINT':
    case 'REPEAT_LINE':
      push(checkPoint(v[0], v[1], v[2]));
      push(checkPoint(v[3], v[4], v[5]));
      break;
    case 'REPEAT_TRIANGLE':
      push(checkPoint(v[0], v[1], v[2]));
      push(checkPoint(v[3], v[4], v[5]));
      push(checkPoint(v[6], v[7], v[8]));
      break;
    case 'CIRCLE':
    case 'REPEAT_CIRCLE': {
      const cx = v[0] || 0;
      const cy = v[1] || 0;
      const cz = v[2];
      const r = Math.abs(v[3] || 0);
      const reach = Math.hypot(cx, cy) + r;
      if (reach > WORKSPACE_RADIUS_PCT + 0.5) {
        problems.push(`圆最大伸到 ${reach.toFixed(0)}%，超出工作空间`);
      }
      push(checkPoint(cx, cy, cz));
      break;
    }
    case 'CIRCLE3D':
    case 'REPEAT_CIRCLE3D':
      push(checkPoint(v[0], v[1], v[2]));
      break;
    case 'ROSE':
    case 'REPEAT_ROSE':
      push(checkPoint(v[0], v[1], v[2]));
      break;
    case 'LISSAJOUS':
    case 'REPEAT_LISSAJOUS':
      push(checkPoint(v[0], v[1], v[2]));
      break;
    default:
      break;
  }

  return problems;
}

/**
 * 取 REPEAT_* 的周期（ms），非往复命令返回 null。
 *
 * 注意：时间参数**不一定在最后**。
 *   REPEAT_POINT / REPEAT_LINE : x1 y1 z1 x2 y2 z2 move_ms [w1 w2]    → index 6
 *   REPEAT_TRIANGLE            : x1..z3 move_ms [w1 w2 w3]            → index 9
 *   REPEAT_CIRCLE              : cx cy cz r move_ms                   → index 4
 *   REPEAT_CIRCLE3D            : cx cy cz nx ny nz r move_ms          → index 7
 *   REPEAT_LISSAJOUS           : 11 个参数后 move_ms                  → index 11
 *   REPEAT_ROSE                : cx cy cz r petals move_ms            → index 5
 */
const PERIOD_INDEX = {
  REPEAT_POINT: 6,
  REPEAT_LINE: 6,
  REPEAT_TRIANGLE: 9,
  REPEAT_CIRCLE: 4,
  REPEAT_CIRCLE3D: 7,
  REPEAT_LISSAJOUS: 11,
  REPEAT_ROSE: 5,
};

export function repeatPeriod(text) {
  const name = cmdName(text);
  const index = PERIOD_INDEX[name];
  if (index === undefined) return null;
  const v = numbers(text);
  if (v.length <= index) return null;
  return v[index];
}

/**
 * 体检入口。
 * @param {Array<{t:number,left:string,right:string}>} rows
 * @returns {{summary:object, issues:Array<{level:string,row:number,side:string,message:string}>}}
 */
export function analyzeScript(rows) {
  const issues = [];
  const list = Array.isArray(rows) ? rows : [];

  if (!list.length) {
    return {
      summary: { durationMs: 0, events: 0, left: 0, right: 0, fastest: null },
      issues: [{ level: 'error', row: 0, side: '-', message: '脚本没有有效事件' }],
    };
  }

  let leftCount = 0;
  let rightCount = 0;
  let bothCount = 0;
  let oneSided = 0;
  let emptyRows = 0;
  let fastest = null;

  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    const rowNo = i + 1;

    if (!row.left && !row.right) {
      emptyRows++;
      issues.push({ level: 'warn', row: rowNo, side: '-', message: '左右都为空，这一行不会做任何事' });
      continue;
    }
    if (row.left) leftCount++;
    if (row.right) rightCount++;
    if (row.left && row.right) bothCount++;
    else oneSided++;

    for (const [side, text] of [['左', row.left], ['右', row.right]]) {
      if (!text) continue;

      // 坐标越界
      for (const problem of checkCommandWorkspace(text)) {
        issues.push({ level: 'error', row: rowNo, side, message: `${cmdName(text)}：${problem}` });
      }

      // 周期过快
      const period = repeatPeriod(text);
      if (period !== null && period < MIN_REPEAT_MS) {
        if (!fastest || period < fastest.period) {
          fastest = { period, row: rowNo, side, text };
        }
        issues.push({
          level: 'warn',
          row: rowNo,
          side,
          message: `周期 ${period}ms 低于 ${MIN_REPEAT_MS}ms，SG90 容易堵转发热`,
        });
      }
    }

    // 间隔过近
    if (i > 0) {
      const gap = row.t - list[i - 1].t;
      if (gap >= 0 && gap < MIN_GAP_MS) {
        issues.push({
          level: 'warn',
          row: rowNo,
          side: '-',
          message: `距上一行只有 ${gap}ms，后一条会抢占前一条`,
        });
      }
    }
  }

  // 结尾 STOP
  const last = list[list.length - 1];
  const endsWithStop =
    /^STOP\b/i.test((last.left || '').trim()) || /^STOP\b/i.test((last.right || '').trim());
  if (!endsWithStop) {
    issues.push({
      level: 'info',
      row: list.length,
      side: '-',
      message: '结尾没有 STOP（播放结束时会自动补一条，可不改）',
    });
  }

  if (emptyRows) {
    issues.push({ level: 'info', row: 0, side: '-', message: `共 ${emptyRows} 行左右皆空` });
  }

  // 单侧独动比例
  if (bothCount === 0 && oneSided > 0) {
    issues.push({ level: 'info', row: 0, side: '-', message: '全部为单侧命令，确认是否故意' });
  } else if (oneSided > 0 && oneSided / (bothCount + oneSided) > 0.8) {
    issues.push({
      level: 'info',
      row: 0,
      side: '-',
      message: `${oneSided} 行只驱动单侧（占 ${Math.round((oneSided / (bothCount + oneSided)) * 100)}%）`,
    });
  }

  // 按严重程度排序：error → warn → info，同级按行号
  const order = { error: 0, warn: 1, info: 2 };
  issues.sort((a, b) => order[a.level] - order[b.level] || a.row - b.row);

  return {
    summary: {
      durationMs: list[list.length - 1].t,
      events: list.length,
      left: leftCount,
      right: rightCount,
      fastest,
    },
    issues,
  };
}
