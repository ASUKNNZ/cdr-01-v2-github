// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Mistpeach
//
// Service Worker：断网后仍可打开（蓝牙本身不需要联网）。
//
// 策略：网络优先，缓存兜底。在线时永远拿最新文件，改代码刷新即生效；
// 离线时回落到缓存。改前端文件后仍建议把 CACHE_VERSION 加一。

const CACHE_VERSION = 'cdr01v2-v14';

const PRECACHE = [
  './',
  './index.html',
  './manifest.json',
  './assets/css/style.css?v=14',
  './assets/js/app.js?v=14',
  './assets/js/ble.js?v=14',
  './assets/js/protocol.js?v=14',
  './assets/js/csvloader.js?v=14',
  './assets/js/player.js?v=14',
  './assets/js/presets.js?v=14',
  './assets/js/health.js?v=14',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/icon-maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(PRECACHE))
      .catch(() => {}) // 预缓存失败不影响安装，运行时还会补
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match('./index.html')))
  );
});
