'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SiteAssetsCache, SCHEMA } = require('../src/main/siteAssets');

const BASE_URL = 'https://qiniao.example/';
const MIME = 'text/javascript; charset=utf-8';

function digest(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function makeEntry(assetPath, version, bytes, mime = MIME) {
  return { path: assetPath, version, sha256: digest(bytes), size: bytes.length, mime };
}

function makeManifest(build, files) {
  return { schema: SCHEMA, build, files };
}

function fixture(t, state = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniao-site-assets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = {
    baseUrl: BASE_URL,
    cacheDir: path.join(root, 'userData', 'site-assets'),
    embeddedDir: path.join(root, 'embedded', 'site-assets'),
    logger: { log() {}, warn() {} },
  };
  const server = {
    manifest: null,
    manifestFailure: false,
    assets: new Map(),
    assetRequests: [],
    manifestRequests: 0,
    legacyDelay: null,
    ...state,
  };
  const fetchImpl = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input.url;
    const requestMethod = typeof input === 'string' ? init.method || 'GET' : input.method || 'GET';
    const url = new URL(rawUrl);
    if (url.pathname === '/api/site/assets') {
      server.manifestRequests += 1;
      if (server.manifestFailure) throw new Error('offline');
      return new Response(JSON.stringify(server.manifest), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname.startsWith('/assets/')) {
      const version = url.searchParams.get('v') || '';
      server.assetRequests.push({ path: url.pathname, version, method: requestMethod });
      if (server.legacyDelay) await server.legacyDelay();
      const bytes = server.assets.get(`${url.pathname}\0${version}`);
      if (!bytes) return new Response('missing', { status: 404 });
      return new Response(bytes, { headers: { 'content-type': MIME } });
    }
    return new Response('network', { headers: { 'content-type': 'text/plain' } });
  };
  return {
    root,
    options,
    server,
    cache: (overrides = {}) => new SiteAssetsCache({ ...options, fetchImpl, ...overrides }),
    fetchImpl,
  };
}

function request(url, { method = 'GET', headers = {} } = {}) {
  return { url, method, headers: new Headers(headers) };
}

function putAsset(server, entry, bytes) {
  server.assets.set(`${entry.path}\0${entry.version}`, Buffer.from(bytes));
}

function writeEmbedded(embeddedDir, manifest, assets) {
  fs.mkdirSync(path.join(embeddedDir, 'files'), { recursive: true });
  fs.writeFileSync(path.join(embeddedDir, 'manifest.json'), `${JSON.stringify(manifest)}\n`);
  for (const [entry, bytes] of assets) fs.writeFileSync(path.join(embeddedDir, 'files', entry.sha256), bytes);
}

test('同步后重启可从 userData 缓存读取资源', async (t) => {
  const setup = fixture(t);
  const bytes = Buffer.from('window.siteBuild = "persistent";');
  const entry = makeEntry('/assets/app.js', 'm1-s1', bytes);
  setup.server.manifest = makeManifest('build-1', [entry]);
  putAsset(setup.server, entry, bytes);

  const cache = setup.cache();
  assert.deepEqual(await cache.syncLatest(), { ok: true, build: 'build-1', files: 1 });

  const restarted = setup.cache({ fetchImpl: async () => { throw new Error('offline'); } });
  const response = await restarted.handleRequest(request(`${BASE_URL}assets/app.js?v=${entry.version}`));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), bytes.toString());
  assert.equal(setup.server.assetRequests.length, 1, '重启后的请求应由持久缓存满足');
});

test('内嵌清单资源可离线提供并回填 userData 缓存', async (t) => {
  const setup = fixture(t);
  const bytes = Buffer.from('embedded fallback');
  const entry = makeEntry('/assets/app.css', 'm2-s2', bytes, 'text/css');
  writeEmbedded(setup.options.embeddedDir, makeManifest('embedded-build', [entry]), [[entry, bytes]]);
  const cache = setup.cache({ fetchImpl: async () => { throw new Error('offline'); } });

  const response = await cache.handleRequest(request(`${BASE_URL}assets/app.css?v=${entry.version}`));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), bytes.toString());
  assert.equal(fs.readFileSync(path.join(setup.options.cacheDir, 'files', entry.sha256), 'utf8'), bytes.toString());
});

