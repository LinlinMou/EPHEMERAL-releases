'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const {
  app,
  BrowserWindow,
  Menu,
  ipcMain,
  dialog,
  clipboard,
  shell,
  screen,
  nativeImage,
} = require('electron');

const {
  APP_NAME,
  APP_ID,
  UI_TICK_MS,
  REPORT_INTERVAL_MS,
  WINDOW,
  DEFAULT_FORWARD_PORT,
} = require('./constants');
const { VERSION, assetPath, rendererPath, preloadPath, runDir } = require('./paths');
const { BridgeStore, normalizeCloseBehavior } = require('./store');
const { TrayController } = require('./tray');
const { applyAutoLaunch, readAutoLaunch } = require('./autostart');
const { registerProtocolClient } = require('./protocolRegistry');
const { applyWindowTaskbarIdentity } = require('./taskbarIdentity');
const { Reporter } = require('./reporter');
const { postJson } = require('./httpClient');
const { Accelerator } = require('./accel/accelerator');
const { createUpdater } = require('./updater');
const {
  detectInstallKind,
  findUninstaller,
  buildUninstallPlan,
  buildCleanupScript,
  kindLabel,
} = require('./uninstall');
const { RelayManager } = require('../shared/relay');
const { buildReport, LogRing } = require('../shared/report');
const protocol = require('../shared/protocol');
const { STATES } = require('../shared/linkState');
const { runSmoke } = require('./smoke');

const SMOKE = process.argv.includes('--smoke');
const START_HIDDEN = process.argv.includes('--hidden');

let store = null;
let mainWindow = null;
let tray = null;
let relay = null;
let reporter = null;
let updater = null;
let logRing = null;
let accelerator = null;
let isQuitting = false;
let pairingInFlight = false;
let pendingDeepLink = null;
let smokeRunning = false;
let tickTimer = null;
let windowBoundsTimer = null;
let startedAt = Date.now();
let lastAccelState = 'idle';
let lastAccelIp = null;
let installKindCache = null;

const CLOSE_BEHAVIOR_LABELS = {
  ask: '每次询问',
  tray: '隐藏到托盘',
  quit: '退出栖鸟桥',
};

function closeBehaviorLabel(behavior) {
  return CLOSE_BEHAVIOR_LABELS[normalizeCloseBehavior(behavior)] || CLOSE_BEHAVIOR_LABELS.ask;
}

/** 便携版真实 exe（portable 目标会把原始路径放进环境变量）。 */
function resolvedExePath() {
  const portable = process.env.PORTABLE_EXECUTABLE_FILE;
  if (portable && portable.trim()) return portable.trim();
  return process.execPath;
}

function installKind() {
  if (installKindCache) return installKindCache;
  const exePath = resolvedExePath();
  installKindCache = detectInstallKind({
    platform: process.platform,
    env: process.env,
    exePath,
    appDir: process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(exePath),
    readdir: (dir) => fs.readdirSync(dir),
  });
  return installKindCache;
}

/** 界面展示用：未打包的开发运行单独标出，避免误显示成便携版。 */
function uiInstallKind() {
  if (!app.isPackaged) return 'dev';
  return installKind();
}

/**
 * 把窗口的任务栏名称/图标显式写成应用身份，避免 Explorer 被旧快捷方式或
 * 缓存带偏成 Electron 默认图标。失败只告警，不阻断窗口创建与启动。
 */
function applyTaskbarIdentity(win) {
  if (process.platform !== 'win32') return;
  try {
    applyWindowTaskbarIdentity(win, {
      appId: APP_ID,
      displayName: APP_NAME,
      iconPath: assetPath('icon.ico'),
      // 便携版使用 PORTABLE_EXECUTABLE_FILE（原始 exe），安装版使用当前 exe；
      // 开发模式由 electron.exe 以项目目录为参数启动。
      executable: resolvedExePath(),
      args: app.isPackaged ? [] : [path.resolve(__dirname, '..', '..')],
    });
  } catch (err) {
    console.warn('[bridge] 设置窗口任务栏身份失败：', err && err.message ? err.message : err);
  }
}

// Bind the development Electron process to a Start Menu shortcut carrying this app's AUMID.
function configureDevelopmentShortcut() {
  if (process.platform !== 'win32' || app.isPackaged) return;
  try {
    const shortcutPath = path.join(app.getPath('startMenu'), 'Programs', `${APP_NAME}.lnk`);
    const created = shell.writeShortcutLink(shortcutPath, 'create', {
      target: process.execPath,
      args: path.resolve(__dirname, '..', '..'),
      cwd: path.resolve(__dirname, '..', '..'),
      icon: assetPath('icon.ico'),
      description: APP_NAME,
      appUserModelId: APP_ID,
    });
    if (!created) throw new Error('writeShortcutLink returned false');
    console.log('[bridge] 已配置开发模式快捷方式：', shortcutPath);
  } catch (err) {
    console.warn('[bridge] 配置开发模式快捷方式失败：', err && err.message ? err.message : err);
  }
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function platformName() {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'linux') return 'linux';
  if (process.platform === 'darwin') return 'macos';
  return process.platform;
}

function deviceName() {
  try {
    return os.hostname() || 'QiNiao-Device';
  } catch (_) {
    return 'QiNiao-Device';
  }
}

function hasWindow() {
  return Boolean(mainWindow && !mainWindow.isDestroyed());
}

