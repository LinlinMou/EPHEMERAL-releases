'use strict';

const { Notification } = require('electron');
const {
  APP_NAME,
  NOTIFICATION_GROUP,
  MAX_NOTIFICATION_BODY,
  MAX_NOTIFICATION_TITLE,
} = require('./constants');

function clean(value, limit) {
  const text = String(value == null ? '' : value).replace(/\\s+/g, ' ').trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}

/** Windows Toast 通知：点击始终转交应用主窗口；Toast 不支持时回退托盘气泡。 */
class NotificationBus {
  constructor({
    iconPath,
    getMainWindow,
    getTray = null,
    showMain,
    onUnread = null,
    isDoNotDisturb = null,
    logger = console,
  }) {
    this.iconPath = iconPath;
    this.getMainWindow = getMainWindow;
    this.getTray = getTray;
    this.showMain = showMain;
    this.onUnread = onUnread;
    this.isDoNotDisturb = isDoNotDisturb;
    this.logger = logger;
    this.active = new Map();
    this.unread = 0;
    this.lastResult = null;
    this.balloonTray = null;
    this.balloonPath = '/chat';
  }

  isSupported() {
    try { return Notification.isSupported(); } catch (_) { return false; }
  }

  normalizePayload(payload = {}) {
    const title = clean(payload.title, MAX_NOTIFICATION_TITLE) || APP_NAME;
    const body = clean(payload.body, MAX_NOTIFICATION_BODY) || '你收到一条新消息';
    const tag = clean(payload.tag, 160) || `qiniao-${Date.now()}`;
    const targetPath = typeof payload.path === 'string' && /^\/(?:chat|settings|bots|bugs|suggestions|user|groups)(?:\/|$)/.test(payload.path)
      ? payload.path : '/chat';
    return { title, body, tag, targetPath };
  }

  attachBalloonClick(tray) {
    if (this.balloonTray === tray) return;
    this.balloonTray = tray;
    if (typeof tray.on !== 'function') return;
    try {
      tray.on('balloon-click', () => {
        const targetPath = this.balloonPath || '/chat';
        this.logger.info?.('[qiniao] 托盘气泡点击：', targetPath);
        if (this.showMain) this.showMain(targetPath);
      });
    } catch (_) { /* ignore */ }
  }

  /**
   * Windows XP / 旧系统没有 Toast 时的兜底：托盘的 balloon 通知（Win2000+ 支持）。
   * 仅当 Notification.isSupported() 为 false 才会走到这里，Win7/10 有 Toast 时行为不变。
   */
  showBalloon(payload = {}) {
    const tray = this.getTray ? this.getTray() : null;
    if (!tray || typeof tray.displayBalloon !== 'function') {
      this.lastResult = { shown: false, reason: 'unsupported' };
      return false;
    }

    const win = this.getMainWindow ? this.getMainWindow() : null;
    if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) {
      this.lastResult = { shown: false, reason: 'focused' };
      return false;
    }

    const { title, body, tag, targetPath } = this.normalizePayload(payload);
    const baseOptions = {
      title,
      content: body,
      largeIcon: true,
      noSound: false,
      respectQuietTime: true,
    };
    try {
      this.attachBalloonClick(tray);
      this.balloonPath = targetPath;
      try {
        tray.displayBalloon({ ...baseOptions, iconType: 'custom', icon: this.iconPath });
      } catch (iconErr) {
        this.logger.warn?.('[qiniao] 托盘气泡自定义图标失败，回退系统图标：', iconErr && iconErr.message ? iconErr.message : iconErr);
        tray.displayBalloon({ ...baseOptions, iconType: 'info' });
      }
      this.lastResult = { shown: true, title, body, tag, via: 'balloon' };
      return true;
    } catch (err) {
      this.lastResult = {
        shown: false,
        reason: 'exception',
        error: err && err.message ? err.message : String(err),
      };
      this.logger.warn?.('[qiniao] 创建托盘气泡失败：', err && err.message ? err.message : err);
      return false;
    }
  }

  show(payload = {}) {
    if (payload.muted === true || (this.isDoNotDisturb && this.isDoNotDisturb())) {
      this.lastResult = { shown: false, reason: payload.muted === true ? 'muted' : 'dnd' };
      return false;
    }
    if (!this.isSupported()) {
      // 没有 Windows Toast 时尝试托盘气泡；没有托盘或 API 时才真正算不支持。
      if (this.getTray) return this.showBalloon(payload);
      this.lastResult = { shown: false, reason: 'unsupported' };
      return false;
    }

    const win = this.getMainWindow ? this.getMainWindow() : null;
    if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) {
      this.lastResult = { shown: false, reason: 'focused' };
      return false;
    }
    const {
      title, body, tag, targetPath,
    } = this.normalizePayload(payload);

    const old = this.active.get(tag);
    if (old) { try { old.close(); } catch (_) {} this.active.delete(tag); }

    try {
      const notification = new Notification({
        id: tag, groupId: NOTIFICATION_GROUP, groupTitle: APP_NAME,
        title, body, icon: this.iconPath, silent: false,
        timeoutType: 'default', urgency: 'normal',
      });
      notification.on('click', () => {
        this.logger.info?.('[qiniao] Toast 点击：', tag, targetPath);
        try { notification.close(); } catch (_) {}
        this.active.delete(tag);
        // showMain 负责 restore/show/focus，并只在受信任应用路由内导航。
        if (this.showMain) this.showMain(targetPath);
      });
      notification.on('show', () => {
        if (win && !win.isDestroyed() && win.isVisible() && !win.isFocused()) {
          try { win.flashFrame(true); } catch (_) {}
        }
      });
      notification.on('failed', (_event, error) => this.logger.warn?.('[qiniao] Toast 显示失败：', error));
      this.active.set(tag, notification);
      notification.show();
      this.lastResult = { shown: true, title, body, tag };
      return true;
    } catch (err) {
      this.lastResult = { shown: false, reason: 'exception', error: err && err.message ? err.message : String(err) };
      this.logger.warn?.('[qiniao] 创建 Toast 失败：', err && err.message ? err.message : err);
      return false;
    }
  }

  setUnread(count) {
    const next = Math.max(0, Number.isFinite(count) ? Math.trunc(count) : 0);
    this.unread = next;
    if (this.onUnread) this.onUnread(next);
  }

  clearAll() {
    for (const notification of this.active.values()) { try { notification.close(); } catch (_) {} }
    this.active.clear();
  }
}

module.exports = { NotificationBus, clean };
