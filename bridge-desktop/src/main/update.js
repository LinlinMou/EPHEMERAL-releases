'use strict';

/**
 * 栖鸟桥 · 客户端自动更新（v1.3.0）。
 *
 * 本文件保持**纯逻辑 + 通用 Node 网络**（不 require electron），可以直接 `node --test`：
 *   - 版本比较 / 站点 links 清洗 / 安装包格式判定 / 弹窗文案 / Linux 替换脚本；
 *   - `fetchJson` 与 `downloadUpdateFile` 只依赖 http/https + fs，测试用本机临时 HTTP 服务；
 *   - 自定义 `agent` / `lookup` 由调用方注入（主进程传 Accelerator 的 getAgent/getLookup，
 *     走 CF 优选；TLS/SNI/证书仍按原域名校验）。
 *
 * 真正弹窗、下载进度、spawn 安装器、退出与重启在 src/main/updater.js。
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120000;
const MAX_REDIRECTS = 5;
const MAX_NOTE_CHARS = 500;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_FILE_NAME_CHARS = 120;

const VERSION_PATTERN = /^\d{1,6}(?:\.\d{1,6}){0,2}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;

/* ------------------------------- 版本 / 平台 ------------------------------ */

/** win32 → windows；其它保持原值（linux / darwin…） */
function platformKey(platform) {
  return platform === 'win32' ? 'windows' : String(platform || '').toLowerCase();
}

function stripVersionPrefix(raw) {
  return String(raw == null ? '' : raw).trim().replace(/^v/i, '');
}

/** '1.2' / 'v1.2.0' → [1,2,0]；非法返回 null */
function parseVersion(raw) {
  const text = stripVersionPrefix(raw);
  if (!VERSION_PATTERN.test(text)) return null;
  const parts = text.split('.').map((part) => Number(part));
  while (parts.length < 3) parts.push(0);
  return parts;
}

/** 规范化为 x.y.z；非法返回空串 */
function normalizeVersion(raw) {
  const parsed = parseVersion(raw);
  return parsed ? parsed.join('.') : '';
}

/** 只比较数字段：remote > current 返回 1，相等 0，更小 -1；任一非法返回 null。 */
function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] > b[index]) return 1;
    if (a[index] < b[index]) return -1;
  }
  return 0;
}

function isNewerVersion(remote, current) {
  return compareVersions(remote, current) === 1;
}

/* -------------------------------- URL / 链接 ------------------------------- */

function isHttpUrl(raw) {
  try {
    const parsed = new URL(String(raw || ''));
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch (_) {
    return false;
  }
}

/** 只允许 http(s)、必须带 host；拒绝 javascript:/file:/本地路径/带账号密码的 URL。 */
function sanitizeDownloadUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw || '').trim());
  } catch (_) {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (!parsed.hostname) return '';
  if (parsed.username || parsed.password) return '';
  return parsed.toString();
}

function sanitizeFileName(raw, fallback = 'qiniao-bridge-update.bin') {
  const text = String(raw || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, MAX_FILE_NAME_CHARS)
    .trim();
  return text || fallback;
}

/** 从下载地址取文件名（URL decode 后清洗；非法时用 fallback）。 */
function fileNameFromUrl(url, fallback) {
  try {
    const parsed = new URL(String(url));
    const last = parsed.pathname.split('/').filter(Boolean).pop() || '';
    let decoded = last;
    try {
      decoded = decodeURIComponent(last);
    } catch (_) {
      decoded = last;
    }
    return sanitizeFileName(decoded, fallback);
  } catch (_) {
    return sanitizeFileName('', fallback);
  }
}

/**
 * 清洗站点下发的单条 link。
 * 版本/大小/哈希均可省略；非法字段一律丢弃（不是整条丢弃）。
 * @returns {{platform:string,label:string,url:string,note:string,version:string,sha256:string,size:number}|null}
 */
function sanitizeLink(raw, platform) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const expected = platformKey(platform);
  const actual = platformKey(raw.platform);
  if (!expected || actual !== expected) return null;

  const url = sanitizeDownloadUrl(raw.url);
  if (!url) return null;

  const version = normalizeVersion(raw.version);
  const sha256 = typeof raw.sha256 === 'string' && SHA256_PATTERN.test(raw.sha256.trim())
    ? raw.sha256.trim().toLowerCase()
    : '';
  const rawSize = Number(raw.size);
  const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.trunc(rawSize) : 0;
  const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 80) : '';
  const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, MAX_NOTE_CHARS) : '';

  return { platform: expected, label, url, note, version, sha256, size };
}

