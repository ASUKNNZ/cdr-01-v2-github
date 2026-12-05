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
const clip = { rows: [], name: '' };
let clockStart = 0; // performance.now() 起点
let clockBase = 0; // 起播（或上一次暂停/拖动）时的脚本时间 ms
let playing = false; // 是否处于播放中（决定时间轴是否推进）

const SIDE_LABEL = { [SIDE_BOTH]: '双侧', [SIDE_LEFT]: '左', [SIDE_RIGHT]: '右' };

const player = new CsvPlayer({
  onCommand: (side, text) => {
    // 脚本播放永远按列分侧，不受"手动目标侧"影响。
    // 未连接时静默跳过：否则每条事件都会抛错，把日志刷屏。
    if (!ble.connected) return;
    ble.send(text, side).catch((err) => appendLog('err', `脚本下发失败：${err.message}`));
  },
  onProgress: () => renderProgress(),
  onEnd: () => {
    appendLog('ok', '脚本播放结束，已发送 STOP');
    sendStop();
    stopPlayback(false);
  },
  onSeek: ({ left, right }, jumpMs) => {
    if (left) ble.send(left, SIDE_LEFT).catch(() => {});
    if (right) ble.send(right, SIDE_RIGHT).catch(() => {});
    appendLog('tx', `跳转 ${(jumpMs / 1000).toFixed(1)}s，补发两侧最近命令`);
  },
});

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

  // 断开按钮：连接中/已连接/断开中可见，但只有真正连上才可点
  el.btnDisconnect.hidden = !(state === 'connected' || state === 'connecting' || state === 'disconnecting');
  el.btnDisconnect.disabled = state !== 'connected';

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
  if (ble.connected) ble.send('STOP', SIDE_BOTH).catch(() => {});
}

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
  try {
    const text = await file.text();
    const { rows, warnings, skipped } = parseCsv(text);
    if (!rows.length) {
      toast('CSV 里没有有效事件', true);
      appendLog('err', `${file.name}：没有解析到有效行`);
      el.health.hidden = true; // 别把上一份脚本的体检结果留在页面上
      return;
    }
    clip.rows = rows;
    clip.name = file.name;
    player.load(rows);
    appendLog('ok', `载入脚本 ${file.name}：${summarize(rows)}`);
    for (const w of warnings.slice(0, 5)) appendLog('err', `CSV 警告：${w}`);
    if (skipped > 5) appendLog('err', `CSV 共跳过 ${skipped} 行`);
    if (el.csvStatus) {
      el.csvStatus.textContent = `${rows.length} 条 · ${truncateName(file.name, 14)}`;
      el.csvStatus.title = file.name;
    }
    renderClipInfo();
    renderProgress();
    renderHealth(rows);
    enablePlayback(rows.length > 0);
  } catch (err) {
    appendLog('err', `读取 CSV 失败：${err.message}`);
  }
}

