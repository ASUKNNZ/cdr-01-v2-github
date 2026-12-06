// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// 页面装配层：把 ble.js 的状态/事件映射到 DOM，并实现 docs/07-上位机使用手册
// 里的四项能力在网页上的等价物：
//   1. 手动控制（侧选择 / 快捷动作 / 原始命令 / 振动滑杆）
//   2. CSV 脚本播放（原作者三列格式，左右列分别下发）
//   3. 视频同步（视频时间轴作主时钟，暂停/停止/拖动联动）
//   4. 左右独立控制（侧选择 + CSV 左/右列）

import { CdrBle, SIDE_BOTH, SIDE_LEFT, SIDE_RIGHT, DEVICE_NAME } from './ble.js?v=15';
import { parseCsv, summarize } from './csvloader.js?v=15';
import { CsvPlayer, formatTime } from './player.js?v=15';
import { PresetStore, exportPresetsCsv, importPresetsCsv } from './presets.js?v=15';
import { analyzeScript } from './health.js?v=15';

const $ = (id) => document.getElementById(id);

const el = {
  connPill: $('conn-pill'),
  deviceName: $('device-name'),
  btnConnect: $('btn-connect'),
  btnDisconnect: $('btn-disconnect'),
  hint: $('conn-hint'),
  evtCount: $('evt-count'),
  stLink: $('st-link'),
  stHb: $('st-hb'),
  stDevice: $('st-device'),
  stMode: $('st-mode'),
  stLast: $('st-last'),
  sideSelect: $('side-select'),
  rawInput: $('raw-input'),
  btnSendRaw: $('btn-send-raw'),
  vib: $('vib'),
  vibOut: $('vib-out'),
  fileInput: $('file-input'),
  video: $('video'),
  audio: $('audio'),
  mediaInput: $('media-input'),
  csvInput: $('csv-input'),
  mediaStatus: $('media-status'),
  csvStatus: $('csv-status'),
  syncOffset: $('sync-offset'),
  syncOffsetInput: $('sync-offset-input'),
  syncOffsetValue: $('sync-offset-value'),
  btnOffsetReset: $('btn-offset-reset'),
  diagPanel: $('diag-panel'),
  mediaInfo: $('media-info'),
  mediaName: $('media-name'),
  mediaFormat: $('media-format'),
  mediaSize: $('media-size'),
  mediaDuration: $('media-duration'),
  mediaState: $('media-state'),
  mediaIcon: $('media-icon'),
  mediaPick: $('media-pick'),
  btnMediaReplace: $('btn-media-replace'),
  csvInfo: $('csv-info'),
  csvName: $('csv-name'),
  csvSize: $('csv-size'),
  csvCount: $('csv-count'),
  csvDuration: $('csv-duration'),
  csvSides: $('csv-sides'),
  csvState: $('csv-state'),
  csvPick: $('csv-pick'),
  btnCsvReplace: $('btn-csv-replace'),
  pairMedia: $('pair-media'),
  pairCsv: $('pair-csv'),
  pairState: $('pair-state'),
  health: $('health'),
  healthSummary: $('health-summary'),
  healthList: $('health-list'),
  clipInfo: $('clip-info'),
  btnPlay: $('btn-play'),
  btnPause: $('btn-pause'),
  btnStop: $('btn-stop'),
  seek: $('seek'),
  timeNow: $('time-now'),
  timeTotal: $('time-total'),
  playHint: $('play-hint'),
  log: $('log'),
  btnClearLog: $('btn-clear-log'),
  toast: $('toast'),
  folderInput: $('folder-input'),
  btnRealign: $('btn-realign'),
  presetGrid: $('preset-grid'),
  btnPresetEdit: $('btn-preset-edit'),
  presetEditor: $('preset-editor'),
  presetName: $('preset-name'),
  presetCmd: $('preset-cmd'),
  presetSide: $('preset-side'),
  btnPresetAdd: $('btn-preset-add'),
  btnPresetExport: $('btn-preset-export'),
  presetImport: $('preset-import'),
  btnPresetReset: $('btn-preset-reset'),
};

const ble = new CdrBle();
let currentSide = SIDE_BOTH;
let evtCount = 0;
let toastTimer = null;

// 播放状态
const MEDIA = { el: null, kind: 'none', url: null, fileName: '' };
const mediaEl = () => MEDIA.el;
const hasMedia = () => Boolean(MEDIA.el);
const clip = { rows: [], name: '', errors: [], stats: null };
const SIDE_LABEL = { [SIDE_BOTH]: '双侧', [SIDE_LEFT]: '左', [SIDE_RIGHT]: '右' };

// ---------------------------------------------------------------- 同步状态
// 各模块独立管理，不用一个 playing 布尔值代替全部状态。
const SYNC = {
  media: 'empty', // empty | loaded | playing | paused | ended | error
  csv: 'empty',   // empty | ready | running | done | error
  sync: 'idle',   // idle | ready | running | error
};

const OFFSET_KEY = 'cdr01v2.syncOffset';
const OFFSET_MIN = -500;
const OFFSET_MAX = 500;
const OFFSET_STEP = 10;
// 调度节拍：与固件 10ms 节拍、Python 上位机 10ms 调度对齐。
// 实测（CDP，真实时间）：10ms 节拍平均延迟 3.8ms，20ms 节拍 13.9ms。
// 代价是每秒多 100 次定时器唤醒，播放期间可接受。
const TICK_MS = 10;            // 调度节拍，独立于 UI 渲染
const SEEK_DEBOUNCE_MS = 120;  // 快速连续拖动只认最后一次

let playing = false;
let clockStart = 0;
let clockBase = 0;
let schedTimer = null;
let seekTimer = null;
let lastDiagAt = 0;
let offsetMs = 0;

const player = new CsvPlayer({
  onCommand: (side, text) => {
    // 脚本播放永远按列分侧，不受"手动目标侧"影响。
    // ttlMs：动作有时效性，积压超过 600ms 的直接丢弃，避免追赶媒体时间。
    if (!ble.connected) return;
    ble.send(text, side, { ttlMs: 600 }).catch(() => {
      // 失败已经在 ble 统计里计数，这里不逐条刷日志
    });
  },
  onProgress: (info) => {
    renderProgress(info);
  },
  onEnd: () => {
    // CSV 播完：停在原地，发 STOP，但不重置媒体位置
    if (ble.connected) {
      sendStop();
      appendLog('ok', '脚本播放结束，已发送 STOP');
    } else {
      appendLog('err', '脚本播放结束（BLE 未连接，无法发送 STOP）');
    }
    playing = false;
    stopScheduler();
    SYNC.csv = 'done';
    SYNC.sync = 'idle';
    updatePlayUI();
  },
  onSkip: ({ skipped }) => {
    appendLog('tx', `跳过 ${skipped} 条过期动作（时间跳变）`);
  },
  onSeek: () => {},
});