function runOutputDir() {
  return runDir();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------

/** 只记事件与计数，绝不记录 token / 配对码 / 帧内容（契约 §2.5）。 */
function addLog(level, message) {
  const entry = logRing
    ? logRing.add(level, message)
    : { t: Date.now(), level, msg: String(message) };
  console.log(`[bridge][${entry.level}] ${entry.msg}`);
  if (hasWindow()) {
    try {
      mainWindow.webContents.send('bridge:log', entry);
    } catch (_) {
      /* ignore */
    }
  }
  return entry;
}

/** 记日志并触发一次状态上报（状态变化立即上报）。 */
function emitLog(level, message) {
  const entry = addLog(level, message);
  if (reporter) reporter.markDirty();
  return entry;
}

// ---------------------------------------------------------------------------
// 状态快照 / UI
// ---------------------------------------------------------------------------

function emptySnapshot() {
  const manual = store ? store.getManual() : null;
  const manualOn = Boolean(manual && manual.enabled);
  const mode = manualOn ? manual.mode : (store ? store.getMode() : protocol.DEFAULT_MODE);
  const forward = manualOn
    ? { host: manual.forward.host, port: manual.forward.port, peerToken: '' }
    : (store ? store.getForwardConfig() : { host: '127.0.0.1', port: DEFAULT_FORWARD_PORT, peerToken: '' });
  const peerUrl = manualOn
    ? manual.peer.url
    : (store ? store.getAstrbotUrl() : protocol.DEFAULT_ASTRBOT_URL);
  const target = mode === 'forward'
    ? `${forward.host === 'all' ? '0.0.0.0' : forward.host}:${forward.port}`
    : peerUrl;
  return {
    mode,
    target,
    peer: null,
    links: {
      platform: {
        state: STATES.IDLE,
        retryInMs: null,
        lastError: null,
        url: manualOn ? manual.platform.url : '',
        remote: null,
      },
      astrbot: {
        state: STATES.IDLE,
        retryInMs: null,
        lastError: null,
        url: target,
        remote: null,
        listening: false,
        peer: null,
      },
    },
    counters: {
      from_peer_frames: 0,
      from_peer_bytes: 0,
      to_peer_frames: 0,
      to_peer_bytes: 0,
      dropped: 0,
      errors: 0,
    },
  };
}

function snapshot() {
  return relay ? relay.snapshot() : emptySnapshot();
}

/**
 * UI / IPC 能看到的直连配置视图（契约 §4）：
 * token 只以 tokenSet 布尔值出现，任何情况下都不回传明文（§2.2 token 只进不出）。
 */
function manualView() {
  const manual = store ? store.getManual() : {
    enabled: false,
    mode: protocol.DEFAULT_MODE,
    platform: { url: '', token: '', selfId: '' },
    peer: { url: '', token: '', selfId: '' },
    forward: { host: '127.0.0.1', port: DEFAULT_FORWARD_PORT, peerToken: '' },
  };
  return {
    enabled: manual.enabled,
    mode: manual.mode,
    platform: {
      url: manual.platform.url,
      tokenSet: Boolean(manual.platform.token),
      selfId: manual.platform.selfId,
    },
    peer: {
      url: manual.peer.url,
      tokenSet: Boolean(manual.peer.token),
      selfId: manual.peer.selfId,
    },
    forward: {
      host: manual.forward.host,
      port: manual.forward.port,
      peerTokenSet: Boolean(manual.forward.peerToken),
    },
  };
}

function buildUiState(includeLogs = false) {
  const pair = store ? store.getPairing() : null;
  const manual = store ? store.getManual() : null;
  const manualOn = Boolean(manual && manual.enabled);
  const snap = snapshot();
  // 直连优先（契约 §2.1）：manual 开启时展示手填方向与地址，否则沿用配对信息。
  const mode = manualOn
    ? manual.mode
    : (pair ? pair.mode : (store ? store.getMode() : protocol.DEFAULT_MODE));
  const forward = manualOn
    ? { host: manual.forward.host, port: manual.forward.port, peerToken: '' }
    : (pair
      ? { host: pair.listenHost, port: pair.listenPort, peerToken: pair.peerToken }
      : (store ? store.getForwardConfig() : { host: '127.0.0.1', port: DEFAULT_FORWARD_PORT, peerToken: '' }));
  const forwardTarget = `${forward.host === 'all' ? '0.0.0.0' : forward.host}:${forward.port}`;
  const manualPeerUrl = manual ? manual.peer.url : '';
  const peerUrl = manualOn ? manualPeerUrl : (store ? store.getAstrbotUrl() : protocol.DEFAULT_ASTRBOT_URL);
  const target = mode === 'forward' ? forwardTarget : peerUrl;
  const platformUrl = manualOn ? manual.platform.url : (pair ? pair.gatewayUrl : '');
  const state = {
    version: VERSION,
    platform: platformName(),
    deviceName: pair ? pair.deviceName : deviceName(),
    paired: Boolean(pair),
    mode,
    peer: snap.peer || null,
    target: snap.target || target,
    forward,
    manual: manualView(),
    pair: pair
      ? {
        botId: pair.botId,
        botName: pair.botName,
        agentId: pair.agentId,
        base: pair.base,
        gatewayUrl: pair.gatewayUrl,
        astrbotUrl: pair.astrbotUrl,
        mode: pair.mode,
      }
      : null,
    astrbotUrl: peerUrl,
    links: {
      platform: {
        state: snap.links.platform.state,
        retryInMs: snap.links.platform.retryInMs,
        lastError: snap.links.platform.lastError,
        remote: snap.links.platform.remote,
        url: platformUrl,
      },
      astrbot: {
        state: snap.links.astrbot.state,
        retryInMs: snap.links.astrbot.retryInMs,
        lastError: snap.links.astrbot.lastError,
        target: snap.links.astrbot.url || target,
        listening: snap.links.astrbot.listening === true,
        peer: snap.links.astrbot.peer || null,
      },
    },
    counters: { ...snap.counters },
    dropped: snap.dropped || null,
    accel: accelerator ? accelerator.status() : { enabled: true, state: 'idle', ip: null, ttfbMs: null },
    autoLaunch: store ? readAutoLaunch(store.getAutoLaunch()) : false,
    closeBehavior: store ? store.getCloseBehavior() : 'ask',
    installKind: uiInstallKind(),
    dataDir: app.getPath('userData'),
    busy: pairingInFlight,
  };
  if (includeLogs && logRing) state.logs = logRing.snapshot();
  return state;
}

function broadcastState(extra = {}) {
  if (!hasWindow()) return;
  try {
    mainWindow.webContents.send('bridge:state', { ...buildUiState(false), ...extra });
  } catch (_) {
    /* ignore */
  }
}

function updateTray() {
  if (!tray) return;
  const snap = snapshot();
  const manual = store ? store.getManual() : null;
  tray.setStatus({
    // 直连模式也算「已配置」，托盘菜单不应再提示去配对。
    paired: Boolean(store && store.getPairing()) || Boolean(manual && manual.enabled),
    mode: snap.mode,
    platformState: snap.links.platform.state,
    astrbotState: snap.links.astrbot.state,
    autoLaunch: store ? readAutoLaunch(store.getAutoLaunch()) : false,
  });
}

// ---------------------------------------------------------------------------
// 中继
// ---------------------------------------------------------------------------

function onRelayRevoked() {
  if (!store) return;
  const manual = store.getManual();
  if (manual.enabled) {
    // 直连模式没有配对可清：4401 只可能来自手填 token，提示重填，避免误删配对信息。
    emitLog('error', '直连模式平台鉴权失败（4401），请检查平台 token');
    if (relay) relay.stop();
    if (reporter) reporter.resetUnauthorized();
    updateTray();
    broadcastState({ notice: { level: 'error', text: '直连模式平台鉴权失败，请检查平台 token' } });
    showWindow();
    return;
  }
  if (!store.getPairing()) return;
  emitLog('error', '平台鉴权失败（4401），本地 token 已清除，请重新配对');
  store.clearToken();
  store.clearPairing();
  if (relay) relay.stop();
  if (reporter) reporter.resetUnauthorized();
  updateTray();
  broadcastState({ notice: { level: 'error', text: '配对已失效，请重新配对' } });
  showWindow();
}

function createAccelerator() {
  accelerator = new Accelerator({
    configFile: assetPath('config.json'),
    nodesFile: assetPath('cf-nodes.txt'),
    logger: console,
    store,
    enabled: store.getAccelEnabled(),
  });
  accelerator.on('status', (status) => {
    const applied = status.state === 'applied' && Boolean(status.ip);
    if (relay) {
      const hasLookup = typeof relay.config.lookup === 'function';
      if (applied && !hasLookup) relay.setLookup(accelerator.getLookup());
      else if (!applied && hasLookup) relay.setLookup(null);
    }
    if (applied && status.ip !== lastAccelIp) {
      lastAccelIp = status.ip;
      emitLog('info', `CF 加速已启用：${status.ip} · ${status.ttfbMs}ms`);
    } else if (!applied && lastAccelState === 'applied') {
      emitLog('warn', `CF 加速已回退系统 DNS${status.lastError ? `：${status.lastError}` : ''}`);
    }
    lastAccelState = status.state;
    broadcastState();
    updateTray();
  });
  return accelerator;
}

/** 平台腿状态变化时：成功清零失败计数；连续失败则回退系统 DNS（契约 §11.5）。 */
function onPlatformStateChange(snap) {
  if (!accelerator || !snap || !snap.links) return;
  const platformState = snap.links.platform.state;
  if (platformState === STATES.OPEN) {
    accelerator.markPlatformSuccess();
    return;
  }
  if (platformState !== STATES.RETRYING) return;
  const manual = store ? store.getManual() : null;
  if (!store || (!store.getPairing() && !(manual && manual.enabled))) return;
  if (accelerator.markPlatformFailure()) {
    addLog('warn', 'CF 加速节点连续失败，已回退系统 DNS');
    if (relay) relay.setLookup(null);
    broadcastState();
  }
}

function wireRelay(manager) {
  manager.on('state', (snap) => {
    if (reporter) reporter.markDirty();
    updateTray();
    broadcastState();
    onPlatformStateChange(snap);
  });
  manager.on('log', (entry) => {
    emitLog(entry.level, entry.msg);
  });
  manager.on('revoked', () => onRelayRevoked());
  manager.on('blocked', ({ leg }) => {
    if (leg === 'platform') {
      addLog('error', '平台链路已停止：同一 Bot 已有其它接入（页面桥接或另一个客户端）');
      if (hasWindow()) {
        mainWindow.webContents.send('bridge:state', {
          ...buildUiState(false),
          notice: { level: 'error', text: '同一 Bot 已有其它接入，平台链路不会自动重连' },
        });
      }
    } else {
      addLog('error', `对端链路已停止：${manager.snapshot().links.astrbot.lastError || '监听失败'}`);
    }
  });
  manager.on('peer', () => {
    if (reporter) reporter.markDirty();
    broadcastState();
  });
  manager.on('drop', () => {
    /* 计数在 manager 内部维护，无需逐帧刷新 UI */
  });
}

function ensureRelay() {
  if (relay) return relay;
  relay = new RelayManager({ logger: console });
  wireRelay(relay);
  return relay;
}

function startRelay() {
  const pair = store.getPairing();
  const token = store.getToken();
  const manual = store.getManual();
  // v1.4：manual.enabled 时不再要求配对（契约 §2.1「manual 优先」）。
  if (!manual.enabled && (!pair || !token)) return false;

  ensureRelay();
  const accelStatus = accelerator ? accelerator.status() : null;
  const lookup = accelStatus && accelStatus.state === 'applied' ? accelerator.getLookup() : null;
  relay.stop();

  if (manual.enabled) {
    const peerUrl = manual.mode === 'reverse'
      ? (manual.peer.url || (pair ? pair.astrbotUrl : '') || store.getAstrbotUrl())
      : '';
    const forwardHost = pair ? pair.listenHost : manual.forward.host;
    const forwardPort = pair ? pair.listenPort : manual.forward.port;
    const forwardToken = pair ? pair.peerToken : manual.forward.peerToken;
    if (!protocol.isValidGatewayUrl(manual.platform.url)) {
      emitLog('warn', '直连配置缺少有效的平台地址（ws:// 或 wss://），未建立连接');
      return false;
    }
    // 配对页先配置的 AstrBot URL 是刚配对后的默认 peer 地址；只有未填手动对端时才用回退链。
    if (manual.mode === 'reverse' && !protocol.isValidGatewayUrl(peerUrl)) {
      emitLog('warn', '直连配置缺少有效的对端地址（反向模式必填），未建立连接');
      return false;
    }
    // 直连模式完全按手填配置：配对信息只作为 selfId 的回退来源（契约 §2 字段语义表）。
    relay.configure({
      mode: manual.mode,
      platformUrl: manual.platform.url,
      /**
       * 对端地址：优先手填。**刚配对完对端腿还是空的**（用户还没在配置页填），这时回退到配对时
       * 记下的上游地址（默认 `ws://127.0.0.1:8780/ws`），让「配对成功就能连上」成立；
       * 用户在配置页填过对端地址之后完全按手填走。Android 侧同一套回退。
       */
      peerUrl: manual.mode === 'reverse'
        ? (manual.peer.url || (pair ? pair.astrbotUrl : '') || store.getAstrbotUrl())
        : '',
      astrbotUrl: manual.peer.url || (pair ? pair.astrbotUrl : '') || store.getAstrbotUrl(),
      listenHost: forwardHost,
      listenPort: forwardPort,
      // 反向腿的 Authorization 用 peer.token；正向监听的校验 token 用 forward.peerToken。
      peerToken: manual.mode === 'forward' ? forwardToken : manual.peer.token,
      botId: pair ? pair.botId : '',
      platformSelfId: manual.platform.selfId,
      platformToken: manual.platform.token,
      peerSelfId: manual.mode === 'reverse' ? manual.peer.selfId : '',
      token: '',
      lookup,
    });
    emitLog('info', `直连模式：平台 ${manual.platform.url}（selfId ${manual.platform.selfId || '未填'}）`);
    if (manual.mode === 'forward') {
      const host = forwardHost === 'all' ? '0.0.0.0' : forwardHost;
      emitLog('info', `正向监听 ${host}:${forwardPort}，等待对端（如 MaiBot）连入`);
    } else {
      emitLog('info', `反向连接对端：${manual.peer.url}（selfId ${manual.peer.selfId || '未填'}）`);
    }
    relay.start();
    if (accelerator) {
      accelerator.setEnabled(store.getAccelEnabled());
      accelerator.startFor(manual.platform.url, { reason: 'manual' }).catch((err) => {
        addLog('warn', `CF 加速启动失败：${err && err.message ? err.message : err}`);
      });
    }
    updateTray();
    broadcastState();
    return true;
  }

  relay.configure({
    mode: pair.mode,
    platformUrl: pair.gatewayUrl,
    astrbotUrl: pair.astrbotUrl || store.getAstrbotUrl(),
    listenHost: pair.listenHost,
    listenPort: pair.listenPort,
    // v1.3.x 的反向腿不带 Authorization；peerToken 只服务于正向监听，保持原行为。
    peerToken: pair.mode === 'forward' ? pair.peerToken : '',
    botId: pair.botId,
    token,
    lookup,
  });
  if (pair.mode === 'forward') {
    const host = pair.listenHost === 'all' ? '0.0.0.0' : pair.listenHost;
    emitLog('info', `正向监听 ${host}:${pair.listenPort}，等待对端（如 MaiBot）连入`);
  } else {
    emitLog('info', `反向连接 AstrBot：${pair.astrbotUrl || store.getAstrbotUrl()}`);
  }
  emitLog('info', `连接平台 ${pair.base}（Bot ${pair.botId}）`);
  relay.start();
  if (accelerator) {
    accelerator.setEnabled(store.getAccelEnabled());
    accelerator.startFor(pair.gatewayUrl, { reason: 'startup' }).catch((err) => {
      addLog('warn', `CF 加速启动失败：${err && err.message ? err.message : err}`);
    });
  }
  updateTray();
  broadcastState();
  return true;
}

function reconnect() {
  if (!store) return { ok: false, error: { message: '应用尚未就绪' } };
  const manual = store.getManual();
  if (!manual.enabled && !store.getPairing()) return { ok: false, error: { message: '尚未配对' } };
  emitLog('info', '手动重新连接');
  startRelay();
  return { ok: true };
}

/**
 * IPC `bridge:apply-manual` 与深链 `direct` 的唯一入口（契约 §4）：
 * 校验 → 写 store → 记日志（绝不含 token）→ 重连 → 广播 state。
 * 两条入口共用它，保证行为与错误码一致。
 */
function applyManualConfig(input = {}) {
  if (!store) {
    return { ok: false, error: { code: 'not_ready', message: '客户端正在启动' } };
  }
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const failure = (code, message) => ({ ok: false, error: { code, message } });

  // normalizeManual 对未知方向会省略 mode；这里先按原始值拒绝，避免静默回退成 reverse。
  if (raw.mode !== undefined && raw.mode !== null && String(raw.mode).trim() !== '') {
    const text = String(raw.mode).trim().toLowerCase();
    if (text !== 'reverse' && text !== 'forward') {
      return failure('mode_invalid', '方向只能是 reverse 或 forward');
    }
  }

  const patch = protocol.normalizeManual(raw);
  const current = store.getManual();
  const enabled = patch.enabled === undefined ? current.enabled : patch.enabled;
  const mode = patch.mode === undefined ? current.mode : patch.mode;
  const platform = { ...current.platform, ...(patch.platform || {}) };
  const peer = { ...current.peer, ...(patch.peer || {}) };
  const forward = { ...current.forward, ...(patch.forward || {}) };

  // 非法端口必须显式报错；normalizeManual 会丢弃 NaN，所以这里看原始入参。
  const rawForward = raw.forward && typeof raw.forward === 'object' ? raw.forward : null;
  if (rawForward && rawForward.port !== undefined && rawForward.port !== null && String(rawForward.port).trim() !== '') {
    const port = Math.trunc(Number(rawForward.port));
    if (!Number.isFinite(Number(rawForward.port)) || port < 1 || port > 65535) {
      return failure('port_invalid', '监听端口需为 1-65535 的整数');
    }
  }

  if (platform.url) {
    if (!protocol.isValidGatewayUrl(platform.url)) {
      return failure('platform_url_invalid', '平台地址必须是 ws:// 或 wss://');
    }
  } else if (enabled) {
    return failure('platform_url_invalid', '直连模式必须填写平台地址（ws:// 或 wss://）');
  }

  if (peer.url) {
    if (!protocol.isValidGatewayUrl(peer.url)) {
      return failure('peer_url_invalid', '对端地址必须是 ws:// 或 wss://');
    }
  } else if (enabled && mode === 'reverse') {
    return failure('peer_url_invalid', '反向模式必须填写对端地址（ws:// 或 wss://）');
  }

  if (mode === 'forward') {
    // 监听地址：all / 127.0.0.1 / 具体 IPv4（快速配置让用户填「桥的监听 IP」）
    if (!protocol.isValidListenHost(String(forward.host || '127.0.0.1'))) {
      return failure('listen_host_invalid', '监听地址需为 127.0.0.1、0.0.0.0 或具体 IPv4');
    }
    if (!Number.isInteger(forward.port) || forward.port < 1 || forward.port > 65535) {
      return failure('port_invalid', '监听端口需为 1-65535 的整数');
    }
    if (forward.host === 'all' && !forward.peerToken) {
      return failure('peer_token_required', '监听全部网卡（all）时必须设置对端 token');
    }
  }

  // 契约 §2.2：日志只写地址与 selfId，token 一律不落日志。
  const platformText = `${platform.url || '（未填）'}（selfId ${platform.selfId || '未填'}）`;
  const peerText = mode === 'forward'
    ? `监听 ${forward.host === 'all' ? '0.0.0.0' : forward.host}:${forward.port}`
    : `${peer.url || '（未填）'}（selfId ${peer.selfId || '未填'}）`;

  store.setManual(patch);
  emitLog('info', `已应用直连配置：平台 ${platformText} / 对端 ${peerText}`);

  if (enabled) {
    startRelay();
  } else if (store.getPairing() && store.getToken()) {
    // 关闭直连后若还有有效配对，立即回到配对模式。
    startRelay();
  } else if (relay) {
    relay.stop();
  }
  updateTray();
  broadcastState();
  return { ok: true, mode, enabled };
}

/** `bridge:clear-manual`：清空手填配置、enabled=false，断开并回到配对态（契约 §4）。 */
function clearManualConfig() {
  if (!store) return { ok: false, error: { message: '应用尚未就绪' } };
  store.clearManual();
  emitLog('info', '已清除直连配置，回到配对模式');
  if (store.getPairing() && store.getToken()) startRelay();
  else if (relay) relay.stop();
  updateTray();
  broadcastState({ notice: { level: 'info', text: '已清除直连配置' } });
  return { ok: true };
}

function setAstrbotUrl(raw) {
  const url = String(raw || '').trim();
  if (!protocol.isValidGatewayUrl(url)) {
    return { ok: false, error: { code: 'astrbot_url_invalid', message: '上游地址必须是 ws:// 或 wss:// 开头' } };
  }
  if (store.getManual().enabled) {
    // 兼容旧界面：直连模式下这个通道等价于修改对端腿地址，复用统一的校验/重连逻辑。
    return applyManualConfig({ peer: { url } });
  }
  store.setAstrbotUrl(url);
  emitLog('info', `上游地址已更新为 ${url}`);
  if (store.getMode() === 'reverse') startRelay();
  broadcastState();
  return { ok: true, url };
}

/** 切换方向 / 编辑对端字段后应用并重连（契约 §11.1：已配对后可切换）。 */
function applyConfig(input = {}) {
  const manual = store.getManual();
  if (manual.enabled) {
    // 兼容旧界面：直连模式下把既有表单映射到 manual 配置，避免出现「保存了但没生效」。
    // 旧表单看不到已保存的 manual.forward.peerToken，空值按「不改」处理，避免误清除。
    const forwardInput = input.forward && typeof input.forward === 'object' ? input.forward : {};
    const forwardPatch = {};
    if (forwardInput.host !== undefined) forwardPatch.host = forwardInput.host;
    if (forwardInput.port !== undefined) forwardPatch.port = forwardInput.port;
    if (forwardInput.peerToken) forwardPatch.peerToken = forwardInput.peerToken;
    return applyManualConfig({
      mode: input.mode,
      peer: { url: String(input.astrbotUrl || manual.peer.url || '').trim() },
      forward: forwardPatch,
    });
  }

  const pair = store.getPairing();
  if (!pair) return { ok: false, error: { code: 'not_paired', message: '请先配对' } };

  const mode = protocol.normalizeMode(input.mode);
  const astrbotUrl = String(input.astrbotUrl || pair.astrbotUrl || store.getAstrbotUrl()).trim();
  if (!protocol.isValidGatewayUrl(astrbotUrl)) {
    return { ok: false, error: { code: 'astrbot_url_invalid', message: '上游地址必须是 ws:// 或 wss:// 开头' } };
  }

  const forwardInput = input.forward && typeof input.forward === 'object' ? input.forward : {};
  const host = forwardInput.host === 'all' ? 'all' : '127.0.0.1';
  const port = Number(forwardInput.port);
  const peerToken = String(
    forwardInput.peerToken == null ? pair.peerToken : forwardInput.peerToken,
  ).trim();

  if (mode === 'forward') {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: { code: 'port_invalid', message: '监听端口需为 1-65535 的整数' } };
    }
    if (host === 'all' && !peerToken) {
      return { ok: false, error: { code: 'peer_token_required', message: '监听全部网卡（all）时必须设置对端 token' } };
    }
  }

  store.setMode(mode);
  store.setAstrbotUrl(astrbotUrl);
  store.setForwardConfig({
    host,
    port: mode === 'forward' ? port : pair.listenPort,
    peerToken,
  });
  emitLog('info', `方向已切换为${mode === 'forward' ? '正向（监听）' : '反向（拨出）'}，正在重连`);
  startRelay();
  broadcastState();
  return { ok: true, mode };
}

