'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  STATES,
  reduceState,
  isReconnectBlocked,
  isReplaced,
  isAuthFailed,
  describeState,
} = require('../src/shared/linkState');

test('状态机：正常连接与断开重连', () => {
  let state = STATES.IDLE;
  state = reduceState(state, { type: 'start' });
  assert.equal(state, STATES.CONNECTING);
  state = reduceState(state, { type: 'open' });
  assert.equal(state, STATES.OPEN);
  state = reduceState(state, { type: 'close', code: 1006 });
  assert.equal(state, STATES.RETRYING);
  state = reduceState(state, { type: 'retry-timer' });
  assert.equal(state, STATES.CONNECTING);
});

test('状态机：平台 4410（被替换）→ blocked，不重连', () => {
  const blocked = reduceState(STATES.OPEN, { type: 'close', code: 4410 });
  assert.equal(blocked, STATES.BLOCKED);
  assert.equal(isReconnectBlocked(blocked), true);
  assert.equal(reduceState(blocked, { type: 'retry-timer' }), STATES.BLOCKED);
  assert.equal(reduceState(blocked, { type: 'error' }), STATES.BLOCKED);
});

test('状态机：平台 4401（鉴权失败）→ revoked，不重连', () => {
  const revoked = reduceState(STATES.CONNECTING, { type: 'close', code: 4401 });
  assert.equal(revoked, STATES.REVOKED);
  assert.equal(isReconnectBlocked(revoked), true);
  assert.equal(reduceState(revoked, { type: 'close', code: 1006 }), STATES.REVOKED);
});

test('状态机：人工 start 可以从 blocked / revoked / idle 重新连接', () => {
  assert.equal(reduceState(STATES.BLOCKED, { type: 'start' }), STATES.CONNECTING);
  assert.equal(reduceState(STATES.REVOKED, { type: 'start' }), STATES.CONNECTING);
  assert.equal(reduceState(STATES.IDLE, { type: 'start' }), STATES.CONNECTING);
  // 已连接/连接中重复 start 幂等
  assert.equal(reduceState(STATES.OPEN, { type: 'start' }), STATES.OPEN);
  assert.equal(reduceState(STATES.CONNECTING, { type: 'start' }), STATES.CONNECTING);
});

test('状态机：stop 回到 idle，未启动时的事件被忽略', () => {
  assert.equal(reduceState(STATES.OPEN, { type: 'stop' }), STATES.IDLE);
  assert.equal(reduceState(STATES.IDLE, { type: 'close', code: 1006 }), STATES.IDLE);
  assert.equal(reduceState(STATES.IDLE, { type: 'error' }), STATES.IDLE);
  assert.equal(reduceState(STATES.IDLE, { type: 'retry-timer' }), STATES.IDLE);
});

test('状态机：非 4410/4401 的关闭码都会重连', () => {
  for (const code of [1000, 1006, 4406, 4407, 4408, 4409]) {
    assert.equal(reduceState(STATES.OPEN, { type: 'close', code }), STATES.RETRYING, `code ${code}`);
  }
});

test('状态机：辅助判断', () => {
  assert.equal(isReplaced(4410), true);
  assert.equal(isReplaced(4410 + ''), true);
  assert.equal(isReplaced(4401), false);
  assert.equal(isAuthFailed(4401), true);
  assert.equal(isAuthFailed('4401'), true);
  assert.equal(describeState(STATES.OPEN), '已连接');
  assert.equal(describeState('unknown'), '未知');
});