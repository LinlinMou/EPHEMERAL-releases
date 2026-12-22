'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { once } = require('node:events');
const { postJson } = require('../src/main/httpClient');
const { Reporter } = require('../src/main/reporter');

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await closed;
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function expectTimeout(task) {
  const startedAt = Date.now();
  await assert.rejects(task, { code: 'ETIMEDOUT', message: '请求超时' });
  assert.ok(Date.now() - startedAt < 3000, '请求必须在总时限内结束');
}

test('postJson：完整响应返回状态、头部与正文', { timeout: 5000 }, async (t) => {
  let received;
  const base = await listen(t, http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      received = { method: req.method, url: req.url, body: JSON.parse(raw) };
      res.writeHead(200, { 'content-type': 'application/json', 'x-test': 'ok' });
      res.end('{"ok":true}');
    });
  }));
  const response = await postJson(`${base}/report?test=1`, { body: { value: '测试' }, timeoutMs: 1000 });
  assert.deepEqual(received, { method: 'POST', url: '/report?test=1', body: { value: '测试' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers['x-test'], 'ok');
  assert.equal(response.body, '{"ok":true}');
});

test('postJson：DNS lookup 不回调时仍按总时限失败', { timeout: 5000 }, async (t) => {
  let lookedUp = false;
  const agent = new https.Agent({ lookup() { lookedUp = true; } });
  t.after(() => agent.destroy());
  await expectTimeout(postJson('https://unresolved.invalid/report', { agent, timeoutMs: 150 }));
  assert.equal(lookedUp, true);
});

test('postJson：Agent 排队没有 socket 时仍按总时限失败', { timeout: 5000 }, async (t) => {
  const agent = new https.Agent({ maxSockets: 1, lookup() {} });
  t.after(() => agent.destroy());
  const first = postJson('https://queued.invalid/report', { agent, timeoutMs: 600 });
  const firstFailure = assert.rejects(first, { code: 'ETIMEDOUT' });
  await expectTimeout(postJson('https://queued.invalid/report', { agent, timeoutMs: 150 }));
  await firstFailure;
});

test('postJson：TLS 握手未结束时仍按总时限失败', { timeout: 5000 }, async (t) => {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.resume();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  await expectTimeout(postJson(base.replace('http:', 'https:'), { timeoutMs: 150 }));
});

test('postJson：响应正文中断立即失败', { timeout: 5000 }, async (t) => {
  const base = await listen(t, http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-length': '1000' });
    res.write('partial');
    const timer = setTimeout(() => res.destroy(), 30);
    res.on('close', () => clearTimeout(timer));
  }));
  const startedAt = Date.now();
  await assert.rejects(postJson(base, { timeoutMs: 2000 }), { code: 'ECONNRESET' });
  assert.ok(Date.now() - startedAt < 1500, '中断不应等到总时限才失败');
});

test('postJson：持续收到不完整正文也不能延长总时限', { timeout: 5000 }, async (t) => {
  let chunksSent = 0;
  const base = await listen(t, http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/plain' });
    const timer = setInterval(() => { chunksSent += 1; res.write('.'); }, 20);
    res.on('close', () => clearInterval(timer));
  }));
  await expectTimeout(postJson(base, { timeoutMs: 180 }));
  assert.ok(chunksSent >= 2, '验证实际收到持续响应数据');
});

test('Reporter：超时期间重新配对，排队报告会在释放锁后成功发送', { timeout: 5000 }, async (t) => {
  const received = [];
  const base = await listen(t, http.createServer((req, res) => {
    received.push(req.url);
    req.resume();
    res.writeHead(204);
    res.end();
  }));
  const agent = new https.Agent({ lookup() {} });
  t.after(() => agent.destroy());
  let consumed = 0;
  let current = { base: 'https://old-pair.invalid', token: 'test-old', body: { logs: [] }, agent };
  const reporter = new Reporter({
    getReport: () => current,
    intervalMs: 60000,
    dirtyDebounceMs: 5,
    timeoutMs: 150,
  });
  t.after(() => reporter.stop());
  reporter.start();
  const first = reporter.flush('old-pair');
  assert.equal(reporter.inFlight, true);
  current = { base, token: 'test-new', body: { logs: [] }, consume: () => { consumed += 1; } };
  reporter.resetUnauthorized();
  const sent = once(reporter, 'sent');
  await reporter.flush('new-pair');
  await first;
  assert.equal(reporter.inFlight, false);
  await sent;
  assert.equal(reporter.sentCount, 1);
  assert.equal(reporter.failures, 0);
  assert.equal(reporter.inFlight, false);
  assert.equal(consumed, 1);
  assert.deepEqual(received, ['/api/bridge/agent/report']);
});

test('Reporter：重新配对后迟到的旧 401 不会撤销新配对', { timeout: 5000 }, async (t) => {
  const authorizations = [];
  let unauthorizedCalls = 0;
  let consumed = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    authorizations.push(req.headers.authorization);
    if (authorizations.length === 1) {
      setTimeout(() => {
        res.writeHead(401);
        res.end();
      }, 50);
    } else {
      res.writeHead(204);
      res.end();
    }
  });
  const base = await listen(t, server);
  let current = { base, token: 'test-old', body: { logs: [] } };
  const reporter = new Reporter({
    getReport: () => current,
    onUnauthorized: () => { unauthorizedCalls += 1; },
    intervalMs: 60000,
    dirtyDebounceMs: 5,
    timeoutMs: 1000,
  });
  t.after(() => reporter.stop());
  reporter.start();
  const oldRequestEvent = once(server, 'request');
  const first = reporter.flush('old-pair');
  const [oldRequest] = await oldRequestEvent;
  assert.equal(oldRequest.headers.authorization, 'Bearer test-old');
  current = { base, token: 'test-new', body: { logs: [] }, consume: () => { consumed += 1; } };
  reporter.resetUnauthorized();
  const sent = once(reporter, 'sent');
  await first;
  await sent;
  assert.deepEqual(authorizations, ['Bearer test-old', 'Bearer test-new']);
  assert.equal(unauthorizedCalls, 0);
  assert.equal(reporter.unauthorized, false);
  assert.equal(reporter.sentCount, 1);
  assert.equal(reporter.inFlight, false);
  assert.equal(consumed, 1);
});

test('Reporter：正文中断保留日志，下一次成功上报才消费', { timeout: 5000 }, async (t) => {
  let calls = 0;
  let consumed = 0;
  const base = await listen(t, http.createServer((req, res) => {
    req.resume();
    calls += 1;
    if (calls === 1) {
      res.writeHead(200, { 'content-length': '1000' });
      res.write('partial');
      const timer = setTimeout(() => res.destroy(), 30);
      res.on('close', () => clearTimeout(timer));
    } else {
      res.writeHead(204);
      res.end();
    }
  }));
  const reporter = new Reporter({
    getReport: () => ({ base, token: 'test-token', body: { logs: [] }, consume: () => { consumed += 1; } }),
    intervalMs: 60000,
    timeoutMs: 1000,
  });
  t.after(() => reporter.stop());
  reporter.start();
  await reporter.flush('truncated');
  assert.equal(reporter.inFlight, false);
  assert.equal(reporter.failures, 1);
  assert.equal(consumed, 0);
  await reporter.flush('retry');
  assert.equal(reporter.inFlight, false);
  assert.equal(reporter.sentCount, 1);
  assert.equal(reporter.failures, 0);
  assert.equal(consumed, 1);
});