/** CF 加速开关（默认开，契约 §11.5）。 */
function setAccelEnabled(enabled) {
  const value = enabled === true;
  store.setAccelEnabled(value);
  if (accelerator) {
    accelerator.setEnabled(value);
    if (value) {
      const pair = store.getPairing();
      const manual = store.getManual();
      const target = manual.enabled ? manual.platform.url : (pair ? pair.gatewayUrl : '');
      if (target) {
        accelerator.startFor(target, { reason: 'manual' }).catch((err) => {
          addLog('warn', `CF 加速启动失败：${err && err.message ? err.message : err}`);
        });
      }
    } else if (relay) {
      relay.setLookup(null);
    }
  }
  emitLog('info', value ? '已开启 CF 加速' : '已关闭 CF 加速');
  updateTray();
  broadcastState();
  return { ok: true, enabled: value };
}

// ---------------------------------------------------------------------------
// 配对
// ---------------------------------------------------------------------------

function pairErrorMessage(errorCode, status, serverMessage) {
  if (errorCode === 'pair_code_invalid') return '配对码无效或已过期，请在桥页面重新获取';
  if (errorCode === 'rate_limited' || status === 429) return '操作过于频繁，请稍后再试';
  if (errorCode === 'bot_not_found') return 'Bot 不存在或已被删除';
  if (serverMessage) return serverMessage;
  return `配对失败（HTTP ${status}）`;
}

