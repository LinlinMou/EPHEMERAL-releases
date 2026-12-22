'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parse, rotate, describe } = require('../src/main/accel/cfNodes');
const { decide } = require('../src/main/accel/nodePolicy');
const { Accelerator, isLoopbackOrIpLiteral } = require('../src/main/accel/accelerator');

function makeNodesFile(nodes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-bridge-accel-'));
  const file = path.join(dir, 'cf-nodes.txt');
  fs.writeFileSync(file, ['# test nodes', ...nodes].join('\n'), 'utf8');
  return { dir, file };
}

function ranked(ip, score) {
  return {
    ip,
    tcpMs: 20,
    ttfbMs: score,
    tlsMs: 10,
    jitterMs: 0,
    score,
    samples: 1,
  };
}

test('cfNodes：解析注释 / 逗号 / 非法项 / 去重 / 轮转', () => {
  const nodes = parse([
    '# comment',
    '104.16.1.1, 104.16.2.2',
    '104.16.3.3; 104.16.1.1',
    'not-an-ip',
    '2001:db8::1',
    '',
  ].join('\n'));
  assert.deepEqual(nodes, ['104.16.1.1', '104.16.2.2', '104.16.3.3', '2001:db8::1']);
  assert.equal(describe(nodes), '4 nodes (v4=3, v6=1)');
  assert.deepEqual(rotate(nodes, 1, 2), ['104.16.2.2', '104.16.3.3']);
  assert.deepEqual(rotate(nodes, 3, 3), ['2001:db8::1', '104.16.1.1', '104.16.2.2']);
  assert.deepEqual(rotate(nodes, -1, 2), ['2001:db8::1', '104.16.1.1']);
  assert.deepEqual(rotate([], 0, 5), []);
  assert.deepEqual(parse(''), []);
});

test('nodePolicy：稳定优先，明显更快才切换', () => {
  const policy = { switchMinRatio: 1.25, switchMinDeltaMs: 30 };
  const outcome = (bestScore, rankedList = [], failedIps = []) => ({
    best: rankedList.find((n) => n.score === bestScore) || null,
    ranked: rankedList,
    failedIps,
  });

  // 没有旧节点 → 选最优
  assert.deepEqual(
    decide(null, outcome(80, [ranked('a', 80), ranked('b', 100)]), policy),
    { ip: 'a', switched: true, reason: 'no-previous-node', newScore: 80 },
  );
  // 旧节点就是最优 → 保持
  assert.deepEqual(
    decide('a', outcome(80, [ranked('a', 80), ranked('b', 100)]), policy),
    { ip: 'a', switched: false, reason: 'already-best', newScore: 80 },
  );
  // 旧节点本轮未测到，但没列失败 → 保留
  assert.deepEqual(
    decide('z', outcome(80, [ranked('a', 80)]), policy),
    { ip: 'z', switched: false, reason: 'current-unmeasured', newScore: -1 },
  );
  // 旧节点失败 → 立刻换
  assert.deepEqual(
    decide('z', outcome(80, [ranked('a', 80)], ['z']), policy),
    { ip: 'a', switched: true, reason: 'current-unavailable', newScore: 80 },
  );
  // 新最优快 25% 且绝对快 30ms → 换
  assert.equal(decide('b', outcome(70, [ranked('b', 120), ranked('a', 70)]), policy).switched, true);
  // 只快一点点 → 保留（未同时满足 25% 与 30ms）
  assert.equal(decide('b', outcome(100, [ranked('b', 120), ranked('a', 100)]), policy).switched, false);
  // 没有可用节点 → 保留
  assert.deepEqual(
    decide('b', { best: null, ranked: [], failedIps: [] }, policy),
    { ip: 'b', switched: false, reason: 'no-usable-node', newScore: -1 },
  );
});

test('Accelerator：只对 wss:// 公网域名生效', () => {
  const accel = new Accelerator();
  assert.equal(accel.checkTarget('wss://qiniao.us.ci/onebot/v11/ws/1').ok, true);
  assert.equal(accel.checkTarget('wss://qiniao.us.ci/onebot/v11/ws/1').host, 'qiniao.us.ci');
  assert.equal(accel.checkTarget('ws://qiniao.us.ci/ws').ok, false);
  assert.equal(accel.checkTarget('wss://127.0.0.1:8443/ws').ok, false);
  assert.equal(accel.checkTarget('wss://[::1]:8443/ws').ok, false);
  assert.equal(accel.checkTarget('wss://localhost/ws').ok, false);
  assert.equal(accel.checkTarget('wss://104.16.1.1/ws').ok, false);
  assert.equal(accel.checkTarget('https://qiniao.us.ci/').ok, false);
  assert.equal(accel.checkTarget('not a url').ok, false);
  assert.equal(isLoopbackOrIpLiteral('localhost'), true);
  assert.equal(isLoopbackOrIpLiteral('104.16.1.1'), true);
  assert.equal(isLoopbackOrIpLiteral('qiniao.us.ci'), false);
});

