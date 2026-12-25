'use strict';

/**
 * 客户端更新检查的纯函数（Windows / Linux 客户端共用同一份实现）。
 *
 * 为什么要单独一个模块：
 *   - 主进程要用它选平台链接、比较版本；
 *   - preload 也要用它清洗渲染进程递上来的 IPC 入参（页面内容不可信）；
 *   - 这里不 require('electron')，node:test 可以直接单测，不需要起 Electron。
 *
 * 契约（docs/handoff/v76-client-update.md §1）：
 *   - `version` 是可省略的语义化版本 `x.y.z`，客户端只比较数字段；
 *   - `url` 必须 http(s)，拒绝 javascript: / file: / 本地路径；
 *   - `sha256` 可选，存在时必须是 64 位十六进制；
 *   - `size` 可选，存在时必须是正整数（下载完成后校验字节数）。
 */

const MAX_LINK_COUNT = 32;
const MAX_URL_LENGTH = 2048;
const MAX_TEXT_LENGTH = 200;
const MAX_VERSION_LENGTH = 40;
const MAX_LINK_SIZE = 8 * 1024 * 1024 * 1024; // 8GB 上限：安装包不可能是无限大
const WINDOWS_PLATFORMS = new Set(['windows', 'windows-classic']);
const SHA256_RE = /^[a-f0-9]{64}$/;
const VERSION_RE = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/;

/** 折叠空白、裁剪长度的纯文本（不做 HTML 处理，调用方一律 textContent / 原生控件） */
function cleanText(value, limit = MAX_TEXT_LENGTH) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/**
 * 归一化语义化版本：接受 `1.0.4` / `v1.0.4`，去掉前导零；非法返回 ''。
 * @param {unknown} value
 * @returns {string}
 */
function normalizeVersion(value) {
  if (typeof value !== 'string') return '';
  const match = VERSION_RE.exec(value.trim());
  if (!match) return '';
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (!parts.every((part) => Number.isSafeInteger(part))) return '';
  const text = `${parts[0]}.${parts[1]}.${parts[2]}`;
  return text.length <= MAX_VERSION_LENGTH ? text : '';
}

/** 解析成 [major, minor, patch]；非法返回 null */
function parseVersion(value) {
  const text = normalizeVersion(value);
  if (!text) return null;
  return text.split('.').map((part) => Number(part));
}

/**
 * 比较两个版本：a > b 返回 1，相等 0，a < b 返回 -1；任一非法返回 null。
 * 只比较数字段，不处理 prerelease（契约里没有）。
 */
function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] > right[index]) return 1;
    if (left[index] < right[index]) return -1;
  }
  return 0;
}

/** 只接受绝对 http(s) URL，其余（javascript:/file:/data:/相对路径）返回 '' */
function normalizeHttpUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (!parsed.hostname) return '';
  return parsed.toString();
}

/**
 * 清洗一条下载链接。无法安全使用（缺平台/缺 http(s) 地址）时返回 null，
 * 可选字段非法时只丢字段，不丢整条链接。
 */
function sanitizeLink(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const platform = cleanText(raw.platform, 20).toLowerCase();
  if (!/^[a-z0-9_-]{2,20}$/.test(platform)) return null;
  const url = normalizeHttpUrl(raw.url);
  if (!url) return null;

  const version = normalizeVersion(raw.version);
  const shaRaw = typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : '';
  const sha256 = SHA256_RE.test(shaRaw) ? shaRaw : '';
  const sizeRaw = Number(raw.size);
  const size = Number.isFinite(sizeRaw) && sizeRaw > 0 && sizeRaw <= MAX_LINK_SIZE
    ? Math.trunc(sizeRaw)
    : 0;

  return {
    platform,
    label: cleanText(raw.label, 60) || platform,
    url,
    note: cleanText(raw.note, MAX_TEXT_LENGTH),
    version,
    sha256,
    size,
    forceUpdate: raw.forceUpdate === true,
  };
}

/**
 * 清洗整个 `/api/site/download` 响应。渲染进程传来的 JSON 不可信：
 * 丢掉非法链接、限制条数；`configured` 只认布尔 true。
 */
function sanitizeUpdatePayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const links = Array.isArray(raw.links)
    ? raw.links.slice(0, MAX_LINK_COUNT).map(sanitizeLink).filter(Boolean)
    : [];
  return { configured: raw.configured === true, links };
}

/** 按客户端平台取链接（聊天端 windows/linux） */
function pickLinkForPlatform(payload, platform, currentVersion = '') {
  if (!payload || !Array.isArray(payload.links)) return null;
  const target = cleanText(platform, 20).toLowerCase();
  const candidates = payload.links.filter((link) => link && link.platform === target);
  if (candidates.length <= 1) return candidates[0] || null;
  // 同平台可同时发布安装包/镜像。自动更新挑能证明比本机新的、且有可安装后缀的条目；
  // 同版本候选中优先版本号一致、带校验信息的链接，避免下载列表展示多个时反复提示旧包。
  const newer = candidates.filter((link) => link.version && shouldOfferUpdate({ link, currentVersion }));
  const pool = newer.length ? newer : candidates.filter((link) => link.version);
  const installable = pool.filter((link) => classifyLinkKind(target, link));
  const ranked = installable.length ? installable : pool.length ? pool : candidates;
  if (newer.length > 0) {
    return ranked.reduce((best, link) =>
      !best || compareVersions(link.version, best.version) > 0 ? link : best, null);
  }
  return ranked[0] || null;
}

/**
 * 是否需要提示更新。
 * `version` 缺失 → 不提示（管理员没填版本时静默，见契约 §1）；
 * `remote <= current` → 不提示。
 * @param {{ link?: object|null, currentVersion?: string }} input
 * @returns {boolean}
 */
function shouldOfferUpdate(input = {}) {
  const { link, currentVersion } = input || {};
  if (!link || !link.version) return false;
  const comparison = compareVersions(link.version, currentVersion);
  if (comparison === null || comparison <= 0) return false;
  return true;
}

function getUpdatePromptOptions(forceUpdate) {
  return forceUpdate
    ? { buttons: ['更新', '退出应用'], defaultId: 0, cancelId: 1 }
    : { buttons: ['更新', '取消', '忽略本次更新'], defaultId: 0, cancelId: 1 };
}

function getUpdateResponseAction(response, forceUpdate) {
  if (response === 0) return 'open';
  if (forceUpdate && response !== 0) return 'quit';
  if (response === 1) return 'cancel';
  if (response === 2) return 'ignore';
  return 'dismiss';
}

/**
 * 是否为 Windows 客户端平台（x64 标准版 windows / 32 位经典版 windows-classic）。
 * 两个平台都只接受 .exe 安装包；更新链接互不串用。
 */
function isWindowsPlatform(platform) {
  return WINDOWS_PLATFORMS.has(cleanText(platform, 20).toLowerCase());
}

/**
 * 安装包类型（决定校验 magic bytes 与安装方式）：
 *   windows / windows-classic → 'exe'；linux → 'deb' / 'tar.gz'；其它 → ''（拒绝自动安装）。
 */
function classifyLinkKind(platform, link) {
  if (!link || typeof link.url !== 'string') return '';
  let pathname = '';
  try {
    pathname = new URL(link.url).pathname.toLowerCase();
  } catch (_) {
    return '';
  }
  const target = cleanText(platform, 20).toLowerCase();
  if (isWindowsPlatform(target)) return pathname.endsWith('.exe') ? 'exe' : '';
  if (pathname.endsWith('.deb')) return 'deb';
  if (pathname.endsWith('.tar.gz') || pathname.endsWith('.tgz')) return 'tar.gz';
  return '';
}

module.exports = {
  MAX_LINK_COUNT,
  MAX_LINK_SIZE,
  cleanText,
  normalizeVersion,
  parseVersion,
  compareVersions,
  normalizeHttpUrl,
  sanitizeLink,
  sanitizeUpdatePayload,
  pickLinkForPlatform,
  shouldOfferUpdate,
  getUpdatePromptOptions,
  getUpdateResponseAction,
  isWindowsPlatform,
  classifyLinkKind,
};