async function pairWithCode(input = {}) {
  const code = protocol.normalizeCode(input.code);
  const base = String(input.base || protocol.DEFAULT_BASE).trim();
  // 方向仅在首次配对时采用（契约 §11.2）：深链 mode 或客户端 UI 选择，之后以本地设置为准。
  const mode = protocol.normalizeMode(input.mode);
  const storedForward = store.getForwardConfig();
  const forwardInput = input.forward && typeof input.forward === 'object' ? input.forward : null;
  const forward = {
    host: forwardInput && forwardInput.host === 'all' ? 'all' : storedForward.host,
    port: forwardInput && Number.isFinite(Number(forwardInput.port))
      ? Math.trunc(Number(forwardInput.port))
      : storedForward.port,
    peerToken: String(
      forwardInput && forwardInput.peerToken != null ? forwardInput.peerToken : storedForward.peerToken,
    ).trim(),
  };
  if (!protocol.isValidCode(code)) {
    return {
      ok: false,
      error: { code: 'pair_code_invalid', message: '配对码格式不正确（应为 12 位，如 XXXX-XXXX-XXXX）' },
    };
  }
  if (!protocol.isAllowedBase(base)) {
    return {
      ok: false,
      error: { code: 'insecure_base', message: '平台地址不安全：生产环境必须使用 https（本机调试可用 http://127.0.0.1）' },
    };
  }
  if (mode === 'forward') {
    if (!Number.isInteger(forward.port) || forward.port < 1 || forward.port > 65535) {
      return { ok: false, error: { code: 'port_invalid', message: '监听端口需为 1-65535 的整数' } };
    }
    if (forward.host === 'all' && !forward.peerToken) {
      return { ok: false, error: { code: 'peer_token_required', message: '监听全部网卡（all）时必须设置对端 token' } };
    }
  }
  if (pairingInFlight) {
    return { ok: false, error: { code: 'busy', message: '正在配对，请稍候' } };
  }

  pairingInFlight = true;
  broadcastState();
  addLog('info', `开始配对（${input.source || 'manual'}）`);
  try {
    const target = `${base.replace(/\/+$/, '')}/api/bridge/pair/redeem`;
    let response;
    try {
      response = await fetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: protocol.formatCode(code),
          platform: platformName(),
          version: VERSION,
          device_name: deviceName(),
        }),
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      const message = `无法连接平台，请检查网络与平台地址（${err && err.message ? err.message : err}）`;
      addLog('warn', `配对失败：${message.slice(0, 160)}`);
      return { ok: false, error: { code: 'network_error', message } };
    }

    let data = null;
    try {
      data = await response.json();
    } catch (_) {
      data = null;
    }
    if (!response.ok) {
      const errorCode = data && data.error && data.error.code;
      const serverMessage = data && data.error && data.error.message;
      const message = pairErrorMessage(errorCode, response.status, serverMessage);
      addLog('warn', `配对失败：${message}`);
      return { ok: false, error: { code: errorCode || 'pair_failed', message } };
    }

    if (!data || typeof data.token !== 'string' || !data.token.startsWith('qnb_')) {
      addLog('warn', '配对失败：平台返回的数据缺少有效 token');
      return { ok: false, error: { code: 'pair_response_invalid', message: '平台返回的数据不完整，请稍后重试' } };
    }

    const effectiveBase = typeof data.base === 'string' && data.base ? data.base : base;
    if (!protocol.isAllowedBase(effectiveBase)) {
      return { ok: false, error: { code: 'insecure_base', message: '平台返回的地址不安全（必须 https 或本机回环）' } };
    }
    const botId = String(data.bot_id || input.botId || '');
    if (!botId) {
      return { ok: false, error: { code: 'pair_response_invalid', message: '平台返回的数据缺少 Bot ID' } };
    }
    const gatewayUrl = protocol.isValidGatewayUrl(data.gateway_url)
      ? String(data.gateway_url)
      : protocol.deriveGatewayUrl(effectiveBase, botId);

    if (!store.setToken(data.token)) {
      return { ok: false, error: { code: 'token_store_failed', message: '无法安全保存 token，请检查系统权限' } };
    }
    store.setPairing({
      base: effectiveBase,
      botId,
      agentId: data.agent_id || '',
      botName: data.bot_name || '',
      gatewayUrl,
      astrbotUrl: input.astrbotUrl || store.getAstrbotUrl(),
      mode,
      listenHost: forward.host,
      listenPort: forward.port,
      peerToken: forward.peerToken,
      platform: platformName(),
      deviceName: deviceName(),
      pairedAt: Date.now(),
    });

    emitLog('info', `配对成功：${data.bot_name || botId}（${mode === 'forward' ? '正向监听' : '反向拨出'}）`);
    /**
     * 契约 §8.2：配对成功 = 平台腿已经有了（agent token + bot id），把这三样写进直连配置并启用，
     * 于是「配置页」（快速/详细 + 接入向导）从这一刻起就是**唯一**的对端腿配置入口。
     * 配对信息全部保留：关掉直连模式仍然回退到配对配置，两者互不破坏。
     */
    store.setManual({
      enabled: true,
      mode,
      platform: { url: gatewayUrl, token: data.token, selfId: botId },
      // Preserve only the forward token/host here. A just-paired forward listener
      // uses the paired port below; manual.forward defaults are separate prefs.
      forward: { host: forward.host, peerToken: forward.peerToken },
    });
    if (reporter) reporter.resetUnauthorized();
    startRelay();
    // 打开配置页（渲染进程据此展开直连面板 + 滚到接入向导）
    broadcastState({ openConfig: true, configTab: '' });
    return {
      ok: true,
      pair: {
        base: effectiveBase,
        botId,
        botName: data.bot_name || '',
        gatewayUrl,
        astrbotUrl: store.getAstrbotUrl(),
        mode,
      },
    };
  } finally {
    pairingInFlight = false;
    broadcastState();
  }
}

