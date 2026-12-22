'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createSiteUpdateController } = require('../src/main/updates');

function setup({ response, checkboxChecked = false, policy = 'ask', syncSiteAssets = async () => ({ ok: true }) } = {}) {
  const events = [];
  const store = {
    policy,
    getSiteUpdatePolicy() { return this.policy; },
    setSiteUpdatePolicy(value) { events.push(['policy', value]); this.policy = value; },
  };
  const window = {
    isDestroyed: () => false,
    webContents: { reloadIgnoringCache: () => events.push(['reload']) },
  };
  let dialogOptions;
  const controller = createSiteUpdateController({
    getMainWindow: () => window,
    getStore: () => store,
    syncSiteAssets: async (detail) => {
      events.push(['sync', detail.build]);
      return syncSiteAssets(detail);
    },
    showMessageBox: async (_window, options) => {
      dialogOptions = options;
      events.push(['dialog']);
      return { response, checkboxChecked };
    },
    logger: { log() {}, warn() {} },
  });
  return { controller, events, store, getDialogOptions: () => dialogOptions };
}

test('站点更新提示用「不再提醒」复选框，并且勾选后才保存 auto', async () => {
  const app = setup({ response: 1, checkboxChecked: true });
  await app.controller.handle({ build: 'build-1' });

  const options = app.getDialogOptions();
  assert.deepEqual(options.buttons, ['立即刷新', '稍后']);
  assert.equal(options.checkboxLabel, '不再提醒');
  assert.equal(options.checkboxChecked, false);
  assert.equal(app.store.policy, 'auto');
  assert.deepEqual(app.events.filter(([kind]) => kind === 'policy'), [['policy', 'auto']]);
  assert.equal(app.events.some(([kind]) => kind === 'reload'), false, '选择稍后不应立即刷新');
});

test('未勾选不持久化 auto；立即刷新会等待资源同步完成', async () => {
  let finishSync;
  const app = setup({
    response: 0,
    checkboxChecked: false,
    syncSiteAssets: () => new Promise((resolve) => { finishSync = resolve; }),
  });
  const handling = app.controller.handle({ build: 'build-2' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finishSync, 'function', '同步应与更新提示并行启动');
  assert.equal(app.store.policy, 'ask');
  assert.equal(app.events.some(([kind]) => kind === 'reload'), false, '资源同步完成前不能刷新');

  finishSync({ ok: true });
  await handling;
  assert.deepEqual(app.events.map(([kind]) => kind), ['dialog', 'sync', 'reload']);
});

test('已保存 auto 后后续 build 不再弹窗，并在同步后自动刷新', async () => {
  const app = setup({ policy: 'auto', response: 0 });
  await app.controller.handle({ build: 'build-3' });
  assert.equal(app.getDialogOptions(), undefined);
  assert.deepEqual(app.events.map(([kind]) => kind), ['sync', 'reload']);
});
