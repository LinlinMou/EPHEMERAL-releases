'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA = 'qiniao.assets.v1';
const INDEX_SCHEMA = 'qiniao.assets-cache.v1';
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_ASSET_BYTES = 256 * 1024 * 1024;
const MAX_MIME_LENGTH = 255;

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function canonicalAssetPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/assets/')) return '';
  if (/[\\\0?#]/.test(rawPath) || /%(?:2f|5c)/i.test(rawPath)) return '';
  const rawSegments = rawPath.slice('/assets/'.length).split('/');
  if (rawSegments.length === 0 || rawSegments.some((part) => !part)) return '';
  const segments = [];
  for (const rawSegment of rawSegments) {
    let segment = rawSegment;
    for (let attempt = 0; attempt < 8 && segment.includes('%'); attempt += 1) {
      try {
        const decoded = decodeURIComponent(segment);
        if (decoded === segment) break;
        segment = decoded;
      } catch (_) {
        return '';
      }
    }
    if (!segment || segment.includes('%') || segment === '.' || segment === '..' || /[\\/\0]/.test(segment)) return '';
    segments.push(segment);
  }
  return `/assets/${segments.join('/')}`;
}

function validateManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schema !== SCHEMA || typeof raw.build !== 'string' || !raw.build.trim() || raw.build.length > 200) return null;
  if (!Array.isArray(raw.files) || raw.files.length > 20000) return null;
  const seen = new Set();
  const files = [];
  for (const item of raw.files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const assetPath = canonicalAssetPath(item.path);
    if (!assetPath || seen.has(assetPath)) return null;
    if (typeof item.version !== 'string' || !/^[a-z0-9]+-[a-z0-9]+$/.test(item.version)) return null;
    if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) return null;
    if (!Number.isSafeInteger(item.size) || item.size < 0 || item.size > MAX_ASSET_BYTES) return null;
    if (typeof item.mime !== 'string' || !item.mime.trim() || item.mime.length > MAX_MIME_LENGTH || /[\r\n\0]/.test(item.mime)) return null;
    seen.add(assetPath);
    files.push({ path: assetPath, version: item.version, sha256: item.sha256, size: item.size, mime: item.mime.trim() });
  }
  return { schema: SCHEMA, build: raw.build.trim(), files };
}

function safeRegularFile(file) {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch (_) {
    return false;
  }
}

function responseStatus(response) {
  const status = Number(response && response.status) || 0;
  return status >= 200 && status < 300;
}

function responseHeaders(response) {
  const result = {};
  const headers = response && response.headers;
  if (!headers) return result;
  if (typeof headers.forEach === 'function') {
    headers.forEach((value, key) => { result[String(key).toLowerCase()] = String(value); });
  } else {
    for (const [key, value] of Object.entries(headers)) {
      result[key.toLowerCase()] = Array.isArray(value) ? String(value[0] || '') : String(value == null ? '' : value);
    }
  }
  return result;
}

async function readResponseBytes(response, maxBytes) {
  if (response && response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.length;
      if (total > maxBytes) throw new Error('资源超过允许大小');
      chunks.push(bytes);
    }
    return Buffer.concat(chunks, total);
  }
  if (response && response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = Buffer.from(value);
        total += bytes.length;
        if (total > maxBytes) throw new Error('资源超过允许大小');
        chunks.push(bytes);
      }
    } finally {
      try { reader.releaseLock(); } catch (_) { /* ignore */ }
    }
    return Buffer.concat(chunks, total);
  }
  if (response && typeof response.arrayBuffer === 'function') {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error('资源超过允许大小');
    return bytes;
  }
  throw new Error('服务器没有返回资源内容');
}

function makeResponse(bytes, status = 200, headers = {}, head = false) {
  return new Response(head ? null : bytes, { status, headers: new Headers(headers) });
}

async function forEachLimit(items, limit, callback) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      await callback(items[index], index);
    }
  });
  await Promise.all(workers);
}