async function handleDeepLink(raw, source = 'deep-link') {
  if (!store) {
    pendingDeepLink = raw;
    return { ok: false, error: { code: 'not_ready', message: '客户端正在启动' } };
  }
  const parsed = protocol.parseDeepLink(raw);
  if (!parsed.ok) {
    addLog('warn', `深链无效：${parsed.message}`);
    broadcastState({ notice: { level: 'error', text: parsed.message } });
    showWindow();
    return { ok: false, error: { code: parsed.error, message: parsed.message } };
  }
  showWindow();
  if (parsed.action === 'config') {
    // 契约 §8.2：只打开配置页，不带任何配置（幂等，可反复点）
    broadcastState({ openConfig: true, configTab: parsed.tab || '' });
    return { ok: true, action: 'config', tab: parsed.tab || '' };
  }
  if (parsed.action === 'direct') {
    // direct 与 IPC 走同一个内部函数，保证校验/日志/重连一致（契约 §4）。
    // forward_* 只在链接里显式给了才覆盖（空 host / null port = 沿用已存监听设置）。
    const forwardPatch = {};
    if (parsed.forward && parsed.forward.host) forwardPatch.host = parsed.forward.host;
    if (parsed.forward && Number.isInteger(parsed.forward.port)) forwardPatch.port = parsed.forward.port;
    if (parsed.forward && parsed.forward.peerToken) forwardPatch.peerToken = parsed.forward.peerToken;
    const result = applyManualConfig({
      enabled: true,
      mode: parsed.mode,
      platform: parsed.platform,
      peer: parsed.peer,
      ...(Object.keys(forwardPatch).length > 0 ? { forward: forwardPatch } : {}),
      source,
    });
    if (!result.ok) {
      broadcastState({ notice: { level: 'error', text: result.error.message } });
    }
    return result;
  }
  const result = await pairWithCode({
    code: parsed.code,
    base: parsed.base || protocol.DEFAULT_BASE,
    botId: parsed.botId,
    mode: parsed.mode,
    source,
  });
  if (!result.ok) {
    broadcastState({ notice: { level: 'error', text: result.error.message } });
  }
  return result;
}

/**
 * best-effort 通知服务端删除该 agent 记录（撤销配对 / 卸载共用）。
 * 服务端 404、网络失败都只记 warn，绝不阻塞本地流程。
 */
async function notifyServerUnpair(reason = 'manual') {
  if (!store) return { ok: false, skipped: true };
  const pair = store.getPairing();
  const token = store.getToken();
  if (!pair || !token) return { ok: false, skipped: true };

  const url = `${String(pair.base).replace(/\/+$/, '')}/api/bridge/agent/unpair`;
  try {
    const response = await postJson(url, {
      headers: { authorization: `Bearer ${token}` },
      body: { reason },
      timeoutMs: 5000,
    });
    if (response.status === 404) {
      addLog('warn', '服务端未提供撤销接口（404），仅做本地撤销');
      return { ok: false, status: 404 };
    }
    if (response.status >= 200 && response.status < 300) {
      addLog('info', '已在服务端删除该设备记录');
      return { ok: true, status: response.status };
    }
    addLog('warn', `服务端撤销失败（HTTP ${response.status}），仅做本地撤销`);
    return { ok: false, status: response.status };
  } catch (err) {
    const message = err && err.message ? err.message.slice(0, 120) : String(err);
    addLog('warn', `服务端撤销失败（${message}），仅做本地撤销`);
    return { ok: false, error: message };
  }
}

