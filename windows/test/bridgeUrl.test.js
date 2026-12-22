'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { bridgeBotId, isBridgePageUrl } = require('../src/main/bridgeUrl');

test('bridgeUrl: 识别 /bridge/{botId}，忽略查询串和末尾斜杠', () => {
  assert.equal(bridgeBotId('https://qiniao.us.ci/bridge/abc_123?x=1#top'), 'abc_123');
  assert.equal(bridgeBotId('https://www.qiniao.us.ci/bridge/abc-123/'), 'abc-123');
  assert.equal(isBridgePageUrl('http://qiniao.us.ci/bridge/Bot-01'), true);
});

test('bridgeUrl: /bridge 根路径和普通 SPA 路由不算桥页', () => {
  assert.equal(bridgeBotId('https://qiniao.us.ci/bridge'), null);
  assert.equal(bridgeBotId('https://qiniao.us.ci/bots'), null);
  assert.equal(bridgeBotId('https://qiniao.us.ci/chat'), null);
  assert.equal(bridgeBotId('https://qiniao.us.ci/bridge/abc/extra'), null);
  assert.equal(isBridgePageUrl('https://qiniao.us.ci/bridge'), false);
});

test('bridgeUrl: 拒绝非法 botId 和非 HTTP(S) URL', () => {
  assert.equal(bridgeBotId('https://qiniao.us.ci/bridge/abc%2Fdef'), null);
  assert.equal(bridgeBotId('https://qiniao.us.ci/bridge/%E4%B8%AD%E6%96%87'), null);
  assert.equal(bridgeBotId('file:///bridge/abc'), null);
  assert.equal(bridgeBotId('not a url'), null);
});