test('资源同步失败保留旧清单并以 stale 标记回退旧版本', async (t) => {
  const setup = fixture(t);
  const oldBytes = Buffer.from('old-but-valid');
  const nextBytes = Buffer.from('new-content');
  const oldEntry = makeEntry('/assets/app.js', 'm10-s10', oldBytes);
  const nextEntry = makeEntry('/assets/app.js', 'm11-s11', nextBytes);
  setup.server.manifest = makeManifest('build-10', [oldEntry]);
  putAsset(setup.server, oldEntry, oldBytes);
  const cache = setup.cache();
  assert.equal((await cache.syncLatest()).ok, true);

  setup.server.manifest = makeManifest('build-11', [nextEntry]);
  putAsset(setup.server, nextEntry, Buffer.from('corrupted response'));
  const syncResult = await cache.syncLatest();
  assert.equal(syncResult.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(setup.options.cacheDir, 'manifest.json'), 'utf8')).build, 'build-10');
  assert.equal(cache.index.has(cache.indexKey(nextEntry.path, nextEntry.version)), false);

  const response = await cache.handleRequest(request(`${BASE_URL}assets/app.js?v=${nextEntry.version}`));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-qiniao-asset-fallback'), 'stale');
  assert.equal(await response.text(), oldBytes.toString());

  const oldResponse = await cache.handleRequest(request(`${BASE_URL}assets/app.js?v=${oldEntry.version}`));
  assert.equal(oldResponse.headers.get('x-qiniao-asset-fallback'), null);
  assert.equal(await oldResponse.text(), oldBytes.toString());
});

test('损坏的持久对象会被 SHA-256 检出并重新下载', async (t) => {
  const setup = fixture(t);
  const bytes = Buffer.from('restore me');
  const entry = makeEntry('/assets/app.js', 'm20-s20', bytes);
  setup.server.manifest = makeManifest('build-20', [entry]);
  putAsset(setup.server, entry, bytes);
  const cache = setup.cache();
  assert.equal((await cache.syncLatest()).ok, true);

  fs.writeFileSync(path.join(setup.options.cacheDir, 'files', entry.sha256), 'corrupt');
  const response = await cache.handleRequest(request(`${BASE_URL}assets/app.js?v=${entry.version}`));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), bytes.toString());
  assert.equal(setup.server.assetRequests.length, 2, '损坏对象应触发一次重新下载');
  assert.equal(digest(fs.readFileSync(path.join(setup.options.cacheDir, 'files', entry.sha256))), entry.sha256);
});

test('外站、API、路径穿越、认证和非 GET/HEAD 不进入缓存', async (t) => {
  const setup = fixture(t);
  const cache = setup.cache();
  const urls = [
    `${BASE_URL}api/site/assets`,
    'https://outside.example/assets/file.js?v=x-1',
    `${BASE_URL}assets/%2e%2e/secret.js?v=x-1`,
  ];
  for (const [index, url] of urls.entries()) {
    const response = await cache.handleRequest(request(url));
    assert.equal(response.status, index === 1 ? 404 : 200, '应透传原网络响应');
  }
  await cache.handleRequest(request(`${BASE_URL}assets/private.js?v=x-1`, { headers: { authorization: 'Bearer secret' } }));
  await cache.handleRequest(request(`${BASE_URL}assets/upload.js?v=x-1`, { method: 'POST' }));
  assert.equal(cache.index.size, 0);
  assert.equal(fs.existsSync(cache.indexFile), false);
});

test('传统站点资源在线请求可缓存，重启后并发读取共用完整内容', async (t) => {
  const setup = fixture(t);
  const bytes = Buffer.from('legacy online asset');
  const assetPath = '/assets/legacy.js';
  const version = 'm30-s30';
  setup.server.assets.set(`${assetPath}\0${version}`, bytes);
  let release;
  setup.server.legacyDelay = () => new Promise((resolve) => { release = resolve; });
  const cache = setup.cache();
  const url = `${BASE_URL.slice(0, -1)}${assetPath}?v=${version}`;
  const first = cache.handleRequest(request(url));
  const second = cache.handleRequest(request(url));
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  release();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(await one.text(), bytes.toString());
  assert.equal(await two.text(), bytes.toString());
  assert.equal(setup.server.assetRequests.length, 1, '相同并发请求只访问服务器一次');

  const restarted = setup.cache({ fetchImpl: async () => { throw new Error('offline'); } });
  const offline = await restarted.handleRequest(request(url));
  assert.equal(await offline.text(), bytes.toString());
});
