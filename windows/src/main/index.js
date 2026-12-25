'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  Menu,
  session,
  ipcMain,
  dialog,
  shell,
  screen,
  nativeImage,
} = require('electron');

const { loadConfig, siteUrl } = require('./appConfig');
const {
  APP_ID,
  APP_NAME,
  EDITION,
  UPDATE_PLATFORM,
  PARTITION,
} = require('./constants');
const { supportsWindows7Apis } = require('./winVersion');
const { assetPath, rendererPath, preloadPath, PROJECT_ROOT } = require('./paths');
const { Store } = require('./store');
const { Tuner } = require('./accel/tuner');
const { TrayController } = require('./tray');
const { NotificationBus } = require('./notifications');
const { UnreadBadgeController } = require('./unreadBadge');
const { bridgeBotId, isBridgePageUrl } = require('./bridgeUrl');
const { BridgeWindowManager } = require('./bridgeWindows');
const { createSiteUpdateController, createClientUpdateController } = require('./updates');
const { SiteAssetsCache } = require('./siteAssets');
const {
  applyWindowTaskbarIdentity,
  repairWindowsTaskbarIdentity,
  resolveRelaunchExecutable,
  windowsStartMenuProgramsDir,
  windowsTaskbarShortcutRoots,
} = require('./taskbarIdentity');

const WINDOWS_7_OR_LATER = supportsWindows7Apis();

if (WINDOWS_7_OR_LATER) {
  // XP 没有 AUMID；跳过它，避免旧系统上启动失败。
  try {
    app.setAppUserModelId(APP_ID);
  } catch (err) {
    console.warn('[qiniao] 设置 AppUserModelId 失败：', err && err.message ? err.message : err);
  }
}
app.setName(APP_NAME);

function windowsAppDataDir() {
  try {
    return process.env.APPDATA || app.getPath('appData') || '';
  } catch (_) {
    return process.env.APPDATA || '';
  }
}

function getTaskbarIdentityOptions() {
  return {
    appId: APP_ID,
    displayName: APP_NAME,
    iconPath: assetPath('icon.ico'),
    // portable 从临时目录运行，优先用原始单文件；安装版用当前 exe。
    executable: resolveRelaunchExecutable(),
    // 开发模式由 electron.exe 以“项目目录”为参数启动；打包后直接重启 exe。
    args: app.isPackaged ? [] : [PROJECT_ROOT],
  };
}

/**
 * 把窗口的任务栏名称/图标显式写成应用身份，避免 Explorer 被旧的
 * Electron 开发快捷方式带偏（同 AUMID 时任务栏会显示 “Electron”）。
 */
function applyTaskbarIdentity(win) {
  if (process.platform !== 'win32' || !WINDOWS_7_OR_LATER) return;
  try {
    applyWindowTaskbarIdentity(win, getTaskbarIdentityOptions());
  } catch (err) {
    warn('设置窗口任务栏身份失败：', err && err.message ? err.message : err);
  }
}

/**
 * 清理 Start Menu / 任务栏固定项里指向 Electron 运行时的同 AUMID 旧快捷方式。
 * 只隔离冲突项（移到 userData 备份目录），不会改动正常的 栖鸟.lnk。
 */
function repairTaskbarShortcutIdentity() {
  if (process.platform !== 'win32' || !WINDOWS_7_OR_LATER) return null;
  try {
    const appData = windowsAppDataDir();
    const result = repairWindowsTaskbarIdentity({
      appId: APP_ID,
      currentExe: process.execPath,
      shortcutRoots: windowsTaskbarShortcutRoots({
        appData,
        programData: process.env.ProgramData || '',
      }),
      quarantineDir: path.join(app.getPath('userData'), 'taskbar-identity-quarantine'),
      shell,
    });
    if (result && result.quarantined.length > 0) {
      warn('已隔离冲突的任务栏快捷方式：', result.quarantined.map((item) => item.from));
    }
    if (result && result.errors.length > 0) {
      warn('隔离任务栏快捷方式部分失败：', result.errors);
    }
    return result;
  } catch (err) {
    warn('检查任务栏快捷方式失败：', err && err.message ? err.message : err);
    return null;
  }
}

// Electron's development executable is not the application executable by itself.
// Windows Toast activation uses the Start Menu shortcut associated with the AUMID;
// keep that shortcut pointed at electron.exe with the project directory argument.
function configureDevelopmentToastShortcut() {
  if (process.platform !== 'win32' || app.isPackaged || !WINDOWS_7_OR_LATER) return;
  try {
    // app.getPath('startMenu') 在 Electron 上并非有效路径；直接用 %APPDATA% 拼。
    const programsDir = windowsStartMenuProgramsDir(windowsAppDataDir());
    if (!programsDir) throw new Error('无法定位开始菜单目录');
    fs.mkdirSync(programsDir, { recursive: true });
    // 开发快捷方式用独立文件名，避免覆盖安装版真正的“栖鸟.lnk”。
    const shortcutPath = path.join(programsDir, `${APP_NAME} 开发版.lnk`);
    const created = shell.writeShortcutLink(shortcutPath, 'replace', {
      target: process.execPath,
      args: PROJECT_ROOT,
      cwd: PROJECT_ROOT,
      icon: assetPath('icon.ico'),
      iconIndex: 0,
      description: APP_NAME,
      appUserModelId: APP_ID,
    });
    if (!created) throw new Error('writeShortcutLink returned false');
    log('已配置开发模式 Toast 快捷方式', shortcutPath);
  } catch (err) {
    warn('配置开发模式 Toast 快捷方式失败：', err && err.message ? err.message : err);
  }
}