function loadMedia(file) {
  if (MEDIA.url) URL.revokeObjectURL(MEDIA.url);
  MEDIA.url = URL.createObjectURL(file);
  MEDIA.fileName = file.name;

  const isAudio =
    file.type.startsWith('audio/') || /\.(mp3|m4a|aac|wav|ogg|oga|flac|opus)$/i.test(file.name);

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

  if (el.mediaStatus) {
    el.mediaStatus.textContent = `${isAudio ? '音频' : '视频'} · ${truncateName(file.name, 18)}`;
    el.mediaStatus.title = file.name;
  }
  appendLog('ok', `载入${isAudio ? '音频' : '视频'} ${file.name}`);
  renderClipInfo();
  enablePlayback(true);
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
el.btnPlay.addEventListener('click', async () => {
  if (!clip.rows.length && !hasMedia()) return;
  setMode('脚本播放');

  if (hasMedia()) {
    try {
      await mediaEl().play();
    } catch (err) {
      appendLog('err', `视频播放失败：${err.message}`);
    }
  }

  // 起点：视频用 currentTime，无视频用当前拖动位置
  clockBase = positionMs();
  clockStart = performance.now();
  playing = true;
  player.play(clockBase);
  appendLog('tx', `开始播放（${hasMedia() ? MEDIA.kind + '时钟' : '本地时钟'}，从 ${formatTime(clockBase)} 起）`);
});

el.btnPause.addEventListener('click', () => {
  clockBase = positionMs(); // 冻结在当前位置
  playing = false;
  player.pause();
  if (hasMedia()) mediaEl().pause();
  sendStop();
  setMode('手动');
  appendLog('tx', `暂停于 ${formatTime(clockBase)}，已发送 STOP`);
});

el.btnStop.addEventListener('click', () => {
  stopPlayback(true);
  setMode('手动');
});

function stopPlayback(sendStopCommand) {
  playing = false;
  player.stop();
  if (hasMedia()) {
    mediaEl().pause();
    mediaEl().currentTime = 0;
  }
  clockBase = 0;
  clockStart = performance.now();
  if (sendStopCommand) {
    sendStop();
    appendLog('tx', '停止播放，已发送 STOP');
  }
  el.seek.value = '0';
  el.timeNow.textContent = formatTime(0);
}

// 进度条拖动
// 两个坑：
//  1) input 事件在拖动过程中会连续触发，每次都 seek 会反复补发命令 → 只在松手(change)时执行
//  2) loop() 每帧回写 seek.value，会把正在拖的滑块拽回去 → 拖动期间用 seeking 挡住
let seeking = false;

el.seek.addEventListener('pointerdown', () => {
  seeking = true;
});

el.seek.addEventListener('input', () => {
  seeking = true;
  const total = totalMs();
  if (total > 0) {
    el.timeNow.textContent = formatTime((Number(el.seek.value) / 1000) * total);
  }
});

el.seek.addEventListener('change', () => {
  applySeek();
  seeking = false;
});

function applySeek() {
  const total = totalMs();
  if (total <= 0) return;
  const target = (Number(el.seek.value) / 1000) * total;
  const before = currentOffsetMs();

  clockBase = target;
  clockStart = performance.now();
  player.seek(target, before);

  if (hasMedia()) {
    try {
      mediaEl().currentTime = target / 1000;
    } catch (_) {
      /* 媒体还没 ready，忽略 */
    }
  }
  el.timeNow.textContent = formatTime(target);
}

/** 当前应显示的脚本时间（ms）。未播放时冻结在时钟基点，不再随 performance.now() 增长。 */
function positionMs() {
  if (hasMedia()) {
    const t = mediaEl().currentTime;
    return Number.isFinite(t) ? t * 1000 : 0;
  }
  if (playing) return clockBase + (performance.now() - clockStart);
  return clockBase;
}

/** 与上面同义，供 seek 计算跨度使用 */
function currentOffsetMs() {
  return positionMs();
}

/** 时间轴总长：CSV 时长与视频时长取较大者；都没载入时为 0 */
function totalMs() {
  const csvTotal = clip.rows.length ? player.duration : 0;
  const videoTotal =
    hasMedia() && Number.isFinite(mediaEl().duration) ? mediaEl().duration * 1000 : 0;
  return Math.max(csvTotal, videoTotal, 0);
}

// ---------------------------------------------------------------- 渲染循环
function loop() {
  const loaded = clip.rows.length > 0 || hasMedia();
  const total = loaded ? totalMs() : 0;
  const now = loaded ? positionMs() : 0;

  if (player.playing) player.update(now);

  if (total > 0) {
    el.seek.disabled = false;
    if (!seeking) {
      el.seek.value = String(Math.min(1000, Math.round((now / total) * 1000)));
    }
  } else {
    // 没载入内容：进度条停在 0 且禁用，时间显示归零
    el.seek.disabled = true;
    el.seek.value = '0';
  }
  el.timeNow.textContent = formatTime(now);
  el.timeTotal.textContent = formatTime(total);

  requestAnimationFrame(loop);
}

function renderProgress() {
  const { index, total } = player.progress;
  if (clip.rows.length) {
    el.playHint.textContent = `已下发 ${index}/${total} 条事件`;
  }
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
  enablePlayback(false);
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
  appendLog('tx', 'web build v15 · 就绪，点击"连接 CDR01v2"');
  registerServiceWorker();
}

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