test('Accelerator：测速成功 → applied，lookup 只替换目标域名', async () => {
  const { file } = makeNodesFile(['104.16.1.1', '104.16.2.2']);
  const calls = [];
  const accel = new Accelerator({
    nodesFile: file,
    scanImpl: async (nodes, options) => {
      calls.push({ nodes, options });
      return {
        ranked: [ranked('104.16.2.2', 66), ranked('104.16.1.1', 120)],
        best: ranked('104.16.2.2', 66),
        probed: nodes.length,
        requested: nodes.length,
        failedIps: [],
        elapsedMs: 50,
      };
    },
  });
  const status = await accel.startFor('wss://qiniao.us.ci/onebot/v11/ws/123');
  assert.equal(status.state, 'applied');
  assert.equal(status.ip, '104.16.2.2');
  assert.equal(status.ttfbMs, 66);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.host, 'qiniao.us.ci');
  assert.equal(calls[0].options.port, 443);

  const mapped = await new Promise((resolve, reject) => {
    accel.getLookup()('qiniao.us.ci', {}, (err, address, family) => (
      err ? reject(err) : resolve({ address, family })
    ));
  });
  assert.deepEqual(mapped, { address: '104.16.2.2', family: 4 });

  const all = await new Promise((resolve, reject) => {
    accel.getLookup()('qiniao.us.ci', { all: true }, (err, addresses) => (
      err ? reject(err) : resolve(addresses)
    ));
  });
  assert.deepEqual(all, [{ address: '104.16.2.2', family: 4 }]);

  // 其它域名保持系统解析
  const other = await new Promise((resolve, reject) => {
    accel.getLookup()('localhost', {}, (err, address) => (
      err ? reject(err) : resolve(address)
    ));
  });
  assert.ok(typeof other === 'string' && other.length > 0);
});

test('Accelerator：无可用节点 / 关闭 / 连续失败都回退系统 DNS', async () => {
  const { file } = makeNodesFile(['104.16.1.1']);
  const accel = new Accelerator({
    nodesFile: file,
    scanImpl: async (nodes) => ({
      ranked: [],
      best: null,
      probed: nodes.length,
      requested: nodes.length,
      failedIps: nodes,
      elapsedMs: 20,
      reason: 'all-nodes-failed',
    }),
  });
  const status = await accel.startFor('wss://qiniao.us.ci/ws');
  assert.equal(status.state, 'fallback');
  assert.equal(status.ip, null);

  const appliedAccel = new Accelerator({
    nodesFile: file,
    scanImpl: async (nodes) => ({
      ranked: [ranked('104.16.1.1', 60)],
      best: ranked('104.16.1.1', 60),
      probed: nodes.length,
      requested: nodes.length,
      failedIps: [],
    }),
  });
  await appliedAccel.startFor('wss://qiniao.us.ci/ws');
  assert.equal(appliedAccel.status().state, 'applied');
  assert.equal(appliedAccel.markPlatformFailure(), false);
  assert.equal(appliedAccel.markPlatformFailure(), true);
  assert.equal(appliedAccel.status().state, 'fallback');
  assert.equal(appliedAccel.status().ip, null);

  appliedAccel.setEnabled(false);
  assert.equal(appliedAccel.status().state, 'disabled');
  assert.equal(appliedAccel.status().enabled, false);
});

test('Accelerator：ws:// / 回环地址直接跳过（不扫描）', async () => {
  const { file } = makeNodesFile(['104.16.1.1']);
  let scanned = 0;
  const accel = new Accelerator({
    nodesFile: file,
    scanImpl: async () => { scanned += 1; return { ranked: [], best: null }; },
  });
  const ws = await accel.startFor('ws://127.0.0.1:8780/ws');
  assert.equal(ws.state, 'skipped');
  assert.equal(scanned, 0);
  const localhost = await accel.startFor('wss://localhost:8443/ws');
  assert.equal(localhost.state, 'skipped');
  assert.equal(scanned, 0);
});