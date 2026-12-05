// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// 页面装配层：把 ble.js 的状态/事件映射到 DOM，并实现 docs/07-上位机使用手册
// 里的四项能力在网页上的等价物：
//   1. 手动控制（侧选择 / 快捷动作 / 原始命令 / 振动滑杆）
//   2. CSV 脚本播放（原作者三列格式，左右列分别下发）
//   3. 视频同步（视频时间轴作主时钟，暂停/停止/拖动联动）
//   4. 左右独立控制（侧选择 + CSV 左/右列）

import { CdrBle, SIDE_BOTH, SIDE_LEFT, SIDE_RIGHT, DEVICE_NAME } from './ble.js?v=5';
import { parseCsv, summarize } from './csvloader.js?v=5';
import { CsvPlayer, formatTime } from './player.js?v=5';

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
};

const ble = new CdrBle();
let currentSide = SIDE_BOTH;
let evtCount = 0;
let toastTimer = null;

// 播放状态
const media = { videoUrl: null, hasVideo: false, fileName: '' };
const clip = { rows: [], name: '' };
let clockStart = 0; // performance.now() 起点
let clockBase = 0; // 起播（或上一次暂停/拖动）时的脚本时间 ms
let playing = false; // 是否处于播放中（决定时间轴是否推进）

const SIDE_LABEL = { [SIDE_BOTH]: '双侧', [SIDE_LEFT]: '左', [SIDE_RIGHT]: '右' };