/** 站点返回 `{configured,links}`；也兼容直接传 links 数组。 */
function normalizeLinks(payload, platform) {
  if (!payload || typeof payload !== 'object') return [];
  if (payload.configured === false) return [];
  const rows = Array.isArray(payload.links)
    ? payload.links
    : (Array.isArray(payload) ? payload : []);
  const links = [];
  for (const row of rows) {
    const link = sanitizeLink(row, platform);
    if (link) links.push(link);
  }
  return links;
}

/** 同平台多条时取版本最高的一条；没有版本号的管理员没填版本 → 不提示更新。 */
function pickUpdateLink(payload, platform) {
  const links = normalizeLinks(payload, platform).filter((link) => link.version);
  if (links.length === 0) return null;
  links.sort((a, b) => compareVersions(b.version, a.version) || 0);
  return links[0];
}

/**
 * 判断这次检查要不要弹更新。
 * @returns {{
 *   status: 'available'|'up-to-date'|'skipped'|'unavailable',
 *   reason: string, link: object|null, currentVersion: string, remoteVersion: string
 * }}
 */
function buildUpdatePlan({
  payload,
  platform,
  currentVersion,
  skippedVersion = '',
  sessionHiddenVersions = [],
} = {}) {
  const current = normalizeVersion(currentVersion);
  const base = {
    link: null,
    currentVersion: current || String(currentVersion || ''),
    remoteVersion: '',
  };
  if (!current) return { ...base, status: 'unavailable', reason: 'invalid-current-version' };

  const link = pickUpdateLink(payload, platform);
  if (!link) return { ...base, status: 'unavailable', reason: 'no-version' };

  const remote = link.version;
  const comparison = compareVersions(remote, current);
  if (comparison === null) return { ...base, status: 'unavailable', reason: 'invalid-remote-version' };

  const result = { ...base, link, remoteVersion: remote };
  if (comparison <= 0) return { ...result, status: 'up-to-date', reason: 'not-newer' };

  const hidden = Array.isArray(sessionHiddenVersions) ? sessionHiddenVersions : [];
  const skipped = normalizeVersion(skippedVersion);
  if ((skipped && compareVersions(skipped, remote) === 0)
    || hidden.some((item) => normalizeVersion(item) === remote)) {
    return { ...result, status: 'skipped', reason: 'skipped-version' };
  }
  return { ...result, status: 'available', reason: 'newer' };
}

/* ------------------------------- 安装包判定 ------------------------------- */

/** 这个安装包用什么方式更新：exe（Windows 静默安装）/ deb / tar；不支持返回 null。 */
function installStrategy({ platform, url } = {}) {
  const key = platformKey(platform);
  const clean = sanitizeDownloadUrl(url);
  if (!clean) return null;
  let pathname = '';
  try {
    pathname = new URL(clean).pathname.toLowerCase();
  } catch (_) {
    return null;
  }
  if (key === 'windows') {
    return pathname.endsWith('.exe') ? 'exe' : null;
  }
  if (key === 'linux') {
    if (pathname.endsWith('.deb')) return 'deb';
    if (pathname.endsWith('.tar.gz') || pathname.endsWith('.tgz')) return 'tar';
    return null;
  }
  return null;
}

/**
 * 「发现新版本」原生弹窗参数（Electron dialog.showMessageBox 兼容；纯函数便于断言）。
 */