// ---------------------------------------------------------------- 同步偏移
function clampOffset(ms) {
  const v = Math.round(Number(ms) / OFFSET_STEP) * OFFSET_STEP;
  return Math.max(OFFSET_MIN, Math.min(OFFSET_MAX, Number.isFinite(v) ? v : 0));
}

function loadSavedOffset() {
  try {
    const raw = window.localStorage.getItem(OFFSET_KEY);
    offsetMs = raw === null ? 0 : clampOffset(Number(raw));
  } catch (_) {
    offsetMs = 0;
  }
  return offsetMs;
}

function persistOffset() {
  try {
    window.localStorage.setItem(OFFSET_KEY, String(offsetMs));
  } catch (_) {
    /* 隐私模式下写不进去，忽略 */
  }
}

function setOffset(ms, { log = true } = {}) {
  const next = clampOffset(ms);
  if (next === offsetMs) return;
  offsetMs = next;
  persistOffset();

  if (el.syncOffset) el.syncOffset.value = String(offsetMs);
  if (el.syncOffsetInput) el.syncOffsetInput.value = String(offsetMs);
  if (el.syncOffsetValue) {
    el.syncOffsetValue.textContent = `${offsetMs > 0 ? '+' : ''}${offsetMs} ms`;
  }

  // 偏移改变后：重设调度基准，避免把这段时间当成"跳变"
  player.lastTickMs = effectiveTimeMs();

  if (log) {
    appendLog('tx', `同步偏移 ${offsetMs > 0 ? '+' : ''}${offsetMs}ms（正数=动作延后）`);
  }
}

/** 有效同步时间 = 媒体（或本地）时间 - 偏移 */
function effectiveTimeMs() {
  return positionMs() - offsetMs;
}

// ---------------------------------------------------------------- 基础 UI
function toast(message, isError = false) {
  el.toast.textContent = message;
  el.toast.classList.toggle('is-error', isError);
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, 2600);
}

function setPill(text, cls) {
  el.connPill.textContent = text;
  el.connPill.className = `pill ${cls}`;
}

function setLink(text, dotCls) {
  el.stLink.innerHTML = `<span class="dot ${dotCls}"></span>${text}`;
}

function setHeartbeat(text, dotCls) {
  el.stHb.innerHTML = `<span class="dot ${dotCls}"></span>${text}`;
}

function setMode(text) {
  el.stMode.textContent = text;
}

function stamp() {
  return new Date().toTimeString().slice(0, 8);
}

function appendLog(kind, text) {
  const li = document.createElement('li');
  const t = document.createElement('span');
  t.className = 't';
  t.textContent = stamp();
  const body = document.createElement('span');
  body.className = kind;
  body.textContent = text;
  li.append(t, body);
  el.log.append(li);
  while (el.log.children.length > 300) el.log.removeChild(el.log.firstChild);
  el.log.scrollTop = el.log.scrollHeight;
}

// ---------------------------------------------------------------- 状态渲染
const HINT_HTML = el.hint.innerHTML;

/**
 * 唯一的渲染入口。
 * 只读 ble.state / ble.lastError / ble.deviceName —— 不允许任何区域自己判断。
 * @param {{state?:string,error?:string,deviceName?:string}} info
 */
function applyBleState(info = {}) {
  const state = info.state || ble.state;
  const name = info.deviceName || ble.deviceName || DEVICE_NAME;
  const err = info.error || ble.lastError || '';

  // 按钮可见性：只有未连接/失败时才显示"连接"
  const showConnect = state === 'disconnected' || state === 'error';
  el.btnConnect.hidden = !showConnect;
  el.btnConnect.disabled = !showConnect;
  el.btnConnect.textContent = state === 'error' ? '重试连接' : '连接 CDR01v2';

  // 断开按钮：连接中/已连接/断开中/重连中可见；重连中可点（用于取消自动重连）
  el.btnDisconnect.hidden = !(
    state === 'connected' || state === 'connecting' ||
    state === 'disconnecting' || state === 'reconnecting'
  );
  el.btnDisconnect.disabled = state !== 'connected' && state !== 'reconnecting';
  el.btnDisconnect.textContent = state === 'reconnecting' ? '取消重连' : '断开连接';

  const clearDevice = () => {
    el.deviceName.textContent = '—';
    el.stDevice.textContent = '—';
  };

  switch (state) {
    case 'connecting':
      setPill('连接中…', 'pill-pending');
      setLink('连接中', 'dot-warn');
      setHeartbeat('—', 'dot-off');
      clearDevice();
      el.hint.hidden = true;
      break;

    case 'connected':
      setPill('已连接', 'pill-on');
      setLink('已连接', 'dot-on');
      setHeartbeat('订阅中…', 'dot-warn');
      el.deviceName.textContent = name;
      el.stDevice.textContent = name;
      el.hint.hidden = true;
      break;

    case 'reconnecting': {
      const n = info.attempt ? ` ${info.attempt}` : '';
      setPill(`重连中${n}…`, 'pill-pending');
      setLink('重连中', 'dot-warn');
      setHeartbeat('—', 'dot-off');
      // 保留设备名：只是链路断了，设备并没有换
      el.hint.hidden = true;
      break;
    }

    case 'disconnecting':
      setPill('断开中…', 'pill-pending');
      setLink('断开中', 'dot-warn');
      setHeartbeat('—', 'dot-off');
      break;

    case 'error':
      setPill('连接失败', 'pill-error');
      setLink('连接失败', 'dot-bad');
      setHeartbeat('—', 'dot-off');
      clearDevice();
      el.hint.hidden = false;
      el.hint.textContent = err ? `连接失败：${err}` : '连接失败，请重试。';
      break;

    default: // disconnected
      setPill('未连接', 'pill-idle');
      setLink('未连接', 'dot-off');
      setHeartbeat('—', 'dot-off');
      clearDevice();
      el.hint.hidden = false;
      el.hint.innerHTML = HINT_HTML;
      break;
  }
}

ble.on('state', (info) => applyBleState(info));

