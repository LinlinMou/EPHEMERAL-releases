'use strict';

/**
 * 纯协议模块（不依赖 Electron，可在 node --test 下直接测试）：
 *   - 配对码规范化 / 分组 / 校验
 *   - 深链 qiniao-bridge://pair?... / qiniao-bridge://direct?... 解析与拼装
 *   - 直连（manual）配置补丁的归一化
 *   - 平台地址安全校验
 *   - 由 base + botId 推导 OneBot 网关地址（http→ws / https→wss）
 */

const PROTOCOL_VERSION = 1;
const SCHEME = 'qiniao-bridge';
const DEFAULT_BASE = 'https://qiniao.us.ci';
const DEFAULT_ASTRBOT_URL = 'ws://127.0.0.1:8780/ws';

/** 方向（契约 §11.1）：reverse=拨 AstrBot 反向 WS；forward=监听端口等对端连入。 */
const MODES = Object.freeze(['reverse', 'forward']);
const DEFAULT_MODE = 'reverse';

/** 归一化方向：缺省/未知值都回退 reverse（与服务端 §11.3 的宽松策略一致）。 */
function normalizeMode(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === 'forward'
    ? 'forward'
    : 'reverse';
}

function manualText(value) {
  return typeof value === 'string' ? value.trim() : String(value == null ? '' : value).trim();
}

/**
 * 归一化「直连模式」配置补丁（契约 §2 / §4）。
 *
 * 关键语义（store / IPC / 深链共用同一份规则）：
 *   - 字段缺省（undefined）= 修改时保留原值，因此结果里直接省略该键；
 *   - 空串 = 清除（token 也按此处理，写回空串）；
 *   - 未知方向不写进补丁，交给 applyManualConfig 报 mode_invalid（normalizeMode 的宽松回退
 *     只适合展示，不适合静默吞掉用户的错误输入）；
 *   - token 是手填值，允许误粘贴空白，统一 trim；URL / selfId 同理。
 */
function normalizeManual(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const patch = {};

  if (input.enabled !== undefined) {
    patch.enabled = input.enabled === true || input.enabled === 'true' || input.enabled === 1;
  }

  if (input.mode !== undefined && input.mode !== null && manualText(input.mode) !== '') {
    const mode = manualText(input.mode).toLowerCase();
    if (mode === 'reverse' || mode === 'forward') patch.mode = mode;
  }

  const endpoint = (raw, tokenKey) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const section = {};
    if (raw.url !== undefined) section.url = manualText(raw.url);
    if (raw.token !== undefined) section[tokenKey] = manualText(raw.token);
    if (raw.selfId !== undefined) section.selfId = manualText(raw.selfId);
    return section;
  };

  const platform = endpoint(input.platform, 'token');
  if (platform) patch.platform = platform;
  const peer = endpoint(input.peer, 'token');
  if (peer) patch.peer = peer;

  if (input.forward && typeof input.forward === 'object' && !Array.isArray(input.forward)) {
    const raw = input.forward;
    const forward = {};
    if (raw.host !== undefined) forward.host = raw.host === 'all' ? 'all' : '127.0.0.1';
    if (raw.port !== undefined) {
      const port = Number(raw.port);
      // 非法端口也写进来，让 applyManualConfig 能报 port_invalid 而不是静默丢弃。
      if (Number.isFinite(port)) forward.port = Math.trunc(port);
    }
    if (raw.peerToken !== undefined) forward.peerToken = manualText(raw.peerToken);
    patch.forward = forward;
  }

  return patch;
}

/**
 * 拼装一键配置深链（契约 §3），与 parseDeepLink 的 direct 分支互逆：
 *   qiniao-bridge://direct?platform=<url>&platform_token=<token>...&mode=...&v=1
 * 空值/未填的键直接省略；v 固定为当前协议版本。
 * 注意：token 会出现在链接里，调用方只应在用户主动复制时生成，日志/状态里不得回显。
 */