const SMOKE = process.argv.includes('--smoke-test');
const TEST_QUIT = process.argv.includes('--test-quit-dialog');
const TEST_TRAY = process.argv.includes('--test-tray-menu');
const TEST_NOTIFY = process.argv.includes('--test-notify');
const TEST_NOTIFY_CLICK = process.argv.includes('--test-notify-click');
const TEST_BRIDGE = process.argv.includes('--test-bridge-window');
const SMOKE_OUT = process.env.QINIAO_SMOKE_OUT || path.join(PROJECT_ROOT, 'run');

let config = null;
let store = null;
let ses = null;
let tuner = null;
let tray = null;
let notifications = null;
let unreadBadge = null;

let splashWindow = null;
let mainWindow = null;
let bridgeWindows = null;
let startupPromise = null;
let isQuitting = false;
let quitDialogOpen = false;
let quitWatchdog = null;
let mainErrorShown = false;
let windowStateTimer = null;
let smokeDone = false;
let smokeSplashCaptured = false;
let bridgeTestStarted = false;
let siteUpdates = null;
let siteAssets = null;
let clientUpdates = null;
let pendingNotificationPath = '';

function log(...args) {
  console.log('[qiniao]', ...args);
}

function warn(...args) {
  console.warn('[qiniao]', ...args);
}

function getTrayController() {
  return tray;
}

function hasMainWindow() {
  return Boolean(mainWindow && !mainWindow.isDestroyed());
}

function isInternalUrl(url) {
  if (!config) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    return config.tunnelHosts.includes(parsed.hostname.toLowerCase());
  } catch (_) {
    return false;
  }
}

function isBridgeUrl(url) {
  return isInternalUrl(url) && isBridgePageUrl(url);
}

function openBridgeWindow(url) {
  if (!bridgeWindows) return null;
  const botId = bridgeBotId(url);
  if (!botId) return null;
  log('打开桥接窗口', { botId });
  return bridgeWindows.open(url, botId);
}

/**
 * 让主窗口接管一个站内 URL（桥接页里的“返回 Bot 列表”等链接）。
 * 主窗口当前在站内时用 pushState，避免整页重载丢聊天状态。
 */
function showMainUrl(url) {
  if (!isInternalUrl(url)) return;
  try {
    const parsed = new URL(url);
    const target = `${parsed.pathname || '/'}${parsed.search || ''}${parsed.hash || ''}`;
    showMain(target);
  } catch (_) {
    // 非法 URL：忽略
  }
}

function openExternalSafe(url) {
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:', 'mailto:', 'tel:'].includes(parsed.protocol)) return;
    shell.openExternal(url).catch((err) => warn('打开外链失败：', err.message));
  } catch (_) {
    // 不是合法 URL：直接忽略
  }
}

function readableLoadError(code, description) {
  const known = {
    ERR_INTERNET_DISCONNECTED: '当前没有网络连接，请检查网络后重试。',
    ERR_NAME_NOT_RESOLVED: '无法解析站点域名，请检查网络或 DNS 后重试。',
    ERR_CONNECTION_TIMED_OUT: '连接站点超时，请检查网络后重试。',
    ERR_CONNECTION_REFUSED: '站点拒绝连接，请稍后重试。',
    ERR_PROXY_CONNECTION_FAILED: '本地加速代理连接失败，请重试。',
    ERR_TUNNEL_CONNECTION_FAILED: '加速隧道连接失败，请重试。',
    ERR_CERT_AUTHORITY_INVALID: '站点证书校验失败，请检查系统时间或网络环境。',
    ERR_FAILED: '页面加载失败，请检查网络后重试。',
  };
  return known[code] || (description ? `${description}（${code}）` : `页面加载失败（${code}）`);
}

// ---------------------------------------------------------------------------
// Session / 权限
// ---------------------------------------------------------------------------

function configureSession() {
  ses.setUserAgent(`${ses.getUserAgent()}${config.uaSuffix}`);
  const trustedOrigin = (value) => {
    try {
      const parsed = new URL(value);
      return config.tunnelHosts.includes(parsed.hostname.toLowerCase());
    } catch (_) {
      return false;
    }
  };
  const allowedPermissions = new Set([
    'media',
    'notifications',
    'clipboard-sanitized-write',
    'fullscreen',
  ]);

  ses.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    const url = details && (details.requestingUrl || details.requestingOrigin);
    callback(trustedOrigin(url) && allowedPermissions.has(permission));
  });

  ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    return trustedOrigin(requestingOrigin) && allowedPermissions.has(permission);
  });

  ses.setSpellCheckerEnabled?.(false);
}