ble.on('device', (name) => {
  el.deviceName.textContent = name;
  appendLog('tx', `已连接 ${name}`);
});

ble.on('evt', (evt) => {
  evtCount++;
  el.evtCount.textContent = `${evtCount} 条事件`;
  el.stLast.textContent = evt.raw;

  switch (evt.kind) {
    case 'ready':
      setHeartbeat('就绪', 'dot-on');
      appendLog('ok', 'READY');
      break;
    case 'heartbeat':
      setHeartbeat('正常 1Hz', 'dot-on');
      break;
    case 'ok':
      appendLog('ok', `[${evt.side}] OK ${evt.message}`);
      break;
    case 'error':
      appendLog('err', `[${evt.side}] ERR ${evt.code} ${evt.message}`);
      break;
    case 'value':
      appendLog('val', `[${evt.side}] ${evt.key} = ${evt.value}`);
      break;
    default:
      appendLog('tx', evt.raw);
  }
});

ble.on('heartbeat-tick', ({ healthy }) => {
  if (ble.connected) {
    setHeartbeat(healthy ? '正常 1Hz' : '心跳延迟', healthy ? 'dot-on' : 'dot-warn');
  }
});

ble.on('link-lost', ({ silentFor }) => {
  setHeartbeat('链路异常', 'dot-bad');
  appendLog('err', `超过 ${(silentFor / 1000).toFixed(1)}s 未收到任何事件`);
  toast('链路异常：3 秒未收到心跳', true);
});

ble.on('disconnected', ({ unexpected }) => {
  setHeartbeat('—', 'dot-off');
  if (unexpected) {
    appendLog('err', '连接意外断开（固件已重新广播，可再次连接）');
    toast('连接已断开', true);
  } else {
    appendLog('tx', '已断开');
  }
});

ble.on('log', (msg) => appendLog('tx', msg));
ble.on('warn', (msg) => {
  appendLog('err', msg);
  toast(msg, true);
});
ble.on('ready', () => {
  appendLog('ok', '通道就绪（EVT 已订阅）');
  setHeartbeat('等待 READY', 'dot-warn');
});

// ---------------------------------------------------------------- 连接按钮
el.btnConnect.addEventListener('click', async () => {
  try {
    await ble.connect();
  } catch (err) {
    // 状态已由 ble 的 state 事件统一更新，这里只负责提示

    if (err && (err.name === 'NotFoundError' || err.name === 'AbortError')) return;
    const msg = err && err.message ? err.message : String(err);
    appendLog('err', `连接失败：${msg}`);
    toast(`连接失败：${msg}`, true);
  }
});

el.btnDisconnect.addEventListener('click', async () => {
  await ble.disconnect();
});

// ---------------------------------------------------------------- 手动控制
el.sideSelect.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg');
  if (!btn) return;
  currentSide = Number(btn.dataset.side);
  for (const b of el.sideSelect.querySelectorAll('.seg')) {
    b.classList.toggle('is-active', b === btn);
  }
});

async function sendCommand(text, side = currentSide) {
  const cmd = String(text || '').trim();
  if (!cmd) return;
  if (!ble.connected) {
    toast('请先连接设备', true);
    return;
  }
  try {
    await ble.send(cmd, side);
    appendLog('tx', `→ [${SIDE_LABEL[side]}] ${cmd}`);
  } catch (err) {
    appendLog('err', `发送失败：${err.message || err}`);
    toast(`发送失败：${err.message || err}`, true);
  }
}

function sendStop() {
  if (ble.connected) return ble.send('STOP', SIDE_BOTH).catch(() => {});
  return Promise.resolve();
}

// ---------------------------------------------------------------- 偏移控件
el.syncOffset.addEventListener('input', () => setOffset(Number(el.syncOffset.value)));
el.syncOffsetInput.addEventListener('change', () => {
  setOffset(Number(el.syncOffsetInput.value));
  el.syncOffsetInput.value = String(offsetMs);
});
el.btnOffsetReset.addEventListener('click', () => {
  setOffset(0);
  toast('同步偏移已归零');
});

// BLE 掉线时立刻停止调度
ble.on('state', ({ state }) => {
  if ((state === 'disconnected' || state === 'error') && playing) {
    handleBleLoss(state === 'error' ? 'BLE 连接失败' : 'BLE 已断开');
  }
});

// 重连成功：重新订阅已完成（ble 内部会 _discover），这里刷新设备状态
ble.on('reconnected', () => {
  appendLog('ok', 'BLE 已重连，重新订阅通知并刷新设备状态');
  // 断线期间播放已被中止，这里不自动续播，只把设备信息拉回来
  if (ble.connected) {
    ble.send('VERSION', SIDE_BOTH, { ttlMs: 2000 }).catch(() => {});
    ble.send('BATTERY', SIDE_BOTH, { ttlMs: 2000 }).catch(() => {});
  }
  updatePlayUI();
});

// 重连失败次数用尽
ble.on('reconnect-gave-up', ({ attempts }) => {
  appendLog('err', `自动重连 ${attempts} 次均失败，已停止重试`);
  toast('自动重连失败，请手动重新连接', true);
  applyBleState({ state: 'disconnected' });
});

// 重连期间更要确保调度停止
ble.on('state', ({ state }) => {
  if (state === 'reconnecting' && playing) {
    playing = false;
    player.pause();
    stopScheduler();
    updatePlayUI();
  }
});

document.querySelectorAll('[data-cmd]').forEach((btn) => {
  btn.addEventListener('click', () => sendCommand(btn.dataset.cmd));
});

el.btnSendRaw.addEventListener('click', () => {
  sendCommand(el.rawInput.value);
  el.rawInput.value = '';
});

el.rawInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    el.btnSendRaw.click();
  }
});

// 振动滑杆：拖动时防抖下发 VIBRATE（与上位机滑杆行为一致）
let vibTimer = null;
el.vib.addEventListener('input', () => {
  const v = Number(el.vib.value);
  el.vibOut.textContent = `${v}%`;
  clearTimeout(vibTimer);
  vibTimer = setTimeout(() => sendCommand(`VIBRATE ${v}`, SIDE_BOTH), 150);
});

// ---------------------------------------------------------------- 文件载入
el.btnMediaReplace.addEventListener('click', () => el.mediaInput.click());
el.btnCsvReplace.addEventListener('click', () => el.csvInput.click());

el.mediaInput.addEventListener('change', () => {
  const file = el.mediaInput.files && el.mediaInput.files[0];
  if (file) loadMedia(file);
  el.mediaInput.value = '';
});

