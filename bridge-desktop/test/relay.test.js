'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const WebSocketClient = require('ws');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { transformActionFrame } = require('../src/shared/localMedia');

const {
  RelayLeg,
  RelayManager,
  ForwardLeg,
} = require('../src/shared/relay');
const { STATES } = require('../src/shared/linkState');

/** 可编程的假 WebSocket：手动触发 open / message / close / pong。 */
class FakeWebSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options || {};
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.sent = [];
    this.pings = 0;
    this.terminated = false;
    FakeWebSocket.instances.push(this);
  }

  static reset() {
    FakeWebSocket.instances = [];
  }

  static latest() {
    return FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  }

  send(data, callback) {
    this.sent.push(String(data));
    if (typeof callback === 'function') callback();
  }

  ping() {
    this.pings += 1;
  }

  close(code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', code, reason);
  }

  terminate() {
    this.terminated = true;
    this.close(1006, 'terminated');
  }

  // --- 测试驱动 ---
  open() {
    this.readyState = 1;
    this.emit('open');
  }

  message(text, isBinary = false) {
    this.emit('message', Buffer.from(String(text), 'utf8'), isBinary);
  }

  pong() {
    this.emit('pong');
  }
}
FakeWebSocket.instances = [];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeLeg(overrides = {}) {
  return new RelayLeg({
    name: 'platform',
    label: '平台',
    getUrl: () => 'wss://platform.example/onebot/v11/ws/1',
    getHeaders: () => ({ 'X-Self-ID': '1', 'X-Client-Role': 'Universal' }),
    WebSocketImpl: FakeWebSocket,
    rng: () => 0.5,
    ...overrides,
  });
}

test('local media: file paths are read directly and preserve action/echo', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-media-'));
  try {
    const bytes = Buffer.from('file payload');
    const file = path.join(dir, 'sample.bin');
    await fs.writeFile(file, bytes);
    const request = JSON.stringify({
      action: 'send_private_msg',
      params: { user_id: '42', message: [{ type: 'file', data: { file: pathToFileURL(file).href } }] },
      echo: { request_id: 7 },
    });
    const result = await transformActionFrame(request);
    assert.equal(result.changed, true);
    const frame = JSON.parse(result.text);
    assert.equal(frame.action, 'send_private_msg');
    assert.deepEqual(frame.echo, { request_id: 7 });
    assert.equal(frame.params.message[0].data.file, `base64://${bytes.toString('base64')}`);
    assert.equal(frame.params.message[0].data.name, 'sample.bin');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local media: absolute paths are read directly and response preserves echo', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-media-'));
  try {
    const file = path.join(dir, 'peer-file.bin');
    const bytes = Buffer.from('peer payload');
    await fs.writeFile(file, bytes);
    const result = await transformActionFrame(JSON.stringify({
      action: 'send_group_msg', params: { group_id: '1', message: [{ type: 'file', data: { file } }] }, echo: 'direct-read',
    }));
    assert.equal(result.error, undefined);
    const frame = JSON.parse(result.text);
    assert.equal(frame.echo, 'direct-read');
    assert.equal(frame.params.message[0].data.file, `base64://${bytes.toString('base64')}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local media: CQ and nested forward-node paths are converted; URLs remain unchanged', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-media-'));
  try {
    const bytes = Buffer.from('cq payload');
    const file = path.join(dir, 'cq.bin');
    await fs.writeFile(file, bytes);
    const request = JSON.stringify({
      action: 'send_group_forward_msg',
      params: {
        group_id: '9',
        messages: [{ type: 'node', data: { content: `[CQ:file,file=${file}]` } }],
      },
      echo: 9,
    });
    const result = await transformActionFrame(request);
    const frame = JSON.parse(result.text);
    assert.equal(result.changed, true);
    assert.ok(frame.params.messages[0].data.content.includes(`base64://${bytes.toString('base64')}`));
    assert.equal(frame.echo, 9);
    const urlFrame = JSON.stringify({ action: 'send_group_msg', params: { group_id: '9', message: [{ type: 'image', data: { file: 'https://cdn.example.test/p.png' } }] } });
    assert.equal((await transformActionFrame(urlFrame)).changed, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local media: upload_group_file converts to an ordinary file message', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-media-'));
  try {
    const bytes = Buffer.from('upload payload');
    const file = path.join(dir, 'upload.bin');
    await fs.writeFile(file, bytes);
    const result = await transformActionFrame(JSON.stringify({
      action: 'upload_group_file', params: { group_id: '12', file, name: 'upload.bin', folder: '/' }, echo: 1,
    }));
    const frame = JSON.parse(result.text);
    assert.equal(frame.action, 'send_group_msg');
    assert.equal(frame.params.group_id, '12');
    assert.equal(frame.params.message[0].data.file, `base64://${bytes.toString('base64')}`);
    assert.equal(frame.params.message[0].data.name, 'upload.bin');
    assert.equal('folder' in frame.params, false);
    assert.equal(frame.echo, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local media: send_online_file becomes an ordinary group file message when group_id is provided', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-media-'));
  try {
    const bytes = Buffer.from('online file payload');
    const file = path.join(dir, 'online.bin');
    await fs.writeFile(file, bytes);
    const result = await transformActionFrame(JSON.stringify({
      action: 'send_online_file', params: { group_id: '43', file }, echo: 'online-file',
    }));
    assert.equal(result.error, undefined);
    const frame = JSON.parse(result.text);
    assert.equal(frame.action, 'send_group_msg');
    assert.equal(frame.params.group_id, '43');
    assert.equal(frame.params.message[0].data.file, `base64://${bytes.toString('base64')}`);
    assert.equal(frame.params.message[0].data.name, 'online.bin');
    assert.equal(frame.echo, 'online-file');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local media: one 60 MiB forward file is read once and stays under action budget', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-budget-'));
  try {
    const bytes = Buffer.alloc(60 * 1024 * 1024, 0x41);
    const file = path.join(dir, 'forward-large.bin');
    await fs.writeFile(file, bytes);
    const result = await transformActionFrame(JSON.stringify({
      action: 'send_group_forward_msg',
      params: { group_id: '12', messages: [{ type: 'node', data: { content: [{ type: 'file', data: { file } }] } }] },
      echo: 'forward-60m',
    }));
    assert.equal(result.error, undefined);
    const frame = JSON.parse(result.text);
    assert.match(frame.params.messages[0].data.content[0].data.file, /^base64:\/\//);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local media: platform media ref takes precedence and does not read shadow paths', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-media-'));
  try {
    const target = path.join(dir, 'should-not-read.bin');
    await fs.writeFile(target, 'unused');
    const result = await transformActionFrame(JSON.stringify({
      action: 'send_private_msg',
      params: { user_id: '42', message: [{ type: 'file', data: { url: `media:${'11111111-1111-1111-1111-111111111111'}`, file: target } }] },
      echo: 55,
    }), []);
    assert.equal(result.changed, true);
    const frame = JSON.parse(result.text);
    const data = frame.params.message[0].data;
    assert.equal(data.url, `media:${'11111111-1111-1111-1111-111111111111'}`);
    assert.equal('file' in data, false, 'shadow local paths are removed without reading them');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local media: valid API media reference stays unchanged; fake API path is denied', async () => {
  const valid = await transformActionFrame(JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: '1', message: [{ type: 'file', data: { file: '/api/media/11111111-1111-4111-8111-111111111111?sig=ok' } }] },
    echo: 'api-media',
  }), []);
  assert.equal(valid.changed, false);
  assert.equal(JSON.parse(valid.text).params.message[0].data.file, '/api/media/11111111-1111-4111-8111-111111111111?sig=ok');
  const invalid = await transformActionFrame(JSON.stringify({
    action: 'send_group_msg',
    params: { group_id: '1', message: [{ type: 'file', data: { file: '/api/media/not-a-uuid' } }] },
    echo: 'fake-api-media',
  }), []);
  assert.equal(invalid.error.status, 'failed');
  assert.equal(invalid.error.echo, 'fake-api-media');
});

