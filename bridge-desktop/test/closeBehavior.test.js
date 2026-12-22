'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  BridgeStore,
  CLOSE_BEHAVIORS,
  DEFAULT_CLOSE_BEHAVIOR,
  normalizeCloseBehavior,
  migrateClose,
} = require('../src/main/store');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qn-close-'));
}

test('normalizeCloseBehavior：只接受 ask/tray/quit，其余回退 ask', () => {
  assert.deepEqual([...CLOSE_BEHAVIORS], ['ask', 'tray', 'quit']);
  assert.equal(DEFAULT_CLOSE_BEHAVIOR, 'ask');
  assert.equal(normalizeCloseBehavior('ask'), 'ask');
  assert.equal(normalizeCloseBehavior('tray'), 'tray');
  assert.equal(normalizeCloseBehavior('quit'), 'quit');
  assert.equal(normalizeCloseBehavior(' QUIT '), 'quit');
  assert.equal(normalizeCloseBehavior('Tray'), 'tray');
  assert.equal(normalizeCloseBehavior('hide'), 'ask');
  assert.equal(normalizeCloseBehavior(''), 'ask');
  assert.equal(normalizeCloseBehavior(undefined), 'ask');
  assert.equal(normalizeCloseBehavior(null), 'ask');
  assert.equal(normalizeCloseBehavior(1), 'ask');
});

test('migrateClose：旧 close.ask 迁移，新 behavior 优先', () => {
  // v1.1 及以前：ask=false 表示「不再询问，直接隐藏到托盘」
  assert.deepEqual(migrateClose({ ask: false }), { behavior: 'tray' });
  assert.deepEqual(migrateClose({ ask: true }), { behavior: 'ask' });
  // 新结构
  assert.deepEqual(migrateClose({ behavior: 'quit' }), { behavior: 'quit' });
  assert.deepEqual(migrateClose({ behavior: 'tray' }), { behavior: 'tray' });
  // behavior 存在时以 behavior 为准（即使还残留旧 ask）
  assert.deepEqual(migrateClose({ behavior: 'quit', ask: false }), { behavior: 'quit' });
  // 异常值
  assert.deepEqual(migrateClose({ behavior: 'boom' }), { behavior: 'ask' });
  assert.deepEqual(migrateClose({}), { behavior: 'ask' });
  assert.deepEqual(migrateClose(null), { behavior: 'ask' });
  assert.deepEqual(migrateClose('tray'), { behavior: 'ask' });
});

test('BridgeStore：读取旧配置迁移 + setCloseBehavior 落盘为新结构', () => {
  const dir = tempDir();
  fs.writeFileSync(
    path.join(dir, 'bridge-prefs.json'),
    JSON.stringify({ version: 2, pair: null, close: { ask: false } }),
    'utf8',
  );

  const store = new BridgeStore({ dir });
  assert.equal(store.getCloseBehavior(), 'tray');

  assert.equal(store.setCloseBehavior('quit'), 'quit');
  assert.equal(store.getCloseBehavior(), 'quit');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'bridge-prefs.json'), 'utf8'));
  assert.deepEqual(saved.close, { behavior: 'quit' });
  assert.equal('ask' in saved.close, false);

  // 非法值写入时回退 ask
  store.setCloseBehavior('nope');
  assert.equal(store.getCloseBehavior(), 'ask');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('BridgeStore：配置文件缺失时默认 ask', () => {
  const dir = tempDir();
  const store = new BridgeStore({ dir });
  assert.equal(store.getCloseBehavior(), 'ask');
  fs.rmSync(dir, { recursive: true, force: true });
});