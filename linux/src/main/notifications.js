'use strict';

const { Notification } = require('electron');
const {
  APP_NAME,
  NOTIFICATION_GROUP,
  MAX_NOTIFICATION_BODY,
  MAX_NOTIFICATION_TITLE,
} = require('./constants');

function clean(value, limit) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}

/**
 * 系统通知：Windows Toast / Linux 桌面通知。
 *
 * 站点本身不发 Web Notification，通知由注入桥把 WebSocket 下行帧转成 payload，
 * 这里只负责系统通知 + 点击唤起主窗口 + 任务栏闪烁。
 */
class NotificationBus {
  constructor({
    iconPath,
    getMainWindow,
    showMain,
    onUnread = null,
    logger = console,
  }) {
    this.iconPath = iconPath;
    this.getMainWindow = getMainWindow;
    this.showMain = showMain;
    this.onUnread = onUnread;
    this.logger = logger;
    this.active = new Map();
    this.unread = 0;
    this.lastResult = null;
  }

  isSupported() {
    try {
      return Notification.isSupported();
    } catch (_) {
      return false;
    }
  }

  show(payload = {}) {
    if (!this.isSupported()) {
      this.lastResult = { shown: false, reason: 'unsupported' };
      return false;
    }

    const win = this.getMainWindow ? this.getMainWindow() : null;
    if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) {
      // 用户正在看页面，站点自己的未读提示足够，不弹系统 Toast。
      this.lastResult = { shown: false, reason: 'focused' };
      return false;
    }

    const title = clean(payload.title, MAX_NOTIFICATION_TITLE) || APP_NAME;
    const body = clean(payload.body, MAX_NOTIFICATION_BODY) || '你收到一条新消息';
    const tag = clean(payload.tag, 160) || `qiniao-${Date.now()}`;
    const path = typeof payload.path === 'string' && payload.path.startsWith('/') ? payload.path : '/chat';

    const old = this.active.get(tag);
    if (old) {
      try { old.close(); } catch (_) { /* ignore */ }
      this.active.delete(tag);
    }

    try {
      const notification = new Notification({
        id: tag,
        groupId: NOTIFICATION_GROUP,
        groupTitle: APP_NAME,
        title,
        body,
        icon: this.iconPath,
        silent: false,
        timeoutType: 'default',
        urgency: 'normal',
      });

      notification.on('click', () => {
        this.logger.info?.('[qiniao] Toast 点击：', tag, path);
        try { notification.close(); } catch (_) { /* ignore */ }
        this.active.delete(tag);
        if (this.showMain) this.showMain(path);
      });
      notification.on('show', () => {
        if (win && !win.isDestroyed() && win.isVisible() && !win.isFocused()) {
          try { win.flashFrame(true); } catch (_) { /* ignore */ }
        }
      });
      notification.on('close', () => {
        // 不要在这里删除：Windows 通知进入操作中心后仍可能被点击，
        // 保留对象引用才能让 click 事件继续工作；新同 tag 通知会替换它。
      });
      notification.on('failed', (_event, error) => {
        this.logger.warn?.('[qiniao] Toast 显示失败：', error);
      });

      this.active.set(tag, notification);
      notification.show();
      this.lastResult = { shown: true, title, body, tag };
      return true;
    } catch (err) {
      this.lastResult = {
        shown: false,
        reason: 'exception',
        error: err && err.message ? err.message : String(err),
      };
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
    for (const notification of this.active.values()) {
      try { notification.close(); } catch (_) { /* ignore */ }
    }
    this.active.clear();
  }
}

module.exports = {
  NotificationBus,
  clean,
};