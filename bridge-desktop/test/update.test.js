'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const update = require('../src/main/update');
const { BridgeStore } = require('../src/main/store');

const PAYLOAD = Buffer.from('qiniao-bridge-update-test-payload', 'utf8');
const PAYLOAD_SHA = crypto.createHash('sha256').update(PAYLOAD).digest('hex');

/* ------------------------------- 纯函数用例 ------------------------------- */

test('版本比较只比较数字段，支持 v 前缀与缺位', () => {
  assert.equal(update.compareVersions('1.3.0', '1.2.9'), 1);
  assert.equal(update.compareVersions('1.3.0', '1.3'), 0);
  assert.equal(update.compareVersions('v1.2.10', '1.2.9'), 1);
  assert.equal(update.compareVersions('1.2.0', '1.2.0'), 0);
  assert.equal(update.compareVersions('1.1.9', '1.2.0'), -1);
  assert.equal(update.compareVersions('abc', '1.2.0'), null);
  assert.equal(update.compareVersions('1.2.3.4', '1.2.3'), null);
  assert.equal(update.normalizeVersion('v1.2'), '1.2.0');
  assert.equal(update.normalizeVersion('1.2.3'), '1.2.3');
  assert.equal(update.normalizeVersion(''), '');
  assert.equal(update.isNewerVersion('1.3.0', '1.2.0'), true);
  assert.equal(update.isNewerVersion('1.2.0', '1.2.0'), false);
});

test('sanitizeLink：拒绝 javascript/file/本地路径/带账号密码，保留 http(s)', () => {
  const base = { platform: 'windows', label: 'Windows', version: '1.3.0', url: 'https://cdn.example.com/q.exe' };
  assert.deepEqual(update.sanitizeLink(base, 'win32'), {
    platform: 'windows',
    label: 'Windows',
    url: 'https://cdn.example.com/q.exe',
    note: '',
    version: '1.3.0',
    sha256: '',
    size: 0,
  });

  assert.equal(update.sanitizeLink({ ...base, url: 'javascript:alert(1)' }, 'win32'), null);
  assert.equal(update.sanitizeLink({ ...base, url: 'file:///C:/q.exe' }, 'win32'), null);
  assert.equal(update.sanitizeLink({ ...base, url: 'C:\\q.exe' }, 'win32'), null);
  assert.equal(update.sanitizeLink({ ...base, url: 'https://user:pass@example.com/q.exe' }, 'win32'), null);
  assert.equal(update.sanitizeLink({ ...base, platform: 'linux' }, 'win32'), null);

  const rich = update.sanitizeLink({
    ...base,
    url: 'http://127.0.0.1:8080/q.exe',
    note: `  ${'说明'.repeat(400)}  `,
    sha256: PAYLOAD_SHA.toUpperCase(),
    size: '12345.9',
    version: 'v1.3',
  }, 'win32');
  assert.equal(rich.url, 'http://127.0.0.1:8080/q.exe');
  assert.equal(rich.version, '1.3.0');
  assert.equal(rich.sha256, PAYLOAD_SHA);
  assert.equal(rich.size, 12345);
  assert.ok(Array.from(rich.note).length <= 500);
  assert.equal(rich.note, rich.note.trim());
});

test('normalizeLinks / pickUpdateLink：configured=false 静默；同平台取最高版本', () => {
  assert.deepEqual(update.normalizeLinks({ configured: false, links: [{ platform: 'windows', url: 'https://a/q.exe' }] }, 'windows'), []);
  assert.deepEqual(update.normalizeLinks([], 'windows'), []);

  const links = update.normalizeLinks({
    configured: true,
    links: [
      { platform: 'windows', url: 'https://a/q1.exe', version: '1.2.0' },
      { platform: 'windows', url: 'https://a/q3.exe', version: '1.3.0' },
      { platform: 'linux', url: 'https://a/q.tar.gz', version: '9.9.9' },
      { platform: 'windows', url: 'javascript:alert(1)', version: '9.9.9' },
    ],
  }, 'windows');
  assert.equal(links.length, 2);
  assert.equal(update.pickUpdateLink({ links }, 'windows').version, '1.3.0');
  assert.equal(update.pickUpdateLink({ links: [{ platform: 'windows', url: 'https://a/q.exe' }] }, 'windows'), null);
});

