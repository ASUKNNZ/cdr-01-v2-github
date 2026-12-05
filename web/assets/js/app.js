// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// 页面装配层：把 ble.js 的状态/事件映射到 DOM。
// P2 阶段只做"连接 + 状态 + 自检命令"，虚拟摇杆与预设动作在 P4/P5 加入。

import { CdrBle, SIDE_BOTH, SIDE_LEFT, SIDE_RIGHT, DEVICE_NAME } from './ble.js?v=3';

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
  stLast: $('st-last'),
  sideSelect: $('side-select'),
  rawInput: $('raw-input'),
  btnSendRaw: $('btn-send-raw'),
  log: $('log'),
  btnClearLog: $('btn-clear-log'),
  toast: $('toast'),
};

const ble = new CdrBle();
let currentSide = SIDE_BOTH;
let evtCount = 0;
let logCount = 0;
let toastTimer = null;

const SIDE_LABEL = {
  [SIDE_BOTH]: '双侧',
  [SIDE_LEFT]: '左',
  [SIDE_RIGHT]: '右',
};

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

function stamp() {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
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

  // 只保留最近 200 条，避免长时间运行把 DOM 撑爆
  while (el.log.children.length > 200) el.log.removeChild(el.log.firstChild);
  el.log.scrollTop = el.log.scrollHeight;
  logCount++;
}

// ---------------------------------------------------------------- 渲染状态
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

// 连接过程中的诊断信息（哪一步慢/卡住一眼能看到）
ble.on('log', (msg) => appendLog('tx', msg));

ble.on('warn', (msg) => {
  appendLog('err', msg);
  toast(msg, true);
});

ble.on('ready', () => {
  appendLog('ok', '通道就绪（EVT 已订阅）');
  setHeartbeat('等待 READY', 'dot-warn');
});

// ---------------------------------------------------------------- 交互
el.btnConnect.addEventListener('click', async () => {
  try {
    await ble.connect();
    // state 事件已切过状态，这里再兜一次，避免极端情况下界面不同步
    if (ble.connected) renderConnected(ble.deviceName);
  } catch (err) {
    renderDisconnected();
    if (err && (err.name === 'NotFoundError' || err.name === 'AbortError')) {
      // 用户在系统弹窗里点了取消，不算错误
      return;
    }
    const msg = err && err.message ? err.message : String(err);
    appendLog('err', `连接失败：${msg}`);
    toast(`连接失败：${msg}`, true);
  }
});

el.btnDisconnect.addEventListener('click', async () => {
  await ble.disconnect();
});

el.sideSelect.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg');
  if (!btn) return;
  currentSide = Number(btn.dataset.side);
  for (const b of el.sideSelect.querySelectorAll('.seg')) {
    b.classList.toggle('is-active', b === btn);
  }
});

async function sendCommand(text) {
  const cmd = String(text || '').trim();
  if (!cmd) return;
  if (!ble.connected) {
    toast('请先连接设备', true);
    return;
  }
  try {
    await ble.send(cmd, currentSide);
    appendLog('tx', `→ [${SIDE_LABEL[currentSide]}] ${cmd}`);
  } catch (err) {
    appendLog('err', `发送失败：${err.message || err}`);
    toast(`发送失败：${err.message || err}`, true);
  }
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

el.btnClearLog.addEventListener('click', () => {
  el.log.innerHTML = '';
  logCount = 0;
});

// ---------------------------------------------------------------- 启动检查
function boot() {
  const secure = window.isSecureContext;
  const supported = 'bluetooth' in navigator;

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
  appendLog('tx', 'web build v3 · 就绪，点击"连接 CDR01v2"');
  registerServiceWorker();
}

// 页面级异常也记进日志，方便手机上看不到控制台时排查
window.addEventListener('error', (e) => {
  appendLog('err', `页面错误：${e.message}`);
});
window.addEventListener('unhandledrejection', (e) => {
  const msg = e.reason && e.reason.message ? e.reason.message : String(e.reason);
  appendLog('err', `未处理异常：${msg}`);
});

// PWA：离线缓存（页面加载后即可断网使用，蓝牙本身不需要网络）
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./service-worker.js').catch((err) => {
      // 注册失败不影响控制功能，只是失去离线能力
      console.warn('[sw] 注册失败', err);
    });
  });
}

boot();