el.csvInput.addEventListener('change', async () => {
  const file = el.csvInput.files && el.csvInput.files[0];
  if (file) await loadCsv(file);
  el.csvInput.value = '';
});

el.fileInput.addEventListener('change', async () => {
  await handleFiles(Array.from(el.fileInput.files || []));
  el.fileInput.value = ''; // 允许再次选同一个文件
});

// 文件夹导入：安卓 Chrome 支持 webkitdirectory，自动挑出 CSV 与视频
el.folderInput.addEventListener('change', async () => {
  const all = Array.from(el.folderInput.files || []);
  if (!all.length) return;
  appendLog('tx', `已选择文件夹，共 ${all.length} 个文件`);
  await handleFiles(all);
  el.folderInput.value = '';
});

async function handleFiles(files) {
  if (!files.length) return;

  const csvFiles = files.filter((f) => /\.csv$/i.test(f.name));
  const videoFiles = files.filter(
    (f) =>
      f.type.startsWith('video/') ||
      f.type.startsWith('audio/') ||
      /\.(mp4|webm|m4v|mov|mp3|m4a|aac|wav|ogg|oga|flac|opus)$/i.test(f.name)
  );

  // 优先挑与视频同名的 CSV（文件夹导入时可能有多份）
  let pickedCsv = csvFiles[0];
  let pickedVideo = videoFiles[0];
  if (csvFiles.length && videoFiles.length) {
    for (const v of videoFiles) {
      const match = csvFiles.find((c) => baseName(c.name) === baseName(v.name));
      if (match) {
        pickedCsv = match;
        pickedVideo = v;
        appendLog('ok', `同名自动配对：${match.name} + ${v.name}`);
        break;
      }
    }
    if (baseName(pickedCsv.name) !== baseName(pickedVideo.name)) {
      appendLog('tx', `文件名不同（${pickedCsv.name} / ${pickedVideo.name}），仍按所选内容播放`);
    }
  }

  if (pickedCsv) await loadCsv(pickedCsv);
  if (pickedVideo) loadMedia(pickedVideo);
}