test('buildUpdatePlan：新版本 / 已最新 / 跳过 / 未配置版本', () => {
  const payload = {
    configured: true,
    links: [{ platform: 'windows', url: 'https://a/q.exe', version: '1.3.0' }],
  };
  const available = update.buildUpdatePlan({
    payload,
    platform: 'win32',
    currentVersion: '1.2.0',
  });
  assert.equal(available.status, 'available');
  assert.equal(available.remoteVersion, '1.3.0');
  assert.equal(available.link.url, 'https://a/q.exe');

  assert.equal(update.buildUpdatePlan({ payload, platform: 'win32', currentVersion: '1.3.0' }).status, 'up-to-date');
  assert.equal(update.buildUpdatePlan({ payload, platform: 'win32', currentVersion: '2.0.0' }).status, 'up-to-date');
  assert.equal(
    update.buildUpdatePlan({ payload, platform: 'win32', currentVersion: '1.2.0', skippedVersion: '1.3.0' }).status,
    'skipped',
  );
  assert.equal(
    update.buildUpdatePlan({
      payload,
      platform: 'win32',
      currentVersion: '1.2.0',
      sessionHiddenVersions: ['1.3.0'],
    }).status,
    'skipped',
  );
  assert.equal(
    update.buildUpdatePlan({ payload: { configure: true, links: [] }, platform: 'win32', currentVersion: '1.2.0' }).status,
    'unavailable',
  );
  assert.equal(
    update.buildUpdatePlan({ payload, platform: 'linux', currentVersion: '1.2.0' }).status,
    'unavailable',
  );
  assert.equal(
    update.buildUpdatePlan({ payload, platform: 'win32', currentVersion: 'not-a-version' }).status,
    'unavailable',
  );
});

test('installStrategy：Windows 只认 .exe；Linux 支持 .deb / .tar.gz', () => {
  assert.equal(update.installStrategy({ platform: 'win32', url: 'https://a/q.exe' }), 'exe');
  assert.equal(update.installStrategy({ platform: 'win32', url: 'https://a/q.msi' }), null);
  assert.equal(update.installStrategy({ platform: 'linux', url: 'https://a/q.deb' }), 'deb');
  assert.equal(update.installStrategy({ platform: 'linux', url: 'https://a/q.tar.gz' }), 'tar');
  assert.equal(update.installStrategy({ platform: 'linux', url: 'https://a/q.tgz' }), 'tar');
  assert.equal(update.installStrategy({ platform: 'linux', url: 'https://a/q.exe' }), null);
  assert.equal(update.installStrategy({ platform: 'darwin', url: 'https://a/q.dmg' }), null);
  assert.equal(update.installStrategy({ platform: 'win32', url: 'javascript:alert(1)' }), null);
});

test('buildUpdateDialog / formatBytes / 文件名清洗', () => {
  const dialog = update.buildUpdateDialog({
    currentVersion: '1.2.0',
    remoteVersion: '1.3.0',
    link: {
      version: '1.3.0',
      size: 121903262,
      note: '自动更新、Linux 替换',
      url: 'https://a/q.exe',
    },
  });
  assert.equal(dialog.title, '发现新版本');
  assert.deepEqual(dialog.buttons, ['更新', '取消', '跳过本次更新']);
  assert.match(dialog.detail, /当前版本：1\.2\.0/);
  assert.match(dialog.detail, /新版本：1\.3\.0/);
  assert.match(dialog.detail, /安装包大小：116\.3 MB/);
  assert.match(dialog.detail, /更新说明：自动更新、Linux 替换/);

  assert.equal(update.formatBytes(0), '未知大小');
  assert.equal(update.formatBytes(1024), '1.0 KB');
  assert.equal(update.formatBytes(1024 * 1024), '1.0 MB');

  assert.equal(update.fileNameFromUrl('https://a/%E6%A0%96%E9%B8%9F.exe'), '栖鸟.exe');
  assert.equal(update.fileNameFromUrl('https://a/', 'fallback.exe'), 'fallback.exe');
  assert.equal(update.sanitizeFileName('../../evil.exe'), '_.._evil.exe');
});