function buildDirectLink(config = {}) {
  const platform = config.platform && typeof config.platform === 'object' ? config.platform : {};
  const peer = config.peer && typeof config.peer === 'object' ? config.peer : {};
  const params = [];
  const push = (key, value) => {
    if (value === undefined || value === null) return;
    const text = String(value).trim();
    if (!text) return;
    params.push(`${key}=${encodeURIComponent(text)}`);
  };
  push('platform', platform.url);
  push('platform_token', platform.token);
  push('platform_self_id', platform.selfId);
  push('peer', peer.url);
  push('peer_token', peer.token);
  push('peer_self_id', peer.selfId);
  if (config.mode !== undefined && config.mode !== null && manualText(config.mode) !== '') {
    push('mode', normalizeMode(config.mode));
  }
  // 正向（监听）模式的三个参数是可选的：不写就沿用客户端已存的监听设置。
  const forward = config.forward && typeof config.forward === 'object' ? config.forward : {};
  push('forward_host', forward.host);
  push('forward_port', forward.port);
  push('forward_token', forward.peerToken);
  params.push(`v=${PROTOCOL_VERSION}`);
  return `${SCHEME}://direct?${params.join('&')}`;
}

// Crockford Base32：去掉 I / L / O / U
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 12;
const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{12}$/;
// 常见手误：I / L 视为 1，O 视为 0
const AMBIGUOUS = { I: '1', L: '1', O: '0' };

/**
 * 规范化配对码：大写、去掉所有非字母数字、修正常见手误。
 * 接受带连字符（XXXX-XXXX-XXXX）或不带连字符的输入。
 */
function normalizeCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/[ILO]/g, (ch) => AMBIGUOUS[ch]);
}

/** 展示分组：XXXX-XXXX-XXXX（输入不足 12 位时按已有长度分组）。 */
function formatCode(raw) {
  const code = normalizeCode(raw);
  const groups = [];
  for (let i = 0; i < code.length && i < CODE_LENGTH; i += 4) {
    groups.push(code.slice(i, i + 4));
  }
  return groups.join('-');
}

/** 配对码是否是合法的 12 位 Crockford Base32。 */
function isValidCode(raw) {
  return CODE_RE.test(normalizeCode(raw));
}

function isLoopbackHost(hostname) {
  if (!hostname) return false;
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost'
    || host === '127.0.0.1'
    || host === '::1'
    || host === '0.0.0.0'
    || host.endsWith('.localhost');
}

/**
 * 平台地址安全校验：
 *   - https 任意主机；
 *   - http 只允许回环地址（本机隔离实例 / 自测）。
 * 契约 §2.5：生产必须在 TLS 上兑换 token。
 */
function isAllowedBase(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  let url;
  try {
    url = new URL(raw.trim());
  } catch (_) {
    return false;
  }
  if (url.protocol === 'https:') return Boolean(url.hostname);
  if (url.protocol === 'http:') return isLoopbackHost(url.hostname);
  return false;
}

/** 由 base + botId 推导网关地址：https→wss、http→ws，路径 /onebot/v11/ws/{botId}。 */
function deriveGatewayUrl(base, botId) {
  const url = new URL(base);
  const scheme = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const id = encodeURIComponent(String(botId == null ? '' : botId));
  return `${scheme}//${url.host}/onebot/v11/ws/${id}`;
}

/** 校验网关地址只允许 ws / wss。 */
function isValidGatewayUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'ws:' || url.protocol === 'wss:';
  } catch (_) {
    return false;
  }
}

/**
 * 监听地址（正向腿在本机监听时用）：
 *   - `all` / `0.0.0.0` → 归一化成 `all`（绑定 0.0.0.0）；
 *   - `127.0.0.1` / `localhost` → 归一化成 `127.0.0.1`；
 *   - 其它合法 IPv4（局域网网卡地址）→ 原样保留，ForwardLeg 会直接绑这个地址。
 * 不看 IPv6：Windows 上填 `::1` 的用户极少，且很容易和端口写法混淆，先把 IPv4 做稳。
 */
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isValidListenHost(raw) {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!text) return false;
  if (text === 'all' || text === '0.0.0.0' || text === '127.0.0.1' || text === 'localhost') return true;
  const matched = IPV4_RE.exec(text);
  return Boolean(matched) && matched.slice(1).every((part) => Number(part) <= 255);
}

