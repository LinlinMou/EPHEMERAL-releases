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

/** Windows Toast 通知：点击始终转交应用主窗口。 */
class NotificationBus {
  constructor({ iconPath, getMainWindow, showMain, onUnread = null, isDoNotDisturb = null, logger = console }) {
    this.iconPath = iconPath;
    this.getMainWindow = getMainWindow;
    this.showMain = showMain;
    this.onUnread = onUnread;
    this.isDoNotDisturb = isDoNotDisturb;
    this.logger = logger;
    this.active = new Map();
    this.unread = 0;
    this.lastResult = null;
  }

  isSupported() {
    try { return Notification.isSupported(); } catch (_) { return false; }
  }

  show(payload = {}) {
    if (payload.muted === true || (this.isDoNotDisturb && this.isDoNotDisturb())) {
      this.lastResult = { shown: false, reason: payload.muted === true ? 'muted' : 'dnd' };
      return false;
    }
    if (!this.isSupported()) {
      this.lastResult = { shown: false, reason: 'unsupported' };
      return false;
    }

    const win = this.getMainWindow ? this.getMainWindow() : null;
    if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) {
      this.lastResult = { shown: false, reason: 'focused' };
      return false;
    }
    const title = clean(payload.title, MAX_NOTIFICATION_TITLE) || APP_NAME;
    const body = clean(payload.body, MAX_NOTIFICATION_BODY) || '你收到一条新消息';
    const tag = clean(payload.tag, 160) || `qiniao-${Date.now()}`;
    const targetPath = typeof payload.path === 'string' && /^\/(?:chat|settings|bots|bugs|suggestions|user|groups)(?:\/|$)/.test(payload.path)
      ? payload.path : '/chat';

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
