'use strict';

const { BrowserWindow, dialog } = require('electron');
const { APP_NAME, PARTITION } = require('./constants');
const { bridgeBotId } = require('./bridgeUrl');

const BRIDGE_WINDOW = {
  width: 1180,
  height: 820,
  minWidth: 760,
  minHeight: 560,
};

/**
 * 独立桥接窗口管理器。
 *
 * 桥接页（`/bridge/{botId}`）和聊天 SPA 是两种完全不同的页面：
 *   - 桥接页是独立文档，关闭/刷新会触发它自己的 beforeunload 保护；
 *   - 它需要常驻心跳，被最小化或遮挡时不应被 Chromium 节流。
 *
 * 所以这里不复用主窗口，而是按 botId 各开一个 BrowserWindow：
 *   - 同一个 bot 重复打开只聚焦已有窗口；
 *   - 关闭桥接窗口只关它自己，不触发主窗口的“退出/最小化到托盘”询问；
 *   - 桥接运行中关闭时，由主进程弹一次原生确认，确认后允许卸载页面；
 *   - 页面里“返回 Bot 列表”等站内链接会关闭桥接窗口并让主窗口接管。
 */
class BridgeWindowManager {
  constructor({
    iconPath,
    applyWindowIdentity = null,
    logger = console,
    isInternalUrl,
    isBridgeUrl,
    showMainUrl,
    openExternal,
    autoConfirmClose = false,
  }) {
    this.iconPath = iconPath;
    this.applyWindowIdentity = applyWindowIdentity;
    this.logger = logger;
    this.isInternalUrl = isInternalUrl;
    this.isBridgeUrl = isBridgeUrl;
    this.showMainUrl = showMainUrl;
    this.openExternal = openExternal;
    this.autoConfirmClose = autoConfirmClose;
    this.windows = new Map();
    this.closingAll = false;
  }

  open(url, botId = bridgeBotId(url)) {
    if (!botId) return null;

    const existing = this.windows.get(botId);
    if (existing && !existing.isDestroyed()) {
      try {
        if (existing.webContents.getURL() !== url) {
          existing.loadURL(url).catch((err) => this.warn('桥接窗口重新加载失败：', err.message));
        }
      } catch (err) {
        this.warn('桥接窗口定位失败：', err.message);
      }
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return existing;
    }
    if (existing) this.windows.delete(botId);

    const win = new BrowserWindow({
      width: BRIDGE_WINDOW.width,
      height: BRIDGE_WINDOW.height,
      minWidth: BRIDGE_WINDOW.minWidth,
      minHeight: BRIDGE_WINDOW.minHeight,
      show: false,
      backgroundColor: '#0a0b0c',
      icon: this.iconPath,
      title: `桥接 · ${APP_NAME}`,
      autoHideMenuBar: true,
      webPreferences: {
        partition: PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        // 桥接页靠心跳保活；窗口被遮挡/最小化时不能节流定时器。
        backgroundThrottling: false,
      },
    });
    win.setMenuBarVisibility(false);
    if (typeof this.applyWindowIdentity === 'function') {
      try {
        this.applyWindowIdentity(win);
      } catch (err) {
        this.warn('设置桥接窗口任务栏身份失败：', err && err.message ? err.message : err);
      }
    }
    this.windows.set(botId, win);

    let pendingMainUrl = null;
    let pendingTimer = null;
    let shown = false;

    const showOnce = () => {
      if (shown || win.isDestroyed()) return;
      shown = true;
      win.show();
      win.focus();
    };
    win.once('ready-to-show', showOnce);
    win.webContents.once('did-finish-load', showOnce);

    const clearPending = () => {
      pendingMainUrl = null;
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
    };

    const returnToMain = (targetUrl) => {
      pendingMainUrl = targetUrl;
      if (pendingTimer) clearTimeout(pendingTimer);
      // 如果 close 被 beforeunload 取消，15s 后清掉待跳转目标，避免下次关闭误跳。
      pendingTimer = setTimeout(clearPending, 15000);
      win.close();
    };

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (this.isBridgeUrl && this.isBridgeUrl(url)) {
        this.open(url);
      } else if (this.isInternalUrl && this.isInternalUrl(url)) {
        if (this.showMainUrl) this.showMainUrl(url);
        else win.loadURL(url).catch((err) => this.warn('桥接窗口打开站内链接失败：', err.message));
      } else if (this.openExternal) {
        this.openExternal(url);
      }
      return { action: 'deny' };
    });

    win.webContents.on('will-navigate', (event, url) => {
      if (this.isBridgeUrl && this.isBridgeUrl(url)) return;
      if (this.isInternalUrl && this.isInternalUrl(url)) {
        event.preventDefault();
        returnToMain(url);
        return;
      }
      event.preventDefault();
      if (this.openExternal) this.openExternal(url);
    });

    win.webContents.on('will-redirect', (event, url) => {
      if (this.isBridgeUrl && this.isBridgeUrl(url)) return;
      if (this.isInternalUrl && this.isInternalUrl(url)) {
        event.preventDefault();
        returnToMain(url);
        return;
      }
      event.preventDefault();
      if (this.openExternal) this.openExternal(url);
    });

    /**
     * bridge.js 在桥接运行中会挂 beforeunload。Electron 默认会阻止卸载，
     * 这正是“桥页关不掉”的根因；这里用原生确认替代浏览器的默认拦截。
     */
    win.webContents.on('will-prevent-unload', (event) => {
      if (this.closingAll || this.autoConfirmClose) {
        event.preventDefault();
        return;
      }
      const choice = dialog.showMessageBoxSync(win, {
        type: 'question',
        title: '关闭桥接窗口',
        message: '桥接正在运行',
        detail: '关闭或刷新此页面会中断当前桥接服务。确定继续吗？',
        buttons: ['继续', '取消'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      if (choice === 0) {
        this.logger.info?.('[qiniao] 用户确认关闭桥接窗口');
        event.preventDefault();
      } else {
        clearPending();
      }
    });

    win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      this.warn('桥接窗口加载失败：', errorCode, errorDescription, validatedURL);
    });

    win.webContents.on('render-process-gone', (_event, details) => {
      this.warn('桥接窗口进程退出：', details && details.reason);
    });

    win.on('closed', () => {
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      for (const [key, value] of this.windows) {
        if (value === win) this.windows.delete(key);
      }
      if (this.closingAll) return;
      if (pendingMainUrl && this.showMainUrl) {
        const target = pendingMainUrl;
        pendingMainUrl = null;
        this.showMainUrl(target);
      }
      this.logger.info?.('[qiniao] 桥接窗口已关闭');
    });

    win.loadURL(url).catch((err) => this.warn('桥接窗口加载失败：', err.message));
    return win;
  }

  warn(...args) {
    this.logger.warn?.('[qiniao]', ...args);
  }

  count() {
    return this.windows.size;
  }

  hasOpen() {
    return this.windows.size > 0;
  }

  closeAll() {
    if (this.windows.size === 0) return;
    this.closingAll = true;
    const wins = Array.from(this.windows.values());
    this.windows.clear();
    for (const win of wins) {
      if (!win.isDestroyed()) {
        try { win.destroy(); } catch (_) { /* ignore */ }
      }
    }
    // destroy() 会同步触发 closed；用 setImmediate 兜底异步实现。
    setImmediate(() => {
      this.closingAll = false;
    });
  }
}

module.exports = {
  BridgeWindowManager,
  BRIDGE_WINDOW,
};