function buildUpdateDialog(plan) {
  const link = plan && plan.link ? plan.link : {};
  const lines = [`当前版本：${plan && plan.currentVersion ? plan.currentVersion : '未知'}`];
  lines.push(`新版本：${plan && plan.remoteVersion ? plan.remoteVersion : link.version || '未知'}`);
  if (link.size > 0) lines.push(`安装包大小：${formatBytes(link.size)}`);
  if (link.note) lines.push(`更新说明：${link.note}`);
  return {
    type: 'info',
    title: '发现新版本',
    message: `发现新版本 ${plan && plan.remoteVersion ? plan.remoteVersion : ''}`.trim(),
    detail: lines.join('\n'),
    buttons: ['更新', '取消', '跳过本次更新'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '未知大小';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/* ------------------------------ Linux 替换脚本 ---------------------------- */

function quoteSh(value) {
  return `'${String(value == null ? '' : value).replace(/'/g, "'\\''")}'`;
}

/**
 * 退出当前进程后：把解压目录覆盖到安装目录并重启。
 * 由 detached `/bin/sh` 执行；脚本里所有路径都做单引号转义。
 */
function buildLinuxSwapScript({ pid, srcDir, destDir, exeName = 'qiniao-bridge' }) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('pid 必须是正整数');
  if (!srcDir || !destDir) throw new Error('srcDir / destDir 不能为空');
  const exe = path.posix.join(String(destDir), exeName);
  return [
    '#!/bin/sh',
    'set -e',
    `while kill -0 ${pid} 2>/dev/null; do sleep 0.5; done`,
    `cp -a ${quoteSh(srcDir)}/. ${quoteSh(destDir)}/`,
    `chmod +x ${quoteSh(exe)} 2>/dev/null || true`,
    `nohup ${quoteSh(exe)} >/dev/null 2>&1 &`,
    '',
  ].join('\n');
}

/* -------------------------------- 网络请求 -------------------------------- */

function requestOnce(url, options = {}, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(String(url));
    } catch (err) {
      reject(new Error(`下载地址无效：${err && err.message ? err.message : err}`));
      return;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(new Error('只支持 http / https 下载地址'));
      return;
    }
    const isHttps = target.protocol === 'https:';
    const transport = isHttps ? https : http;
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
    const headers = {
      'user-agent': options.userAgent || 'QiNiaoBridgeUpdate/1.3.0',
      accept: options.accept || '*/*',
      ...(options.headers || {}),
    };
    const requestOptions = {
      method: options.method || 'GET',
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      headers,
    };
    // https 用注入的 Agent（Accelerator.getAgent）；http/无 Agent 时传 lookup 也能走 CF 优选。
    if (isHttps && options.agent) requestOptions.agent = options.agent;
    else if (typeof options.lookup === 'function') requestOptions.lookup = options.lookup;

    let req;
    try {
      req = transport.request(requestOptions, (response) => {
        const status = response.statusCode || 0;
        const location = response.headers.location;
        if ([301, 302, 303, 307, 308].includes(status) && location) {
          response.resume();
          if (redirectsLeft <= 0) {
            reject(new Error('重定向次数过多'));
            return;
          }
          let next;
          try {
            next = new URL(location, target).toString();
          } catch (_) {
            reject(new Error('重定向地址无效'));
            return;
          }
          if (!isHttpUrl(next)) {
            reject(new Error('重定向到了不支持的地址'));
            return;
          }
          resolve(requestOnce(next, options, redirectsLeft - 1));
          return;
        }
        resolve({ response, finalUrl: target.toString() });
      });
    } catch (err) {
      reject(err);
      return;
    }
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', reject);
    if (options.body !== undefined) req.end(options.body);
    else req.end();
  });
}

/**
 * GET 一个 JSON 接口（自动跟随重定向；限制响应体积）。
 * @returns {Promise<{status:number, finalUrl:string, data:any}>}
 */
async function fetchJson(url, options = {}) {
  const { response, finalUrl } = await requestOnce(url, {
    ...options,
    accept: 'application/json',
  });
  const status = response.statusCode || 0;
  if (status < 200 || status >= 300) {
    response.resume();
    throw new Error(`请求失败（HTTP ${status}）`);
  }
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_JSON_BYTES;
  const text = await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    response.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        response.destroy(new Error('响应内容过大'));
        return;
      }
      chunks.push(chunk);
    });
    response.on('error', reject);
    response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (_) {
    throw new Error('接口返回的不是合法 JSON');
  }
  return { status, finalUrl, data };
}

/**
 * 下载到指定文件（流式、支持重定向、可注入 agent/lookup）。不负责校验。
 * @returns {Promise<{filePath:string, bytes:number, contentLength:number}>}
 */