test('buildLinuxSwapScript：单引号转义、等待 PID、覆盖并重启', () => {
  const script = update.buildLinuxSwapScript({
    pid: 4242,
    srcDir: "/tmp/up date's",
    destDir: '/opt/qiniao',
    exeName: 'qiniao-bridge',
  });
  assert.match(script, /while kill -0 4242/);
  assert.match(script, /cp -a '\/tmp\/up date'\\''s'\/\. '\/opt\/qiniao'\//);
  assert.match(script, /nohup '\/opt\/qiniao\/qiniao-bridge'/);
  assert.throws(() => update.buildLinuxSwapScript({ pid: 0, srcDir: 'a', destDir: 'b' }));
});

test('BridgeStore：skipUpdateVersion 持久化 / 重新加载 / 清除', async () => {
  const dir = await tempDir();
  try {
    const store = new BridgeStore({ dir });
    assert.equal(store.getSkipUpdateVersion(), '');
    assert.equal(store.setSkipUpdateVersion('1.3.0'), '1.3.0');
    assert.equal(store.getSkipUpdateVersion(), '1.3.0');

    const reloaded = new BridgeStore({ dir });
    assert.equal(reloaded.getSkipUpdateVersion(), '1.3.0');
    assert.equal(reloaded.setSkipUpdateVersion(''), '');
    assert.equal(new BridgeStore({ dir }).getSkipUpdateVersion(), '');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------- 网络用例 -------------------------------- */

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-update-test-'));
}

test('fetchJson：跟随重定向、解析 JSON、HTTP 错误可读', async () => {
  await withServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/manifest' });
      res.end();
      return;
    }
    if (req.url === '/manifest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ configured: true, links: [] }));
      return;
    }
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('boom');
  }, async (base) => {
    const result = await update.fetchJson(`${base}/redirect`);
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, { configured: true, links: [] });
    await assert.rejects(() => update.fetchJson(`${base}/missing`), /HTTP 500/);
  });
});

test('downloadUpdateFile：重定向 + 进度 + size/sha256 校验；校验失败删除临时文件', async () => {
  await withServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(301, { location: '/pkg' });
      res.end();
      return;
    }
    if (req.url === '/pkg') {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(PAYLOAD.length),
      });
      res.end(PAYLOAD);
      return;
    }
    res.writeHead(404);
    res.end();
  }, async (base) => {
    const dir = await tempDir();
    try {
      const file = path.join(dir, 'pkg.exe');
      const progress = [];
      const result = await update.downloadUpdateFile(`${base}/redirect`, {
        filePath: file,
        size: PAYLOAD.length,
        sha256: PAYLOAD_SHA,
        onProgress: (ratio, received) => progress.push({ ratio, received }),
      });
      assert.equal(result.bytes, PAYLOAD.length);
      assert.equal(result.sha256, PAYLOAD_SHA);
      assert.equal(await fs.readFile(file, 'utf8'), PAYLOAD.toString('utf8'));
      assert.ok(progress.length > 0);

      const bad = path.join(dir, 'bad.exe');
      await assert.rejects(
        () => update.downloadUpdateFile(`${base}/pkg`, {
          filePath: bad,
          sha256: '0'.repeat(64),
        }),
        /SHA-256/,
      );
      await assert.rejects(() => fs.stat(bad), /ENOENT/);

      const wrongSize = path.join(dir, 'size.exe');
      await assert.rejects(
        () => update.downloadUpdateFile(`${base}/pkg`, {
          filePath: wrongSize,
          size: PAYLOAD.length + 1,
        }),
        /大小不符/,
      );

      await assert.rejects(
        () => update.downloadFile(`${base}/nope`, { filePath: path.join(dir, 'nope.bin') }),
        /HTTP 404/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test('verifyFile：无校验信息放行；sha256 格式错误拒绝', async () => {
  const dir = await tempDir();
  try {
    const file = path.join(dir, 'pkg.bin');
    await fs.writeFile(file, PAYLOAD);
    const none = await update.verifyFile({ filePath: file });
    assert.equal(none.ok, true);
    assert.equal(none.actualSize, PAYLOAD.length);

    const good = await update.verifyFile({ filePath: file, sha256: PAYLOAD_SHA, size: PAYLOAD.length });
    assert.equal(good.ok, true);
    assert.equal(good.actualSha256, PAYLOAD_SHA);

    const badFormat = await update.verifyFile({ filePath: file, sha256: 'not-a-hash' });
    assert.equal(badFormat.ok, false);
    assert.match(badFormat.reason, /格式不正确/);

    const missing = await update.verifyFile({ filePath: path.join(dir, 'missing.bin') });
    assert.equal(missing.ok, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});