// ---------------------------------------------------------------------------
// 启动测速窗口
// ---------------------------------------------------------------------------

async function ensureSplash() {
  if (splashWindow && !splashWindow.isDestroyed()) {
    try { splashWindow.webContents.send('splash:reset'); } catch (_) { /* ignore */ }
    if (!splashWindow.isVisible()) splashWindow.show();
    splashWindow.focus();
    return splashWindow;
  }

  const iconImage = nativeImage.createFromPath(assetPath('icon.ico'));
  splashWindow = new BrowserWindow({
    width: config.splash.width,
    height: config.splash.height,
    show: false,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    backgroundColor: '#0a0b0c',
    icon: iconImage,
    title: APP_NAME,
    skipTaskbar: false,
    webPreferences: {
      preload: preloadPath('splash-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  splashWindow.setMenuBarVisibility(false);
  applyTaskbarIdentity(splashWindow);
  try { splashWindow.setIcon(iconImage); } catch (_) { /* ignore */ }
  splashWindow.on('closed', () => {
    splashWindow = null;
  });
  splashWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    requestQuit('window');
  });
  await splashWindow.loadFile(rendererPath('splash', 'index.html'));
  splashWindow.show();
  splashWindow.focus();
  return splashWindow;
}

function sendSplash(channel, payload) {
  if (!splashWindow || splashWindow.isDestroyed()) return;
  try { splashWindow.webContents.send(channel, payload); } catch (_) { /* ignore */ }
}

function setSplashProgress(completed, total) {
  if (!splashWindow || splashWindow.isDestroyed()) return;
  const progress = total > 0 ? Math.max(0, Math.min(1, completed / total)) : 0;
  try { splashWindow.setProgressBar(progress, { mode: 'normal' }); } catch (_) { /* ignore */ }
}

function clearSplashProgress() {
  if (!splashWindow || splashWindow.isDestroyed()) return;
  try { splashWindow.setProgressBar(-1); } catch (_) { /* ignore */ }
}

function closeSplash() {
  if (!splashWindow || splashWindow.isDestroyed()) return;
  clearSplashProgress();
  const win = splashWindow;
  splashWindow = null;
  try { win.destroy(); } catch (_) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// 主窗口
// ---------------------------------------------------------------------------

function defaultBounds() {
  return {
    width: config.window.width,
    height: config.window.height,
  };
}

function visibleBounds(saved) {
  if (!saved) return null;
  try {
    const displays = screen.getAllDisplays();
    const visible = displays.some((display) => {
      const area = display.workArea;
      return (
        saved.x < area.x + area.width
        && saved.x + saved.width > area.x
        && saved.y < area.y + area.height
        && saved.y + saved.height > area.y
      );
    });
    return visible ? saved : null;
  } catch (_) {
    return null;
  }
}

function scheduleSaveBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized() || mainWindow.isMaximized() || mainWindow.isFullScreen()) return;
  if (windowStateTimer) clearTimeout(windowStateTimer);
  windowStateTimer = setTimeout(() => {
    windowStateTimer = null;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try { store.setWindowBounds(mainWindow.getBounds()); } catch (_) { /* ignore */ }
  }, 400);
}

function wireMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  mainWindow.once('ready-to-show', () => {
    if (isQuitting) return;
    mainWindow.show();
    mainWindow.focus();
    mainWindow.setSkipTaskbar(false);
    closeSplash();
  });

  mainWindow.on('close', (event) => {
    log('主窗口 close', { isQuitting });
    if (isQuitting) return;
    if (clientUpdates && clientUpdates.isForceUpdateActive()) {
      event.preventDefault();
      quitApp();
      return;
    }
    event.preventDefault();
    try { store.setWindowBounds(mainWindow.getBounds()); } catch (_) { /* ignore */ }
    requestQuit('window');
  });

  mainWindow.on('minimize', (event) => {
    event.preventDefault();
    hideToTray();
  });

  mainWindow.on('focus', () => {
    try { mainWindow.flashFrame(false); } catch (_) { /* ignore */ }
  });

  mainWindow.on('resize', scheduleSaveBounds);
  mainWindow.on('move', scheduleSaveBounds);

  mainWindow.on('closed', () => {
    log('主窗口 closed');
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isBridgeUrl(url)) {
      openBridgeWindow(url);
    } else if (isInternalUrl(url)) {
      mainWindow.loadURL(url).catch((err) => warn('站内新窗口加载失败：', err.message));
    } else {
      openExternalSafe(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isBridgeUrl(url)) {
      event.preventDefault();
      openBridgeWindow(url);
      return;
    }
    if (isInternalUrl(url)) return;
    event.preventDefault();
    openExternalSafe(url);
  });

  mainWindow.webContents.on('will-redirect', (event, url) => {
    if (isBridgeUrl(url)) {
      event.preventDefault();
      openBridgeWindow(url);
      return;
    }
    if (isInternalUrl(url)) return;
    event.preventDefault();
    openExternalSafe(url);
  });

  mainWindow.webContents.on('did-finish-load', () => {
    const url = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.getURL() : '';
    if (url.startsWith('file:')) return;
    closeSplash();
    if (SMOKE) runSmokeCheck();
    if (TEST_BRIDGE && !bridgeTestStarted) {
      bridgeTestStarted = true;
      setTimeout(() => { runBridgeWindowTest(); }, 1200);
    }
    if (TEST_QUIT) {
      setTimeout(() => {
        log('TEST_QUIT_DIALOG：触发首次关闭确认');
        requestQuit('window');
      }, 900);
    }
    if (TEST_TRAY) {
      setTimeout(() => {
        log('TEST_TRAY_MENU：打开托盘菜单');
        if (tray && tray.tray) tray.tray.popUpContextMenu();
      }, 900);
    }
    if (TEST_NOTIFY || TEST_NOTIFY_CLICK) {
      setTimeout(() => {
        log('TEST_NOTIFY：隐藏主窗口并显示 Toast');
        mainWindow.hide();
        setTimeout(() => {
          if (notifications) {
            notifications.show({
              tag: 'qn:/chat/test-notify',
              title: `${APP_NAME}通知自测`,
              body: '这是一条 Windows 系统 Toast 通知',
              path: '/chat',
            });
            log('TEST_NOTIFY 结果', notifications.lastResult);
          }
          if (TEST_NOTIFY_CLICK) {
            setTimeout(() => {
              const active = notifications && notifications.active
                ? Array.from(notifications.active.values())
                : [];
              log('TEST_NOTIFY_CLICK：模拟点击 Toast', active.length);
              if (active.length > 0) active[active.length - 1].emit('click');
            }, 2500);
          }
        }, 350);
      }, 900);
    }
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    if (errorCode === -3) return; // ERR_ABORTED：用户/页面主动取消，不是错误
    if (String(validatedURL || '').startsWith('file:')) return;
    showMainError(readableLoadError(errorDescription || `ERR_${errorCode}`, errorDescription));
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    warn('页面进程退出：', details && details.reason);
    showMainError('页面进程异常退出，请重试。');
  });
}