/** 长文件名截断，避免撑破卡片标题行 */
function truncateName(name, max = 16) {
  const s = String(name || '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function baseName(name) {
  return String(name).replace(/\.[^.]+$/, '').toLowerCase();
}

/**
 * 脚本体检：载入后静态扫描一遍，列出会出问题的行。
 * 不做自动生成，只做校对（路线 A）。
 */
function renderHealth(rows) {
  const { summary, issues } = analyzeScript(rows);
  el.health.hidden = false;

  const fastest = summary.fastest
    ? ` · 最快往复 ${summary.fastest.period}ms（第 ${summary.fastest.row} 行）`
    : '';
  el.healthSummary.textContent =
    `${summary.events} 条 · ${formatTime(summary.durationMs)} · 左 ${summary.left} / 右 ${summary.right}${fastest}`;

  el.healthList.innerHTML = '';
  // 错误与警告优先展示，最多 30 条，避免长脚本刷屏
  const show = issues.filter((i) => i.level !== 'info').slice(0, 30);
  const infos = issues.filter((i) => i.level === 'info').slice(0, 5);

  for (const item of [...show, ...infos]) {
    const li = document.createElement('li');
    li.className = `health-item ${item.level}`;
    const icon = item.level === 'error' ? '✕' : item.level === 'warn' ? '!' : 'i';
    const where = item.row ? `第 ${item.row} 行` : '';
    const side = item.side && item.side !== '-' ? `${item.side}侧` : '';
    li.textContent = `[${icon}] ${where}${where && side ? ' ' : ''}${side} ${item.message}`;
    el.healthList.append(li);
  }

  const errors = issues.filter((i) => i.level === 'error').length;
  const warns = issues.filter((i) => i.level === 'warn').length;
  appendLog(
    errors ? 'err' : warns ? 'tx' : 'ok',
    `脚本体检：${errors} 个错误、${warns} 个警告`
  );
}

async function loadCsv(file) {
  // 播放中换文件：先安全停机，避免旧脚本游标继续跑
  if (playing) {
    appendLog('err', '播放中更换 CSV，已先停止当前播放');
    stopPlayback(true);
  }

  SYNC.csv = 'parsing';
  try {
    const text = await file.text();
    const { rows, warnings, errors, skipped, stats } = parseCsv(text);

    if (errors.length || !rows.length) {
      SYNC.csv = 'error';
      clip.rows = [];
      clip.name = '';
      clip.errors = errors.length ? errors : ['没有有效动作'];
      player.load([]);
      el.health.hidden = true;
      renderCsvInfo(null);
      appendLog('err', `${file.name} 解析失败：${clip.errors.join('；')}`);
      toast('CSV 解析失败', true);
      updatePlayUI();
      return;
    }

    clip.rows = rows;
    clip.name = file.name;
    clip.errors = [];
    clip.stats = stats;
    player.load(rows);

    SYNC.csv = 'ready';
    appendLog('ok', `载入脚本 ${file.name}：${summarize(rows)}`);
    if (stats.duplicates) appendLog('err', `CSV：${stats.duplicates} 个重复时间戳`);
    if (stats.unsorted) appendLog('tx', `CSV：${stats.unsorted} 处时间倒序，已排序`);
    for (const w of warnings.slice(0, 5)) appendLog('tx', `CSV：${w}`);
    if (skipped > 5) appendLog('err', `CSV 共跳过 ${skipped} 行`);

    renderCsvInfo(file, {
      count: rows.length,
      left: rows.filter((r) => r.left).length,
      right: rows.filter((r) => r.right).length,
      durationMs: rows[rows.length - 1].t,
    });

    renderClipInfo();
    renderProgress(player.info(0));
    renderHealth(rows);
    updatePlayUI();
  } catch (err) {
    SYNC.csv = 'error';
    appendLog('err', `读取 CSV 失败：${err.message}`);
    toast('读取 CSV 失败', true);
  }
}

function loadMedia(file) {
  // 播放中换媒体：先安全停机
  if (playing) {
    appendLog('err', '播放中更换媒体，已先停止当前播放');
    stopPlayback(true);
  }

  if (MEDIA.url) URL.revokeObjectURL(MEDIA.url);
  MEDIA.url = URL.createObjectURL(file);
  MEDIA.fileName = file.name;
  MEDIA.size = file.size;
  MEDIA.file = file;

  const isAudio =
    file.type.startsWith('audio/') || /\.(mp3|m4a|aac|wav|ogg|oga|flac|opus)$/i.test(file.name);

  // 换媒体前解绑旧的 ended 监听，避免重复触发
  if (MEDIA.el) MEDIA.el.removeEventListener('ended', onMediaEnded);

  if (isAudio) {
    MEDIA.kind = 'audio';
    MEDIA.el = el.audio;
    el.video.hidden = true;
    el.video.removeAttribute('src');
    el.audio.src = MEDIA.url;
    el.audio.load();
  } else {
    MEDIA.kind = 'video';
    MEDIA.el = el.video;
    el.audio.removeAttribute('src');
    el.video.src = MEDIA.url;
    el.video.hidden = false;
    el.video.load();
  }

  MEDIA.el.removeEventListener('loadedmetadata', onMediaMeta);
  MEDIA.el.removeEventListener('seeked', onMediaSeeked);
  MEDIA.el.addEventListener('ended', onMediaEnded);
  MEDIA.el.addEventListener('loadedmetadata', onMediaMeta);
  MEDIA.el.addEventListener('seeked', onMediaSeeked);
  SYNC.media = 'loaded';

  renderMediaInfo(file, 'loading');
  appendLog('ok', `载入${isAudio ? '音频' : '视频'} ${file.name}（${formatSize(file.size)}）`);
  renderClipInfo();
  updatePlayUI();
}

function renderClipInfo() {  const parts = [];
  if (clip.name) parts.push(`CSV: ${clip.name}`);
  if (MEDIA.fileName) parts.push(`${MEDIA.kind === 'audio' ? '音频' : '视频'}: ${MEDIA.fileName}`);
  el.clipInfo.textContent = parts.length ? parts.join(' · ') : '未载入';
}

function enablePlayback(on) {
  el.btnPlay.disabled = !on;
  el.btnPause.disabled = !on;
  el.btnStop.disabled = !on;
}

// ---------------------------------------------------------------- 播放控制
// ---------------------------------------------------------------- 媒体事件
/** 元数据就绪：补时长、切"已载入"、放开进度条 */
function onMediaMeta() {
  if (!hasMedia()) return;
  const d = mediaEl().duration;
  if (el.mediaDuration) el.mediaDuration.textContent = Number.isFinite(d) ? formatTime(d * 1000) : '—';
  if (MEDIA.file) renderMediaInfo(MEDIA.file, 'ready');
  updatePlayUI();
}

/** 浏览器完成 seek：按实际落点重新对齐游标（可能被 duration 钳位） */
function onMediaSeeked() {
  if (!hasMedia() || !clip.rows.length) return;
  const t = mediaEl().currentTime * 1000;
  player.seek(t);
  player.lastTickMs = t - offsetMs;
  clockBase = t;
  clockStart = performance.now();
  el.timeNow.textContent = formatTime(t);
}

// ---------------------------------------------------------------- 调度器
function startScheduler() {
  stopScheduler();
  schedTimer = setInterval(scheduleTick, TICK_MS);
}

function stopScheduler() {
  if (schedTimer) {
    clearInterval(schedTimer);
    schedTimer = null;
  }
}

function scheduleTick() {
  if (!player.running) return;
  if (!ble.connected) {
    // BLE 掉了立刻停表，别继续往空气里发命令
    handleBleLoss('调度中检测到 BLE 断开');
    return;
  }
  player.tick(effectiveTimeMs());
}

/** BLE 异常时统一收尾 */
function handleBleLoss(reason) {
  playing = false;
  player.pause();
  stopScheduler();
  SYNC.sync = 'error';
  SYNC.csv = clip.rows.length ? 'ready' : 'empty';
  if (ble.connected) {
    sendStop();
    appendLog('err', `${reason}，已尝试发送 STOP`);
  } else {
    appendLog('err', `${reason}，无法发送 STOP（设备是否已停未知）`);
  }
  updatePlayUI();
}

// ---------------------------------------------------------------- 文件信息
function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

/** 媒体卡：载入中 / 已载入 / 失败 */
function renderMediaInfo(file, state = 'loading') {
  if (!el.mediaInfo) return;
  if (!file) {
    el.mediaInfo.hidden = true;
    el.mediaPick.hidden = false;
    if (el.mediaStatus) el.mediaStatus.textContent = '未选择';
    renderPairing();
    return;
  }
  el.mediaInfo.hidden = false;
  el.mediaPick.hidden = true;
  el.mediaIcon.textContent = MEDIA.kind === 'audio' ? '♪' : '▣';
  el.mediaName.textContent = file.name;
  el.mediaFormat.textContent = (file.type || extOf(file.name) || '未知').replace('video/', '').replace('audio/', '');
  el.mediaSize.textContent = formatSize(file.size);
  el.mediaState.textContent = state === 'error' ? '载入失败' : state === 'ready' ? '已载入' : '载入中…';
  el.mediaState.className = `fileinfo-status ${state === 'error' ? 'is-error' : state === 'ready' ? 'is-ok' : ''}`;
  if (el.mediaStatus) el.mediaStatus.textContent = state === 'ready' ? '已载入' : state === 'error' ? '失败' : '载入中';
  renderPairing();
}

/** CSV 卡 */
function renderCsvInfo(file, stats) {
  if (!el.csvInfo) return;
  if (!file) {
    el.csvInfo.hidden = true;
    el.csvPick.hidden = false;
    if (el.csvStatus) el.csvStatus.textContent = '未选择';
    renderPairing();
    return;
  }
  el.csvInfo.hidden = false;
  el.csvPick.hidden = true;
  el.csvName.textContent = file.name;
  el.csvSize.textContent = formatSize(file.size);
  el.csvCount.textContent = `${stats.count} 条动作`;
  el.csvDuration.textContent = formatTime(stats.durationMs);
  el.csvSides.textContent = `左 ${stats.left} / 右 ${stats.right}`;
  el.csvState.textContent = '已就绪';
  el.csvState.className = 'fileinfo-status is-ok';
  if (el.csvStatus) el.csvStatus.textContent = `${stats.count} 条`;
  renderPairing();
}

/** 配对状态 */
function renderPairing() {
  if (!el.pairState) return;
  const hasM = Boolean(MEDIA.el && MEDIA.fileName);
  const hasC = clip.rows.length > 0;
  el.pairMedia.textContent = hasM ? `${MEDIA.kind === 'audio' ? '音频' : '视频'}已载入` : '未选择';
  el.pairCsv.textContent = hasC ? '已载入' : '未选择';

  if (hasM && hasC) {
    const same = baseName(MEDIA.fileName) === baseName(clip.name);
    el.pairState.textContent = same ? '已就绪（同名自动匹配）' : '已就绪（名称不同，可手动确认）';
    el.pairState.className = 'pair-value is-ok';
  } else if (hasC) {
    el.pairState.textContent = '缺少媒体（可用本地时钟播放）';
    el.pairState.className = 'pair-value is-warn';
  } else if (hasM) {
    el.pairState.textContent = '缺少 CSV 脚本';
    el.pairState.className = 'pair-value is-warn';
  } else {
    el.pairState.textContent = '待选择';
    el.pairState.className = 'pair-value';
  }
}

// ---------------------------------------------------------------- 播放前检查
function playableProblems() {
  const problems = [];
  if (!clip.rows.length) problems.push('没有可播放的 CSV 动作');
  if (clip.errors && clip.errors.length) problems.push(...clip.errors);
  if (!ble.connected) problems.push('设备未连接');
  return problems;
}

function updatePlayUI() {
  const ready = clip.rows.length > 0;
  el.btnPlay.disabled = !ready || playing;
  el.btnPause.disabled = !playing;
  el.btnStop.disabled = !ready && !playing;
  el.btnPlay.textContent = playing ? '播放中' : '播放';
  setMode(playing ? '脚本播放' : '手动');
}

// ---------------------------------------------------------------- 播放
el.btnPlay.addEventListener('click', async () => {
  if (playing) return; // 连点保护

  const problems = playableProblems();
  if (problems.length) {
    toast(problems[0], true);
    appendLog('err', `无法播放：${problems.join('；')}`);
    return;
  }

  if (hasMedia()) {
    try {
      await mediaEl().play();
    } catch (err) {
      SYNC.media = 'error';
      appendLog('err', `媒体播放失败：${err.message}`);
      toast('媒体播放失败', true);
      return;
    }
    SYNC.media = 'playing';
  }

  clockBase = positionMs();
  clockStart = performance.now();
  playing = true;
  player.start(clockBase);
  SYNC.csv = 'running';
  SYNC.sync = 'running';

  startScheduler();
  updatePlayUI();
  appendLog(
    'tx',
    `开始播放（${hasMedia() ? MEDIA.kind + '时钟' : '本地时钟'}，偏移 ${offsetMs > 0 ? '+' : ''}${offsetMs}ms）`
  );
});

el.btnPause.addEventListener('click', () => {
  if (!playing) return;

  // 先记住位置，再停 —— 全程不碰 currentTime
  const held = positionMs();
  clockBase = held;
  playing = false;
  player.pause();
  stopScheduler();
  if (hasMedia()) mediaEl().pause(); // 仅暂停，不归零

  SYNC.media = hasMedia() ? 'paused' : 'empty';
  SYNC.csv = 'ready';
  SYNC.sync = 'idle';

  sendStop();
  updatePlayUI();

  // 进度条回到暂停位置（防止某些浏览器在 pause 时把滑块弹回 0）
  const total = totalMs();
  if (total > 0) {
    el.seek.value = String(Math.round((held / total) * 1000));
    el.timeNow.textContent = formatTime(held);
  }

  appendLog('tx', `暂停于 ${formatTime(held)}，已发送 STOP`);
});

el.btnStop.addEventListener('click', () => {
  stopPlayback(true);
});

function stopPlayback(sendStopCommand) {
  playing = false;
  player.stop();
  stopScheduler();

  if (hasMedia()) {
    mediaEl().pause();
    try {
      mediaEl().currentTime = 0;
    } catch (_) {
      /* 媒体还没 ready */
    }
  }
  clockBase = 0;
  clockStart = performance.now();

  SYNC.media = hasMedia() ? 'loaded' : 'empty';
  SYNC.csv = clip.rows.length ? 'ready' : 'empty';
  SYNC.sync = 'idle';

  if (sendStopCommand) {
    if (ble.connected) {
      sendStop();
      appendLog('tx', '停止播放，已发送 STOP');
    } else {
      appendLog('err', '停止播放（BLE 未连接，无法发送 STOP）');
    }
  }

  el.seek.value = '0';
  el.timeNow.textContent = formatTime(0);
  updatePlayUI();
}

/** 媒体自然结束 */
function onMediaEnded() {
  const wasPlaying = playing;
  playing = false;
  player.pause();
  stopScheduler();

  SYNC.media = 'ended';
  SYNC.csv = player.cursor >= player.total ? 'done' : 'ready';
  SYNC.sync = 'idle';

  if (ble.connected) {
    sendStop();
    appendLog('ok', '媒体播放结束，已发送 STOP');
  } else {
    appendLog('err', '媒体播放结束，但 BLE 未连接，无法确认设备是否停止');
    toast('媒体已结束，但设备未连接，请手动确认', true);
  }

  clockBase = totalMs();
  clockStart = performance.now();
  updatePlayUI();
  if (wasPlaying) renderProgress(player.info(clockBase));
}

// ---------------------------------------------------------------- 进度条
// 拖动时只更新显示；松手后防抖执行 seek；快速连续拖动只认最后一次。
let seeking = false;
let pendingSeekMs = null; // ★ 松手瞬间锁定的目标位置，防止被 loop() 覆盖

function canSeek() {
  return totalMs() > 0;
}

el.seek.addEventListener('pointerdown', () => {
  if (canSeek()) seeking = true;
});

el.seek.addEventListener('input', () => {
  const total = totalMs();
  if (total <= 0) return;
  seeking = true;
  // 立刻把目标时间记下来，后面只认这个值
  pendingSeekMs = (Number(el.seek.value) / 1000) * total;
  el.timeNow.textContent = formatTime(pendingSeekMs);
});

/** 松手：用锁定的 pendingSeekMs 提交，不再读 el.seek.value */
function commitSeek() {
  if (pendingSeekMs === null) {
    seeking = false;
    return;
  }
  const target = pendingSeekMs;
  pendingSeekMs = null;
  applySeek(target);
  seeking = false;
}

el.seek.addEventListener('change', commitSeek);
el.seek.addEventListener('pointerup', commitSeek);
el.seek.addEventListener('touchend', commitSeek, { passive: true });

function applySeek(target) {
  const total = totalMs();
  if (total <= 0) return;
  const clamped = Math.max(0, Math.min(target, total));

  if (hasMedia()) {
    const media = mediaEl();
    if (!Number.isFinite(media.duration)) {
      toast('媒体还没加载完，稍后再拖', true);
      return;
    }
    try {
      media.currentTime = clamped / 1000;
    } catch (err) {
      toast(`无法跳转：${err.message}`, true);
      return;
    }
  }

  // 只重算游标，不补发历史动作
  player.seek(clamped);
  player.lastTickMs = clamped - offsetMs;
  clockBase = clamped;
  clockStart = performance.now();

  el.seek.value = String(Math.round((clamped / total) * 1000));
  el.timeNow.textContent = formatTime(clamped);
  appendLog('tx', `跳转到 ${formatTime(clamped)}（游标 ${player.cursor}/${player.total}）`);
}

// 重新对齐：把游标对齐到媒体当前位置，并补发两侧最近一条命令保持姿态
el.btnRealign.addEventListener('click', () => {
  if (!clip.rows.length) {
    toast('先载入 CSV 脚本', true);
    return;
  }
  const now = positionMs();
  player.seek(now);
  player.lastTickMs = now - offsetMs;

  const { left, right } = player.lastCommandsBefore(player.cursor);
  if (left) ble.send(left, SIDE_LEFT).catch(() => {});
  if (right) ble.send(right, SIDE_RIGHT).catch(() => {});

  const sides = [left && '左', right && '右'].filter(Boolean).join('+');
  appendLog('tx', sides
    ? `已对齐到 ${formatTime(now)}，补发 ${sides} 侧最近命令`
    : `已对齐到 ${formatTime(now)}（之前没有命令可补发）`);
  toast(sides ? `已对齐并补发${sides}侧命令` : '已对齐');
});

/** 当前媒体/本地时间（ms）。未播放时冻结，不随墙钟增长。 */
function positionMs() {
  if (hasMedia()) {
    const t = mediaEl().currentTime;
    return Number.isFinite(t) ? t * 1000 : 0;
  }
  if (playing) return clockBase + (performance.now() - clockStart);
  return clockBase;
}

/** 时间轴总长：CSV 与媒体取较大者 */
function totalMs() {
  const csvTotal = clip.rows.length ? player.duration : 0;
  const mediaTotal =
    hasMedia() && Number.isFinite(mediaEl().duration) ? mediaEl().duration * 1000 : 0;
  return Math.max(csvTotal, mediaTotal, 0);
}

// ---------------------------------------------------------------- UI 渲染循环
// 只管显示，不负责调度
function loop() {
  const loaded = clip.rows.length > 0 || hasMedia();
  const total = loaded ? totalMs() : 0;
  const now = loaded ? positionMs() : 0;

  if (total > 0) {
    el.seek.disabled = false;
    if (!seeking) {
      el.seek.value = String(Math.min(1000, Math.round((now / total) * 1000)));
    }
  } else {
    el.seek.disabled = true;
    el.seek.value = '0';
  }
  el.timeNow.textContent = formatTime(now);
  el.timeTotal.textContent = formatTime(total);

  // 诊断面板 4Hz 刷新，不影响调度
  const t = performance.now();
  if (t - lastDiagAt > 250) {
    lastDiagAt = t;
    updateDiagnostics(now);
  }

  requestAnimationFrame(loop);
}

function renderProgress(info) {
  if (!clip.rows.length) return;
  el.playHint.textContent = `已下发 ${info.executed} / ${info.total} 条动作`;
}

// ---------------------------------------------------------------- 诊断面板
function updateDiagnostics(now) {
  if (!el.diagPanel) return;
  const set = (id, v) => {
    const node = document.getElementById(id);
    if (node) node.textContent = v;
  };
  const st = ble.stats;
  set('diag-media', formatTime(now));
  set('diag-effective', formatTime(now - offsetMs));
  set('diag-cursor', `${player.cursor} / ${player.total}`);
  set('diag-executed', String(player.executed));
  set('diag-pending', String(player.pending));
  set('diag-offset', `${offsetMs > 0 ? '+' : ''}${offsetMs} ms`);
  set('diag-queue', String(st.queue));
  set('diag-sent', String(st.sent));
  set('diag-failed', String(st.failed));
  set('diag-dropped', String(st.dropped));
  set('diag-lasterr', st.lastError || '—');
  set('diag-state', `${SYNC.media} / ${SYNC.csv} / ${SYNC.sync}`);
}

// ---------------------------------------------------------------- 预设动作
const presetStore = new PresetStore(window.localStorage);
let presetEditMode = false;

function presetSideLabel(side) {
  return side === SIDE_LEFT ? '左' : side === SIDE_RIGHT ? '右' : '';
}

function renderPresets() {
  presetStore.load();
  el.presetGrid.innerHTML = '';

  for (const p of presetStore.items) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'preset-chip';
    if (/^STOP\b/i.test(p.command)) chip.classList.add('is-danger');
    chip.title = p.command;

    const label = document.createElement('span');
    label.textContent = p.name;
    chip.append(label);

    const sideText = presetSideLabel(p.side);
    if (sideText) {
      const s = document.createElement('span');
      s.className = 'side';
      s.textContent = sideText;
      chip.append(s);
    }

    if (presetEditMode) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'del';
      del.textContent = '×';
      del.title = '删除此预设';
      del.addEventListener('click', (ev) => {
        ev.stopPropagation();
        presetStore.remove(p.id);
        renderPresets();
        appendLog('tx', `已删除预设「${p.name}」`);
      });
      chip.append(del);
    } else {
      chip.addEventListener('click', () => sendCommand(p.command, p.side));
    }

    el.presetGrid.append(chip);
  }

  if (!presetStore.items.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = '没有预设，点右上角「编辑」添加。';
    el.presetGrid.append(empty);
  }
}