test('local media: relative file path is read by bridge from its current working directory', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-relative-'));
  const previous = process.cwd();
  try {
    process.chdir(dir);
    const file = path.join('workspace', 'relative.bin');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'relative bytes');
    const request = JSON.stringify({ action: 'send_group_msg', params: { group_id: '4', message: [{ type: 'file', data: { file } }] }, echo: 12 });
    const result = await transformActionFrame(request);
    const frame = JSON.parse(result.text);
    assert.equal(frame.params.message[0].data.file, `base64://${Buffer.from('relative bytes').toString('base64')}`);
    assert.equal(result.changed, true);
    assert.equal(frame.echo, 12);
  } finally {
    process.chdir(previous);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local media: hardlinked local files are read by bridge process', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-hardlink-'));
  const outside = path.join(parent, 'outside.bin');
  const linked = path.join(parent, 'linked.bin');
  try {
    await fs.writeFile(outside, 'outside alias');
    try {
      await fs.link(outside, linked);
    } catch (error) {
      return t.skip(`hard links unavailable: ${error.code || error.message}`);
    }
    const result = await transformActionFrame(JSON.stringify({
      action: 'send_group_msg', params: { group_id: '5', message: [{ type: 'file', data: { file: linked } }] }, echo: 'hardlink',
    }));
    assert.equal(result.error, undefined);
    const frame = JSON.parse(result.text);
    assert.equal(frame.echo, 'hardlink');
    assert.equal(frame.params.message[0].data.file, `base64://${Buffer.from('outside alias').toString('base64')}`);
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
});