async function unpair(reason = 'manual') {
  const remote = await notifyServerUnpair(reason);
  if (relay) relay.stop();
  if (store) {
    store.clearPairing();
    store.clearToken();
  }
  if (reporter) reporter.resetUnauthorized();
  addLog('warn', '已撤销配对（本地）；平台侧设备记录已尽力同步删除');
  updateTray();
  broadcastState({ notice: { level: 'info', text: '已撤销配对' } });
  return { ok: true, reason, remote };
}

// ---------------------------------------------------------------------------
// 关闭行为 / 设置 / 卸载
// ---------------------------------------------------------------------------

/** 设置关闭窗口时的行为（设置面板与托盘 radio 共用）。 */
function setCloseBehavior(value) {
  if (!store) return { ok: false, error: { message: '应用尚未就绪' } };
  const behavior = store.setCloseBehavior(value);
  addLog('info', `关闭窗口时的行为已设为「${closeBehaviorLabel(behavior)}」`);
  updateTray();
  broadcastState();
  return { ok: true, behavior };
}

async function openDataDir() {
  try {
    const message = await shell.openPath(app.getPath('userData'));
    if (message) return { ok: false, error: { message } };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: { message: err && err.message ? err.message : String(err) } };
  }
}

/** 生成并 detached 启动卸载清理脚本（先等本进程退出，再删文件/注册表）。 */
function runCleanupScript(plan) {
  const script = buildCleanupScript({ plan, pid: process.pid, platform: process.platform });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniao-bridge-uninstall-'));
  const file = path.join(dir, script.file);
  fs.writeFileSync(file, script.content, { encoding: 'utf8', mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(file, 0o700);
    } catch (_) {
      /* ignore */
    }
  }
  const command = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', file] : [file];
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  addLog('info', `已安排卸载清理脚本：${file}`);
  return { file, pid: child.pid || null };
}

async function uninstallApp() {
  if (!store) return { ok: false, error: { message: '应用尚未就绪' } };
  if (!app.isPackaged) {
    return { ok: false, error: { message: '开发模式（未打包）不支持应用内卸载' } };
  }
  const kind = installKind();
  const exePath = resolvedExePath();
  const appDir = process.platform === 'linux'
    ? path.dirname(exePath)
    : (process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(exePath));
  const userDataDir = app.getPath('userData');
  const homeDir = os.homedir();
  const uninstallerPath = kind === 'installed'
    ? findUninstaller(appDir, (dir) => fs.readdirSync(dir))
    : null;
  const appDirHasAsar = fs.existsSync(path.join(appDir, 'resources', 'app.asar'));

  const makePlan = (removeData) => buildUninstallPlan({
    kind,
    appDir,
    exePath,
    userDataDir,
    removeData,
    platform: process.platform === 'win32' ? 'win32' : 'linux',
    homeDir,
    appName: app.getName(),
    uninstallerPath,
    appDirHasAsar,
  });

  const preview = makePlan(true);
  const choice = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: '卸载栖鸟桥',
    message: '确认卸载栖鸟桥？',
    detail: preview.detail,
    buttons: ['取消', '卸载栖鸟桥'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    checkboxLabel: '同时删除本地配置与配对信息',
    checkboxChecked: true,
  });
  if (choice.response !== 1) {
    addLog('info', '已取消卸载');
    return { ok: false, canceled: true };
  }

  const removeData = choice.checkboxChecked === true;
  const plan = makePlan(removeData);
  addLog('warn', `开始卸载（${kindLabel(kind)}，${removeData ? '同时删除本地配置' : '保留本地配置'}）`);

  // 先尽力通知服务端删除设备记录（失败不阻塞卸载）
  await notifyServerUnpair('uninstall');

  let cleanup = null;
  try {
    cleanup = runCleanupScript(plan);
  } catch (err) {
    addLog('error', `卸载清理脚本启动失败：${err && err.message ? err.message : err}`);
    return { ok: false, error: { message: err && err.message ? err.message : String(err) } };
  }

  setTimeout(() => quitApp(), 180);
  return { ok: true, kind, removeData, cleanup };
}

// ---------------------------------------------------------------------------
// 开机自启
// ---------------------------------------------------------------------------

function setAutoLaunch(enabled) {
  const result = applyAutoLaunch(enabled === true);
  if (!result.ok) {
    addLog('warn', `设置开机自启失败：${result.error || '未知错误'}`);
    return { ok: false, error: { message: result.error || '设置失败' } };
  }
  store.setAutoLaunch(enabled === true);
  emitLog('info', enabled ? '已开启开机自启' : '已关闭开机自启');
  updateTray();
  broadcastState();
  return { ok: true, enabled: enabled === true };
}

// ---------------------------------------------------------------------------
// 上报
// ---------------------------------------------------------------------------

/**
 * 直连模式推导上报 base（契约 §2.3）：
 *   wss → https；ws 仅允许回环地址 → http；其余一律不报。
 */
function deriveReportBase(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol === 'wss:') return `https://${url.host}`;
    if (url.protocol === 'ws:' && protocol.isLoopbackHost(url.hostname)) return `http://${url.host}`;
    return '';
  } catch (_) {
    return '';
  }
}

function buildReportPayload() {
  if (!store) return null;
  const pair = store.getPairing();
  const manual = store.getManual();
  const manualOn = manual.enabled;

  // 直连模式：凭据与 selfId 都来自手填；任一缺失就静默不上报（契约 §2.3，不影响连接）。
  let base = '';
  let token = '';
  if (manualOn) {
    base = deriveReportBase(manual.platform.url);
    token = manual.platform.token;
    if (!base || !token || !manual.platform.selfId) return null;
  } else {
    if (!pair) return null;
    base = pair.base;
    token = store.getToken();
    if (!base || !token) return null;
  }

  const snap = snapshot();
  const mode = manualOn ? manual.mode : (pair.mode || protocol.normalizeMode());
  const fallbackTarget = mode === 'forward'
    ? (manualOn
      ? `${manual.forward.host === 'all' ? '0.0.0.0' : manual.forward.host}:${manual.forward.port}`
      : `${pair.listenHost === 'all' ? '0.0.0.0' : pair.listenHost}:${pair.listenPort}`)
    : (manualOn ? manual.peer.url : (snap.links.astrbot.url || pair.astrbotUrl));
  const links = {
    platform: {
      state: snap.links.platform.state,
      retry_in_ms: snap.links.platform.retryInMs,
      last_error: snap.links.platform.lastError,
      remote: snap.links.platform.remote,
    },
    astrbot: {
      // 正向监听中：页面用 connecting 表示「监听中，等待对端」，与页面既有状态映射兼容。
      state: mode === 'forward' && snap.links.astrbot.state === STATES.LISTENING
        ? STATES.CONNECTING
        : snap.links.astrbot.state,
      retry_in_ms: snap.links.astrbot.retryInMs,
      last_error: snap.links.astrbot.lastError,
      target: snap.target || fallbackTarget,
    },
  };
  const logs = logRing.peekPending();
  const accelStatus = accelerator ? accelerator.status() : null;
  const accelApplied = Boolean(accelStatus && accelStatus.state === 'applied' && accelStatus.ip);
  const body = buildReport({
    version: VERSION,
    platform: platformName(),
    deviceName: (pair && pair.deviceName) || deviceName(),
    startedAt,
    mode,
    target: links.astrbot.target,
    peer: mode === 'forward' ? snap.peer : null,
    links,
    counters: snap.counters,
    logs,
  });
  return {
    base,
    token,
    body,
    consume: () => logRing.consume(logs.length),
    ...(accelApplied ? { agent: accelerator.getAgent(), lookup: accelerator.getLookup() } : {}),
  };
}

// ---------------------------------------------------------------------------
// 窗口 / 托盘
// ---------------------------------------------------------------------------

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

