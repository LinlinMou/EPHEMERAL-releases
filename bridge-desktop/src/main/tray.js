'use strict';

const { Tray, Menu, nativeImage } = require('electron');

/**
 * 托盘：左键显示窗口；菜单「显示窗口 / 重新连接 / 开机自启（勾选）/ 退出」；
 * tooltip 显示双链状态。
 */
class TrayController {
  constructor(options = {}) {
    this.iconPath = options.iconPath;
    this.fallbackIconPath = options.fallbackIconPath || null;
    this.onShow = options.onShow || (() => {});
    this.onReconnect = options.onReconnect || (() => {});
    this.onToggleAutoLaunch = options.onToggleAutoLaunch || (() => {});
    this.onSetCloseBehavior = options.onSetCloseBehavior || (() => {});
    this.onQuit = options.onQuit || (() => {});
    this.logger = options.logger || console;
    this.tray = null;
    this.status = {
      paired: false,
      platformState: 'idle',
      astrbotState: 'idle',
      autoLaunch: false,
      closeBehavior: 'ask',
    };
  }

  create() {
    if (this.tray) return this.tray;

    let image = nativeImage.createFromPath(this.iconPath);
    if (image.isEmpty() && this.fallbackIconPath) {
      image = nativeImage.createFromPath(this.fallbackIconPath);
    }
    if (image.isEmpty()) {
      this.logger.warn?.('[bridge] 托盘图标为空：', this.iconPath);
    } else if (typeof image.resize === 'function') {
      const size = image.getSize();
      if (size.width > 32 || size.height > 32) {
        image = image.resize({ width: 32, height: 32, quality: 'best' });
      }
    }

    this.tray = new Tray(image);
    this.tray.setToolTip('栖鸟桥');
    this.tray.on('click', () => this.onShow());
    this.tray.on('double-click', () => this.onShow());
    this.refreshMenu();
    return this.tray;
  }

  tooltipText() {
    const { paired, platformState, astrbotState } = this.status;
    if (!paired) return '栖鸟桥 · 未配对';
    if (platformState === 'blocked') return '栖鸟桥 · 平台已被其它接入替换';
    if (platformState === 'revoked') return '栖鸟桥 · 配对已失效';
    const peerName = this.status.mode === 'forward' ? '对端' : 'AstrBot';
    const online = platformState === 'open' && astrbotState === 'open';
    const platformMark = platformState === 'open' ? '✓' : '✗';
    const peerMark = astrbotState === 'open' ? '✓' : '✗';
    if (this.status.mode === 'forward') {
      // 正向：监听中但还没对端连入，用「等待」而不是「离线」
      if (platformState === 'open' && astrbotState === 'listening') {
        return `栖鸟桥 · 在线 · 平台✓ 等待${peerName}连入`;
      }
      return `栖鸟桥 · ${online ? '在线' : '离线'} · 平台${platformMark} ${peerName}${peerMark}`;
    }
    return `栖鸟桥 · ${online ? '在线' : '离线'} · 平台${platformMark} ${peerName}${peerMark}`;
  }

  refreshMenu() {
    if (!this.tray) return;
    const behavior = this.status.closeBehavior === 'quit' || this.status.closeBehavior === 'tray'
      ? this.status.closeBehavior
      : 'ask';
    const menu = Menu.buildFromTemplate([
      { label: '显示窗口', click: () => this.onShow() },
      {
        label: '重新连接',
        enabled: this.status.paired,
        click: () => this.onReconnect(),
      },
      { type: 'separator' },
      {
        label: '关闭窗口时',
        submenu: [
          {
            label: '每次询问',
            type: 'radio',
            checked: behavior === 'ask',
            click: () => this.onSetCloseBehavior('ask'),
          },
          {
            label: '隐藏到托盘',
            type: 'radio',
            checked: behavior === 'tray',
            click: () => this.onSetCloseBehavior('tray'),
          },
          {
            label: '退出栖鸟桥',
            type: 'radio',
            checked: behavior === 'quit',
            click: () => this.onSetCloseBehavior('quit'),
          },
        ],
      },
      {
        label: '开机自启',
        type: 'checkbox',
        checked: this.status.autoLaunch === true,
        click: (item) => this.onToggleAutoLaunch(item.checked === true),
      },
      { type: 'separator' },
      { label: '退出栖鸟桥', click: () => this.onQuit('tray') },
    ]);
    this.tray.setContextMenu(menu);
    this.tray.setToolTip(this.tooltipText());
  }

  setStatus(next = {}) {
    this.status = {
      ...this.status,
      paired: next.paired === true,
      mode: next.mode === 'forward' ? 'forward' : 'reverse',
      platformState: next.platformState || 'idle',
      astrbotState: next.astrbotState || 'idle',
      autoLaunch: next.autoLaunch === true,
      closeBehavior: next.closeBehavior === 'quit' || next.closeBehavior === 'tray'
        ? next.closeBehavior
        : 'ask',
    };
    if (this.tray) {
      this.tray.setToolTip(this.tooltipText());
      this.refreshMenu();
    }
  }

  destroy() {
    if (!this.tray) return;
    try {
      this.tray.destroy();
    } catch (_) {
      /* ignore */
    }
    this.tray = null;
  }
}

module.exports = {
  TrayController,
};