el.btnPresetEdit.addEventListener('click', () => {
  presetEditMode = !presetEditMode;
  el.btnPresetEdit.textContent = presetEditMode ? '完成' : '编辑';
  el.presetEditor.hidden = !presetEditMode;
  renderPresets();
});

el.btnPresetAdd.addEventListener('click', () => {
  const command = el.presetCmd.value.trim();
  if (!command) {
    toast('命令不能为空', true);
    return;
  }
  const preset = presetStore.add({
    name: el.presetName.value,
    command,
    side: Number(el.presetSide.value),
  });
  el.presetName.value = '';
  el.presetCmd.value = '';
  renderPresets();
  appendLog('ok', `已添加预设「${preset.name}」`);
});

el.btnPresetExport.addEventListener('click', () => {
  const csv = exportPresetsCsv(presetStore.items);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'cdr01v2-presets.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  appendLog('ok', `已导出 ${presetStore.items.length} 条预设`);
});

el.presetImport.addEventListener('change', async () => {
  const file = el.presetImport.files && el.presetImport.files[0];
  if (!file) return;
  try {
    const { presets, warnings } = importPresetsCsv(await file.text());
    if (!presets.length) {
      toast('没有解析到有效预设', true);
      return;
    }
    presetStore.replaceAll(presets);
    renderPresets();
    appendLog('ok', `已导入 ${presets.length} 条预设（${file.name}）`);
    for (const w of warnings.slice(0, 5)) appendLog('err', `预设导入：${w}`);
  } catch (err) {
    appendLog('err', `导入预设失败：${err.message}`);
  } finally {
    el.presetImport.value = '';
  }
});