function saveBoundsSoon() {
  if (!hasWindow()) return;
  if (mainWindow.isMinimized() || mainWindow.isMaximized()) return;
  if (windowBoundsTimer) clearTimeout(windowBoundsTimer);
  windowBoundsTimer = setTimeout(() => {
    windowBoundsTimer = null;
    if (!hasWindow()) return;
    try {
      store.setWindowBounds(mainWindow.getBounds());
    } catch (_) {
      /* ignore */
    }
  }, 400);
}

function showWindow() {
  if (!hasWindow()) {
    if (app.isReady()) createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  try {
    app.focus({ steal: true });
  } catch (_) {
    /* ignore */
  }
}

function hideToTray() {
  if (!hasWindow()) return;
  mainWindow.hide();
}

function createWindow() {
  if (hasWindow()) return mainWindow;
  const bounds = visibleBounds(store.getWindowBounds());
  const iconImage = nativeImage.createFromPath(assetPath('icon.ico'));
  mainWindow = new BrowserWindow({
    width: bounds ? bounds.width : WINDOW.width,
    height: bounds ? bounds.height : WINDOW.height,
    ...(bounds ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: WINDOW.minWidth,
    minHeight: WINDOW.minHeight,
    show: false,
    frame: false,
    backgroundColor: '#0A0B0C',
    icon: iconImage,
    title: APP_NAME,
    webPreferences: {
      preload: preloadPath('main-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  try { mainWindow.setIcon(iconImage); } catch (_) { /* ignore */ }
  applyTaskbarIdentity(mainWindow);

  mainWindow.once('ready-to-show', () => {
    if (isQuitting) return;
    if (!START_HIDDEN) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    void requestClose();
  });

  mainWindow.on('resize', saveBoundsSoon);
  mainWindow.on('move', saveBoundsSoon);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    openExternalSafe(url);
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    if (key === 'q' && (input.control || input.meta) && !input.alt) {
      event.preventDefault();
      quitApp();
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    broadcastState();
    if (SMOKE && !smokeRunning) {
      smokeRunning = true;
      setTimeout(() => {
        runSmokeFlow().catch((err) => {
          console.error('[bridge] smoke 失败：', err);
          app.exit(1);
        });
      }, 300);
    }
  });

  mainWindow.loadFile(rendererPath('index.html')).catch((err) => {
    console.error('[bridge] 加载界面失败：', err && err.message);
  });

  return mainWindow;
}

async function requestClose() {
  const behavior = store ? store.getCloseBehavior() : 'ask';
  if (behavior === 'quit') {
    quitApp();
    return;
  }
  if (behavior === 'tray') {
    hideToTray();
    return;
  }

  const result = await dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: APP_NAME,
    message: '关闭窗口后，栖鸟桥会继续在系统托盘运行',
    detail: '双击托盘图标可重新打开窗口；右键菜单可退出。也可以在设置里修改「关闭窗口时」的行为。',
    buttons: ['隐藏到托盘', '退出栖鸟桥'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    checkboxLabel: '不再询问',
    checkboxChecked: false,
  });

  const chosen = result.response === 1 ? 'quit' : 'tray';
  if (result.checkboxChecked) {
    store.setCloseBehavior(chosen);
    addLog('info', `已记住关闭行为：${closeBehaviorLabel(chosen)}`);
    updateTray();
    broadcastState();
  }
  if (chosen === 'quit') quitApp();
  else hideToTray();
}

function createTray() {
  tray = new TrayController({
    iconPath: assetPath('tray.png'),
    fallbackIconPath: assetPath('icon.ico'),
    onShow: () => showWindow(),
    onReconnect: () => reconnect(),
    onToggleAutoLaunch: (value) => setAutoLaunch(value),
    onSetCloseBehavior: (value) => setCloseBehavior(value),
    onQuit: () => quitApp(),
    logger: console,
  });
  tray.create();
}

function openExternalSafe(url) {
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) return;
    shell.openExternal(url).catch(() => {});
  } catch (_) {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// 退出 / 清理
// ---------------------------------------------------------------------------

function cleanup() {
  if (updater) {
    try {
      updater.stop();
    } catch (_) {
      /* ignore */
    }
    updater = null;
  }
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  if (windowBoundsTimer) {
    clearTimeout(windowBoundsTimer);
    windowBoundsTimer = null;
  }
  if (reporter) {
    try {
      reporter.stop();
    } catch (_) {
      /* ignore */
    }
    reporter = null;
  }
  if (relay) {
    try {
      relay.stop();
    } catch (_) {
      /* ignore */
    }
    relay = null;
  }
  if (tray) {
    try {
      tray.destroy();
    } catch (_) {
      /* ignore */
    }
    tray = null;
  }
}

function quitApp() {
  if (isQuitting) return;
  isQuitting = true;
  cleanup();
  app.quit();
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function isFromMainWindow(event) {
  return Boolean(hasWindow() && event.sender === mainWindow.webContents);
}

function setupIpc() {
  ipcMain.handle('bridge:get-state', (event) => {
    if (!isFromMainWindow(event)) return null;
    return buildUiState(true);
  });

  ipcMain.handle('bridge:pair', (event, input) => {
    if (!isFromMainWindow(event)) return { ok: false, error: { message: '非法调用' } };
    const payload = input && typeof input === 'object' ? input : {};
    return pairWithCode({
      code: payload.code,
      base: payload.base,
      mode: payload.mode,
      forward: payload.forward,
      source: 'manual',
    });
  });

  ipcMain.handle('bridge:apply-config', (event, input) => {
    if (!isFromMainWindow(event)) return { ok: false, error: { message: '非法调用' } };
    return applyConfig(input && typeof input === 'object' ? input : {});
  });

  // 直连模式（契约 §4）：与深链 direct 共用 applyManualConfig。
  ipcMain.handle('bridge:apply-manual', (event, input) => {
    if (!isFromMainWindow(event)) return { ok: false, error: { message: '非法调用' } };
    return applyManualConfig(input && typeof input === 'object' ? input : {});
  });

  ipcMain.handle('bridge:clear-manual', (event) => {
    if (!isFromMainWindow(event)) return { ok: false, error: { message: '非法调用' } };
    return clearManualConfig();
  });

  ipcMain.handle('bridge:set-accel-enabled', (event, enabled) => {
    if (!isFromMainWindow(event)) return { ok: false };
    return setAccelEnabled(enabled === true);
  });

  ipcMain.handle('bridge:unpair', (event) => {
    if (!isFromMainWindow(event)) return { ok: false };
    return unpair('manual');
  });

  ipcMain.handle('bridge:set-close-behavior', (event, value) => {
    if (!isFromMainWindow(event)) return { ok: false };
    return setCloseBehavior(value);
  });

  ipcMain.handle('bridge:open-data-dir', (event) => {
    if (!isFromMainWindow(event)) return { ok: false };
    return openDataDir();
  });

  ipcMain.handle('bridge:uninstall', (event) => {
    if (!isFromMainWindow(event)) return { ok: false, error: { message: '非法调用' } };
    return uninstallApp();
  });

  ipcMain.handle('bridge:reconnect', (event) => {
    if (!isFromMainWindow(event)) return { ok: false };
    return reconnect();
  });

  ipcMain.handle('bridge:set-auto-launch', (event, enabled) => {
    if (!isFromMainWindow(event)) return { ok: false };
    return setAutoLaunch(enabled === true);
  });

  ipcMain.handle('bridge:set-astrbot-url', (event, url) => {
    if (!isFromMainWindow(event)) return { ok: false };
    return setAstrbotUrl(url);
  });

  ipcMain.handle('bridge:read-clipboard', (event) => {
    if (!isFromMainWindow(event)) return '';
    return clipboard.readText() || '';
  });

  ipcMain.handle('bridge:copy-logs', (event) => {
    if (!isFromMainWindow(event)) return { ok: false };
    const lines = logRing
      ? logRing.snapshot().map((entry) => {
        const time = new Date(entry.t).toLocaleTimeString('zh-CN', { hour12: false });
        return `[${time}] [${entry.level}] ${entry.msg}`;
      })
      : [];
    clipboard.writeText(lines.join('\n'));
    return { ok: true, count: lines.length };
  });

  ipcMain.handle('bridge:request-close', (event) => {
    if (!isFromMainWindow(event)) return { ok: false };
    void requestClose();
    return { ok: true };
  });

  ipcMain.handle('bridge:hide', (event) => {
    if (!isFromMainWindow(event)) return { ok: false };
    hideToTray();
    return { ok: true };
  });

  ipcMain.handle('bridge:minimize', (event) => {
    if (!isFromMainWindow(event)) return { ok: false };
    if (hasWindow()) mainWindow.minimize();
    return { ok: true };
  });

  ipcMain.handle('bridge:quit', (event) => {
    if (!isFromMainWindow(event)) return { ok: false };
    quitApp();
    return { ok: true };
  });

  ipcMain.handle('bridge:open-external', (event, url) => {
    if (!isFromMainWindow(event)) return { ok: false };
    openExternalSafe(url);
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// 冒烟自测
// ---------------------------------------------------------------------------

async function waitFor(ctxFn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let value = false;
    try {
      value = Boolean(ctxFn());
    } catch (_) {
      value = false;
    }
    if (value) return;
    await sleep(100);
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
}

async function runSmokeFlow() {
  const outputDir = runOutputDir();
  const result = await runSmoke({
    outputDir,
    sleep,
    waitFor,
    log: (level, message) => addLog(level, message),
    pairFromDeepLink: (url) => handleDeepLink(url, 'smoke'),
    unpair: async () => unpair('smoke'),
    setAstrbotUrl: async (url) => {
      store.setAstrbotUrl(url);
      return { ok: true };
    },
    setForwardConfig: async (config) => {
      store.setForwardConfig(config || {});
      return { ok: true };
    },
    snapshot: () => {
      const snap = snapshot();
      return {
        paired: Boolean(store.getPairing()),
        mode: snap.mode,
        target: snap.target,
        peer: snap.peer || null,
        links: snap.links,
        counters: snap.counters,
        accel: accelerator ? accelerator.status() : null,
      };
    },
    reportStats: () => ({
      count: reporter ? reporter.sentCount : 0,
      last: reporter ? reporter.lastBody : null,
    }),
    capture: async (name) => {
      if (!hasWindow()) throw new Error('窗口不存在，无法截图');
      const image = await mainWindow.webContents.capturePage();
      fs.mkdirSync(outputDir, { recursive: true });
      const file = path.join(outputDir, name);
      fs.writeFileSync(file, image.toPNG());
      return file;
    },
  });

  console.log(`SMOKE_RESULT ${JSON.stringify({
    ok: result.ok,
    error: result.error || null,
    failedStep: result.failedStep || null,
    checks: result.checks,
    screenshots: result.screenshots,
    outputDir,
  })}`);
  // 先停掉中继与上报，避免退出前对已关闭的假服务再发请求
  if (reporter) reporter.stop();
  if (relay) relay.stop();
  setTimeout(() => app.exit(result.ok ? 0 : 1), 600);
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

async function bootstrap() {
  configureDevelopmentShortcut();
  Menu.setApplicationMenu(null);
  startedAt = Date.now();
  store = new BridgeStore();
  logRing = new LogRing();

  setupIpc();
  createWindow();
  createTray();
  createAccelerator();

  ensureRelay();
  reporter = new Reporter({
    getReport: buildReportPayload,
    onUnauthorized: () => onRelayRevoked(),
    addLog: (level, message) => addLog(level, message),
    logger: console,
    intervalMs: REPORT_INTERVAL_MS,
  });
  reporter.start();

  const pair = store.getPairing();
  const token = store.getToken();
  const manual = store.getManual();
  if (manual.enabled) {
    // 直连优先：即使没有配对也要启动；配置不完整时 startRelay 会记 warn 并返回 false。
    if (!startRelay()) {
      addLog('warn', '直连配置不完整，未建立连接：请检查平台地址/对端地址');
      updateTray();
      broadcastState();
    }
  } else if (pair && token) {
    startRelay();
  } else if (pair && !token) {
    addLog('warn', '本地配对信息缺少 token，请重新配对');
    store.clearPairing();
    updateTray();
    broadcastState();
  } else {
    addLog('info', '等待配对：请在桥页面点击「在本机打开桥客户端」，或手动输入配对码');
  }

  // 自动更新：启动约 5 秒后检查一次，之后每 6 小时一次（unref，不阻止退出）。
  // 只有打包版才检查（开发模式跳过，避免误覆盖源码目录）；smoke 也不检查。
  updater = createUpdater({
    store,
    accelerator,
    addLog: (level, message) => addLog(level, message),
    getWindow: () => mainWindow,
    quit: () => quitApp(),
    getExePath: () => resolvedExePath(),
    getVersion: () => VERSION,
    getPlatform: () => process.platform,
    baseUrl: protocol.DEFAULT_BASE,
    smoke: SMOKE,
  });
  updater.start();

  if (!SMOKE) {
    registerProtocolClient({ logger: console })
      .then((result) => console.log('[bridge] 协议注册：', JSON.stringify(result)))
      .catch((err) => console.warn('[bridge] 协议注册异常：', err && err.message));
  }

  tickTimer = setInterval(() => {
    updateTray();
    broadcastState();
  }, UI_TICK_MS);

  const deepLink = pendingDeepLink || protocol.findDeepLinkInArgv(process.argv);
  pendingDeepLink = null;
  if (deepLink && !SMOKE) {
    setTimeout(() => {
      handleDeepLink(deepLink, 'startup').catch((err) => {
        addLog('warn', `处理深链失败：${err && err.message}`);
      });
    }, 400);
  }
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

if (SMOKE) {
  // 自测用隔离 userData，避免污染真实配置/单实例锁
  const isolated = path.join(runDir(), 'bridge-smoke-userdata');
  try {
    fs.rmSync(isolated, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  app.setPath('userData', isolated);
} else if (process.env.QINIAO_BRIDGE_USER_DATA) {
  // 端到端验证用：允许把 userData（含单实例锁）指到临时目录，避免干扰正在运行的真实客户端
  try {
    app.setPath('userData', path.resolve(process.env.QINIAO_BRIDGE_USER_DATA));
  } catch (err) {
    console.warn('[bridge] 设置 QINIAO_BRIDGE_USER_DATA 失败：', err && err.message);
  }
}

app.setName(APP_NAME);
app.setAppUserModelId(APP_ID);
app.commandLine.appendSwitch('disable-renderer-backgrounding');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Exit synchronously so a parameter-less Electron launch cannot initialize
  // default_app before the primary instance receives second-instance.
  app.exit(0);
} else {
  app.on('second-instance', (_event, argv) => {
    // 第二实例的深链（pair 或 direct 都走这里）交给运行中的实例处理。
    const deepLink = protocol.findDeepLinkInArgv(argv);
    showWindow();
    if (deepLink) {
      handleDeepLink(deepLink, 'second-instance').catch((err) => {
        addLog('warn', `处理第二实例深链失败：${err && err.message}`);
      });
    }
  });

  app.on('open-url', (event, url) => {
    // macOS：自定义 scheme 统一经 open-url 投递，direct 与 pair 共用同一条通道。
    event.preventDefault();
    handleDeepLink(url, 'open-url').catch(() => {});
  });

  app.on('activate', () => showWindow());

  app.on('window-all-closed', () => {
    // 托盘常驻：窗口全关不退出
  });

  app.on('before-quit', () => {
    if (!isQuitting) {
      isQuitting = true;
      cleanup();
    }
  });

  app.whenReady().then(bootstrap).catch((err) => {
    console.error('[bridge] 启动失败：', err);
    try {
      dialog.showErrorBox('栖鸟桥启动失败', err && err.message ? err.message : String(err));
    } catch (_) {
      /* ignore */
    }
    app.exit(1);
  });

  process.on('uncaughtException', (err) => {
    console.error('[bridge] uncaughtException：', err);
  });
  process.on('unhandledRejection', (err) => {
    console.error('[bridge] unhandledRejection：', err);
  });
}