async function ensureMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;

  const bounds = visibleBounds(store.getWindowBounds()) || defaultBounds();
  const iconImage = nativeImage.createFromPath(assetPath('icon.ico'));
  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: config.window.minWidth,
    minHeight: config.window.minHeight,
    show: false,
    backgroundColor: '#0a0b0c',
    icon: iconImage,
    title: APP_NAME,
    webPreferences: {
      partition: PARTITION,
      preload: preloadPath('main-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: true,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  applyTaskbarIdentity(mainWindow);
  try { mainWindow.setIcon(iconImage); } catch (_) { /* ignore */ }
  wireMainWindow();
  // 主窗口可能在未读状态下重建：overlay 不会自动跟随新窗口，这里补一次。
  if (unreadBadge) unreadBadge.refresh();
  return mainWindow;
}

async function loadMain() {
  mainErrorShown = false;
  await ensureMainWindow();
  const initialPath = pendingNotificationPath || config.startPath;
  pendingNotificationPath = '';
  try {
    await mainWindow.loadURL(`${config.baseUrl}${initialPath}`);
  } catch (err) {
    if (!mainErrorShown) showMainError(readableLoadError('ERR_FAILED', err.message));
  }
}

function showMainError(message) {
  if (!hasMainWindow()) return;
  if (mainErrorShown) return;
  mainErrorShown = true;
  const detail = message || '页面加载失败，请检查网络后重试。';
  warn('主窗口加载失败：', detail);
  mainWindow.loadFile(rendererPath('error', 'index.html'), {
    query: { message: detail },
  }).catch((err) => warn('错误页加载失败：', err.message));
  showMainWindow();
}

function showMainWindow() {
  if (!hasMainWindow()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.setSkipTaskbar(false);
  mainWindow.show();
  mainWindow.focus();
  mainWindow.flashFrame(false);
  closeSplash();
}

function hideToTray() {
  if (hasMainWindow()) {
    mainWindow.setSkipTaskbar(true);
    mainWindow.hide();
    return;
  }
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.hide();
  }
}

function showMain(pathValue) {
  log('显示主窗口', { path: pathValue || null });
  if (!hasMainWindow()) {
    if (pathValue && typeof pathValue === 'string' && pathValue.startsWith('/')) {
      pendingNotificationPath = pathValue;
    }
    if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.show();
      splashWindow.focus();
    } else {
      restartAcceleration('show');
    }
    return;
  }

  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.setSkipTaskbar(false);
  mainWindow.show();
  mainWindow.focus();
  try { app.focus({ steal: true }); } catch (_) { /* ignore */ }
  mainWindow.flashFrame(false);

  if (pathValue && typeof pathValue === 'string' && pathValue.startsWith('/')) {
    const current = mainWindow.webContents.getURL();
    if (isInternalUrl(current)) {
      const safePath = JSON.stringify(pathValue);
      mainWindow.webContents.executeJavaScript(
        `(() => { try { history.pushState({}, '', ${safePath}); window.dispatchEvent(new PopStateEvent('popstate')); } catch (_) { location.href = ${safePath}; } })()`,
      ).catch(() => {
        mainWindow.loadURL(`${config.baseUrl}${pathValue}`).catch(() => {});
      });
    } else if (current.startsWith('file:')) {
      mainWindow.loadURL(`${config.baseUrl}${pathValue}`).catch(() => {});
    } else {
      mainWindow.loadURL(`${config.baseUrl}${pathValue}`).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// 退出
// ---------------------------------------------------------------------------

async function requestQuit(source) {
  if (isQuitting || quitDialogOpen) return;
  const preference = store.getClosePreference();
  log('退出请求', { source, preference });

  if (source === 'tray' && !preference.ask) {
    log('按记忆静默退出');
    quitApp();
    return;
  }
  if (source === 'window' && !preference.ask) {
    log('按记忆静默关闭', preference.action);
    if (preference.action === 'quit') quitApp();
    else hideToTray();
    return;
  }

  quitDialogOpen = true;
  try {
    const parent = hasMainWindow() && mainWindow.isVisible()
      ? mainWindow
      : (splashWindow && !splashWindow.isDestroyed() && splashWindow.isVisible() ? splashWindow : null);
    const options = {
      type: 'question',
      title: `退出${APP_NAME}`,
      message: `退出${APP_NAME}`,
      detail: '你可以最小化到系统托盘继续接收消息，或完全退出应用。',
      buttons: ['最小化到托盘', `退出${APP_NAME}`],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      checkboxLabel: '不再询问',
      checkboxChecked: false,
    };
    const result = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);

    if (result.checkboxChecked) {
      store.setClosePreference(false, result.response === 1 ? 'quit' : 'tray');
    }
    log('退出确认结果', {
      response: result.response,
      checkboxChecked: result.checkboxChecked,
      preference: store.getClosePreference(),
    });
    if (result.response === 1) quitApp();
    else hideToTray();
  } finally {
    quitDialogOpen = false;
  }
}

function cleanup() {
  log('cleanup 开始');
  if (windowStateTimer) {
    clearTimeout(windowStateTimer);
    windowStateTimer = null;
  }
  if (clientUpdates) {
    try { clientUpdates.destroy(); } catch (err) { warn('清理更新控制器失败：', err.message); }
    clientUpdates = null;
  }
  siteUpdates = null;
  if (bridgeWindows) {
    try { bridgeWindows.closeAll(); } catch (err) { warn('关闭桥接窗口失败：', err.message); }
    bridgeWindows = null;
  }
  if (tuner) {
    try { tuner.stop(); } catch (err) { warn('停止测速/代理失败：', err.message); }
    tuner = null;
  }
  if (notifications) {
    try { notifications.clearAll(); } catch (_) { /* ignore */ }
    notifications = null;
  }
  unreadBadge = null;
  // 托盘图标故意留到 will-quit 再销毁：只要进程还活着，托盘就还在，
  // 不会出现“图标没了但任务管理器里还在跑”的不一致状态。
  log('cleanup 完成');
}

function destroyTray() {
  if (!tray) return;
  try { tray.destroy(); } catch (_) { /* ignore */ }
  tray = null;
}

function quitApp() {
  if (isQuitting) return;
  log('quitApp 开始');
  isQuitting = true;
  cleanup();
  // 关键：不能在 BrowserWindow 的 close 事件栈内同步调用 app.quit()。
  // 此时窗口的 close 处理还没返回，Electron 会卡在“窗口已关闭但应用不退出”
  // 的半退出状态：主进程和 GPU 进程一直留着。放到下一轮事件循环，
  // 让 close 事件先返回，再走完整的 before-quit → will-quit。
  setImmediate(() => {
    log('调用 app.quit');
    try { app.quit(); } catch (_) { process.exit(0); }
    log('app.quit 返回');
    // 兜底：极少数情况下 Electron 仍可能卡在退出流程。这里不再无限等待，
    // 8 秒后强制结束，避免又留下“没有窗口、没有托盘、进程还在”的僵尸实例。
    quitWatchdog = setTimeout(() => {
      if (!isQuitting) return;
      warn('退出超时，强制结束进程');
      try { app.exit(0); } catch (_) { process.exit(0); }
    }, 8000);
    quitWatchdog.unref?.();
  });
}

// ---------------------------------------------------------------------------
// 启动流程
// ---------------------------------------------------------------------------

async function runStartupFlow(reason) {
  if (startupPromise) return startupPromise;

  const promise = (async () => {
    await ensureSplash();
    sendSplash('splash:reset');
    setSplashProgress(0, 1);
    if (tray) tray.setRescanEnabled(false);

    try {
      const { outcome } = await tuner.scan({
        reason,
        onProgress: (data) => {
          if (!data) return;
          if (data.phase === 'jitter') {
            sendSplash('splash:progress', {
              phase: 'jitter',
              completed: data.completed,
              total: data.total,
              best: data.best,
            });
            return;
          }
          setSplashProgress(data.completed, data.total);
          const best = data.best
            ? { ip: data.best.ip, ttfbMs: data.best.ttfbMs, tcpMs: data.best.tcpMs }
            : null;
          sendSplash('splash:progress', {
            completed: data.completed,
            total: data.total,
            best,
          });
          if (SMOKE && !smokeSplashCaptured && data.completed >= 2) {
            smokeSplashCaptured = true;
            setTimeout(() => {
              if (!splashWindow || splashWindow.isDestroyed()) return;
              splashWindow.webContents.capturePage().then((image) => {
                fs.mkdirSync(SMOKE_OUT, { recursive: true });
                fs.writeFileSync(path.join(SMOKE_OUT, 'smoke-splash.png'), image.toPNG());
              }).catch(() => {});
            }, 60);
          }
        },
      });

      if (!outcome || !outcome.best) {
        const reasonText = outcome && outcome.reason === 'all-nodes-failed'
          ? '无法连接任何加速节点，请检查网络后重试。'
          : '测速未找到可用节点，请检查网络后重试。';
        throw new Error(reasonText);
      }

      clearSplashProgress();
      sendSplash('splash:status', {
        phase: 'applying',
        text: `已选最优节点 ${outcome.best.ip} — ${outcome.best.ttfbMs}ms`,
      });
      await tuner.applyToSession();
      if (siteAssets) void siteAssets.start();

      sendSplash('splash:status', { phase: 'loading', text: '正在加载网页…' });
      await ensureMainWindow();
      await loadMain();
      showMainWindow();
    } catch (err) {
      clearSplashProgress();
      const message = err && err.message ? err.message : '启动失败，请稍后重试。';
      warn('启动测速失败：', message);
      sendSplash('splash:error', { message });
      if (SMOKE) {
        try {
          await new Promise((resolve) => setTimeout(resolve, 500));
          if (splashWindow && !splashWindow.isDestroyed()) {
            const image = await splashWindow.webContents.capturePage();
            fs.mkdirSync(SMOKE_OUT, { recursive: true });
            fs.writeFileSync(path.join(SMOKE_OUT, 'smoke-error.png'), image.toPNG());
          }
        } catch (_) { /* ignore */ }
        finishSmoke(false, { error: message });
      }
    } finally {
      if (tray) tray.setRescanEnabled(true);
    }
  })();

  startupPromise = promise;
  promise.catch(() => {}).finally(() => {
    if (startupPromise === promise) startupPromise = null;
  });
  return promise;
}

async function restartAcceleration(reason) {
  if (startupPromise) return startupPromise;
  if (hasMainWindow() && mainWindow.isVisible()) hideToTray();
  return runStartupFlow(reason || 'manual');
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function isMainSender(event) {
  return Boolean(
    mainWindow
    && !mainWindow.isDestroyed()
    && event.sender === mainWindow.webContents,
  );
}

function setupIpc() {
  ipcMain.on('splash:ready', () => {
    if (!startupPromise) runStartupFlow('startup');
  });
  ipcMain.on('splash:retry', () => {
    restartAcceleration('retry');
  });
  ipcMain.on('splash:quit', () => {
    quitApp();
  });
  ipcMain.on('main:retry', () => {
    restartAcceleration('retry');
  });
  ipcMain.on('main:quit', () => {
    quitApp();
  });
  ipcMain.on('qiniao:notify', (event, payload) => {
    if (!isMainSender(event)) return;
    if (notifications) notifications.show(payload);
  });
  ipcMain.on('qiniao:unread', (event, count) => {
    if (!isMainSender(event)) return;
    if (notifications) notifications.setUnread(count);
  });
  ipcMain.on('qiniao:page-log', (event, message) => {
    if (!isMainSender(event)) return;
    log('页面：', message);
  });
  // v76：站点 build 变化 → 询问是否刷新（或按已保存的 auto 策略静默刷新）
  ipcMain.on('qiniao:site-update', (event, detail) => {
    if (!isMainSender(event)) return;
    if (siteUpdates) void siteUpdates.handle(detail);
  });
  // v76：页面把 /api/site/download 的 JSON 递上来 → 主进程比较版本并决定是否提示
  ipcMain.on('qiniao:client-update-check', (event, payload) => {
    if (!isMainSender(event)) return;
    if (clientUpdates) void clientUpdates.check(payload);
  });
}

// ---------------------------------------------------------------------------
// 冒烟测试
// ---------------------------------------------------------------------------

function smokeOutputPath(name) {
  fs.mkdirSync(SMOKE_OUT, { recursive: true });
  return path.join(SMOKE_OUT, name);
}

async function finishSmoke(ok, details) {
  if (!SMOKE || smokeDone) return;
  smokeDone = true;
  const result = {
    ok,
    at: new Date().toISOString(),
    ...details,
  };
  try {
    fs.mkdirSync(SMOKE_OUT, { recursive: true });
    fs.writeFileSync(smokeOutputPath('smoke-result.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  } catch (err) {
    warn('写入冒烟结果失败：', err.message);
  }
  console.log(`SMOKE_RESULT ${JSON.stringify(result)}`);
  setTimeout(() => quitApp(), 400);
}

async function runSmokeCheck() {
  if (!SMOKE || smokeDone || !hasMainWindow()) return;
  try {
    // v76：客户端更新检查在页面加载后约 4s 才开始；留足时间再读一次注入桥
    // features，否则冒烟会误报「注入没装」（siteUpdateWatcher 在 document-start 就有，
    // clientUpdate 要等第一次 /api/site/download 完成）。
    await new Promise((resolve) => setTimeout(resolve, 8000));
    const title = await mainWindow.webContents.executeJavaScript('document.title');
    const bridge = await mainWindow.webContents.executeJavaScript('window.__QN_BRIDGE__ && window.__QN_BRIDGE__.version');
    const bridgeFeatures = await mainWindow.webContents.executeJavaScript(
      '(window.__QN_BRIDGE__ && window.__QN_BRIDGE__.features) || null',
    );
    const image = await mainWindow.webContents.capturePage();
    const file = smokeOutputPath('smoke-main.png');
    fs.writeFileSync(file, image.toPNG());

    // 验证 WebSocket 注入 → IPC → 系统 Toast 的完整链路。
    mainWindow.hide();
    await new Promise((resolve) => setTimeout(resolve, 250));
    await mainWindow.webContents.executeJavaScript(`(() => {
      const socket = new WebSocket('wss://qiniao.us.ci/ws');
      socket.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({
          op: 'message',
          id: 'smoke-' + Date.now(),
          from: 'smoke-user',
          from_name: '通知自测',
          envelope: { type: 'text', body: 'Windows Toast 注入链路自测' }
        })
      }));
      setTimeout(() => { try { socket.close(); } catch (_) {} }, 120);
      return true;
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 1200));

    finishSmoke(true, {
      title,
      bridge: bridge || null,
      bridgeFeatures,
      url: mainWindow.webContents.getURL(),
      screenshot: file,
      node: tuner ? tuner.currentIp : null,
      proxyPort: tuner && tuner.proxy ? tuner.proxy.port : 0,
      notification: notifications ? notifications.lastResult : null,
      tray: Boolean(tray),
      identity: {
        name: APP_NAME,
        version: app.getVersion(),
        edition: EDITION,
        appId: APP_ID,
        updatePlatform: UPDATE_PLATFORM,
        userData: app.getPath('userData'),
        arch: process.arch,
        electron: process.versions.electron,
        packaged: app.isPackaged,
      },
    });
  } catch (err) {
    finishSmoke(false, { error: err && err.message ? err.message : String(err) });
  }
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 桥接窗口自测：
 *   - 主窗口保持在 /chat 不变，桥页在另一个 BrowserWindow 中打开；
 *   - 模拟桥接运行中的 beforeunload，确认 Electron 的关闭拦截能被原生确认放行。
 */
async function runBridgeWindowTest() {
  if (!TEST_BRIDGE || !hasMainWindow() || !bridgeWindows) return;
  const result = { ok: false, at: new Date().toISOString() };
  try {
    const mainBefore = mainWindow.webContents.getURL();
    const target = `${config.baseUrl}/bridge/smoke-bot`;
    const win = openBridgeWindow(target);
    if (!win) throw new Error('未创建桥接窗口');

    await delay(2500);
    const bridgeUrl = win.webContents.getURL();
    const separate = win !== mainWindow && !win.isDestroyed()
      && mainWindow.webContents.getURL() === mainBefore;
    const image = await win.webContents.capturePage();
    const screenshot = smokeOutputPath('bridge-window.png');
    fs.writeFileSync(screenshot, image.toPNG());

    // 模拟 bridge.js 在桥接运行中挂上的 beforeunload 拦截。
    await win.webContents.executeJavaScript(`(() => {
      window.addEventListener('beforeunload', (event) => {
        event.preventDefault();
        event.returnValue = 'bridge-running';
        return 'bridge-running';
      });
      return true;
    })()`);

    const closed = new Promise((resolve) => {
      if (win.isDestroyed()) {
        resolve(true);
        return;
      }
      win.once('closed', () => resolve(true));
    });
    win.close();
    const didClose = await Promise.race([closed, delay(3000).then(() => false)]);

    result.ok = separate && didClose && bridgeWindows.count() === 0;
    Object.assign(result, {
      mainBefore,
      mainAfter: mainWindow.webContents.getURL(),
      bridgeUrl,
      separate,
      didClose,
      count: bridgeWindows.count(),
      screenshot,
    });
  } catch (err) {
    result.error = err && err.message ? err.message : String(err);
  }

  try {
    fs.mkdirSync(SMOKE_OUT, { recursive: true });
    fs.writeFileSync(
      smokeOutputPath('bridge-smoke.json'),
      `${JSON.stringify(result, null, 2)}\n`,
      'utf8',
    );
  } catch (err) {
    warn('写入桥接窗口自测结果失败：', err.message);
  }
  console.log(`BRIDGE_SMOKE_RESULT ${JSON.stringify(result)}`);
  setTimeout(() => quitApp(), 400);
}

async function bootstrap() {
  try {
    repairTaskbarShortcutIdentity();
    configureDevelopmentToastShortcut();
    config = loadConfig();
    store = new Store();
    ses = session.fromPartition(PARTITION);
    configureSession();
    siteAssets = new SiteAssetsCache({
      baseUrl: config.baseUrl,
      cacheDir: path.join(app.getPath('userData'), 'site-assets'),
      embeddedDir: assetPath('site-assets'),
      logger: console,
    });
    try {
      if (!siteAssets.installProtocol(ses)) warn('当前 Electron Session 不支持站点资源缓存路由');
    } catch (err) {
      warn('安装站点资源缓存路由失败：', err && err.message);
    }

    Menu.setApplicationMenu(null);
    setupIpc();

    // v76：站点刷新询问 + 客户端自动更新（Windows 平台）
    siteUpdates = createSiteUpdateController({
      getMainWindow: () => mainWindow,
      getStore: () => store,
      syncSiteAssets: () => siteAssets ? siteAssets.syncLatest() : Promise.resolve({ ok: false }),
      logger: console,
    });
    clientUpdates = createClientUpdateController({
      platform: UPDATE_PLATFORM,
      getMainWindow: () => mainWindow,
      getStore: () => store,
      getSession: () => ses,
      quitApp,
      logger: console,
    });

    unreadBadge = new UnreadBadgeController({
      getTray: getTrayController,
      getMainWindow: () => mainWindow,
      overlayIconPath: assetPath('overlay-unread.png'),
      createImage: (iconPath) => nativeImage.createFromPath(iconPath),
      supportsTaskbarOverlay: WINDOWS_7_OR_LATER,
      logger: console,
    });
    notifications = new NotificationBus({
      iconPath: assetPath('icon.ico'),
      getMainWindow: () => mainWindow,
      getTray: getTrayController,
      showMain,
      onUnread: (count) => {
        if (unreadBadge) unreadBadge.setUnread(count);
      },
    });

    bridgeWindows = new BridgeWindowManager({
      iconPath: assetPath('icon.ico'),
      applyWindowIdentity: applyTaskbarIdentity,
      logger: console,
      isInternalUrl,
      isBridgeUrl,
      showMainUrl,
      openExternal: openExternalSafe,
      autoConfirmClose: TEST_BRIDGE,
    });

    tuner = new Tuner({
      config,
      store,
      session: ses,
      logger: console,
      onNodeUnusable: (ip) => {
        warn(`当前优选节点不可用，后续请求回退系统解析：${ip}`);
      },
    });

    tray = new TrayController({
      iconPath: assetPath('tray.png'),
      unreadIconPath: assetPath('tray-unread.png'),
      fallbackIconPath: assetPath('icon.ico'),
      onShow: () => showMain(),
      onRescan: () => restartAcceleration('tray'),
      onQuit: (source) => requestQuit(source),
      logger: console,
    });
    tray.create();
    // tray 在 notifications 之后创建：补应用一次当前未读数（含启动时尚未创建的窗口）。
    if (unreadBadge) unreadBadge.refresh();

    await runStartupFlow('startup');
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    warn('应用启动失败：', message);
    if (SMOKE) finishSmoke(false, { error: message });
    else {
      dialog.showErrorBox(`${APP_NAME}启动失败`, message);
      quitApp();
    }
  }
}

function pathFromArgs(argv) {
  if (!Array.isArray(argv)) return '';
  for (const value of argv) {
    if (typeof value !== 'string' || !value.startsWith('/')) continue;
    if (/^\/(?:chat|settings|bots|bugs|suggestions|user|groups)(?:\/|$)/.test(value)) return value;
  }
  return '';
}

const initialArgPath = pathFromArgs(process.argv);
if (initialArgPath) pendingNotificationPath = initialArgPath;
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // second-instance is emitted in the lock-holding process. Do not leave the
  // losing Electron process alive long enough to initialize default_app.asar.
  app.exit(0);
} else {
  app.on('second-instance', (_event, argv, workingDirectory) => {
    log('第二实例启动，唤醒已有实例', { argv, workingDirectory });
    const pathValue = pathFromArgs(argv);
    // A Toast activation without a route is still a request to reveal the app;
    // avoid triggering a fresh acceleration/startup cycle when it is already up.
    if (pathValue) showMain(pathValue);
    else if (hasMainWindow()) showMain();
    else if (startupPromise) {
      if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.show();
        splashWindow.focus();
      }
    } else {
      showMain(config?.startPath || '/chat');
    }
  });

  app.on('activate', () => {
    showMain();
  });

  app.on('window-all-closed', () => {
    // 托盘常驻：关闭所有窗口不退出应用。
    log('window-all-closed', { isQuitting });
  });

  app.on('before-quit', () => {
    log('before-quit', { isQuitting });
    if (!isQuitting) {
      isQuitting = true;
      cleanup();
    }
  });

  app.on('will-quit', () => {
    log('will-quit');
    if (quitWatchdog) {
      clearTimeout(quitWatchdog);
      quitWatchdog = null;
    }
    destroyTray();
    cleanup();
  });

  app.whenReady().then(bootstrap).catch((err) => {
    console.error('[qiniao] whenReady 失败：', err);
    app.quit();
  });
}

process.on('uncaughtException', (err) => {
  console.error('[qiniao] uncaughtException：', err);
});

process.on('unhandledRejection', (err) => {
  console.error('[qiniao] unhandledRejection：', err);
});
