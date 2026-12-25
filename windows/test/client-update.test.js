'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const updatesFile = path.join(__dirname, '../src/main/updates.js');
const updatesSource = fs.readFileSync(updatesFile, 'utf8');
const updatesRequire = createRequire(updatesFile);
const injectSource = fs.readFileSync(path.join(__dirname, '../src/renderer/inject/qiniao-inject.js'), 'utf8');
const platform = 'windows';

function payload(version = '1.0.10', forceUpdate = false, note = '') {
  return { links: [{ platform, version, forceUpdate, note, url: `https://example.com/${version}` }] };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((finish, fail) => { resolve = finish; reject = fail; });
  return { promise, resolve, reject };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function setup(openExternal = async () => {}, updatePlatform = platform) {
  const prompts = [];
  const opened = [];
  const warnings = [];
  const enabledChanges = [];
  let enabled = true;
  let quits = 0;
  const window = {
    isDestroyed: () => false,
    isEnabled: () => enabled,
    setEnabled(value) { enabled = value; enabledChanges.push(value); },
    setProgressBar() {},
  };
  const module = { exports: {} };
  const electron = {
    app: { getVersion: () => '1.0.9' },
    shell: { openExternal: async (url) => { opened.push(url); return openExternal(url); } },
  };
  vm.runInNewContext(updatesSource, {
    module,
    exports: module.exports,
    require: (name) => name === 'electron' ? electron : updatesRequire(name),
    console,
  }, { filename: updatesFile });
  const controller = module.exports.createClientUpdateController({
    platform: updatePlatform,
    getMainWindow: () => window,
    getStore: () => { throw new Error('Update choices must not access persisted skips'); },
    quitApp: () => { quits += 1; },
    showMessageBox: (_window, options) => {
      const result = deferred();
      prompts.push({ options, ...result });
      return result.promise;
    },
    logger: { log() {}, warn: (...args) => warnings.push(args) },
  });
  return {
    controller, prompts, opened, warnings, enabledChanges,
    isEnabled: () => enabled,
    quitCount: () => quits,
    respond: (index, response) => prompts[index].resolve({ response }),
  };
}

for (const response of [1, 2]) {
  test(`普通更新按钮 ${response} 仅关闭，不抑制同版本再次推送`, async () => {
    const fixture = setup();
    let handling = fixture.controller.check(payload());
    fixture.respond(0, response);
    await handling;
    handling = fixture.controller.check(payload());
    assert.equal(fixture.prompts.length, 2);
    fixture.respond(1, response);
    await handling;
    assert.equal(fixture.isEnabled(), true);
    assert.equal(fixture.quitCount(), 0);
  });
}

test('普通弹窗期间合并为最新 pending，忽略无效推送', async () => {
  const fixture = setup();
  const handling = fixture.controller.check(payload());
  await fixture.controller.check(payload('1.0.11'));
  await fixture.controller.check(payload('1.0.12', false, 'latest save'));
  await fixture.controller.check(payload('1.0.9', true));
  await fixture.controller.check({ links: [{ platform, version: '2.0.0', url: 'javascript:alert(1)', forceUpdate: true }] });
  assert.equal(fixture.prompts.length, 1);
  assert.equal(fixture.isEnabled(), true);
  fixture.respond(0, 1);
  await flush();
  assert.equal(fixture.prompts.length, 2);
  assert.match(fixture.prompts[1].options.detail, /1\.0\.12/);
  assert.match(fixture.prompts[1].options.detail, /latest save/);
  fixture.respond(1, 2);
  await handling;
});

test('弹窗期间相同配置再次 save 仍有一个 pending 提示', async () => {
  const fixture = setup();
  const handling = fixture.controller.check(payload());
  await fixture.controller.check(payload());
  fixture.respond(0, 1);
  await flush();
  assert.equal(fixture.prompts.length, 2);
  fixture.respond(1, 2);
  await handling;
});

test('普通弹窗期间的强制推送立即禁用主窗口，后续普通推送不能覆盖', async () => {
  const fixture = setup();
  const handling = fixture.controller.check(payload());
  await fixture.controller.check(payload('1.0.11', true));
  assert.equal(fixture.isEnabled(), false);
  await fixture.controller.check(payload('1.0.12'));
  fixture.respond(0, 2);
  await flush();
  assert.equal(fixture.prompts.length, 2);
  assert.match(fixture.prompts[1].options.detail, /1\.0\.11/);
  assert.equal(fixture.prompts[1].options.buttons.length, 2);
  assert.equal(fixture.prompts[1].options.cancelId, 1);
  fixture.respond(1, 1);
  await handling;
  assert.equal(fixture.quitCount(), 1);
  assert.equal(fixture.isEnabled(), false);
});

test('强制更新打开浏览器后继续阻断，并采用最新强制 pending', async () => {
  const fixture = setup();
  const handling = fixture.controller.check(payload('1.0.10', true));
  await fixture.controller.check(payload('1.0.11', true));
  await fixture.controller.check(payload('1.0.12', true));
  await fixture.controller.check(payload('1.0.13'));
  fixture.respond(0, 0);
  await flush();
  assert.equal(fixture.opened[0], 'https://example.com/1.0.10');
  assert.equal(fixture.isEnabled(), false);
  assert.equal(fixture.prompts.length, 2);
  assert.match(fixture.prompts[1].options.detail, /1\.0\.12/);
  assert.match(fixture.prompts[1].options.detail, /已请求打开浏览器/);
  fixture.respond(1, 0);
  await flush();
  assert.equal(fixture.opened[1], 'https://example.com/1.0.12');
  assert.equal(fixture.isEnabled(), false);
  fixture.respond(2, 1);
  await handling;
  assert.equal(fixture.quitCount(), 1);
});

test('强制更新浏览器失败可重试，重试成功也不解除阻断', async () => {
  let attempts = 0;
  const fixture = setup(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('browser unavailable');
  });
  const handling = fixture.controller.check(payload('1.0.10', true));
  fixture.respond(0, 0);
  await flush();
  assert.match(fixture.prompts[1].options.detail, /无法打开系统浏览器/);
  assert.equal(fixture.isEnabled(), false);
  fixture.respond(1, 0);
  await flush();
  assert.equal(attempts, 2);
  assert.match(fixture.prompts[2].options.detail, /已请求打开浏览器/);
  assert.equal(fixture.isEnabled(), false);
  fixture.respond(2, 1);
  await handling;
});