const player = new CsvPlayer({
  onCommand: (side, text) => {
    // 脚本播放永远按列分侧，不受"手动目标侧"影响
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
function renderDisconnected() {
  setPill('未连接', 'pill-idle');
  setLink('未连接', 'dot-off');
  setHeartbeat('—', 'dot-off');
  el.stDevice.textContent = '—';
  el.btnConnect.hidden = false;
  el.btnConnect.disabled = false;
  el.btnConnect.textContent = '连接 CDR01v2';
  el.btnDisconnect.hidden = true;
  el.hint.hidden = false;
}

function renderConnecting() {
  setPill('连接中…', 'pill-pending');
  setLink('连接中', 'dot-warn');
  el.btnConnect.disabled = true;
  el.btnConnect.textContent = '连接中…';
}

function renderConnected(name) {
  setPill('已连接', 'pill-on');
  setLink('已连接', 'dot-on');
  setHeartbeat('订阅中…', 'dot-warn');
  el.deviceName.textContent = name || DEVICE_NAME;
  el.stDevice.textContent = name || DEVICE_NAME;
  el.btnConnect.hidden = true;
  el.btnDisconnect.hidden = false;
  el.hint.hidden = true;
}

// ---------------------------------------------------------------- BLE 事件
ble.on('state', (state) => {
  if (state === 'connecting') renderConnecting();
  if (state === 'connected') renderConnected(ble.deviceName);
  if (state === 'disconnected') renderDisconnected();
});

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
    if (ble.connected) renderConnected(ble.deviceName);
  } catch (err) {
    renderDisconnected();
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
el.fileInput.addEventListener('change', async () => {
  const files = Array.from(el.fileInput.files || []);
  if (!files.length) return;

  const csvFiles = files.filter((f) => /\.csv$/i.test(f.name));
  const videoFiles = files.filter((f) => f.type.startsWith('video/') || /\.(mp4|webm|m4v|mov)$/i.test(f.name));

  if (csvFiles.length && videoFiles.length) {
    const csvBase = baseName(csvFiles[0].name);
    const vidBase = baseName(videoFiles[0].name);
    if (csvBase === vidBase) {
      appendLog('ok', `同名脚本自动配对：${csvFiles[0].name} + ${videoFiles[0].name}`);
    } else {
      appendLog('tx', `文件名不同（${csvFiles[0].name} / ${videoFiles[0].name}），仍按所选内容播放`);
    }
  }

  if (csvFiles.length) await loadCsv(csvFiles[0]);
  if (videoFiles.length) loadVideo(videoFiles[0]);

  el.fileInput.value = ''; // 允许再次选同一个文件
});

function baseName(name) {
  return String(name).replace(/\.[^.]+$/, '').toLowerCase();
}

async function loadCsv(file) {
  try {
    const text = await file.text();
    const { rows, warnings, skipped } = parseCsv(text);
    if (!rows.length) {
      toast('CSV 里没有有效事件', true);
      appendLog('err', `${file.name}：没有解析到有效行`);
      return;
    }
    clip.rows = rows;
    clip.name = file.name;
    player.load(rows);
    appendLog('ok', `载入脚本 ${file.name}：${summarize(rows)}`);
    for (const w of warnings.slice(0, 5)) appendLog('err', `CSV 警告：${w}`);
    if (skipped > 5) appendLog('err', `CSV 共跳过 ${skipped} 行`);
    renderClipInfo();
    renderProgress();
    enablePlayback(rows.length > 0);
  } catch (err) {
    appendLog('err', `读取 CSV 失败：${err.message}`);
  }
}

function loadVideo(file) {
  if (media.videoUrl) URL.revokeObjectURL(media.videoUrl);
  media.videoUrl = URL.createObjectURL(file);
  media.hasVideo = true;
  media.fileName = file.name;
  el.video.src = media.videoUrl;
  el.video.hidden = false;
  el.video.load();
  appendLog('ok', `载入视频 ${file.name}`);
  renderClipInfo();
  enablePlayback(true);
}

function renderClipInfo() {
  const parts = [];
  if (clip.name) parts.push(`CSV: ${clip.name}`);
  if (media.fileName) parts.push(`视频: ${media.fileName}`);
  el.clipInfo.textContent = parts.length ? parts.join(' · ') : '未载入';
}

function enablePlayback(on) {
  el.btnPlay.disabled = !on;
  el.btnPause.disabled = !on;
  el.btnStop.disabled = !on;
}

// ---------------------------------------------------------------- 播放控制
el.btnPlay.addEventListener('click', async () => {
  if (!clip.rows.length && !media.hasVideo) return;
  setMode('脚本播放');

  if (media.hasVideo) {
    try {
      await el.video.play();
    } catch (err) {
      appendLog('err', `视频播放失败：${err.message}`);
    }
  }

  // 起点：视频用 currentTime，无视频用当前拖动位置
  clockBase = positionMs();
  clockStart = performance.now();
  playing = true;
  player.play(clockBase);
  appendLog('tx', `开始播放（${media.hasVideo ? '视频时钟' : '本地时钟'}，从 ${formatTime(clockBase)} 起）`);
});

el.btnPause.addEventListener('click', () => {
  clockBase = positionMs(); // 冻结在当前位置
  playing = false;
  player.pause();
  if (media.hasVideo) el.video.pause();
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
  if (media.hasVideo) {
    el.video.pause();
    el.video.currentTime = 0;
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
el.seek.addEventListener('input', () => {
  const total = totalMs();
  if (total <= 0) return;
  const target = (Number(el.seek.value) / 1000) * total;
  clockBase = target;
  clockStart = performance.now();
  player.seek(target, currentOffsetMs());
  if (media.hasVideo) {
    try {
      el.video.currentTime = target / 1000;
    } catch (_) {
      /* 视频未就绪时忽略 */
    }
  }
  el.timeNow.textContent = formatTime(target);
});

/** 当前应显示的脚本时间（ms）。未播放时冻结在时钟基点，不再随 performance.now() 增长。 */
function positionMs() {
  if (media.hasVideo) {
    const t = el.video.currentTime;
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
    media.hasVideo && Number.isFinite(el.video.duration) ? el.video.duration * 1000 : 0;
  return Math.max(csvTotal, videoTotal, 0);
}

// ---------------------------------------------------------------- 渲染循环
function loop() {
  const loaded = clip.rows.length > 0 || media.hasVideo;
  const total = loaded ? totalMs() : 0;
  const now = loaded ? positionMs() : 0;

  if (player.playing) player.update(now);

  if (total > 0) {
    el.seek.disabled = false;
    el.seek.value = String(Math.min(1000, Math.round((now / total) * 1000)));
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

  renderDisconnected();
  appendLog('tx', 'web build v4 · 就绪，点击"连接 CDR01v2"');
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

boot();
