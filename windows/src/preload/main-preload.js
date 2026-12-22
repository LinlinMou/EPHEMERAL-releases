'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { contextBridge, ipcRenderer, webFrame } = require('electron');
const { cleanText, sanitizeUpdatePayload } = require('../main/update-core');

/**
 * 主窗口 preload。
 *
 * 1) 用 contextBridge 只暴露最小通知接口，不把 ipcRenderer 交给页面；
 * 2) 在页面脚本执行前把 qiniao-inject.js 注入主世界，钩住站点自己的 WebSocket。
 *
 * 站点 CSP 只允许同源脚本，但 webFrame.executeJavaScript 是 Electron 的页面级
 * 求值通道，不经过 CSP；注入脚本自身只调用 contextBridge 暴露的 qiniaoHost。
 */

function text(value, limit) {
  const out = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return out.length > limit ? `${out.slice(0, limit)}…` : out;
}

function sanitizeNotification(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const pathValue = typeof payload.path === 'string' && payload.path.startsWith('/')
    ? payload.path.slice(0, 300)
    : '/chat';
  return {
    tag: text(payload.tag, 160),
    title: text(payload.title, 120),
    body: text(payload.body, 240),
    path: pathValue,
    muted: payload.muted === true,
    count: Number.isFinite(payload.count) ? Math.max(0, Math.trunc(payload.count)) : 0,
  };
}

contextBridge.exposeInMainWorld('qiniaoHost', {
  notify: (payload) => {
    const clean = sanitizeNotification(payload);
    if (clean) ipcRenderer.send('qiniao:notify', clean);
  },
  setUnread: (count) => {
    const value = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
    ipcRenderer.send('qiniao:unread', value);
  },
  log: (message) => {
    ipcRenderer.send('qiniao:page-log', text(message, 500));
  },
  /**
   * 站点更新接管（v76）：注入脚本收到可取消的 `qiniao:site-update` 后调用。
   * 只放行 build / previous 两个短字符串，主进程负责弹窗与刷新策略。
   */
  siteUpdate: (payload) => {
    const detail = payload && typeof payload === 'object' ? payload : {};
    const build = cleanText(detail.build, 80);
    if (!build) return;
    ipcRenderer.send('qiniao:site-update', {
      build,
      previous: cleanText(detail.previous, 80),
    });
  },
  /**
   * 客户端更新检查（v76）：注入脚本把 `/api/site/download` 的 JSON 递上来。
   * 页面内容不可信，这里先清洗成「平台 + http(s) 链接 + 可选版本/哈希/大小」，
   * 主进程再按本机版本决定是否提示。
   */
  clientUpdate: (payload) => {
    const clean = sanitizeUpdatePayload(payload);
    if (clean) ipcRenderer.send('qiniao:client-update-check', clean);
  },
});

try {
  const injectFile = path.join(__dirname, '..', 'renderer', 'inject', 'qiniao-inject.js');
  const source = fs.readFileSync(injectFile, 'utf8');
  const navigationFile = path.join(__dirname, '..', 'renderer', 'inject', 'qiniao-client-navigation.js');
  const navigation = fs.readFileSync(navigationFile, 'utf8');
  webFrame.executeJavaScript(source + '\n;\n' + navigation).catch((err) => {
    console.warn('[qiniao] 注入桥安装失败：', err && err.message ? err.message : err);
  });
} catch (err) {
  console.warn('[qiniao] 读取注入桥失败：', err && err.message ? err.message : err);
}