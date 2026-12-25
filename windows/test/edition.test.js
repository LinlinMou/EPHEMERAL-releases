'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  EDITIONS,
  normalizeEdition,
  readPackageMetadata,
  resolveEdition,
  getEditionConfig,
} = require('../src/main/edition');
const {
  parseWindowsRelease,
  isWindows7OrLater,
  supportsWindows7Apis,
} = require('../src/main/winVersion');

const root = path.resolve(__dirname, '..');

function loadConstants(editionEnv) {
  const env = { ...process.env };
  if (editionEnv == null) delete env.QINIAO_EDITION;
  else env.QINIAO_EDITION = editionEnv;
  const code = [
    "const c = require('./src/main/constants');",
    'process.stdout.write(JSON.stringify({',
    '  appId: c.APP_ID, appName: c.APP_NAME, edition: c.EDITION,',
    '  isClassic: c.IS_CLASSIC, updatePlatform: c.UPDATE_PLATFORM,',
    '}));',
  ].join(' ');
  const result = spawnSync(process.execPath, ['-e', code], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test('edition: readPackageMetadata 从磁盘读取源码 package.json（../../ 路径）', () => {
  const metadata = readPackageMetadata();
  const pkg = require('../package.json');
  assert.equal(metadata.name, pkg.name);
  assert.equal(metadata.version, pkg.version);
});

test('edition: 打包场景从磁盘 package.json 的 edition 字段识别经典版', () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniao-edition-'));
  const fixtureEdition = path.join(fixtureRoot, 'src', 'main', 'edition.js');
  try {
    fs.mkdirSync(path.join(fixtureRoot, 'src', 'main'), { recursive: true });
    fs.copyFileSync(path.join(root, 'src', 'main', 'edition.js'), fixtureEdition);
    fs.writeFileSync(path.join(fixtureRoot, 'package.json'), `${JSON.stringify({
      name: 'qiniao-desktop-classic',
      version: '1.0.11',
      edition: 'classic',
    }, null, 2)}\n`, 'utf8');

    const fixture = require(fixtureEdition);
    assert.equal(fixture.readPackageMetadata().edition, 'classic');
    assert.equal(fixture.resolveEdition({ env: {} }), 'classic');
    assert.equal(fixture.getEditionConfig().appId, 'com.qiniao.ephemeral.desktop.classic');
    assert.equal(fixture.getEditionConfig().updatePlatform, 'windows-classic');
  } finally {
    try { delete require.cache[require.resolve(fixtureEdition)]; } catch (_) { /* ignore */ }
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('edition: package.json 元数据优先于 QINIAO_EDITION', () => {
  assert.equal(resolveEdition({
    metadata: { edition: 'classic' },
    env: { QINIAO_EDITION: 'standard' },
  }), 'classic');
  assert.equal(resolveEdition({
    metadata: { edition: 'standard' },
    env: { QINIAO_EDITION: 'classic' },
  }), 'standard');
  assert.equal(resolveEdition({
    metadata: { edition: 'windows-classic' },
    env: {},
  }), 'classic');
});

test('edition: 开发环境没有元数据时读取 QINIAO_EDITION', () => {
  assert.equal(resolveEdition({ metadata: {}, env: { QINIAO_EDITION: 'classic' } }), 'classic');
  assert.equal(resolveEdition({ metadata: {}, env: { QINIAO_EDITION: 'windows-classic' } }), 'classic');
  assert.equal(resolveEdition({ metadata: {}, env: { QINIAO_EDITION: 'x64' } }), 'standard');
  assert.equal(resolveEdition({ metadata: {}, env: { QINIAO_EDITION: 'not-an-edition' } }), 'standard');
  assert.equal(resolveEdition({ metadata: {}, env: {} }), 'standard');
  assert.equal(resolveEdition({ metadata: null, env: {} }), 'standard');
});

test('edition: 标准版 / 经典版身份表符合约定', () => {
  assert.equal(normalizeEdition(' CLASSIC '), 'classic');
  assert.equal(normalizeEdition(''), '');
  assert.equal(getEditionConfig('standard'), EDITIONS.standard);
  assert.equal(getEditionConfig('classic'), EDITIONS.classic);

  assert.deepEqual({
    appId: EDITIONS.standard.appId,
    appName: EDITIONS.standard.appName,
    updatePlatform: EDITIONS.standard.updatePlatform,
  }, {
    appId: 'com.qiniao.ephemeral.desktop',
    appName: '栖鸟',
    updatePlatform: 'windows',
  });
  assert.deepEqual({
    appId: EDITIONS.classic.appId,
    appName: EDITIONS.classic.appName,
    updatePlatform: EDITIONS.classic.updatePlatform,
  }, {
    appId: 'com.qiniao.ephemeral.desktop.classic',
    appName: '栖鸟 经典版',
    updatePlatform: 'windows-classic',
  });
});

test('constants: 默认（源码 package.json 无 edition）保持 x64 身份不变', () => {
  assert.deepEqual(loadConstants(null), {
    appId: 'com.qiniao.ephemeral.desktop',
    appName: '栖鸟',
    edition: 'standard',
    isClassic: false,
    updatePlatform: 'windows',
  });
});

test('constants: 开发环境 QINIAO_EDITION=classic 使用经典版身份', () => {
  assert.deepEqual(loadConstants('classic'), {
    appId: 'com.qiniao.ephemeral.desktop.classic',
    appName: '栖鸟 经典版',
    edition: 'classic',
    isClassic: true,
    updatePlatform: 'windows-classic',
  });
});

test('winVersion: XP/Vista 的版本号被判为不支持 Windows 7+ API', () => {
  assert.deepEqual(parseWindowsRelease('5.1.2600'), { major: 5, minor: 1 });
  assert.deepEqual(parseWindowsRelease('10.0.19045'), { major: 10, minor: 0 });
  assert.equal(parseWindowsRelease('bad'), null);
  assert.equal(parseWindowsRelease(''), null);
  assert.equal(parseWindowsRelease(undefined), null);

  assert.equal(isWindows7OrLater('5.1.2600'), false);
  assert.equal(isWindows7OrLater('5.2.3790'), false);
  assert.equal(isWindows7OrLater('6.0.6002'), false);
  assert.equal(isWindows7OrLater('6.1.7601'), true);
  assert.equal(isWindows7OrLater('6.2.9200'), true);
  assert.equal(isWindows7OrLater('6.3.9600'), true);
  assert.equal(isWindows7OrLater('10.0.19045'), true);
  assert.equal(isWindows7OrLater('not-a-version'), false);

  assert.equal(supportsWindows7Apis({ platform: 'win32', release: '5.1.2600' }), false);
  assert.equal(supportsWindows7Apis({ platform: 'win32', release: '6.1.7601' }), true);
  assert.equal(supportsWindows7Apis({ platform: 'linux', release: '6.1.7601' }), false);
});