test('强制弹窗关闭或 Esc 不能返回旧版', async () => {
  const fixture = setup();
  const handling = fixture.controller.check(payload('1.0.10', true));
  fixture.respond(0, -1);
  await handling;
  assert.equal(fixture.quitCount(), 1);
  assert.equal(fixture.isEnabled(), false);
  await fixture.controller.check(payload('1.0.11'));
  assert.equal(fixture.prompts.length, 1);
});

test('强制更新原生弹窗失败时退出而非放行', async () => {
  const fixture = setup();
  const handling = fixture.controller.check(payload('1.0.10', true));
  fixture.prompts[0].reject(new Error('dialog unavailable'));
  await handling;
  assert.equal(fixture.quitCount(), 1);
  assert.equal(fixture.isEnabled(), false);
});

test('等待浏览器期间仍收集最新推送', async () => {
  const browser = deferred();
  const fixture = setup(() => browser.promise);
  const handling = fixture.controller.check(payload());
  fixture.respond(0, 0);
  await flush();
  await fixture.controller.check(payload('1.0.11'));
  await fixture.controller.check(payload('1.0.12'));
  browser.resolve();
  await flush();
  assert.match(fixture.prompts[1].options.detail, /1\.0\.12/);
  fixture.respond(1, 1);
  await handling;
});

