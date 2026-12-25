'use strict';

const { APP_NAME } = require('./constants');

function normalizeUnreadCount(value) {
  const count = Number(value);
  if (!Number.isFinite(count)) return 0;
  return Math.max(0, Math.trunc(count));
}

function formatUnreadTooltip(count, appName = APP_NAME) {
  const unread = normalizeUnreadCount(count);
  return unread > 0 ? `${appName} · ${unread} 条未读` : appName;
}

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

/**
 * 系统级未读角标协调器。
 *
 * 数据源固定为注入脚本从 document.title 读到的总未读（会话 + 公告 + 好友申请）。
 * 这里只负责把同一个数字同步到各平台的原生入口：
 * - 所有平台：通知托盘控制器切换红点图标与 tooltip；
 * - Windows：主窗口任务栏 overlay 红点（仅 win32，异常只记日志）；
 * - Linux：app.setBadgeCount(n)（仅 Unity 等支持的桌面会显示，不支持或抛错时静默忽略）。
 */
class UnreadBadgeController {
  constructor({
    getTray = null,
    getMainWindow = null,
    app = null,
    overlayIconPath = null,
    createImage = null,
    platform = process.platform,
    // Windows XP 没有任务栏 overlay API；由主进程按系统版本传 false 跳过。
    supportsTaskbarOverlay = null,
    appName = APP_NAME,
    logger = console,
  } = {}) {
    this.getTray = getTray;
    this.getMainWindow = getMainWindow;
    this.app = app;
    this.overlayIconPath = overlayIconPath;
    this.createImage = createImage;
    this.platform = platform;
    this.supportsTaskbarOverlay = supportsTaskbarOverlay == null
      ? platform === 'win32'
      : Boolean(supportsTaskbarOverlay);
    this.appName = appName;
    this.logger = logger;
    this.unread = 0;
    this.overlayImage = null;
    this.overlayImageLoadFailed = false;
    this.warned = new Set();
    this.lastError = null;
  }

  setUnread(count) {
    this.unread = normalizeUnreadCount(count);
    this.apply();
    return this.unread;
  }

  /** 主窗口重建 / 托盘延迟创建后重新应用当前数字（不改变计数）。 */
  refresh() {
    this.apply();
    return this.unread;
  }

  apply() {
    this.applyTray();
    if (this.platform === 'win32') this.applyTaskbarOverlay();
    else if (this.platform === 'linux') this.applyAppBadgeCount();
  }

  applyTray() {
    const tray = this.getTray ? this.getTray() : null;
    if (!tray || typeof tray.setUnread !== 'function') return false;
    try {
      tray.setUnread(this.unread);
      return true;
    } catch (err) {
      this.warnOnce('tray', `更新托盘未读角标失败：${errorMessage(err)}`);
      return false;
    }
  }

  applyTaskbarOverlay() {
    if (this.platform !== 'win32' || !this.supportsTaskbarOverlay) return false;
    const win = this.getMainWindow ? this.getMainWindow() : null;
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return false;
    if (typeof win.setOverlayIcon !== 'function') return false;
    try {
      if (this.unread > 0) {
        const image = this.loadOverlayImage();
        if (!image) return false;
        win.setOverlayIcon(image, `${this.appName} · ${this.unread} 条未读`);
      } else {
        win.setOverlayIcon(null, '');
      }
      this.lastError = null;
      return true;
    } catch (err) {
      this.lastError = errorMessage(err);
      this.warnOnce('overlay', `更新任务栏未读角标失败：${this.lastError}`);
      return false;
    }
  }

  loadOverlayImage() {
    if (this.overlayImage) return this.overlayImage;
    if (this.overlayImageLoadFailed) return null;
    if (!this.overlayIconPath || typeof this.createImage !== 'function') {
      this.overlayImageLoadFailed = true;
      this.warnOnce('overlay-image', '未配置任务栏未读角标资源，跳过 overlay');
      return null;
    }
    try {
      const image = this.createImage(this.overlayIconPath);
      if (!image || (typeof image.isEmpty === 'function' && image.isEmpty())) {
        this.overlayImageLoadFailed = true;
        this.warnOnce('overlay-image', `任务栏未读角标资源为空：${this.overlayIconPath}`);
        return null;
      }
      this.overlayImage = image;
      return image;
    } catch (err) {
      this.overlayImageLoadFailed = true;
      this.warnOnce('overlay-image', `读取任务栏未读角标失败：${errorMessage(err)}`);
      return null;
    }
  }

  applyAppBadgeCount() {
    if (this.platform !== 'linux') return false;
    if (!this.app || typeof this.app.setBadgeCount !== 'function') return false;
    try {
      const applied = this.app.setBadgeCount(this.unread);
      this.lastError = null;
      // Unity 等桌面返回 true；不支持的桌面通常返回 false，静默忽略、不反复告警。
      return applied !== false;
    } catch (err) {
      this.lastError = errorMessage(err);
      // Linux 桌面环境差异很大，setBadgeCount 抛错也视为不支持；只记一次日志。
      this.warnOnce('badge', `当前桌面环境不支持 Launcher 数字角标，已忽略：${this.lastError}`);
      return false;
    }
  }

  warnOnce(key, message) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    try {
      this.logger.warn?.(`[qiniao] ${message}`);
    } catch (_) { /* ignore */ }
  }
}

module.exports = {
  normalizeUnreadCount,
  formatUnreadTooltip,
  UnreadBadgeController,
};