test('local media: each source field is canonicalized and one physical path is opened once', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-single-read-'));
  try {
    const file = path.join(dir, 'once.bin');
    await fs.writeFile(file, 'read once');
    const result = await transformActionFrame(JSON.stringify({
      action: 'send_private_msg',
      params: { user_id: '7', message: [{ type: 'file', data: { file, path: file, name: 'once.bin' } }] },
      echo: 19,
    }));
    const frame = JSON.parse(result.text);
    assert.equal(frame.params.message[0].data.file, `base64://${Buffer.from('read once').toString('base64')}`);
    assert.equal('path' in frame.params.message[0].data, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local media: CQ path in an ordinary send_msg node is converted', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-media-'));
  try {
    const bytes = Buffer.from('node CQ content');
    const file = path.join(dir, 'node-cq.bin');
    await fs.writeFile(file, bytes);
    const request = JSON.stringify({
      action: 'send_msg', params: { user_id: '8', message: [{ type: 'node', data: { content: `[CQ:file,file=${file}]` } }] }, echo: 'node-cq',
    });
    const result = await transformActionFrame(request);
    const frame = JSON.parse(result.text);
    assert.equal(result.changed, true);
    assert.ok(frame.params.message[0].data.content.includes(`base64://${bytes.toString('base64')}`));
    assert.equal(frame.echo, 'node-cq');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test.beforeEach(() => {
  FakeWebSocket.reset();
});

test('local media: POSIX FIFO fails quickly and never blocks the relay', async (t) => {
  if (process.platform === 'win32') return t.skip('named FIFO is only available on POSIX');
  const { spawnSync } = require('node:child_process');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-fifo-'));
  try {
    const fifo = path.join(dir, 'waiting.pipe');
    const result = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
    if (result.status !== 0) return t.skip('mkfifo command is unavailable');
    const started = Date.now();
    const frame = JSON.stringify({
      action: 'send_private_msg',
      params: { user_id: '1', message: [{ type: 'file', data: { file: fifo } }] },
      echo: 'fifo-no-writer',
    });
    const converted = await Promise.race([
      transformActionFrame(frame),
      sleep(1000).then(() => { throw new Error('FIFO read blocked'); }),
    ]);
    assert.equal(converted.error.status, 'failed');
    assert.equal(converted.error.echo, 'fifo-no-writer');
    assert.ok(Date.now() - started < 1000);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local media: POSIX FIFO without writer is rejected without blocking', async (t) => {
  if (process.platform === 'win32') return t.skip('FIFO is POSIX-only');
  const { spawnSync } = require('node:child_process');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-fifo-'));
  try {
    const fifo = path.join(dir, 'waiting.pipe');
    const created = spawnSync('mkfifo', [fifo]);
    if (created.status !== 0) return t.skip('mkfifo is unavailable');
    const request = JSON.stringify({
      action: 'send_private_msg', params: { user_id: '1', message: [{ type: 'file', data: { file: fifo } }] }, echo: 'fifo',
    });
    const converted = await Promise.race([
      transformActionFrame(request),
      sleep(500).then(() => { throw new Error('opening FIFO blocked without writer'); }),
    ]);
    assert.equal(converted.error.status, 'failed');
    assert.equal(converted.error.echo, 'fifo');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('RelayLeg：start → connecting，open → open，携带握手头', () => {
  const leg = makeLeg();
  const states = [];
  leg.on('state', (status) => states.push(status.state));
  leg.start();
  assert.equal(leg.state, STATES.CONNECTING);
  assert.equal(FakeWebSocket.instances.length, 1);

  const socket = FakeWebSocket.instances[0];
  assert.equal(socket.url, 'wss://platform.example/onebot/v11/ws/1');
  assert.deepEqual(socket.options.headers, { 'X-Self-ID': '1', 'X-Client-Role': 'Universal' });

  socket.open();
  assert.equal(leg.state, STATES.OPEN);
  const status = leg.status();
  assert.equal(status.remote, 'platform.example');
  assert.equal(status.retryInMs, null);
  assert.deepEqual(states, [STATES.CONNECTING, STATES.OPEN]);

  leg.stop();
  assert.equal(leg.state, STATES.IDLE);
});

test('RelayLeg：文本透传，binary 帧丢弃并计数', () => {
  const leg = makeLeg();
  const messages = [];
  const drops = [];
  leg.on('message', (message) => messages.push(message));
  leg.on('drop', (event) => drops.push(event.reason));
  leg.start();
  FakeWebSocket.instances[0].open();

  FakeWebSocket.instances[0].message('{"post_type":"message"}');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, '{"post_type":"message"}');
  assert.equal(messages[0].bytes, Buffer.byteLength('{"post_type":"message"}'));

  FakeWebSocket.instances[0].message('binary-frame', true);
  assert.equal(messages.length, 1, 'binary 帧不应透传');
  assert.deepEqual(drops, ['binary']);

  leg.stop();
});

test('RelayLeg：unsupported 超 16MB 单帧丢弃', () => {
  const leg = makeLeg({ maxFrameBytes: 8 });
  const drops = [];
  leg.on('drop', (event) => drops.push(event.reason));
  leg.start();
  FakeWebSocket.instances[0].open();
  FakeWebSocket.instances[0].message('123456789');
  assert.deepEqual(drops, ['oversize']);
  leg.stop();
});

test('RelayLeg：send / 对端未连接 / 背压丢帧', () => {
  const leg = makeLeg({ maxBufferedBytes: 1024 });
  const drops = [];
  leg.on('drop', (event) => drops.push(event.reason));

  // 未连接时发送
  assert.equal(leg.send('early'), false);
  assert.deepEqual(drops, ['no-peer']);

  leg.start();
  const socket = FakeWebSocket.instances[0];
  socket.open();
  assert.equal(leg.send('hello', 5), true);
  assert.deepEqual(socket.sent, ['hello']);
  assert.equal(leg.sentBytes, 5);

  socket.bufferedAmount = 2048;
  assert.equal(leg.send('backpressure'), false);
  assert.deepEqual(drops, ['no-peer', 'backpressure']);
  assert.deepEqual(socket.sent, ['hello']);

  leg.stop();
});

test('RelayLeg：平台 4410 → blocked，不排重连；4401 → revoked', () => {
  const blockedLeg = makeLeg();
  blockedLeg.start();
  FakeWebSocket.instances[0].open();
  FakeWebSocket.instances[0].close(4410, 'replaced');
  assert.equal(blockedLeg.state, STATES.BLOCKED);
  assert.equal(blockedLeg.status().retryInMs, null);
  assert.match(blockedLeg.status().lastError, /同一 Bot/);
  blockedLeg.stop();

  FakeWebSocket.reset();
  const revokedLeg = makeLeg();
  revokedLeg.start();
  FakeWebSocket.instances[0].open();
  FakeWebSocket.instances[0].close(4401, 'auth failed');
  assert.equal(revokedLeg.state, STATES.REVOKED);
  assert.match(revokedLeg.status().lastError, /重新配对/);
  revokedLeg.stop();
});

test('RelayLeg：断线后退避重连（1s 起步），重连后恢复 open', async () => {
  const leg = makeLeg();
  const retries = [];
  leg.on('retry-scheduled', (detail) => retries.push(detail));
  leg.start();
  FakeWebSocket.instances[0].open();
  FakeWebSocket.instances[0].close(1006, 'network');

  assert.equal(leg.state, STATES.RETRYING);
  const status = leg.status();
  assert.ok(status.retryInMs > 0 && status.retryInMs <= 1200, `retryInMs=${status.retryInMs}`);
  assert.equal(retries.length, 1);
  assert.ok(retries[0].delay >= 800 && retries[0].delay <= 1200);

  await sleep(1400);
  assert.equal(FakeWebSocket.instances.length, 2, '应发起第二次连接');
  assert.equal(leg.state, STATES.CONNECTING);
  FakeWebSocket.instances[1].open();
  assert.equal(leg.state, STATES.OPEN);
  assert.equal(leg.attempt, 0, 'open 后退避计数归零');

  leg.stop();
});

test('RelayLeg：AstrBot 腿重连前至少等 1s', () => {
  const leg = makeLeg({ name: 'astrbot', label: 'AstrBot', minReconnectDelayMs: 1000, rng: () => 0 });
  leg.start();
  FakeWebSocket.instances[0].open();
  FakeWebSocket.instances[0].close(1006, 'network');
  assert.equal(leg.state, STATES.RETRYING);
  assert.equal(leg.status().retryDelayMs, 1000);
  leg.stop();
});

test('RelayManager：两条腿握手头、双向透传、计数', async () => {
  const manager = new RelayManager({ WebSocketImpl: FakeWebSocket, rng: () => 0.5 });
  manager.configure({
    platformUrl: 'wss://platform.example/onebot/v11/ws/20260926',
    astrbotUrl: 'ws://127.0.0.1:8780/ws',
    botId: '20260926',
    token: 'qnb_test_token',
  });
  manager.start();

  const [platformSocket, astrbotSocket] = FakeWebSocket.instances;
  assert.deepEqual(platformSocket.options.headers, {
    'X-Self-ID': '20260926',
    'X-Client-Role': 'Universal',
    Authorization: 'Bearer qnb_test_token',
  });
  assert.deepEqual(astrbotSocket.options.headers, {
    'X-Self-ID': '20260926',
    'X-Client-Role': 'Universal',
  });

  platformSocket.open();
  astrbotSocket.open();
  let snap = manager.snapshot();
  assert.equal(snap.links.platform.state, STATES.OPEN);
  assert.equal(snap.links.astrbot.state, STATES.OPEN);
  assert.equal(snap.links.platform.remote, 'platform.example');
  assert.equal(snap.links.astrbot.url, 'ws://127.0.0.1:8780/ws');

  // 平台 → AstrBot
  platformSocket.message('{"from":"platform"}');
  assert.deepEqual(astrbotSocket.sent, ['{"from":"platform"}']);

  // AstrBot → 平台
  astrbotSocket.message('{"from":"astrbot"}');
  await sleep(0);
  assert.deepEqual(platformSocket.sent, ['{"from":"astrbot"}']);

  snap = manager.snapshot();
  assert.equal(snap.counters.from_peer_frames, 1);
  assert.equal(snap.counters.to_peer_frames, 1);
  assert.equal(
    snap.counters.from_peer_bytes,
    Buffer.byteLength('{"from":"platform"}'),
  );
  assert.equal(
    snap.counters.to_peer_bytes,
    Buffer.byteLength('{"from":"astrbot"}'),
  );

  manager.stop();
});

test('RelayManager reverse：peer action 路径转 base64，平台响应原样回传', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-route-'));
  const manager = new RelayManager({ WebSocketImpl: FakeWebSocket, rng: () => 0.5 });
  try {
    const bytes = Buffer.from('reverse upload');
    const file = path.join(dir, 'reverse.bin');
    await fs.writeFile(file, bytes);
    manager.configure({
      platformUrl: 'wss://platform.example/onebot/v11/ws/1',
      astrbotUrl: 'ws://127.0.0.1:8780/ws', botId: '1', token: 'qnb_x',

    });
    manager.start();
    const [platformSocket, peerSocket] = FakeWebSocket.instances;
    platformSocket.open();
    peerSocket.open();
    const response = JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 22 }, echo: 'upload-1' });
    peerSocket.message(JSON.stringify({
      action: 'send_private_msg', params: { user_id: '2', message: [{ type: 'file', data: { file } }] }, echo: 'upload-1',
    }));
    await waitUntil(() => platformSocket.sent.length === 1, 6000, 'reverse converted request');
    const sent = JSON.parse(platformSocket.sent[0]);
    assert.equal(sent.params.message[0].data.file, `base64://${bytes.toString('base64')}`);
    platformSocket.message(response);
    await waitUntil(() => peerSocket.sent.includes(response), 6000, 'platform response passthrough');
    assert.equal(peerSocket.sent[0], response);
  } finally {
    manager.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('RelayManager forward：peer action 路径转 base64', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-route-'));
  const manager = new RelayManager({ WebSocketImpl: FakeWebSocket, rng: () => 0.5 });
  try {
    const bytes = Buffer.from('forward upload');
    const file = path.join(dir, 'forward.bin');
    await fs.writeFile(file, bytes);
    manager.configure({
      mode: 'forward', platformUrl: 'wss://platform.example/onebot/v11/ws/1',
      listenHost: '127.0.0.1', listenPort: 0, peerToken: 'secret', botId: '1', token: 'qnb_x',

    });
    manager.running = true;
    manager.platform.start();
    const platformSocket = FakeWebSocket.latest();
    platformSocket.open();
    const peerSocket = new FakeWebSocket('ws://127.0.0.1:8781');
    peerSocket.open();
    manager.peer._state = STATES.OPEN;
    manager.peer.peerSocket = peerSocket;
    manager.peer.peer = { remote: '127.0.0.1', self_id: '2' };
    const request = JSON.stringify({
      action: 'send_group_msg', params: { group_id: '2', message: [{ type: 'file', data: { file } }] }, echo: 7,
    });
    manager.peer.emit('message', { text: request, bytes: Buffer.byteLength(request) });
    await waitUntil(() => platformSocket.sent.length === 1, 6000, 'forward converted request');
    const sent = JSON.parse(platformSocket.sent[0]);
    assert.equal(sent.params.message[0].data.file, `base64://${bytes.toString('base64')}`);
    assert.equal(sent.echo, 7);
  } finally {
    manager.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('RelayManager：peer 处理队列超限返回带 echo 的受控失败', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiniao-bridge-queue-'));
  const manager = new RelayManager({ WebSocketImpl: FakeWebSocket, rng: () => 0.5 });
  try {
    manager.configure({
      platformUrl: 'wss://platform.example/onebot/v11/ws/1',
      astrbotUrl: 'ws://127.0.0.1:8780/ws', botId: '1', token: 'qnb_x',
    });
    manager.start();
    const [platformSocket, peerSocket] = FakeWebSocket.instances;
    platformSocket.open();
    peerSocket.open();
    manager.peerRoutePendingFrames = 2;
    const request = JSON.stringify({ action: 'get_status', params: {}, echo: 'queue-overflow' });
    manager.peer.emit('message', { text: request, bytes: Buffer.byteLength(request) });
    assert.equal(peerSocket.sent.length, 1);
    assert.equal(JSON.parse(peerSocket.sent[0]).echo, 'queue-overflow');
    assert.equal(JSON.parse(peerSocket.sent[0]).status, 'failed');
    manager.peerRoutePendingFrames = 0;
    await manager.peerRouteChain;
  } finally {
    manager.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('RelayManager：转换器意外异常时响应仍保留 echo', async () => {
  const manager = new RelayManager({
    WebSocketImpl: FakeWebSocket,
    transformActionFrame: async () => { throw new Error('simulated transform failure'); },
  });
  manager.configure({ platformUrl: 'wss://platform.example/ws', astrbotUrl: 'ws://127.0.0.1:8780/ws' });
  manager.start();
  const [platform, peer] = FakeWebSocket.instances;
  platform.open();
  peer.open();
  peer.message(JSON.stringify({
    action: 'send_private_msg', params: { user_id: '1', message: [{ type: 'file', data: { file: 'C:\\\\path\\\\file.bin' } }] }, echo: 'catch-echo',
  }));
  await manager.peerRouteChain;
  assert.equal(JSON.parse(peer.sent[0]).echo, 'catch-echo');
  manager.stop();
});

test('RelayManager：目标未连接 / binary / 背压 都计入 dropped', () => {
  const manager = new RelayManager({ WebSocketImpl: FakeWebSocket, rng: () => 0.5 });
  manager.configure({
    platformUrl: 'wss://platform.example/onebot/v11/ws/1',
    astrbotUrl: 'ws://127.0.0.1:8780/ws',
    botId: '1',
    token: 'qnb_x',
  });
  manager.start();
  const [platformSocket, astrbotSocket] = FakeWebSocket.instances;
  platformSocket.open();
  // AstrBot 尚未 open → 平台帧无法转发
  platformSocket.message('{"drop":"no-peer"}');
  assert.equal(manager.counters.dropped, 1);
  assert.equal(manager.droppedDetail.noPeer, 1);

  // binary 帧
  platformSocket.message('binary', true);
  assert.equal(manager.counters.dropped, 2);
  assert.equal(manager.droppedDetail.binary, 1);

  // AstrBot 打开但背压过高（每条腿的文本发送预算为 144 MiB，见 LIMITS.maxBufferedBytes）
  astrbotSocket.open();
  astrbotSocket.bufferedAmount = 150 * 1024 * 1024;
  platformSocket.message('{"drop":"backpressure"}');
  assert.equal(manager.counters.dropped, 3);
  assert.equal(manager.droppedDetail.backpressure, 1);

  manager.stop();
});

test('RelayManager：平台 4410 触发 blocked 事件', () => {
  const manager = new RelayManager({ WebSocketImpl: FakeWebSocket, rng: () => 0.5 });
  const blocked = [];
  manager.on('blocked', (detail) => blocked.push(detail));
  manager.configure({
    platformUrl: 'wss://platform.example/onebot/v11/ws/1',
    astrbotUrl: 'ws://127.0.0.1:8780/ws',
    botId: '1',
    token: 'qnb_x',
  });
  manager.start();
  FakeWebSocket.instances[0].open();
  FakeWebSocket.instances[0].close(4410, 'replaced');
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].leg, 'platform');
  assert.equal(manager.snapshot().links.platform.state, STATES.BLOCKED);
  manager.stop();
});
// ---------------------------------------------------------------------------
// v1.4 直连模式（manual）：握手头、地址覆盖、真实 ws 端到端
// ---------------------------------------------------------------------------

test('RelayManager：manual 两条腿握手头（X-Self-ID / Authorization）', () => {
  const manager = new RelayManager({ WebSocketImpl: FakeWebSocket, rng: () => 0.5 });
  const snap = manager.configure({
    mode: 'reverse',
    platformUrl: 'wss://manual.example/onebot/v11/ws/42',
    peerUrl: 'ws://10.0.0.5:8780/ws',
    astrbotUrl: 'ws://127.0.0.1:8780/ws',
    platformSelfId: '42',
    platformToken: 'TESTTOKEN',
    peerSelfId: 'peer-42',
    peerToken: 'PEERTOKEN',
    botId: '',
    token: '',
    listenHost: '127.0.0.1',
    listenPort: 8781,
  });
  // peerUrl 覆盖 astrbotUrl（契约 §2.1）
  assert.equal(snap.target, 'ws://10.0.0.5:8780/ws');

  manager.start();
  const [platformSocket, peerSocket] = FakeWebSocket.instances;
  assert.equal(platformSocket.url, 'wss://manual.example/onebot/v11/ws/42');
  assert.deepEqual(platformSocket.options.headers, {
    'X-Self-ID': '42',
    'X-Client-Role': 'Universal',
    Authorization: 'Bearer TESTTOKEN',
  });
  assert.equal(peerSocket.url, 'ws://10.0.0.5:8780/ws');
  assert.deepEqual(peerSocket.options.headers, {
    'X-Self-ID': 'peer-42',
    'X-Client-Role': 'Universal',
    Authorization: 'Bearer PEERTOKEN',
  });
  assert.equal(manager.snapshot().links.astrbot.url, 'ws://10.0.0.5:8780/ws');
  manager.stop();
});

test('RelayManager：X-Self-ID 回退链 peerSelfId → platformSelfId → botId → 不发', () => {
  const base = {
    mode: 'reverse',
    platformUrl: 'wss://platform.example/ws',
    peerUrl: 'ws://127.0.0.1:8780/ws',
    platformToken: '',
    token: '',
  };

  // 只填 botId：两条腿都回退到 botId
  const manager = new RelayManager({ WebSocketImpl: FakeWebSocket, rng: () => 0.5 });
  manager.configure({ ...base, botId: '777', platformSelfId: '', peerSelfId: '' });
  manager.start();
  const [platformSocket, astrbotSocket] = FakeWebSocket.instances;
  assert.equal(platformSocket.options.headers['X-Self-ID'], '777');
  assert.equal(astrbotSocket.options.headers['X-Self-ID'], '777');
  // 无 token → 不发 Authorization
  assert.equal('Authorization' in platformSocket.options.headers, false);
  assert.equal('Authorization' in astrbotSocket.options.headers, false);
  manager.stop();
  FakeWebSocket.reset();

  // platformSelfId 优先于 botId；对端缺省回退 platformSelfId
  const second = new RelayManager({ WebSocketImpl: FakeWebSocket, rng: () => 0.5 });
  second.configure({ ...base, botId: '777', platformSelfId: '555', peerSelfId: '' });
  second.start();
  assert.equal(FakeWebSocket.instances[0].options.headers['X-Self-ID'], '555');
  assert.equal(FakeWebSocket.instances[1].options.headers['X-Self-ID'], '555');
  second.stop();
  FakeWebSocket.reset();

  // 全部为空 → 不发送 X-Self-ID（契约 §2 字段语义表）
  const third = new RelayManager({ WebSocketImpl: FakeWebSocket, rng: () => 0.5 });
  third.configure({ ...base, botId: '', platformSelfId: '', peerSelfId: '' });
  third.start();
  for (const socket of FakeWebSocket.instances) {
    assert.equal('X-Self-ID' in socket.options.headers, false);
  }
  third.stop();
});

test('RelayManager：manual 模式真实 ws 端到端（两条腿凭据 + 双向透传）', async () => {
  const platformServer = new WebSocketClient.WebSocketServer({ host: '127.0.0.1', port: 0 });
  const peerServer = new WebSocketClient.WebSocketServer({ host: '127.0.0.1', port: 0 });
  await Promise.all([
    waitEvent(platformServer, 'listening'),
    waitEvent(peerServer, 'listening'),
  ]);

  let platformSocket = null;
  let peerSocket = null;
  const platformHeaders = [];
  const peerHeaders = [];
  const platformReceived = [];
  const peerReceived = [];
  platformServer.on('connection', (socket, req) => {
    platformSocket = socket;
    platformHeaders.push(req.headers);
    socket.on('message', (data) => platformReceived.push(String(data)));
  });
  peerServer.on('connection', (socket, req) => {
    peerSocket = socket;
    peerHeaders.push(req.headers);
    socket.on('message', (data) => peerReceived.push(String(data)));
  });

  const manager = new RelayManager({ rng: () => 0 });
  manager.configure({
    mode: 'reverse',
    platformUrl: `ws://127.0.0.1:${platformServer.address().port}/onebot/v11/ws/42`,
    peerUrl: `ws://127.0.0.1:${peerServer.address().port}/ws`,
    platformSelfId: '42',
    platformToken: 'TESTTOKEN',
    peerSelfId: 'PEER42',
    peerToken: 'PEERTOKEN',
    listenHost: '127.0.0.1',
    listenPort: 8781,
  });
  manager.start();
  try {
    await waitUntil(() => platformHeaders.length === 1 && peerHeaders.length === 1, 6000, '两条腿握手');
    assert.equal(platformHeaders[0]['x-self-id'], '42');
    assert.equal(platformHeaders[0].authorization, 'Bearer TESTTOKEN');
    assert.equal(peerHeaders[0]['x-self-id'], 'PEER42');
    assert.equal(peerHeaders[0].authorization, 'Bearer PEERTOKEN');

    await waitUntil(
      () => manager.snapshot().links.platform.state === STATES.OPEN
        && manager.snapshot().links.astrbot.state === STATES.OPEN,
      6000,
      '两条腿 open',
    );

    const fromPeer = '{"post_type":"message","manual":"from-peer"}';
    peerSocket.send(fromPeer);
    await waitUntil(() => platformReceived.includes(fromPeer), 6000, '对端 → 平台');

    const fromPlatform = '{"post_type":"message","manual":"from-platform"}';
    platformSocket.send(fromPlatform);
    await waitUntil(() => peerReceived.includes(fromPlatform), 6000, '平台 → 对端');
  } finally {
    manager.stop();
    for (const server of [platformServer, peerServer]) {
      try {
        for (const client of server.clients) client.terminate();
        await new Promise((resolve) => server.close(resolve));
      } catch (_) {
        /* ignore */
      }
    }
  }
});

// ---------------------------------------------------------------------------
// v1.1 正向（forward）监听
// ---------------------------------------------------------------------------

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(fn, timeoutMs = 6000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleepMs(25);
  }
  throw new Error(`等待超时：${label}`);
}

function waitEvent(emitter, event, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`事件超时：${event}`)), timeoutMs);
    emitter.once(event, (value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function connectClient(url, options = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    let target = url;
    if (options.token && options.query) {
      target += `${target.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(options.token)}`;
    } else if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    // 正向对端的 self_id 只从 X-Self-ID 握手头读取（不解析中继帧）。
    if (options.selfId) headers['X-Self-ID'] = String(options.selfId);
    const socket = new WebSocketClient(target, { headers });
    socket.on('open', () => resolve(socket));
    socket.on('error', reject);
  });
}

test('ForwardLeg：监听 + token 401 + 双向透传 + 断开后继续监听', async () => {
  const leg = new ForwardLeg({ host: '127.0.0.1', port: 0, peerToken: 'peer-secret', pingIntervalMs: 60000 });
  const listening = waitEvent(leg, 'listening');
  leg.start();
  const status = await listening;
  assert.equal(leg.state, STATES.LISTENING);
  assert.ok(status.port > 0);
  assert.equal(status.url, `127.0.0.1:${status.port}`);
  const url = `ws://127.0.0.1:${status.port}`;

  // 无 token → 401
  await assert.rejects(connectClient(url), /401/);
  // 错误 token → 401
  await assert.rejects(connectClient(url, { token: 'wrong' }), /401/);

  const messages = [];
  const drops = [];
  leg.on('message', (message) => messages.push(message));
  leg.on('drop', (event) => drops.push(event.reason));

  const client = await connectClient(url, { token: 'peer-secret', selfId: '777' });
  await waitUntil(() => leg.state === STATES.OPEN, 6000, '对端 open');
  assert.ok(leg.status().peer.remote);

  client.send('{"post_type":"message","self_id":"777"}');
  await waitUntil(() => messages.length === 1, 6000, '对端 → leg 透传');
  assert.equal(messages[0].text, '{"post_type":"message","self_id":"777"}');
  await waitUntil(() => leg.status().peer.self_id === '777', 6000, 'peer.self_id');

  client.send(Buffer.from('binary-frame'), { binary: true });
  await waitUntil(() => drops.includes('binary'), 6000, 'binary 丢弃');

  const received = [];
  client.on('message', (data) => received.push(String(data)));
  assert.equal(leg.send('{"from":"platform"}', 18), true);
  await waitUntil(() => received.length === 1, 6000, 'leg → 对端');
  assert.equal(received[0], '{"from":"platform"}');

  // 对端断开 → 继续监听 → 查询串 token 重连
  const closed = new Promise((resolve) => client.once('close', resolve));
  client.close();
  await closed;
  await waitUntil(() => leg.state === STATES.LISTENING, 6000, '继续监听');

  const client2 = await connectClient(url, { token: 'peer-secret', query: true });
  await waitUntil(() => leg.state === STATES.OPEN, 6000, '查询串 token 重连');
  client2.on('error', () => {});
  client2.close();
  leg.stop();
  assert.equal(leg.state, STATES.IDLE);
});

test('ForwardLeg：同一时间只保留 1 条对端连接（新连接替换旧连接 4410）', async () => {
  const leg = new ForwardLeg({ host: '127.0.0.1', port: 0, peerToken: 't', pingIntervalMs: 60000 });
  const listening = waitEvent(leg, 'listening');
  leg.start();
  const { port } = await listening;
  const url = `ws://127.0.0.1:${port}`;

  const first = await connectClient(url, { token: 't' });
  await waitUntil(() => leg.state === STATES.OPEN, 6000, '第一个对端 open');
  const firstClosed = new Promise((resolve) => first.once('close', (code) => resolve(code)));

  const second = await connectClient(url, { token: 't' });
  await waitUntil(() => leg.status().peer !== null, 6000, '第二个对端');
  const firstCode = await firstClosed;
  assert.equal(firstCode, 4410);
  await waitUntil(() => leg.state === STATES.OPEN, 6000, '仍保持 open');
  second.on('error', () => {});
  second.close();
  leg.stop();
});

test('ForwardLeg：监听 all 但无 token → blocked', async () => {
  const leg = new ForwardLeg({ host: 'all', port: 0, peerToken: '', pingIntervalMs: 60000 });
  const blocked = waitEvent(leg, 'blocked');
  leg.start();
  const detail = await blocked;
  assert.equal(detail.reason, 'peer-token-required');
  assert.equal(leg.state, STATES.BLOCKED);
  leg.stop();
});

test('RelayManager：forward 模式下对端与平台双向路由 + 计数', async () => {
  const port = await freePort();
  const manager = new RelayManager({ WebSocketImpl: FakeWebSocket, rng: () => 0.5 });
  manager.configure({
    mode: 'forward',
    platformUrl: 'wss://platform.example/onebot/v11/ws/1',
    listenHost: '127.0.0.1',
    listenPort: port,
    peerToken: 'secret',
    botId: '1',
    token: 'qnb_x',
  });
  manager.start();

  await waitUntil(() => manager.snapshot().links.astrbot.listening === true, 6000, '正向监听');
  assert.equal(manager.snapshot().mode, 'forward');
  assert.equal(manager.snapshot().target, `127.0.0.1:${port}`);

  const platformSocket = FakeWebSocket.instances[0];
  platformSocket.open();
  const client = await connectClient(`ws://127.0.0.1:${port}`, { token: 'secret' });
  await waitUntil(() => manager.snapshot().links.astrbot.state === STATES.OPEN, 6000, '对端 open');

  // 对端 → 平台
  const before = platformSocket.sent.length;
  client.send('{"from":"mai"}');
  await waitUntil(() => platformSocket.sent.length === before + 1, 6000, '对端 → 平台');
  assert.equal(manager.snapshot().counters.to_peer_frames, 1);

  // 平台 → 对端
  const got = [];
  client.on('message', (data) => got.push(String(data)));
  platformSocket.message('{"from":"platform"}');
  await waitUntil(() => got.length === 1, 6000, '平台 → 对端');
  assert.equal(got[0], '{"from":"platform"}');
  assert.equal(manager.snapshot().counters.from_peer_frames, 1);

  const snap = manager.snapshot();
  assert.equal(snap.peer.self_id, null);
  assert.ok(snap.links.astrbot.remote);
  client.on('error', () => {});
  client.close();
  manager.stop();
});
