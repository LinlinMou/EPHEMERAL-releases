'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { parse, rotate } = require('../src/main/accel/cfNodes');
const { decide } = require('../src/main/accel/nodePolicy');
const { parseAuthority } = require('../src/main/accel/localProxy');
const { statusFromChunk } = require('../src/main/accel/nodeProbe');
const { validate, loadConfig, nodeCatalogPath } = require('../src/main/appConfig');

test('cfNodes: 去注释、去重、拒绝非法 IP、支持逗号/空白分隔', () => {
  const text = [
    '# comment',
    '104.16.1.1',
    '2606:4700::1',
    '104.16.1.1, 172.64.1.1',
    'not-an-ip',
    '999.1.1.1',
  ].join('\n');
  assert.deepEqual(parse(text), ['104.16.1.1', '2606:4700::1', '172.64.1.1']);
});

test('cfNodes: 轮转取样覆盖表且不重复', () => {
  const all = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(rotate(all, 0, 3), ['a', 'b', 'c']);
  assert.deepEqual(rotate(all, 4, 3), ['e', 'a', 'b']);
  assert.deepEqual(rotate(all, 7, 3), ['c', 'd', 'e']);
});

function outcome(overrides = {}) {
  return {
    ranked: [],
    best: null,
    timedOut: false,
    failedIps: [],
    ...overrides,
  };
}

test('nodePolicy: 没有历史节点时选最优', () => {
  const best = { ip: '1.1.1.1', score: 100, tcpMs: 30 };
  assert.equal(decide(null, outcome({ best, ranked: [best] }), {
    switchMinRatio: 1.25,
    switchMinDeltaMs: 30,
  }).reason, 'no-previous-node');
});

test('nodePolicy: 当前节点明确失败立刻切换', () => {
  const best = { ip: '2.2.2.2', score: 200, tcpMs: 40 };
  const pick = decide('1.1.1.1', outcome({ best, ranked: [best], failedIps: ['1.1.1.1'] }), {
    switchMinRatio: 1.25,
    switchMinDeltaMs: 30,
  });
  assert.equal(pick.switched, true);
  assert.equal(pick.ip, '2.2.2.2');
  assert.equal(pick.reason, 'current-unavailable');
});

test('nodePolicy: 当前节点没被本轮扫到则保持不动', () => {
  const best = { ip: '2.2.2.2', score: 200, tcpMs: 40 };
  const pick = decide('1.1.1.1', outcome({ best, ranked: [best], failedIps: [] }), {
    switchMinRatio: 1.25,
    switchMinDeltaMs: 30,
  });
  assert.equal(pick.switched, false);
  assert.equal(pick.ip, '1.1.1.1');
  assert.equal(pick.reason, 'current-unmeasured');
});

test('nodePolicy: 新节点必须同时满足 25% 与 30ms 才切换', () => {
  const best = { ip: '2.2.2.2', score: 100, tcpMs: 40 };
  const current = { ip: '1.1.1.1', score: 120, tcpMs: 30 };
  const policy = { switchMinRatio: 1.25, switchMinDeltaMs: 30 };
  const keep = decide('1.1.1.1', outcome({ best, ranked: [best, current] }), policy);
  assert.equal(keep.switched, false);
  const faster = decide('1.1.1.1', outcome({
    best: { ip: '2.2.2.2', score: 80, tcpMs: 40 },
    ranked: [{ ip: '2.2.2.2', score: 80, tcpMs: 40 }, current],
  }), policy);
  assert.equal(faster.switched, true);
  assert.equal(faster.ip, '2.2.2.2');
});

test('localProxy: CONNECT authority 解析 IPv4/IPv6/默认端口', () => {
  assert.deepEqual(parseAuthority('qiniao.us.ci:443'), { host: 'qiniao.us.ci', port: 443 });
  assert.deepEqual(parseAuthority('qiniao.us.ci'), { host: 'qiniao.us.ci', port: 443 });
  assert.deepEqual(parseAuthority('[2606:4700::1]:443'), { host: '2606:4700::1', port: 443 });
  assert.equal(parseAuthority('bad:99999'), null);
  assert.equal(parseAuthority(''), null);
});

test('nodeProbe: HTTP 状态行解析', () => {
  assert.equal(statusFromChunk('HTTP/1.1 200 OK\r\n'), 200);
  assert.equal(statusFromChunk('HTTP/1.1 301 Moved Permanently\r\n'), 301);
  assert.equal(statusFromChunk('not-http'), -1);
});

test('config: 真实配置可加载且候选表存在', () => {
  const config = loadConfig();
  assert.equal(config.host, 'qiniao.us.ci');
  assert.ok(config.probe.concurrency >= 1);
  const text = fs.readFileSync(nodeCatalogPath(config), 'utf8');
  assert.ok(parse(text).length > 0);
});

test('config: 拒绝缺少 probe 的配置', () => {
  assert.throws(() => validate({ baseUrl: 'https://qiniao.us.ci' }), /probe/);
});