test('destroy 清空 pending，未完成弹窗不再触发浏览器或新弹窗', async () => {
  const fixture = setup();
  const handling = fixture.controller.check(payload('1.0.10', true));
  await fixture.controller.check(payload('1.0.11', true));
  fixture.controller.destroy();
  fixture.respond(0, 0);
  await handling;
  assert.equal(fixture.opened.length, 0);
  assert.equal(fixture.prompts.length, 1);
  assert.equal(fixture.isEnabled(), true);
  await fixture.controller.check(payload('1.0.12', true));
  assert.equal(fixture.prompts.length, 1);
});

function injection(fetcher) {
  const timers = [];
  const received = [];
  const window = {
    qiniaoHost: { clientUpdate: (value) => received.push(value) },
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
    fetch: fetcher,
  };
  const context = vm.createContext({ window });
  vm.runInContext(injectSource, context);
  return { window, timers, received, context };
}

test('旧网页保留 4 秒查询且重复注入不会重复安排', async () => {
  const requests = [];
  const fixture = injection(async (url, options) => {
    requests.push({ url, options });
    return { ok: true, json: async () => payload() };
  });
  vm.runInContext(injectSource, fixture.context);
  assert.equal(fixture.timers.length, 1);
  assert.equal(fixture.timers[0].delay, 4000);
  fixture.timers[0].callback();
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/site/download');
  assert.equal(requests[0].options.cache, 'no-store');
  assert.equal(requests[0].options.credentials, 'omit');
  assert.equal(fixture.received.length, 1);
});

test('4 秒执行时网页 managed 为 true 不发请求', () => {
  let requests = 0;
  const fixture = injection(() => { requests += 1; });
  fixture.window.__qiniaoClientUpdateManaged = true;
  fixture.timers[0].callback();
  assert.equal(requests, 0);
});

test('managed 标志仅认布尔 true，false 或缺失保留兼容检查', async () => {
  for (const managed of [undefined, false, 'true', 1]) {
    let requests = 0;
    const fixture = injection(async () => {
      requests += 1;
      return { ok: true, json: async () => payload() };
    });
    fixture.window.__qiniaoClientUpdateManaged = managed;
    fixture.timers[0].callback();
    await flush();
    assert.equal(requests, 1);
  }
});

test('兼容查询在途时网页接管，不再递交旧查询结果', async () => {
  const response = deferred();
  const fixture = injection(() => response.promise);
  fixture.timers[0].callback();
  fixture.window.__qiniaoClientUpdateManaged = true;
  response.resolve({ ok: true, json: async () => payload() });
  await flush();
  assert.equal(fixture.received.length, 0);
});

test('windows-classic 只选择并打开自己的更新链接', async () => {
  const fixture = setup(async () => {}, 'windows-classic');
  const handling = fixture.controller.check({
    links: [
      { platform: 'windows', version: '9.9.9', url: 'https://example.com/x64.exe' },
      { platform: 'windows-classic', version: '2.0.0', url: 'https://example.com/classic.exe' },
    ],
  });
  assert.equal(fixture.prompts.length, 1);
  assert.match(fixture.prompts[0].options.detail, /2\.0\.0/);
  fixture.respond(0, 0);
  await handling;
  assert.deepEqual(fixture.opened, ['https://example.com/classic.exe']);
});

test('windows-classic 不会回退使用 windows 标准版链接', async () => {
  const fixture = setup(async () => {}, 'windows-classic');
  await fixture.controller.check({
    links: [
      { platform: 'windows', version: '9.9.9', url: 'https://example.com/x64.exe' },
      { platform: 'windows-classic', version: '1.0.9', url: 'https://example.com/classic.exe' },
    ],
  });
  assert.equal(fixture.prompts.length, 0);
  assert.deepEqual(fixture.opened, []);
});

test('版本与 lock 根包均为 1.0.11', () => {
  const metadata = require('../package.json');
  const lock = require('../package-lock.json');
  assert.equal(metadata.version, '1.0.11');
  assert.equal(lock.version, metadata.version);
  assert.equal(lock.packages[''].version, metadata.version);
});