el.btnPresetReset.addEventListener('click', () => {
  presetStore.reset();
  renderPresets();
  appendLog('tx', '预设已恢复默认');
});

// 重新对齐：拖动进度条后把两侧最近一条命令补发一次，并让游标对齐当前时间
el.btnRealign.addEventListener('click', () => {
  if (!clip.rows.length) {
    toast('先载入 CSV 脚本', true);
    return;
  }
  const now = positionMs();
  player.seek(now, now); // 游标 = 第一个 >= now 的事件
  const { left, right } = player.lastCommandsBefore(player.index);
  if (left) ble.send(left, SIDE_LEFT).catch(() => {});
  if (right) ble.send(right, SIDE_RIGHT).catch(() => {});
  const sent = [left && '左', right && '右'].filter(Boolean).join('+');
  if (sent) {
    appendLog('tx', `已对齐到 ${formatTime(now)}，补发 ${sent} 侧最近命令`);
    toast(`已对齐并补发${sent}侧命令`);
  } else {
    appendLog('tx', `已对齐到 ${formatTime(now)}，之前没有命令可补发`);
  }
});

// ---------------------------------------------------------------- 启动
function boot() {
  const secure = window.isSecureContext;
  const supported = 'bluetooth' in navigator;

  el.timeTotal.textContent = formatTime(0);
  el.timeNow.textContent = formatTime(0);
  el.seek.disabled = true;

  // 恢复上次的同步偏移并同步到两个控件
  loadSavedOffset();
  if (el.syncOffset) el.syncOffset.value = String(offsetMs);
  if (el.syncOffsetInput) el.syncOffsetInput.value = String(offsetMs);
  if (el.syncOffsetValue) {
    el.syncOffsetValue.textContent = `${offsetMs > 0 ? '+' : ''}${offsetMs} ms`;
  }

  updatePlayUI();
  updateDiagnostics(0);
  requestAnimationFrame(loop);

  if (!supported || !secure) {
    el.btnConnect.disabled = true;
    el.btnConnect.textContent = '当前环境不支持';
    const reasons = [];
    if (!secure) reasons.push('页面不是 HTTPS（Web Bluetooth 要求安全上下文）');
    if (!supported) reasons.push('浏览器不支持 Web Bluetooth（请用 Android Chrome）');
    el.hint.textContent = reasons.join('；');
    el.hint.hidden = false;
    setPill('不支持', 'pill-pending');
    appendLog('err', reasons.join('；'));
    return;
  }

  applyBleState();
  renderPresets();
  appendLog('tx', 'web build v19 · 就绪，点击"连接 CDR01v2"');
  registerServiceWorker();
}