function normalizeListenHost(raw) {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (text === 'all' || text === '0.0.0.0') return 'all';
  if (text === 'localhost' || text === '') return '127.0.0.1';
  return isValidListenHost(text) ? text : '127.0.0.1';
}
const DEEP_LINK_ERRORS = {
  empty: '深链为空',
  malformed: '深链格式不正确',
  scheme: '不是 qiniao-bridge 深链',
  action: '未知的深链动作（只支持 pair / direct / config）',
  code_invalid: '配对码格式不正确',
  unsupported_version: '客户端版本过旧，请升级后重新配对',
  insecure_base: '不安全的平台地址（生产环境必须使用 https）',
  url_invalid: '地址必须是 ws:// 或 wss://（不支持 http/https）',
  platform_missing: '直连深链缺少平台地址（必须是 ws:// 或 wss://）',
  peer_missing: '反向直连需要填写对端地址（必须是 ws:// 或 wss://）',
};

/** 深链版本规则（pair / direct 共用）：缺省视为 v1；给了就必须是 1。 */
function checkDeepLinkVersion(rawVersion) {
  if (rawVersion == null || rawVersion === '') return null;
  const version = Number(rawVersion);
  if (!Number.isFinite(version) || Math.trunc(version) !== PROTOCOL_VERSION) {
    return {
      ok: false,
      error: 'unsupported_version',
      message: DEEP_LINK_ERRORS.unsupported_version,
      version: rawVersion,
    };
  }
  return null;
}

/**
 * pair 分支：结构与 v1.3.x 完全一致（仅新增 action 字段），现有调用方依赖
 * code / codeFormatted / base / botId / mode / version。
 */
function parsePairDeepLink(params) {
  const code = normalizeCode(params.get('code') || '');
  if (!isValidCode(code)) {
    return { ok: false, error: 'code_invalid', message: DEEP_LINK_ERRORS.code_invalid };
  }

  const versionError = checkDeepLinkVersion(params.get('v'));
  if (versionError) return versionError;

  const base = (params.get('base') || '').trim();
  if (base && !isValidBaseText(base)) {
    return { ok: false, error: 'insecure_base', message: DEEP_LINK_ERRORS.insecure_base };
  }
  const botId = (params.get('bot') || '').trim();
  const mode = normalizeMode(params.get('mode'));

  return {
    ok: true,
    code,
    codeFormatted: formatCode(code),
    base,
    botId,
    mode,
    version: PROTOCOL_VERSION,
    action: 'pair',
  };
}

/**
 * direct 分支（契约 §3）：
 *   platform / peer 只要给了就必须是 ws(s)；platform 必填，reverse 时 peer 也必填；
 *   整条链要么全部生效、要么拒绝，不做半套配置。
 * 返回 { ok:true, action:'direct', platform:{url,token,selfId}, peer:{...}, mode, version }。
 */
/**
 * config 分支（契约 §8.2）：`qiniao-bridge://config[?tab=astrbot|maibot]`。
 * 只做「打开配置页」，不带任何配置，幂等；tab 只决定向导默认展示哪一侧。
 */
