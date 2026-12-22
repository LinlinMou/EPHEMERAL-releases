'use strict';

/**
 * 更新偏好的持久化（v76）：站点刷新策略 `siteUpdatePolicy` 与跳过版本 `skipClientVersion`。
 * Store 在纯 Node 下可测（require('electron') 只是解析出可执行文件路径，构造时传入显式文件路径）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store, DEFAULTS } = require('../src/main/store');

function tempFile(name) {
  return path.join(os.tmpdir(), `qiniao-store-${name}-${process.pid}-${Date.now()}.json`);
}

test('更新偏好：默认站点策略 ask、没有跳过版本', () => {
  assert.equal(DEFAULTS.siteUpdatePolicy, 'ask');
  assert.equal(DEFAULTS.skipClientVersion, '');
  const file = tempFile('default');
  const store = new Store(file);
  assert.equal(store.getSiteUpdatePolicy(), 'ask');
  assert.equal(store.getSkipClientVersion(), '');
  fs.rmSync(file, { force: true });
});

test('更新偏好：auto 与跳过版本会写入磁盘并在下次启动读回', () => {
  const file = tempFile('persist');
  const store = new Store(file);
  store.setSiteUpdatePolicy('auto');
  store.setSkipClientVersion('1.0.4');

  const reloaded = new Store(file);
  assert.equal(reloaded.getSiteUpdatePolicy(), 'auto');
  assert.equal(reloaded.getSkipClientVersion(), '1.0.4');

  // 非 auto 的任意值都回到 ask；非字符串跳过版本写空
  reloaded.setSiteUpdatePolicy('weird');
  reloaded.setSkipClientVersion(123);
  assert.equal(reloaded.getSiteUpdatePolicy(), 'ask');
  assert.equal(reloaded.getSkipClientVersion(), '');

  fs.rmSync(file, { force: true });
});

test('更新偏好：配置文件损坏值不会影响升级决策', () => {
  const file = tempFile('bad');
  fs.writeFileSync(file, JSON.stringify({
    siteUpdatePolicy: 'bogus',
    skipClientVersion: 42,
  }), 'utf8');
  const store = new Store(file);
  assert.equal(store.getSiteUpdatePolicy(), 'ask');
  assert.equal(store.getSkipClientVersion(), '');
  fs.rmSync(file, { force: true });
});