// 页面切后台再回来：不补发历史动作，直接按当前媒体时间重新对齐
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!player.running) return;
  const now = effectiveTimeMs();
  const gap = now - player.lastTickMs;
  if (gap > 1500) {
    appendLog('tx', `页面恢复前台，间隔 ${(gap / 1000).toFixed(1)}s，已跳过错过的动作`);
    player.seek(now);
    player.lastTickMs = now;
  }
});

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./service-worker.js').catch((err) => {
      console.warn('[sw] 注册失败', err);
    });
  });
}

window.addEventListener('error', (e) => appendLog('err', `页面错误：${e.message}`));
window.addEventListener('unhandledrejection', (e) => {
  const msg = e.reason && e.reason.message ? e.reason.message : String(e.reason);
  appendLog('err', `未处理异常：${msg}`);
});

/**
 * 溢出探测：找出比视口还宽的元素，直接写进日志。
 * 手机上开不了 devtools，这个能把"谁把页面撑爆"直接报出来。
 */
function detectOverflow(tag = '') {
  const vw = document.documentElement.clientWidth;
  const offenders = [];

  for (const node of document.querySelectorAll('body *')) {
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    if (rect.right > vw + 1) {
      const id = node.id ? `#${node.id}` : '';
      const cls =
        typeof node.className === 'string' && node.className.trim()
          ? '.' + node.className.trim().split(/\s+/).join('.')
          : '';
      offenders.push(`${node.tagName.toLowerCase()}${id}${cls}→${Math.round(rect.right)}px`);
    }
  }

  if (offenders.length) {
    appendLog(
      'err',
      `超出视口(${vw}px)的元素 ${offenders.length} 个：${offenders.slice(0, 5).join('；')}`
    );
  } else {
    appendLog('ok', `布局正常，视口 ${vw}px`);
  }
  return offenders;
}

window.addEventListener('resize', () => {
  clearTimeout(window.__ovTimer);
  window.__ovTimer = setTimeout(() => detectOverflow('[resize] '), 400);
});

// 调试 / 自动化钩子：便于在手机或 headless 环境里检查播放逻辑，不影响正常使用
window.__cdr = {
  player,
  ble,
  get state() {
    return { playing, offsetMs, sync: { ...SYNC }, total: totalMs(), pos: positionMs() };
  },
  seekTo: (ms) => applySeek(ms),
  loadMedia,
  loadCsv,
};

boot();
setTimeout(() => detectOverflow(''), 600);

// 滚动诊断：把内容高度/视口/overflow 计算值写进日志，手机上看不出问题时报这一行
setTimeout(() => {
  const se = document.scrollingElement || document.documentElement;
  const cs = getComputedStyle(document.documentElement);
  const bs = getComputedStyle(document.body);
  appendLog(
    'tx',
    `滚动：内容 ${se.scrollHeight}px / 视口 ${window.innerHeight}px · ` +
      `html y=${cs.overflowY} · body x=${bs.overflowX} y=${bs.overflowY}`
  );
}, 900);