class SiteAssetsCache {
  constructor({ baseUrl, cacheDir, embeddedDir, fetchImpl, logger = console } = {}) {
    this.baseUrl = String(baseUrl || '');
    this.origin = '';
    try {
      const parsed = new URL(this.baseUrl);
      if (parsed.protocol === 'https:') this.origin = parsed.origin;
    } catch (_) { this.origin = ''; }
    this.cacheDir = path.resolve(cacheDir || '.');
    this.objectDir = path.join(this.cacheDir, 'files');
    this.manifestFile = path.join(this.cacheDir, 'manifest.json');
    this.indexFile = path.join(this.cacheDir, 'index.json');
    this.embeddedDir = path.resolve(embeddedDir || '.');
    this.fetchImpl = fetchImpl || ((input, init) => globalThis.fetch(input, init));
    this.logger = logger;
    this.persistentManifest = this.readManifestFile(this.manifestFile);
    this.embeddedManifest = this.readManifestFile(path.join(this.embeddedDir, 'manifest.json'));
    this.currentManifest = this.persistentManifest || this.embeddedManifest;
    this.pendingManifest = null;
    this.failedRemoteManifest = null;
    this.index = this.readIndex();
    this.inflight = new Map();
    this.syncQueue = Promise.resolve();
    this.started = false;
  }