async function downloadFile(url, options = {}) {
  if (!options.filePath) throw new Error('缺少下载目标路径');
  const filePath = path.resolve(String(options.filePath));
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });

  const { response } = await requestOnce(url, {
    ...options,
    timeoutMs: Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_DOWNLOAD_TIMEOUT_MS,
    accept: 'application/octet-stream',
  });
  const status = response.statusCode || 0;
  if (status < 200 || status >= 300) {
    response.resume();
    throw new Error(`下载失败（HTTP ${status}）`);
  }

  const contentLength = Number(response.headers['content-length']) || 0;
  const writeStream = fs.createWriteStream(filePath, { flags: 'w' });
  let received = 0;
  let settled = false;

  try {
    await new Promise((resolve, reject) => {
      const fail = (err) => {
        if (settled) return;
        settled = true;
        response.destroy();
        writeStream.destroy();
        reject(err);
      };
      response.on('data', (chunk) => {
        received += chunk.length;
        if (typeof options.onProgress === 'function') {
          try {
            options.onProgress(
              contentLength > 0 ? Math.min(1, received / contentLength) : 0,
              received,
              contentLength,
            );
          } catch (_) {
            /* 进度回调失败不影响下载 */
          }
        }
      });
      response.on('error', fail);
      writeStream.on('error', fail);
      writeStream.on('finish', () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      response.pipe(writeStream);
    });
  } catch (err) {
    try {
      await fs.promises.unlink(filePath);
    } catch (_) {
      /* ignore */
    }
    throw err;
  }

  const stat = await fs.promises.stat(filePath);
  return { filePath, bytes: stat.size, contentLength };
}

/* ---------------------------------- 校验 ---------------------------------- */

function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * 校验下载到的安装包：size 存在时逐字节核对；sha256 存在时重算哈希。
 * 两个字段都没有时视为「无校验信息」放行（站点允许省略）。
 * @returns {Promise<{ok:boolean, reason:string, actualSize:number, actualSha256:string}>}
 */
async function verifyFile({ filePath, size = 0, sha256 = '' } = {}) {
  if (!filePath) return { ok: false, reason: '缺少文件路径', actualSize: 0, actualSha256: '' };
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch (err) {
    return {
      ok: false,
      reason: `安装包不存在（${err && err.message ? err.message : err}）`,
      actualSize: 0,
      actualSha256: '',
    };
  }
  const actualSize = stat.size;
  const expectedSize = Number(size);
  if (Number.isFinite(expectedSize) && expectedSize > 0 && actualSize !== expectedSize) {
    return {
      ok: false,
      reason: `安装包大小不符（期望 ${expectedSize} 字节，实际 ${actualSize} 字节）`,
      actualSize,
      actualSha256: '',
    };
  }
  const expectedSha = typeof sha256 === 'string' ? sha256.trim().toLowerCase() : '';
  if (expectedSha && !SHA256_PATTERN.test(expectedSha)) {
    return { ok: false, reason: '站点提供的 SHA-256 格式不正确', actualSize, actualSha256: '' };
  }
  if (!expectedSha) return { ok: true, reason: '', actualSize, actualSha256: '' };

  const actualSha256 = await hashFileSha256(filePath);
  if (actualSha256 !== expectedSha) {
    return { ok: false, reason: 'SHA-256 校验失败（安装包可能不完整或被篡改）', actualSize, actualSha256 };
  }
  return { ok: true, reason: '', actualSize, actualSha256 };
}

/** 下载 + 校验的便捷组合；校验失败会删除临时文件并抛错。 */
async function downloadUpdateFile(url, options = {}) {
  const downloaded = await downloadFile(url, options);
  const verified = await verifyFile({
    filePath: downloaded.filePath,
    size: options.size,
    sha256: options.sha256,
  });
  if (!verified.ok) {
    try {
      await fs.promises.unlink(downloaded.filePath);
    } catch (_) {
      /* ignore */
    }
    const err = new Error(verified.reason || '安装包校验失败');
    err.code = 'update_verify_failed';
    throw err;
  }
  return { ...downloaded, sha256: verified.actualSha256 };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  MAX_REDIRECTS,
  platformKey,
  parseVersion,
  normalizeVersion,
  compareVersions,
  isNewerVersion,
  isHttpUrl,
  sanitizeDownloadUrl,
  sanitizeFileName,
  fileNameFromUrl,
  sanitizeLink,
  normalizeLinks,
  pickUpdateLink,
  buildUpdatePlan,
  installStrategy,
  buildUpdateDialog,
  formatBytes,
  quoteSh,
  buildLinuxSwapScript,
  fetchJson,
  downloadFile,
  hashFileSha256,
  verifyFile,
  downloadUpdateFile,
};