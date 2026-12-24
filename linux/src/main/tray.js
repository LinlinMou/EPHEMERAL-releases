'use strict';

const { Tray, Menu, nativeImage } = require('electron');
const { formatUnreadTooltip, normalizeUnreadCount } = require('./unreadBadge');

class TrayController {
  constructor({
    iconPath,
    unreadIconPath = null,
    fallbackIconPath = null,
    onShow,
    onRescan,
    onQuit,
    logger = console,
  }) {
    this.iconPath = iconPath;
    this.unreadIconPath = unreadIconPath;
    this.fallbackIconPath = fallbackIconPath;
    this.onShow = onShow;
    this.onRescan = onRescan;
    this.onQuit = onQuit;
    this.logger = logger;
    this.tray = null;
    this.rescanEnabled = true;
    this.unread = 0;
    this.normalImage = null;
    this.unreadImage = null;
    this.unreadImageLoadFailed = false;
    this.currentImage = null;
  }

  loadImage(iconPath, fallbackPath = null, label = '托盘图标') {
    let image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty() && fallbackPath) {
      this.logger.warn?.(`[qiniao] ${label}为空，回退：`, iconPath, '→', fallbackPath);
      image = nativeImage.createFromPath(fallbackPath);
    }
    if (image.isEmpty()) {
      this.logger.warn?.(`[qiniao] ${label}为空：`, iconPath);
    }
    if (!image.isEmpty() && typeof image.resize === 'function') {
      const size = image.getSize();
      if (size.width > 32 || size.height > 32) {
        image = image.resize({ width: 32, height: 32, quality: 'best' });
      }
    }
    return image;
  }

  loadNormalImage() {
    if (!this.normalImage) this.normalImage = this.loadImage(this.iconPath, this.fallbackIconPath);
    return this.normalImage;
  }

  loadUnreadImage() {
    if (this.unreadImage || this.unreadImageLoadFailed) return this.unreadImage;
    if (!this.unreadIconPath) {
      this.unreadImageLoadFailed = true;
      return null;
    }
    let image;
    try {
      image = this.loadImage(this.unreadIconPath, null, '未读托盘图标');
    } catch (err) {
      this.unreadImageLoadFailed = true;
      this.logger.warn?.('[qiniao] 读取未读托盘图标失败：', err && err.message ? err.message : err);
      return null;
    }
    if (image.isEmpty()) {
      // 未读图标缺失时保留普通图标，只更新 tooltip，不能因装饰资源影响托盘可用性。
      this.unreadImageLoadFailed = true;
      return null;
    }
    this.unreadImage = image;
    return image;
  }

  applyUnreadAppearance() {
    if (!this.tray) return;
    const image = this.unread > 0
      ? (this.loadUnreadImage() || this.normalImage)
      : this.normalImage;
    if (image && image !== this.currentImage) {
      try {
        this.tray.setImage(image);
        this.currentImage = image;
      } catch (err) {
        this.logger.warn?.('[qiniao] 切换托盘未读图标失败：', err && err.message ? err.message : err);
      }
    }
    try {
      this.tray.setToolTip(formatUnreadTooltip(this.unread));
    } catch (err) {
      this.logger.warn?.('[qiniao] 更新托盘提示失败：', err && err.message ? err.message : err);
    }
  }

  create() {
    if (this.tray) return this.tray;

    // 托盘统一用透明 PNG：Windows 的 .ico 256px 图层容易被缩成空白，
    // Linux 的 StatusNotifier/AppIndicator 也更适合直接读 PNG。
    const image = this.loadNormalImage();

    this.tray = new Tray(image);
    this.currentImage = image;
    this.tray.on('double-click', () => this.onShow && this.onShow());
    this.tray.on('click', () => this.onShow && this.onShow());
    this.refreshMenu();
    this.applyUnreadAppearance();
    return this.tray;
  }

  refreshMenu() {
    if (!this.tray) return;
    const menu = Menu.buildFromTemplate([
      {
        label: '显示主窗口',
        click: () => this.onShow && this.onShow(),
      },
      {
        label: '重新测速',
        enabled: this.rescanEnabled,
        click: () => this.onRescan && this.onRescan(),
      },
      { type: 'separator' },
      {
        label: '退出',
        click: () => this.onQuit && this.onQuit('tray'),
      },
    ]);
    this.tray.setContextMenu(menu);
  }

  setRescanEnabled(enabled) {
    const next = Boolean(enabled);
    if (next === this.rescanEnabled) return;
    this.rescanEnabled = next;
    this.refreshMenu();
  }

  setUnread(count) {
    this.unread = normalizeUnreadCount(count);
    this.applyUnreadAppearance();
  }

  destroy() {
    if (!this.tray) return;
    try { this.tray.destroy(); } catch (_) { /* ignore */ }
    this.tray = null;
  }
}

module.exports = {
  TrayController,
};