  readManifestFile(file) {
    try {
      if (!safeRegularFile(file)) return null;
      if (fs.statSync(file).size > MAX_MANIFEST_BYTES) return null;
      return validateManifest(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (_) { return null; }
  }

  readIndex() {
    const result = new Map();
    try {
      if (!safeRegularFile(this.indexFile) || fs.statSync(this.indexFile).size > MAX_MANIFEST_BYTES) return result;
      const parsed = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      if (!parsed || parsed.schema !== INDEX_SCHEMA || !Array.isArray(parsed.files)) return result;
      for (const item of parsed.files) {
        const assetPath = canonicalAssetPath(item && item.path);
        if (!assetPath || typeof item.version !== 'string' || item.version.length > 128) continue;
        if (!/^[a-f0-9]{64}$/.test(item.sha256 || '') || !Number.isSafeInteger(item.size) || item.size < 0) continue;
        if (typeof item.mime !== 'string' || !item.mime || item.mime.length > MAX_MIME_LENGTH || /[\r\n\0]/.test(item.mime)) continue;
        result.set(this.indexKey(assetPath, item.version), { path: assetPath, version: item.version, sha256: item.sha256, size: item.size, mime: item.mime });
      }
    } catch (_) { return result; }
    return result;
  }

  indexKey(assetPath, version) {
    return `${assetPath}\0${version}`;
  }

  async fetch(input, init = {}) {
    return this.fetchImpl(input, { ...init, bypassCustomProtocolHandlers: true });
  }

  installProtocol(ses) {
    if (!ses || !ses.protocol || typeof ses.protocol.handle !== 'function' || typeof ses.fetch !== 'function') return false;
    this.fetchImpl = (input, init) => ses.fetch(input, init);
    ses.protocol.handle('https', (request) => this.handleRequest(request));
    return true;
  }

  start() {
    if (this.started) return this.startPromise || Promise.resolve({ ok: true, unchanged: true });
    this.started = true;
    this.startPromise = this.syncLatest().catch((err) => {
      this.logger.warn('[qiniao] 站点资源启动同步失败：', err && err.message);
      return { ok: false, reason: 'sync-failed' };
    });
    return this.startPromise;
  }

  syncLatest() {
    const run = this.syncQueue.catch(() => {}).then(() => this.syncLatestNow());
    this.syncQueue = run;
    return run;
  }

  async fetchRemoteManifest() {
    if (!this.origin) throw new Error('站点资源只允许使用 HTTPS 同源地址');
    const url = new URL('/api/site/assets', this.origin).toString();
    const response = await this.fetch(url, { method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error', headers: { Accept: 'application/json' } });
    if (!responseStatus(response)) throw new Error(`站点资源清单请求失败（${response && response.status}）`);
    if (response.url) {
      const finalUrl = new URL(response.url);
      if (finalUrl.origin !== this.origin || finalUrl.protocol !== 'https:') throw new Error('站点资源清单发生跨源跳转');
    }
    const bytes = await readResponseBytes(response, MAX_MANIFEST_BYTES);
    const manifest = validateManifest(JSON.parse(bytes.toString('utf8')));
    if (!manifest) throw new Error('站点资源清单格式无效');
    return manifest;
  }

  async syncLatestNow() {
    let manifest;
    try { manifest = await this.fetchRemoteManifest(); } catch (err) {
      this.logger.warn('[qiniao] 无法刷新站点资源清单：', err && err.message);
      return { ok: false, reason: 'manifest-unavailable' };
    }
    this.pendingManifest = manifest;
    try {
      for (const entry of manifest.files) this.index.delete(this.indexKey(entry.path, entry.version));
      await this.saveIndex();
      await forEachLimit(manifest.files, 4, async (entry) => this.ensureEntry(entry));
      await this.writeAtomic(this.manifestFile, `${JSON.stringify(manifest)}\n`);
      this.persistentManifest = manifest;
      this.currentManifest = manifest;
      this.failedRemoteManifest = null;
      for (const entry of manifest.files) this.putIndex(entry);
      await this.saveIndex();
      return { ok: true, build: manifest.build, files: manifest.files.length };
    } catch (err) {
      this.failedRemoteManifest = manifest;
      this.logger.warn('[qiniao] 站点资源未完整同步，保留现有清单：', err && err.message);
      return { ok: false, reason: 'asset-sync-failed', build: manifest.build };
    } finally {
      if (this.pendingManifest === manifest) this.pendingManifest = null;
    }
  }

  objectPath(hash) {
    return path.join(this.objectDir, hash);
  }

  async readObject(dir, entry) {
    const file = path.join(dir, entry.sha256);
    try {
      const stat = await fs.promises.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== entry.size) {
        if (dir === this.objectDir) await fs.promises.rm(file, { force: true });
        return null;
      }
      const bytes = await fs.promises.readFile(file);
      if (bytes.length !== entry.size || sha256(bytes) !== entry.sha256) {
        if (dir === this.objectDir) await fs.promises.rm(file, { force: true });
        return null;
      }
      return bytes;
    } catch (_) { return null; }
  }

  async readEntry(entry) {
    const cached = await this.readObject(this.objectDir, entry);
    if (cached) return cached;
    const embedded = await this.readObject(path.join(this.embeddedDir, 'files'), entry);
    if (embedded) {
      await this.writeObject(entry.sha256, embedded);
      return embedded;
    }
    return null;
  }

  async writeObject(hash, bytes) {
    if (sha256(bytes) !== hash) throw new Error('拒绝写入 SHA-256 不匹配的站点资源');
    await fs.promises.mkdir(this.objectDir, { recursive: true });
    const target = this.objectPath(hash);
    const existing = await this.readObject(this.objectDir, { sha256: hash, size: bytes.length });
    if (existing) return target;
    try { await fs.promises.rm(target, { force: true }); } catch (_) { /* ignore */ }
    const temporary = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
    let handle;
    try {
      handle = await fs.promises.open(temporary, 'wx', 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.promises.rename(temporary, target);
    } catch (err) {
      if (handle) await handle.close().catch(() => {});
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
      const winner = await this.readObject(this.objectDir, { sha256: hash, size: bytes.length });
      if (winner) return target;
      throw err;
    }
    return target;
  }

  async writeAtomic(file, text) {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
    let handle;
    try {
      handle = await fs.promises.open(temporary, 'wx', 0o600);
      await handle.writeFile(text, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.promises.rename(temporary, file);
    } catch (err) {
      if (handle) await handle.close().catch(() => {});
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
      throw err;
    }
  }

  async ensureEntry(entry) {
    const key = `sha:${entry.sha256}`;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const work = (async () => {
      const existing = await this.readEntry(entry);
      if (existing) return existing;
      const assetUrl = new URL(entry.path, this.origin);
      assetUrl.searchParams.set('v', entry.version);
      const response = await this.fetch(assetUrl.toString(), { method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error', headers: { Accept: entry.mime } });
      if (!responseStatus(response)) throw new Error(`站点资源下载失败（${response && response.status}）`);
      if (response.url) {
        const finalUrl = new URL(response.url);
        if (finalUrl.origin !== this.origin || finalUrl.protocol !== 'https:') throw new Error('站点资源发生跨源跳转');
      }
      const bytes = await readResponseBytes(response, Math.min(MAX_ASSET_BYTES, entry.size));
      if (responseHeaders(response)['set-cookie']) throw new Error('拒绝缓存设置身份 Cookie 的站点资源');
      if (bytes.length !== entry.size || sha256(bytes) !== entry.sha256) throw new Error('站点资源大小或 SHA-256 校验失败');
      await this.writeObject(entry.sha256, bytes);
      return bytes;
    })();
    this.inflight.set(key, work);
    try { return await work; } finally {
      if (this.inflight.get(key) === work) this.inflight.delete(key);
    }
  }

  entryFromManifest(assetPath, requestedVersion) {
    const manifests = [this.pendingManifest, this.failedRemoteManifest, this.currentManifest, this.embeddedManifest].filter(Boolean);
    for (const manifest of manifests) {
      const matches = manifest.files.filter((entry) => entry.path === assetPath);
      if (requestedVersion) {
        const exact = matches.find((entry) => entry.version === requestedVersion);
        if (exact) return exact;
      } else if (matches.length) return matches[0];
    }
    return null;
  }

  legacyEntry(assetPath, version) {
    return this.index.get(this.indexKey(assetPath, version)) || null;
  }

  putIndex(entry) {
    this.index.set(this.indexKey(entry.path, entry.version), {
      path: entry.path, version: entry.version, sha256: entry.sha256, size: entry.size, mime: entry.mime,
    });
  }

  removeIndex(assetPath, version) {
    const key = this.indexKey(assetPath, version);
    if (this.index.delete(key)) void this.saveIndex().catch(() => {});
  }

  async saveIndex() {
    const files = Array.from(this.index.values());
    await this.writeAtomic(this.indexFile, `${JSON.stringify({ schema: INDEX_SCHEMA, files })}\n`);
  }

  cachedResponse(bytes, entry, head = false, stale = false) {
    const headers = {
      'content-type': entry.mime,
      'content-length': String(entry.size),
      'cache-control': 'no-store',
      etag: `"${entry.sha256}"`,
    };
    if (stale) headers['x-qiniao-asset-fallback'] = 'stale';
    return makeResponse(bytes, 200, headers, head);
  }

  async readStaleFallback(assetPath, failedEntry) {
    const candidates = [];
    for (const manifest of [this.currentManifest, this.embeddedManifest].filter(Boolean)) {
      for (const entry of manifest.files) {
        if (entry.path === assetPath && entry.sha256 !== failedEntry.sha256) candidates.push(entry);
      }
    }
    for (const entry of this.index.values()) {
      if (entry.path === assetPath && entry.sha256 !== failedEntry.sha256) candidates.push(entry);
    }
    const seen = new Set();
    for (const entry of candidates) {
      if (seen.has(entry.sha256)) continue;
      seen.add(entry.sha256);
      const bytes = await this.readEntry(entry);
      if (bytes) return { bytes, entry };
    }
    return null;
  }

  async readIndexedEntry(entry) {
    return this.readObject(this.objectDir, entry);
  }

  async fetchLegacy(request, assetPath, version, head) {
    if (head) return this.fetch(request, { bypassCustomProtocolHandlers: true, cache: 'no-store' });
    const key = `url:${this.indexKey(assetPath, version)}`;
    if (this.inflight.has(key)) {
      const result = await this.inflight.get(key);
      if ([204, 205, 304].includes(result.status)) return makeResponse(null, result.status, result.headers);
      return makeResponse(result.bytes, result.status, result.headers);
    }
    const work = (async () => {
      const response = await this.fetch(request, { bypassCustomProtocolHandlers: true, cache: 'no-store' });
      const status = Number(response && response.status) || 502;
      const headers = responseHeaders(response);
      let sameOrigin = true;
      if (response && response.url) {
        try {
          const finalUrl = new URL(response.url);
          sameOrigin = finalUrl.protocol === 'https:' && finalUrl.origin === this.origin;
        } catch (_) { sameOrigin = false; }
      }
      if ([204, 205, 304].includes(status)) return { bytes: Buffer.alloc(0), status, headers, cacheable: false };
      const bytes = await readResponseBytes(response, MAX_ASSET_BYTES);
      if (!responseStatus(response) || !sameOrigin) {
        delete headers['content-encoding'];
        delete headers['transfer-encoding'];
        headers['content-length'] = String(bytes.length);
        return { bytes, status, headers, cacheable: false };
      }
      const digest = sha256(bytes);
      const entry = {
        path: assetPath,
        version,
        sha256: digest,
        size: bytes.length,
        mime: headers['content-type'] || 'application/octet-stream',
      };
      if (version.length <= 128 && !headers['set-cookie'] && entry.mime.length <= MAX_MIME_LENGTH && !/[\r\n\0]/.test(entry.mime)) {
        await this.writeObject(digest, bytes);
        this.putIndex(entry);
        await this.saveIndex();
      }
      delete headers['content-encoding'];
      delete headers['transfer-encoding'];
      headers['content-length'] = String(bytes.length);
      return { bytes, status, headers, cacheable: true };
    })();
    this.inflight.set(key, work);
    try {
      const result = await work;
      if ([204, 205, 304].includes(result.status)) return makeResponse(null, result.status, result.headers);
      return makeResponse(result.bytes, result.status, result.headers);
    } finally {
      if (this.inflight.get(key) === work) this.inflight.delete(key);
    }
  }

  isTrustedAssetRequest(url) {
    if (!this.origin || url.protocol !== 'https:' || url.origin !== this.origin) return '';
    return canonicalAssetPath(url.pathname);
  }

  async handleRequest(request) {
    const method = String(request && request.method || 'GET').toUpperCase();
    let url;
    try { url = new URL(request.url); } catch (_) {
      return this.fetch(request, { bypassCustomProtocolHandlers: true });
    }
    const assetPath = this.isTrustedAssetRequest(url);
    const headers = request && request.headers;
    const getHeader = (name) => {
      if (!headers) return '';
      if (typeof headers.get === 'function') return headers.get(name);
      const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
      return key ? headers[key] : '';
    };
    const hasRange = Boolean(getHeader('range'));
    const hasAuthorization = Boolean(getHeader('authorization') || getHeader('proxy-authorization'));
    const versions = url.searchParams.getAll('v');
    const hasUnsupportedParams = Array.from(url.searchParams.keys()).some((key) => key !== 'v');
    if (!assetPath || !['GET', 'HEAD'].includes(method) || hasRange || hasAuthorization || versions.length > 1 || hasUnsupportedParams) {
      return this.fetch(request, { bypassCustomProtocolHandlers: true });
    }

    const version = versions[0] || '';
    const head = method === 'HEAD';
    const entry = this.entryFromManifest(assetPath, version);
    if (entry) {
      try {
        const cached = await this.readEntry(entry);
        if (cached) return this.cachedResponse(cached, entry, head);
        if (head) {
          let networkResponse = null;
          try {
            networkResponse = await this.fetch(request, { bypassCustomProtocolHandlers: true });
            if (responseStatus(networkResponse)) return networkResponse;
          } catch (err) {
            this.logger.warn('[qiniao] 站点资源 HEAD 请求失败：', assetPath, err && err.message);
          }
          const fallback = await this.readStaleFallback(assetPath, entry);
          if (fallback) return this.cachedResponse(fallback.bytes, fallback.entry, true, true);
          return networkResponse || makeResponse(Buffer.alloc(0), 502, { 'cache-control': 'no-store' }, true);
        }
        const bytes = await this.ensureEntry(entry);
        return this.cachedResponse(bytes, entry, false);
      } catch (err) {
        this.logger.warn('[qiniao] 站点资源读取失败：', assetPath, err && err.message);
        try {
          const fallback = await this.readStaleFallback(assetPath, entry);
          if (fallback) return this.cachedResponse(fallback.bytes, fallback.entry, head, true);
        } catch (fallbackError) {
          this.logger.warn('[qiniao] 站点资源旧缓存回退失败：', fallbackError && fallbackError.message);
        }
        return makeResponse(Buffer.alloc(0), 502, { 'cache-control': 'no-store' }, head);
      }
    }

    const indexed = this.legacyEntry(assetPath, version);
    if (indexed) {
      const bytes = await this.readIndexedEntry(indexed);
      if (bytes) return this.cachedResponse(bytes, indexed, head);
      this.index.delete(this.indexKey(assetPath, version));
      void this.saveIndex().catch(() => {});
    }

    try { return await this.fetchLegacy(request, assetPath, version, head); } catch (err) {
      this.logger.warn('[qiniao] 站点资源网络请求失败：', assetPath, err && err.message);
      return makeResponse(Buffer.alloc(0), 502, { 'cache-control': 'no-store' }, head);
    }
  }
}

module.exports = { SCHEMA, MAX_ASSET_BYTES, SiteAssetsCache, canonicalAssetPath, validateManifest };
