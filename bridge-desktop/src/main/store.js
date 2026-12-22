'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, safeStorage } = require('electron');
const { DEFAULT_ASTRBOT_URL, DEFAULT_FORWARD_PORT, DEFAULT_MODE } = require('./constants');
// 监听地址（all / 127.0.0.1 / 具体 IPv4）统一由 protocol 归一化，别在 store 里维护第二套规则
const { normalizeListenHost: normalizeListenHostShared } = require('../shared/protocol');

const PREFS_FILE = 'bridge-prefs.json';
const TOKEN_FILE = 'bridge-token.bin';
// 直连模式的三份凭据各自单独加密存放（契约 §2.2 token 只进不出）：
// 不写进 bridge-prefs.json，避免明文落盘，也避免 UI state 直接读到。
const MANUAL_TOKEN_FILE = 'bridge-manual-token.bin';
const MANUAL_PEER_TOKEN_FILE = 'bridge-manual-peer-token.bin';
const MANUAL_FORWARD_TOKEN_FILE = 'bridge-manual-forward-token.bin';
const PLAIN_PREFIX = 'plain:';

/** 关闭窗口时的行为：每次询问 / 隐藏到托盘 / 退出栖鸟桥 */
const CLOSE_BEHAVIORS = Object.freeze(['ask', 'tray', 'quit']);
const DEFAULT_CLOSE_BEHAVIOR = 'ask';

/** 直连模式默认值（契约 §2）；token 字段只在内存形状里表达，落盘时被剥离。 */
function defaultManual() {
  return {
    enabled: false,
    mode: DEFAULT_MODE,
    platform: { url: '', token: '', selfId: '' },
    peer: { url: '', token: '', selfId: '' },
    forward: { host: '127.0.0.1', port: DEFAULT_FORWARD_PORT, peerToken: '' },
  };
}

