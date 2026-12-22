'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const { PREFS_FILE } = require('./constants');

const DEFAULTS = {
  version: 1,
  close: {
    ask: true,
    action: 'tray',
  },
  accel: {
    bestIp: null,
    bestAt: 0,
    bestNet: '',
    bestScore: -1,
    sweepOffset: 0,
  },
  window: {
    bounds: null,
  },
  /** v76：站点 build 变化时的策略：ask（询问）/ auto（静默刷新，用户选过「不再询问」） */
  siteUpdatePolicy: 'ask',
  /** v76：用户点过「跳过本次更新」的客户端版本；同版本不再提示 */
  skipClientVersion: '',
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

class Store {
  constructor(file = path.join(app.getPath('userData'), PREFS_FILE)) {
    this.file = file;
    this.data = clone(DEFAULTS);
    this.load();
  }

  load() {
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        this.data = {
          ...clone(DEFAULTS),
          ...parsed,
          close: { ...DEFAULTS.close, ...(parsed.close || {}) },
          accel: { ...DEFAULTS.accel, ...(parsed.accel || {}) },
          window: { ...DEFAULTS.window, ...(parsed.window || {}) },
          // v76：手工改坏的值不要影响升级决策
          siteUpdatePolicy: parsed.siteUpdatePolicy === 'auto' ? 'auto' : 'ask',
          skipClientVersion: typeof parsed.skipClientVersion === 'string'
            ? parsed.skipClientVersion.trim().slice(0, 40)
            : '',
        };
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        console.warn('[qiniao] 读取本地配置失败，使用默认值：', err.message);
      }
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
    } catch (err) {
      console.warn('[qiniao] 写入本地配置失败：', err.message);
    }
  }

  getClosePreference() {
    return {
      ask: this.data.close.ask !== false,
      action: this.data.close.action === 'quit' ? 'quit' : 'tray',
    };
  }

  setClosePreference(ask, action) {
    this.data.close.ask = ask !== false;
    this.data.close.action = action === 'quit' ? 'quit' : 'tray';
    this.save();
  }

  getBestNode() {
    const accel = this.data.accel;
    return {
      ip: typeof accel.bestIp === 'string' && accel.bestIp ? accel.bestIp : null,
      at: Number.isFinite(accel.bestAt) ? accel.bestAt : 0,
      net: typeof accel.bestNet === 'string' ? accel.bestNet : '',
      score: Number.isFinite(accel.bestScore) ? accel.bestScore : -1,
    };
  }

  saveBest(ip, net, score) {
    if (!ip) return;
    this.data.accel.bestIp = ip;
    this.data.accel.bestAt = Date.now();
    this.data.accel.bestNet = net || '';
    this.data.accel.bestScore = Number.isFinite(score) ? score : -1;
    this.save();
  }

  getSweepOffset() {
    const value = this.data.accel.sweepOffset;
    return Number.isInteger(value) && value >= 0 ? value : 0;
  }

  setSweepOffset(offset) {
    this.data.accel.sweepOffset = Math.max(0, Math.trunc(offset) || 0);
    this.save();
  }

  getWindowBounds() {
    const bounds = this.data.window.bounds;
    if (!bounds || typeof bounds !== 'object') return null;
    const { x, y, width, height } = bounds;
    if (![x, y, width, height].every((value) => Number.isFinite(value))) return null;
    if (width < 320 || height < 240) return null;
    return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
  }

  setWindowBounds(bounds) {
    if (!bounds) return;
    this.data.window.bounds = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    };
    this.save();
  }

  /* ---------------------------- v76：更新偏好 ---------------------------- */

  /** 站点 build 变化时：ask = 弹原生对话框，auto = 静默忽略缓存刷新 */
  getSiteUpdatePolicy() {
    return this.data.siteUpdatePolicy === 'auto' ? 'auto' : 'ask';
  }

  setSiteUpdatePolicy(policy) {
    this.data.siteUpdatePolicy = policy === 'auto' ? 'auto' : 'ask';
    this.save();
  }

  /** 用户点过「跳过本次更新」的版本；空串表示没有跳过任何版本 */
  getSkipClientVersion() {
    return typeof this.data.skipClientVersion === 'string' ? this.data.skipClientVersion : '';
  }

  setSkipClientVersion(version) {
    const text = typeof version === 'string' ? version.trim().slice(0, 40) : '';
    this.data.skipClientVersion = text;
    this.save();
  }
}

module.exports = {
  Store,
  DEFAULTS,
};