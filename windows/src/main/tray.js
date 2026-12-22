'use strict';

const { Tray, Menu, nativeImage } = require('electron');

class TrayController {
  constructor({
    iconPath,
    fallbackIconPath = null,
    onShow,
    onRescan,
    onQuit,
    logger = console,
  }) {
    this.iconPath = iconPath;
    this.fallbackIconPath = fallbackIconPath;
    this.onShow = onShow;
    this.onRescan = onRescan;
    this.onQuit = onQuit;
    this.logger = logger;
    this.tray = null;
    this.rescanEnabled = true;
    this.unread = 0;
  }

  create() {
    if (this.tray) return this.tray;

    // Windows 通知区域对图标很挑：.ico 里的 256px 图层容易被缩成空白，
    // 因此优先用专门生成的透明 PNG（32x32，亮绿底 + 白色叶子）。
    let image = nativeImage.createFromPath(this.iconPath);
    if (image.isEmpty() && this.fallbackIconPath) {
      this.logger.warn?.('[qiniao] 托盘 PNG 为空，回退 ico：', this.iconPath);
      image = nativeImage.createFromPath(this.fallbackIconPath);
    }
    if (image.isEmpty()) {
      this.logger.warn?.('[qiniao] 托盘图标为空：', this.iconPath);
    }
    if (!image.isEmpty() && typeof image.resize === 'function') {
      const size = image.getSize();
      if (size.width > 32 || size.height > 32) {
        image = image.resize({ width: 32, height: 32, quality: 'best' });
      }
    }

    this.tray = new Tray(image);
    this.tray.setToolTip('栖鸟');
    this.tray.on('double-click', () => this.onShow && this.onShow());
    this.tray.on('click', () => this.onShow && this.onShow());
    this.refreshMenu();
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
    this.unread = Math.max(0, Number.isFinite(count) ? Math.trunc(count) : 0);
    if (!this.tray) return;
    this.tray.setToolTip(this.unread > 0 ? `栖鸟 · ${this.unread} 条未读` : '栖鸟');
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