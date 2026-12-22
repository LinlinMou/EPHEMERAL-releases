'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildReport, LogRing, MAX_LOG_LINES, MAX_LOGS_PER_REPORT } = require('../src/shared/report');

test('buildReport：§4.1 + §11.3 payload 形状', () => {
  const body = buildReport({
    version: '1.1.0',
    platform: 'windows',
    deviceName: 'DESKTOP-XXX',
    startedAt: 1710000000000,
    mode: 'forward',
    target: '127.0.0.1:8780',
    peer: { remote: '172.20.0.1', self_id: '123456' },
    links: {
      platform: { state: 'open', retryInMs: null, lastError: null, remote: '203.0.113.5' },
      astrbot: { state: 'connecting', retryInMs: null, lastError: null, target: '127.0.0.1:8780' },
    },
    counters: {
      from_peer_frames: 3,
      from_peer_bytes: 300,
      to_peer_frames: 4,
      to_peer_bytes: 400,
      dropped: 1,
      errors: 2,
    },
    logs: [{ t: 1710000000001, level: 'info', msg: '已接入平台网关' }],
  });

  assert.deepEqual(Object.keys(body).sort(), [
    'counters', 'device_name', 'links', 'logs', 'mode', 'peer', 'platform', 'started_at', 'target', 'version',
  ]);
  assert.equal(body.version, '1.1.0');
  assert.equal(body.platform, 'windows');
  assert.equal(body.device_name, 'DESKTOP-XXX');
  assert.equal(body.started_at, 1710000000000);
  assert.equal(body.mode, 'forward');
  assert.equal(body.target, '127.0.0.1:8780');
  assert.deepEqual(body.peer, { remote: '172.20.0.1', self_id: '123456' });
  assert.deepEqual(body.links.platform, {
    state: 'open',
    retry_in_ms: null,
    last_error: null,
    remote: '203.0.113.5',
  });
  assert.deepEqual(body.links.astrbot, {
    state: 'connecting',
    retry_in_ms: null,
    last_error: null,
    target: '127.0.0.1:8780',
  });
  assert.deepEqual(body.counters, {
    from_peer_frames: 3,
    from_peer_bytes: 300,
    to_peer_frames: 4,
    to_peer_bytes: 400,
    dropped: 1,
    errors: 2,
  });
  assert.deepEqual(body.logs, [{ t: 1710000000001, level: 'info', msg: '已接入平台网关' }]);
});

test('buildReport：日志截断 ≤40 条、msg ≤200 字、级别归一', () => {
  const logs = [];
  for (let i = 0; i < 60; i += 1) {
    logs.push({ t: i, level: i === 0 ? 'fatal' : 'info', msg: `line-${i}-${'x'.repeat(260)}` });
  }
  const body = buildReport({ logs, counters: {}, links: {} });
  assert.equal(body.logs.length, MAX_LOGS_PER_REPORT);
  assert.equal(body.logs[0].level, 'info');
  assert.ok(body.logs[0].msg.length <= 200);
  assert.equal(body.links.platform.state, 'idle');
  assert.equal(body.links.astrbot.state, 'idle');
  assert.equal(body.counters.dropped, 0);
});

test('buildReport：数值兜底与负数归零', () => {
  const body = buildReport({
    startedAt: Number.NaN,
    counters: { from_peer_frames: -3, to_peer_bytes: 'x', dropped: Number.POSITIVE_INFINITY },
    links: {
      platform: { state: 'retrying', retry_in_ms: -5 },
      astrbot: { retry_in_ms: 12.9 },
    },
  });
  assert.equal(body.started_at, 0);
  assert.equal(body.counters.from_peer_frames, 0);
  assert.equal(body.counters.to_peer_bytes, 0);
  assert.equal(body.counters.dropped, 0);
  assert.equal(body.links.platform.retry_in_ms, 0);
  assert.equal(body.links.astrbot.retry_in_ms, 12);
});

test('LogRing：环形 200 条 + 待上报队列 + 单次最多 40 条', () => {
  let now = 1000;
  const ring = new LogRing({ now: () => { now += 1; return now; } });
  for (let i = 0; i < 250; i += 1) ring.add('info', `event-${i}`);

  const snapshot = ring.snapshot();
  assert.equal(snapshot.length, MAX_LOG_LINES);
  assert.equal(snapshot[0].msg, 'event-50');
  assert.equal(snapshot[snapshot.length - 1].msg, 'event-249');

  const pending = ring.peekPending();
  assert.equal(pending.length, 40);
  assert.equal(pending[0].msg, 'event-50');

  const drained = ring.drain();
  assert.equal(drained.length, 40);
  assert.equal(ring.pendingCount(), 160);
  assert.equal(ring.peekPending()[0].msg, 'event-90');

  // 消费条数不会超过实际 pending
  ring.consume(1000);
  assert.equal(ring.pendingCount(), 0);
});

test('LogRing：超长消息截断，换行折叠', () => {
  const ring = new LogRing();
  const entry = ring.add('warn', `a\nb\tc${'y'.repeat(300)}`);
  assert.equal(entry.level, 'warn');
  assert.ok(entry.msg.length <= 200);
  assert.ok(!entry.msg.includes('\n'));
  assert.equal(ring.pendingCount(), 1);
});

test('LogRing：clear 清空', () => {
  const ring = new LogRing();
  ring.add('error', 'boom');
  ring.clear();
  assert.equal(ring.snapshot().length, 0);
  assert.equal(ring.pendingCount(), 0);
});