function parseConfigDeepLink(params) {
  const raw = (params.get('tab') || '').trim().toLowerCase();
  const tab = raw === 'astrbot' || raw === 'maibot' ? raw : '';
  return { ok: true, action: 'config', tab, version: PROTOCOL_VERSION };
}
function parseDirectDeepLink(params) {
  const versionError = checkDeepLinkVersion(params.get('v'));
  if (versionError) return versionError;

  const endpoint = (prefix) => ({
    url: (params.get(prefix) || '').trim(),
    token: (params.get(`${prefix}_token`) || '').trim(),
    selfId: (params.get(`${prefix}_self_id`) || '').trim(),
  });
  const platform = endpoint('platform');
  const peer = endpoint('peer');
  const mode = normalizeMode(params.get('mode'));

  if (!platform.url) {
    return { ok: false, error: 'url_invalid', field: 'platform', message: DEEP_LINK_ERRORS.platform_missing };
  }
  if (!isValidGatewayUrl(platform.url)) {
    return { ok: false, error: 'url_invalid', field: 'platform', message: DEEP_LINK_ERRORS.url_invalid };
  }
  if (peer.url && !isValidGatewayUrl(peer.url)) {
    return { ok: false, error: 'url_invalid', field: 'peer', message: DEEP_LINK_ERRORS.url_invalid };
  }
  if (mode === 'reverse' && !peer.url) {
    return { ok: false, error: 'url_invalid', field: 'peer', message: DEEP_LINK_ERRORS.peer_missing };
  }

  // 正向监听参数（可选）：给了才校验/覆盖，没给就沿用客户端已存配置。
  const forward = { host: '', port: null, peerToken: (params.get('forward_token') || '').trim() };
  const rawHost = (params.get('forward_host') || '').trim().toLowerCase();
  if (rawHost) {
    if (rawHost === 'all' || rawHost === '0.0.0.0') forward.host = 'all';
    else if (rawHost === '127.0.0.1' || rawHost === 'loopback') forward.host = '127.0.0.1';
    else if (rawHost === 'localhost') forward.host = '127.0.0.1';
    else if (isValidListenHost(rawHost) && rawHost !== 'all' && rawHost !== '0.0.0.0') forward.host = rawHost;
    else {
      return { ok: false, error: 'port_invalid', field: 'forward_host', message: DEEP_LINK_ERRORS.forward_host_invalid };
    }
  }
  const rawPort = (params.get('forward_port') || '').trim();
  if (rawPort) {
    if (!/^\d{1,5}$/.test(rawPort)) {
      return { ok: false, error: 'port_invalid', field: 'forward_port', message: DEEP_LINK_ERRORS.forward_port_invalid };
    }
    const port = Number(rawPort);
    if (port < 1 || port > 65535) {
      return { ok: false, error: 'port_invalid', field: 'forward_port', message: DEEP_LINK_ERRORS.forward_port_invalid };
    }
    forward.port = port;
  }

  return {
    ok: true,
    action: 'direct',
    platform,
    peer,
    forward,
    mode,
    version: PROTOCOL_VERSION,
  };
}

/**
 * 解析深链：
 *   qiniao-bridge://pair?code=<CODE>&base=<ORIGIN>&bot=<BOT_ID>&mode=<reverse|forward>&v=1
 *   qiniao-bridge://direct?platform=<ws(s) url>&platform_token=<token>&...&v=1
 * 返回 { ok:true, action:'pair'|'direct', ... } 或 { ok:false, error, message, version? }。
 */
function parseDeepLink(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'empty', message: DEEP_LINK_ERRORS.empty };
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch (_) {
    return { ok: false, error: 'malformed', message: DEEP_LINK_ERRORS.malformed };
  }
  if (url.protocol.toLowerCase() !== `${SCHEME}:`) {
    return { ok: false, error: 'scheme', message: DEEP_LINK_ERRORS.scheme };
  }
  // qiniao-bridge://pair?... → hostname=action；qiniao-bridge:pair?... → pathname=action
  const action = (url.hostname || url.pathname.replace(/^\/+/, '').split('/')[0] || '').toLowerCase();
  if (action !== 'pair' && action !== 'direct' && action !== 'config') {
    return { ok: false, error: 'action', message: DEEP_LINK_ERRORS.action };
  }
  const params = url.searchParams;
  if (action === 'config') return parseConfigDeepLink(params);
  return action === 'direct' ? parseDirectDeepLink(params) : parsePairDeepLink(params);
}

function isValidBaseText(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:') return Boolean(url.hostname);
    if (url.protocol === 'http:') return isLoopbackHost(url.hostname);
    return false;
  } catch (_) {
    return false;
  }
}

/** 从 argv 中挑出第一个深链。 */
function findDeepLinkInArgv(argv) {
  if (!Array.isArray(argv)) return null;
  for (const arg of argv) {
    if (typeof arg === 'string' && new RegExp(`^${SCHEME}:`, 'i').test(arg.trim())) {
      return arg.trim();
    }
  }
  return null;
}

module.exports = {
  PROTOCOL_VERSION,
  SCHEME,
  DEFAULT_BASE,
  DEFAULT_ASTRBOT_URL,
  MODES,
  DEFAULT_MODE,
  CODE_ALPHABET,
  CODE_LENGTH,
  DEEP_LINK_ERRORS,
  normalizeMode,
  normalizeManual,
  buildDirectLink,
  normalizeCode,
  formatCode,
  isValidCode,
  isAllowedBase,
  isValidBaseText,
  isValidListenHost,
  normalizeListenHost,
  isLoopbackHost,
  deriveGatewayUrl,
  isValidGatewayUrl,
  parseDeepLink,
  findDeepLinkInArgv,
};