const DEFAULTS = {
  // v4：新增 manual 段；旧 v3 配置读入时自动补默认值（不丢原字段）。
  version: 4,
  pair: null,
  astrbotUrl: DEFAULT_ASTRBOT_URL,
  manual: defaultManual(),
  accel: {
    enabled: true,
    bestIp: null,
    bestAt: 0,
    bestScore: -1,
    sweepOffset: 0,
  },
  close: { behavior: DEFAULT_CLOSE_BEHAVIOR },
  autoLaunch: false,
  /** 用户点过「跳过本次更新」的版本号；同版本不再提示（v1.3.0） */
  skipUpdateVersion: null,
  window: { bounds: null },
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeCloseBehavior(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return CLOSE_BEHAVIORS.includes(text) ? text : DEFAULT_CLOSE_BEHAVIOR;
}

/**
 * 关闭设置的归一化 + 旧配置迁移：
 *   - v1.1 及以前是 `close: { ask: boolean }`；`ask === false` 等价于「隐藏到托盘」；
 *   - 新结构是 `close: { behavior: 'ask'|'tray'|'quit' }`，未知值回退 ask。
 */
function migrateClose(rawClose) {
  if (!rawClose || typeof rawClose !== 'object') return { behavior: DEFAULT_CLOSE_BEHAVIOR };
  if (typeof rawClose.behavior === 'string') {
    return { behavior: normalizeCloseBehavior(rawClose.behavior) };
  }
  if (rawClose.ask === false) return { behavior: 'tray' };
  return { behavior: DEFAULT_CLOSE_BEHAVIOR };
}

function normalizeMode(value) {
  return value === 'forward' ? 'forward' : DEFAULT_MODE;
}

function normalizeListenHost(value) {
  return normalizeListenHostShared(value);
}

function normalizePort(value) {
  const port = Number(value);
  if (!Number.isFinite(port)) return DEFAULT_FORWARD_PORT;
  return Math.min(65535, Math.max(0, Math.trunc(port)));
}

function normalizePair(pair) {
  if (!pair || typeof pair !== 'object') return null;
  const text = (value) => (typeof value === 'string' ? value : '');
  const botId = text(pair.botId);
  const gatewayUrl = text(pair.gatewayUrl);
  const base = text(pair.base);
  if (!botId || !gatewayUrl || !base) return null;
  return {
    base,
    botId,
    agentId: text(pair.agentId),
    botName: text(pair.botName),
    gatewayUrl,
    astrbotUrl: text(pair.astrbotUrl) || DEFAULT_ASTRBOT_URL,
    mode: normalizeMode(pair.mode),
    listenHost: normalizeListenHost(pair.listenHost),
    listenPort: normalizePort(pair.listenPort),
    peerToken: text(pair.peerToken),
    platform: text(pair.platform),
    deviceName: text(pair.deviceName),
    pairedAt: Number.isFinite(pair.pairedAt) ? pair.pairedAt : 0,
  };
}

/**
 * 归一化 prefs 里的 manual 段（不含凭据）：
 *   - 旧 v3 prefs 没有 manual → 全部回退默认；
 *   - 非法 mode / 端口 / host 与现有偏好保持同样的宽松回退；
 *   - token 字段永远置空，真实值只在 _manualSecrets（文件）里。
 */
function normalizeManualRecord(raw) {
  const manual = defaultManual();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return manual;
  const text = (value) => (typeof value === 'string' ? value : '');
  const rawPlatform = raw.platform && typeof raw.platform === 'object' ? raw.platform : {};
  const rawPeer = raw.peer && typeof raw.peer === 'object' ? raw.peer : {};
  const rawForward = raw.forward && typeof raw.forward === 'object' ? raw.forward : {};
  return {
    enabled: raw.enabled === true,
    mode: normalizeMode(raw.mode),
    platform: { url: text(rawPlatform.url).trim(), token: '', selfId: text(rawPlatform.selfId).trim() },
    peer: { url: text(rawPeer.url).trim(), token: '', selfId: text(rawPeer.selfId).trim() },
    forward: {
      host: normalizeListenHost(rawForward.host),
      port: normalizePort(rawForward.port),
      peerToken: '',
    },
  };
}

/** 落盘版本：剥离 token，避免直连凭据以明文写进 bridge-prefs.json。 */
function manualForDisk(manual) {
  const record = normalizeManualRecord(manual);
  return {
    enabled: record.enabled,
    mode: record.mode,
    platform: { url: record.platform.url, selfId: record.platform.selfId },
    peer: { url: record.peer.url, selfId: record.peer.selfId },
    forward: { host: record.forward.host, port: record.forward.port },
  };
}

class BridgeStore {
  constructor({ dir = app.getPath('userData') } = {}) {
    this.dir = dir;
    this.prefsFile = path.join(dir, PREFS_FILE);
    this.tokenFile = path.join(dir, TOKEN_FILE);
    this.manualFiles = {
      platform: path.join(dir, MANUAL_TOKEN_FILE),
      peer: path.join(dir, MANUAL_PEER_TOKEN_FILE),
      forward: path.join(dir, MANUAL_FORWARD_TOKEN_FILE),
    };
    // 解密结果缓存在内存里：UI 每 500ms 广播 state，不能每次都走 DPAPI/密钥环。
    this.manualSecrets = { platform: '', peer: '', forward: '' };
    this.data = clone(DEFAULTS);
    this.load();
    this._loadManualSecrets();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.prefsFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        this.data = {
          ...clone(DEFAULTS),
          ...parsed,
          accel: { ...DEFAULTS.accel, ...(parsed.accel || {}) },
          close: migrateClose(parsed.close),
          window: { ...DEFAULTS.window, ...(parsed.window || {}) },
        };
        this.data.version = DEFAULTS.version;
        this.data.pair = normalizePair(parsed.pair);
        this.data.manual = normalizeManualRecord(parsed.manual);
        // 兼容手工编辑或 Android 端格式的 prefs：把明文 token 迁移到加密文件并从 prefs 移除。
        if (this._adoptLegacyManualTokens(parsed.manual)) this.save();
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        console.warn('[bridge] 读取本地配置失败，使用默认值：', err.message);
      }
    }
  }

  save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const data = { ...this.data, version: DEFAULTS.version, manual: manualForDisk(this.data.manual) };
      fs.writeFileSync(this.prefsFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    } catch (err) {
      console.warn('[bridge] 写入本地配置失败：', err.message);
    }
  }

  // ------------------------------------------------------------------ 配对

  getPairing() {
    return this.data.pair ? { ...this.data.pair } : null;
  }

  setPairing(pair) {
    this.data.pair = normalizePair(pair);
    this.save();
  }

  clearPairing() {
    this.data.pair = null;
    this.save();
  }

  getMode() {
    return this.data.pair ? normalizeMode(this.data.pair.mode) : normalizeMode(this.data.mode);
  }

  setMode(mode) {
    const value = normalizeMode(mode);
    this.data.mode = value;
    if (this.data.pair) this.data.pair.mode = value;
    this.save();
  }

  getForwardConfig() {
    return {
      host: this.data.pair ? normalizeListenHost(this.data.pair.listenHost) : normalizeListenHost(this.data.listenHost),
      port: this.data.pair ? normalizePort(this.data.pair.listenPort) : normalizePort(this.data.listenPort),
      peerToken: this.data.pair ? String(this.data.pair.peerToken || '') : String(this.data.peerToken || ''),
    };
  }

  setForwardConfig({ host, port, peerToken }) {
    const config = {
      host: normalizeListenHost(host),
      port: normalizePort(port),
      peerToken: String(peerToken || ''),
    };
    this.data.listenHost = config.host;
    this.data.listenPort = config.port;
    this.data.peerToken = config.peerToken;
    if (this.data.pair) {
      this.data.pair.listenHost = config.host;
      this.data.pair.listenPort = config.port;
      this.data.pair.peerToken = config.peerToken;
    }
    this.save();
    return config;
  }

  getAstrbotUrl() {
    if (this.data.pair && this.data.pair.astrbotUrl) return this.data.pair.astrbotUrl;
    return this.data.astrbotUrl || DEFAULT_ASTRBOT_URL;
  }

  setAstrbotUrl(url) {
    const value = String(url || DEFAULT_ASTRBOT_URL);
    this.data.astrbotUrl = value;
    if (this.data.pair) this.data.pair.astrbotUrl = value;
    this.save();
  }

  // ------------------------------------------------------------------ token（safeStorage）

  /** 读 token：用系统安全存储解密；失败/缺失返回 null。 */
  getToken() {
    try {
      if (!fs.existsSync(this.tokenFile)) return null;
      const raw = fs.readFileSync(this.tokenFile);
      const text = raw.toString('utf8');
      if (text.startsWith(PLAIN_PREFIX)) {
        console.warn('[bridge] token 以未加密形式存储（safeStorage 不可用）');
        return text.slice(PLAIN_PREFIX.length) || null;
      }
      if (!safeStorage.isEncryptionAvailable()) {
        console.warn('[bridge] safeStorage 不可用，无法解密 token');
        return null;
      }
      const decrypted = safeStorage.decryptString(raw);
      return decrypted || null;
    } catch (err) {
      console.warn('[bridge] 读取 token 失败：', err.message);
      return null;
    }
  }

  /** 写 token：safeStorage 加密（Windows DPAPI / Linux 密钥环）。 */
  setToken(token) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const plain = String(token || '');
      if (safeStorage.isEncryptionAvailable()) {
        fs.writeFileSync(this.tokenFile, safeStorage.encryptString(plain));
      } else {
        // 极端情况（Linux 无密钥环）：退化为明文并打警告，避免客户端直接不可用。
        console.warn('[bridge] safeStorage 不可用，token 将明文存储，请确保设备安全');
        fs.writeFileSync(this.tokenFile, `${PLAIN_PREFIX}${plain}`, 'utf8');
      }
      return true;
    } catch (err) {
      console.warn('[bridge] 写入 token 失败：', err.message);
      return false;
    }
  }

  clearToken() {
    try {
      if (fs.existsSync(this.tokenFile)) fs.unlinkSync(this.tokenFile);
    } catch (err) {
      console.warn('[bridge] 删除 token 失败：', err.message);
    }
  }

  // ------------------------------------------------------------ 直连模式（manual）

  /** 读取文件里的直连凭据；带 plain: 前缀的是无密钥环环境的退化格式。 */
  _readManualSecret(kind) {
    const file = this.manualFiles[kind];
    try {
      if (!fs.existsSync(file)) return '';
      const raw = fs.readFileSync(file);
      const text = raw.toString('utf8');
      if (text.startsWith(PLAIN_PREFIX)) {
        console.warn('[bridge] 直连 token 以未加密形式存储（safeStorage 不可用）');
        return text.slice(PLAIN_PREFIX.length);
      }
      if (!safeStorage.isEncryptionAvailable()) {
        console.warn('[bridge] safeStorage 不可用，无法解密直连 token');
        return '';
      }
      return safeStorage.decryptString(raw) || '';
    } catch (err) {
      console.warn('[bridge] 读取直连 token 失败：', err.message);
      return '';
    }
  }

  _loadManualSecrets() {
    for (const kind of Object.keys(this.manualFiles)) {
      this.manualSecrets[kind] = this._readManualSecret(kind);
    }
  }

  /** 写直连凭据；空值等价于删除文件（契约 §4：空串=清除）。 */
  _writeManualSecret(kind, plain) {
    const file = this.manualFiles[kind];
    const value = String(plain == null ? '' : plain);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      if (!value) {
        if (fs.existsSync(file)) fs.unlinkSync(file);
        return true;
      }
      if (safeStorage.isEncryptionAvailable()) {
        fs.writeFileSync(file, safeStorage.encryptString(value));
      } else {
        // 与 agent token 相同的退化策略：Linux 无密钥环时明文 + 警告，避免整个功能不可用。
        console.warn('[bridge] safeStorage 不可用，直连 token 将明文存储，请确保设备安全');
        fs.writeFileSync(file, `${PLAIN_PREFIX}${value}`, 'utf8');
      }
      return true;
    } catch (err) {
      console.warn('[bridge] 写入直连 token 失败：', err.message);
      return false;
    }
  }

  _clearManualSecret(kind) {
    this.manualSecrets[kind] = '';
    this._writeManualSecret(kind, '');
  }

  /** token 语义：undefined=不改、空串=清除、其他=设置。 */
  _applyManualSecret(kind, value) {
    if (value === undefined) return;
    const text = String(value == null ? '' : value).trim();
    this.manualSecrets[kind] = text;
    this._writeManualSecret(kind, text);
  }

  /**
   * v1.3.x 的 prefs 里没有 manual；万一有人按 Android 文档手工塞了明文 token，
   * 这里迁移到加密文件，随后 save() 会把明文从 prefs 里抹掉。
   */
  _adoptLegacyManualTokens(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    let moved = false;
    const migrate = (kind, section, key) => {
      if (!section || typeof section !== 'object' || Array.isArray(section)) return;
      const token = typeof section[key] === 'string' ? section[key].trim() : '';
      if (!token) return;
      if (!fs.existsSync(this.manualFiles[kind])) {
        this.manualSecrets[kind] = token;
        this._writeManualSecret(kind, token);
      }
      // 即便加密文件已存在，也要让 save() 把 prefs 里的明文抹掉（文件里的值视为更新）。
      moved = true;
    };
    migrate('platform', raw.platform, 'token');
    migrate('peer', raw.peer, 'token');
    migrate('forward', raw.forward, 'peerToken');
    return moved;
  }

  /** 完整直连配置（含明文 token，仅供主进程内部使用，不得进入 UI state）。 */
  getManual() {
    const record = normalizeManualRecord(this.data.manual);
    return {
      enabled: record.enabled,
      mode: record.mode,
      platform: { ...record.platform, token: this.manualSecrets.platform || '' },
      peer: { ...record.peer, token: this.manualSecrets.peer || '' },
      forward: { ...record.forward, peerToken: this.manualSecrets.forward || '' },
    };
  }

  /** 应用归一化后的补丁（undefined=不改、空串=清除）；返回应用后的完整配置。 */
  setManual(input = {}) {
    const patch = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const next = normalizeManualRecord(this.data.manual);
    if (patch.enabled !== undefined) next.enabled = patch.enabled === true;
    if (patch.mode !== undefined) next.mode = normalizeMode(patch.mode);

    const section = (name) => (
      patch[name] && typeof patch[name] === 'object' && !Array.isArray(patch[name]) ? patch[name] : null
    );
    const platform = section('platform');
    if (platform) {
      if (platform.url !== undefined) next.platform.url = String(platform.url == null ? '' : platform.url).trim();
      if (platform.selfId !== undefined) next.platform.selfId = String(platform.selfId == null ? '' : platform.selfId).trim();
    }
    const peer = section('peer');
    if (peer) {
      if (peer.url !== undefined) next.peer.url = String(peer.url == null ? '' : peer.url).trim();
      if (peer.selfId !== undefined) next.peer.selfId = String(peer.selfId == null ? '' : peer.selfId).trim();
    }
    const forward = section('forward');
    if (forward) {
      if (forward.host !== undefined) next.forward.host = normalizeListenHost(forward.host);
      if (forward.port !== undefined) {
        const port = Number(forward.port);
        if (Number.isFinite(port)) next.forward.port = normalizePort(port);
      }
    }

    this._applyManualSecret('platform', platform ? platform.token : undefined);
    this._applyManualSecret('peer', peer ? peer.token : undefined);
    this._applyManualSecret('forward', forward ? forward.peerToken : undefined);

    this.data.manual = normalizeManualRecord(next);
    this.save();
    return this.getManual();
  }

  /** 清空手填配置并回到配对态（bridge:clear-manual）。 */
  clearManual() {
    this.data.manual = defaultManual();
    for (const kind of Object.keys(this.manualFiles)) this._clearManualSecret(kind);
    this.save();
    return this.getManual();
  }

  // ------------------------------------------------------------------ CF 加速

  getAccelEnabled() {
    return this.data.accel.enabled !== false;
  }

  setAccelEnabled(enabled) {
    this.data.accel.enabled = enabled !== false;
    this.save();
  }

  getBestNode() {
    const accel = this.data.accel;
    return {
      ip: typeof accel.bestIp === 'string' && accel.bestIp ? accel.bestIp : null,
      at: Number.isFinite(accel.bestAt) ? accel.bestAt : 0,
      score: Number.isFinite(accel.bestScore) ? accel.bestScore : -1,
    };
  }

  saveBest(ip, reason, score) {
    this.data.accel.bestIp = ip || null;
    this.data.accel.bestAt = ip ? Date.now() : 0;
    this.data.accel.bestScore = ip && Number.isFinite(score) ? score : -1;
    this.data.accel.reason = reason || '';
    this.save();
  }

  getSweepOffset() {
    const value = this.data.accel.sweepOffset;
    return Number.isInteger(value) && value >= 0 ? value : 0;
  }

  setSweepOffset(offset) {
    this.data.accel.sweepOffset = Math.max(0, Math.trunc(Number(offset)) || 0);
    this.save();
  }

  // ------------------------------------------------------------------ 偏好

  getCloseBehavior() {
    return normalizeCloseBehavior(this.data.close.behavior);
  }

  setCloseBehavior(behavior) {
    this.data.close = { behavior: normalizeCloseBehavior(behavior) };
    this.save();
    return this.data.close.behavior;
  }

  getAutoLaunch() {
    return this.data.autoLaunch === true;
  }

  setAutoLaunch(enabled) {
    this.data.autoLaunch = enabled === true;
    this.save();
  }

  // ------------------------------------------------------------- 更新跳过版本

  /** 用户点过「跳过本次更新」的版本；空串表示没有跳过。 */
  getSkipUpdateVersion() {
    const value = this.data.skipUpdateVersion;
    return typeof value === 'string' && value.trim() ? value.trim() : '';
  }

  /** 持久化跳过的版本号；同版本不再提示。传空值清除。 */
  setSkipUpdateVersion(version) {
    const value = typeof version === 'string' ? version.trim().slice(0, 32) : '';
    this.data.skipUpdateVersion = value || null;
    this.save();
    return this.data.skipUpdateVersion || '';
  }

  getWindowBounds() {
    const bounds = this.data.window.bounds;
    if (!bounds || typeof bounds !== 'object') return null;
    const { x, y, width, height } = bounds;
    if (![x, y, width, height].every((value) => Number.isFinite(value))) return null;
    if (width < 480 || height < 400) return null;
    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
    };
  }

  setWindowBounds(bounds) {
    if (!bounds) return;
    this.data.window.bounds = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    };
    this.save();
  }
}

module.exports = {
  BridgeStore,
  DEFAULTS,
  PREFS_FILE,
  TOKEN_FILE,
  MANUAL_TOKEN_FILE,
  MANUAL_PEER_TOKEN_FILE,
  MANUAL_FORWARD_TOKEN_FILE,
  CLOSE_BEHAVIORS,
  DEFAULT_CLOSE_BEHAVIOR,
  normalizeCloseBehavior,
  normalizeManualRecord,
  migrateClose,
};