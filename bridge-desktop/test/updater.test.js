'use strict';

/**
 * updater.js 的 Electron 编排层单测：用内存替身替换 electron，验证
 * 「取消只隐藏本次会话 / 跳过持久化 / 开发模式不检查」这三个交互语义。
 * （下载与安装的纯逻辑在 update.test.js 覆盖。）
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');

const electronPath = require.resolve('electron');
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    app: { isPackaged: true, getPath: () => os.tmpdir() },
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    shell: { showItemInFolder: () => {} },
  },
};

const update = require('../src/main/update');
const { createUpdater } = require('../src/main/updater');

const MANIFEST = {
  configured: true,
  links: [
    {
      platform: 'windows',
      url: 'https://cdn.example.test/qiniao-bridge-1.3.0-win-setup.exe',
      version: '1.3.0',
      size: 121911445,
      note: '自动更新',
    },
  ],
};

function makeStore() {
  return {
    skip: '',
    getPairing: () => ({ base: 'https://example.test' }),
    getSkipUpdateVersion() {
      return this.skip;
    },
    setSkipUpdateVersion(value) {
      this.skip = value;
      return value;
    },
  };
}

function makeUpdater({ store = makeStore(), response = 1, isPackaged = true } = {}) {
  const dialogs = [];
  const logs = [];
  const updater = createUpdater({
    store,
    addLog: (level, message) => logs.push({ level, message }),
    getWindow: () => ({
      isDestroyed: () => false,
      setProgressBar: () => {},
    }),
    quit: () => {},
    getVersion: () => '1.2.0',
    getPlatform: () => 'win32',
    baseUrl: 'https://example.test',
    appImpl: { isPackaged },
    dialogImpl: {
      showMessageBox: async (...args) => {
        dialogs.push(args[args.length - 1]);
        return { response };
      },
    },
    shellImpl: { showItemInFolder: () => {} },
  });
  return { updater, dialogs, logs };
}

test('取消：只隐藏本次会话，重复检查不再弹窗', async () => {
  update.fetchJson = async () => ({ data: MANIFEST, status: 200, finalUrl: 'https://example.test/api/site/bridge' });
  const { updater, dialogs } = makeUpdater({ response: 1 });

  const first = await updater.checkNow({ reason: 'startup' });
  assert.equal(first.action, 'cancel');
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, '发现新版本');
  assert.deepEqual(dialogs[0].buttons, ['更新', '取消', '跳过本次更新']);
  assert.match(dialogs[0].detail, /当前版本：1\.2\.0/);
  assert.match(dialogs[0].detail, /新版本：1\.3\.0/);
  assert.match(dialogs[0].detail, /更新说明：自动更新/);
  assert.ok(updater.hiddenVersions.has('1.3.0'));

  const second = await updater.checkNow({ reason: 'manual' });
  assert.equal(second.status, 'skipped');
  assert.equal(dialogs.length, 1, '取消后本次会话不应再次弹窗');
});

test('跳过：写入 store.skipUpdateVersion，新会话也不再提示', async () => {
  update.fetchJson = async () => ({ data: MANIFEST, status: 200, finalUrl: 'https://example.test/api/site/bridge' });
  const store = makeStore();
  const { updater, dialogs } = makeUpdater({ store, response: 2 });
  const result = await updater.checkNow();
  assert.equal(result.action, 'skip');
  assert.equal(store.getSkipUpdateVersion(), '1.3.0');
  assert.equal(dialogs.length, 1);

  // 新的进程会话（hiddenVersions 为空）仍应因持久化 skip 而静默
  const nextSession = makeUpdater({ store, response: 1 });
  const next = await nextSession.updater.checkNow();
  assert.equal(next.status, 'skipped');
  assert.equal(nextSession.dialogs.length, 0);
});

test('开发模式：不弹窗、不发请求', async () => {
  let fetched = 0;
  update.fetchJson = async () => {
    fetched += 1;
    return { data: MANIFEST, status: 200, finalUrl: 'https://example.test/api/site/bridge' };
  };
  const dev = makeUpdater({ isPackaged: false });
  const result = await dev.updater.checkNow();
  assert.equal(result.reason, 'dev');
  assert.equal(dev.dialogs.length, 0);
  assert.equal(fetched, 0);
});

test('unref 定时器：start 会挂 5 秒首检 + 6 小时轮询', () => {
  const timers = [];
  const intervals = [];
  const updater = createUpdater({
    store: makeStore(),
    addLog: () => {},
    getWindow: () => null,
    quit: () => {},
    getVersion: () => '1.2.0',
    getPlatform: () => 'win32',
    appImpl: { isPackaged: true },
    dialogImpl: { showMessageBox: async () => ({ response: 1 }) },
    shellImpl: { showItemInFolder: () => {} },
    setTimeoutImpl: (fn, ms) => {
      const handle = { fn, ms, unref: () => { handle.unrefed = true; } };
      timers.push(handle);
      return handle;
    },
    setIntervalImpl: (fn, ms) => {
      const handle = { fn, ms, unref: () => { handle.unrefed = true; } };
      intervals.push(handle);
      return handle;
    },
    clearTimeoutImpl: () => {},
    clearIntervalImpl: () => {},
  });
  updater.start();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 5000);
  assert.equal(timers[0].unrefed, true);
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 6 * 60 * 60 * 1000);
  assert.equal(intervals[0].unrefed, true);
  updater.stop();
});