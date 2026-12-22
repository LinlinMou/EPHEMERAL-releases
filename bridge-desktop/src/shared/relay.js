'use strict';

/**
 * 两条 WebSocket 腿的中继实现（契约 §3 / §11.1）。
 *
 *   方向 reverse：本机拨出 —— 平台腿（gateway_url）+ 对端腿（AstrBot 反向 WS 服务端）。
 *   方向 forward：本机监听 —— 平台腿 + 对端腿（ws.WebSocketServer，等 MaiBot 类客户端连入）。
 *
 * 两方向共用：
 *   - 纯文本透传（不解析、不改写），binary 丢弃并计数；
 *   - 单条文本消息上限 144MiB、对端 bufferedAmount 与待发消息合计不得超过 144MiB；
 *   - 一侧未连接时丢帧并计数；
 *   - 平台腿 1s → 30s 指数退避 ±20%；
 *   - WS ping 30s / 10s 无 pong 视为死链；
 *   - 平台 4410 不重连、4401 进入 revoked（由主进程清 token 回配对页）；
 *   - 对端腿（反向）重连前至少等待 1s（避开 aiocqhttp 同 self-id 误删缺陷）。
 *
 * 正向监听（contract §11.1）：
 *   - 默认 127.0.0.1；host=all 时必须设置 peer_token；
 *   - 校验 Authorization: Bearer / ?access_token= / X-Access-Token，失败由 verifyClient 回 401；
 *   - 同一时间只保留 1 条对端连接（新连接替换旧连接，旧连接 4410）；
 *   - 对端断开后继续监听；
 *   - peer.remote / peer.self_id 只用于上报；self_id 仅从 X-Self-ID 握手头读取，不解析或改写中继帧。
 */

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { computeBackoff } = require('./backoff');
const {
  STATES,
  reduceState,
  isReconnectBlocked,
} = require('./linkState');
const defaultWebSocket = require('ws');
const { transformActionFrame } = require('./localMedia');

const MAX_TEXT_MESSAGE_BYTES = 144 * 1024 * 1024;
const LIMITS = Object.freeze({
  maxPendingPeerFrames: 2,
  maxPendingPeerBytes: 288 * 1024 * 1024,
  pingIntervalMs: 30000,
  pongTimeoutMs: 10000,
  maxBufferedBytes: MAX_TEXT_MESSAGE_BYTES,
  maxFrameBytes: MAX_TEXT_MESSAGE_BYTES,
  astrbotMinReconnectMs: 1000,
  forwardDefaultPort: 8780,
});

/** 从 ws 实例上尽量取对端 IP（仅用于上报/展示，失败回退主机名）。 */
function readRemote(socket, url) {
  try {
    if (socket && socket._socket && typeof socket._socket.remoteAddress === 'string') {
      return socket._socket.remoteAddress;
    }
  } catch (_) {
    /* ignore */
  }
  try {
    return new URL(url).hostname || null;
  } catch (_) {
    return null;
  }
}

function readRemoteFromRequest(req) {
  try {
    if (req && req.socket && typeof req.socket.remoteAddress === 'string') {
      return req.socket.remoteAddress;
    }
  } catch (_) {
    /* ignore */
  }
  return null;
}

function toText(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return String(data == null ? '' : data);
}

/** 常量时间字符串比较（token 校验用；长度不同直接 false）。 */
function safeEqual(a, b) {
  const left = Buffer.from(String(a == null ? '' : a), 'utf8');
  const right = Buffer.from(String(b == null ? '' : b), 'utf8');
  if (left.length !== right.length) return false;
  try {
    return crypto.timingSafeEqual(left, right);
  } catch (_) {
    return false;
  }
}

class RelayLeg extends EventEmitter {
  constructor(options = {}) {
    super();
    this.name = options.name || 'leg';
    this.label = options.label || this.name;
    this.getUrl = typeof options.getUrl === 'function' ? options.getUrl : () => '';
    this.getHeaders = typeof options.getHeaders === 'function' ? options.getHeaders : () => ({});
    this.getSocketOptions = typeof options.getSocketOptions === 'function'
      ? options.getSocketOptions
      : () => ({ headers: this.getHeaders() || {} });
    this.WebSocketImpl = options.WebSocketImpl || defaultWebSocket;
    this.pingIntervalMs = Number.isFinite(options.pingIntervalMs)
      ? options.pingIntervalMs
      : LIMITS.pingIntervalMs;
    this.pongTimeoutMs = Number.isFinite(options.pongTimeoutMs)
      ? options.pongTimeoutMs
      : LIMITS.pongTimeoutMs;
    this.maxFrameBytes = Number.isFinite(options.maxFrameBytes)
      ? Math.max(0, options.maxFrameBytes)
      : LIMITS.maxFrameBytes;
    // 显式传入的 maxBufferedBytes 必须原样生效（测试/上层可能故意设得很小），
    // 只有缺省时才补到不小于单帧上限，避免默认配置下背压阈值低于允许的单帧大小。
    this.maxBufferedBytes = Number.isFinite(options.maxBufferedBytes)
      ? Math.max(0, options.maxBufferedBytes)
      : Math.max(this.maxFrameBytes, LIMITS.maxBufferedBytes);
    this.minReconnectDelayMs = Number.isFinite(options.minReconnectDelayMs)
      ? Math.max(0, options.minReconnectDelayMs)
      : 0;
    this.rng = typeof options.rng === 'function' ? options.rng : Math.random;
    this.logger = options.logger || console;
    this.now = typeof options.now === 'function' ? options.now : Date.now;

    this._state = STATES.IDLE;
    this.attempt = 0;
    this.socket = null;
    this.url = '';
    this.lastError = null;
    this.remote = null;
    this.retryAt = 0;
    this.retryDelayMs = 0;
    this.retryTimer = null;
    this.pingTimer = null;
    this.pongTimer = null;
    this.pongSeen = true;
    this.stopped = true;
    this.gen = 0;
    this.receivedBytes = 0;
    this.sentBytes = 0;
  }

  get state() {
    return this._state;
  }

  status() {
    const retryInMs = this._state === STATES.RETRYING
      ? Math.max(0, this.retryAt - this.now())
      : null;
    return {
      name: this.name,
      label: this.label,
      state: this._state,
      retryInMs,
      retryDelayMs: this._state === STATES.RETRYING ? this.retryDelayMs : null,
      lastError: this.lastError,
      url: this.url,
      remote: this.remote,
      peer: null,
    };
  }

  start() {
    if (!this.stopped && this._state !== STATES.IDLE) return;
    this.stopped = false;
    this.attempt = 0;
    this.lastError = null;
    this._setState(reduceState(this._state, { type: 'start' }));
    this._connect();
  }

  stop() {
    this.stopped = true;
    this.gen += 1;
    this._clearTimers();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        if (socket.readyState === 1) socket.close(1000, 'client-stop');
        else socket.terminate();
      } catch (_) {
        /* ignore */
      }
    }
    this.retryAt = 0;
    this._setState(STATES.IDLE);
  }

  /** 重置退避计数并立刻重连（UI“重新连接”）。 */
  restart() {
    this.stop();
    this.start();
  }

  _connect() {
    if (this.stopped) return;
    const gen = ++this.gen;
    const url = String(this.getUrl() || '').trim();
    if (!url) {
      this.lastError = '地址未配置';
      this._setState(STATES.RETRYING);
      this._scheduleRetry();
      return;
    }
    this.url = url;
    this._setState(STATES.CONNECTING);

    let socket;
    try {
      socket = new this.WebSocketImpl(url, {
        ...(this.getSocketOptions() || {}),
        maxPayload: this.maxFrameBytes,
      });
    } catch (err) {
      this.lastError = `建连失败：${err && err.message ? err.message : err}`;
      this._onFailure(gen);
      return;
    }
    this.socket = socket;
    const isCurrent = () => gen === this.gen && this.socket === socket && !this.stopped;

    socket.on('open', () => {
      if (!isCurrent()) return;
      this.remote = readRemote(socket, url);
      this.attempt = 0;
      this.lastError = null;
      this._setState(STATES.OPEN);
      this._startHeartbeat(socket);
      this.emit('open', this.status());
    });

    socket.on('message', (data, isBinary) => {
      if (!isCurrent()) return;
      this._onMessage(data, isBinary);
    });

    socket.on('pong', () => {
      if (!isCurrent()) return;
      this.pongSeen = true;
      this._clearPongTimer();
    });

    socket.on('error', (err) => {
      if (!isCurrent()) return;
      this.lastError = `连接错误：${err && err.message ? err.message : err}`;
      this.emit('log', { level: 'warn', msg: `${this.label}：${this.lastError}` });
    });

    socket.on('close', (code, reason) => {
      if (!isCurrent()) return;
      this.socket = null;
      this._onClose(code, reason);
    });
  }

  _onMessage(data, isBinary) {
    if (isBinary === true) {
      this.emit('drop', { reason: 'binary' });
      return;
    }
    const text = toText(data);
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > this.maxFrameBytes) {
      this.emit('drop', { reason: 'oversize' });
      return;
    }
    this.receivedBytes += bytes;
    this.emit('message', { text, bytes });
  }

  /**
   * 发送纯文本帧；返回是否已交给对端。
   * @param {string} text
   * @param {number} [bytes]
   */
  send(text, bytes) {
    const socket = this.socket;
    if (!socket || this._state !== STATES.OPEN || socket.readyState !== 1) {
      this.emit('drop', { reason: 'no-peer' });
      return false;
    }
    const size = Number.isFinite(bytes) ? Math.max(0, bytes) : Buffer.byteLength(text, 'utf8');
    if (
      size > this.maxBufferedBytes
      || Number(socket.bufferedAmount) > this.maxBufferedBytes - size
    ) {
      this.emit('drop', { reason: 'backpressure' });
      return false;
    }
    try {
      socket.send(text, (err) => {
        if (err) {
          this.lastError = `发送失败：${err.message}`;
          this.emit('log', { level: 'warn', msg: `${this.label}：${this.lastError}` });
        }
      });
    } catch (err) {
      this.lastError = `发送失败：${err && err.message ? err.message : err}`;
      this.emit('send-error', err);
      return false;
    }
    this.sentBytes += size;
    this.emit('sent', { bytes: size });
    return true;
  }

  _onFailure(gen) {
    if (gen !== this.gen || this.stopped) return;
    this.socket = null;
    this._setState(STATES.RETRYING);
    this._scheduleRetry();
  }

  _onClose(code, reason) {
    this._clearTimers();
    const next = reduceState(this._state, { type: 'close', code });
    if (next === STATES.BLOCKED) {
      this.lastError = '同一 Bot 已有其它接入（页面桥接或另一个客户端）';
      this._setState(STATES.BLOCKED);
      this.emit('blocked', { code, reason });
      return;
    }
    if (next === STATES.REVOKED) {
      this.lastError = '配对已失效，请重新配对';
      this._setState(STATES.REVOKED);
      this.emit('revoked', { code, reason });
      return;
    }
    if (isReconnectBlocked(this._state)) return;
    if (!code || code === 1000) {
      this.lastError = code === 1000 ? '连接已关闭' : '连接已断开';
    } else {
      this.lastError = `连接断开（${code}${reason ? ` ${toText(reason)}` : ''}）`;
    }
    this._setState(STATES.RETRYING);
    this._scheduleRetry();
  }

  _scheduleRetry() {
    if (this.stopped) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const delay = Math.max(
      this.minReconnectDelayMs,
      computeBackoff(this.attempt, { rng: this.rng }),
    );
    this.attempt += 1;
    this.retryDelayMs = delay;
    this.retryAt = this.now() + delay;
    this._setState(STATES.RETRYING);
    this.emit('retry-scheduled', { delay, attempt: this.attempt });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.stopped) return;
      this._setState(reduceState(this._state, { type: 'retry-timer' }));
      this._connect();
    }, delay);
    if (this.retryTimer && typeof this.retryTimer.unref === 'function') this.retryTimer.unref();
  }

  _startHeartbeat(socket) {
    this._clearHeartbeat();
    this.pongSeen = true;
    let pingPending = false;
    const waitForPong = () => {
      this._clearPongTimer();
      this.pongTimer = setTimeout(() => {
        if (this.pongSeen || this.stopped || this.socket !== socket) return;
        this.lastError = '心跳超时（10s 未收到 pong）';
        this.emit('log', { level: 'warn', msg: `${this.label}：心跳超时，主动重连` });
        try {
          socket.terminate();
        } catch (_) {
          /* ignore */
        }
        if (this.socket === socket) {
          this.socket = null;
          this.gen += 1;
          this._onClose(1006);
        }
      }, this.pongTimeoutMs);
      if (this.pongTimer && typeof this.pongTimer.unref === 'function') this.pongTimer.unref();
    };
    this.pingTimer = setInterval(() => {
      if (
        this.stopped
        || this._state !== STATES.OPEN
        || this.socket !== socket
        || pingPending
        || !this.pongSeen
      ) return;
      this.pongSeen = false;
      pingPending = true;
      try {
        socket.ping((err) => {
          pingPending = false;
          if (this.stopped || this._state !== STATES.OPEN || this.socket !== socket || this.pongSeen) return;
          if (err) this.lastError = `心跳发送失败：${err && err.message ? err.message : err}`;
          waitForPong();
        });
      } catch (err) {
        pingPending = false;
        this.pongSeen = true;
        this.lastError = `心跳发送失败：${err && err.message ? err.message : err}`;
      }
    }, this.pingIntervalMs);
    if (this.pingTimer && typeof this.pingTimer.unref === 'function') this.pingTimer.unref();
  }

  _clearPongTimer() {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  _clearHeartbeat() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this._clearPongTimer();
  }

  _clearTimers() {
    this._clearHeartbeat();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  _setState(next) {
    if (!next || next === this._state) return;
    this._state = next;
    if (next !== STATES.OPEN) this._clearHeartbeat();
    if (next !== STATES.RETRYING) {
      this.retryAt = 0;
      this.retryDelayMs = 0;
    }
    this.emit('state', this.status());
  }
}

/**
 * 正向（forward）对端腿：本机监听，等对端作为 WS 客户端连进来。
 * 与 RelayLeg 保持相同的 message/sent/drop/state/log 事件，便于 RelayManager 复用。
 */
class ForwardLeg extends EventEmitter {
  constructor(options = {}) {
    super();
    this.name = options.name || 'astrbot';
    this.label = options.label || '对端';
    // all = 0.0.0.0；也允许绑具体网卡 IP（快速配置里填「桥的监听 IP」）
    this.host = typeof options.host === 'string' && options.host.trim()
      ? options.host.trim()
      : '127.0.0.1';
    this.port = Number.isFinite(options.port)
      ? Math.max(0, Math.trunc(options.port))
      : LIMITS.forwardDefaultPort;
    this.peerToken = String(options.peerToken || '');
    this.WebSocketServerImpl = options.WebSocketServerImpl
      || (defaultWebSocket && defaultWebSocket.WebSocketServer)
      || null;
    this.pingIntervalMs = Number.isFinite(options.pingIntervalMs)
      ? options.pingIntervalMs
      : LIMITS.pingIntervalMs;
    this.pongTimeoutMs = Number.isFinite(options.pongTimeoutMs)
      ? options.pongTimeoutMs
      : LIMITS.pongTimeoutMs;
    this.maxFrameBytes = Number.isFinite(options.maxFrameBytes)
      ? Math.max(0, options.maxFrameBytes)
      : LIMITS.maxFrameBytes;
    // 显式传入的 maxBufferedBytes 必须原样生效（测试/上层可能故意设得很小），
    // 只有缺省时才补到不小于单帧上限，避免默认配置下背压阈值低于允许的单帧大小。
    this.maxBufferedBytes = Number.isFinite(options.maxBufferedBytes)
      ? Math.max(0, options.maxBufferedBytes)
      : Math.max(this.maxFrameBytes, LIMITS.maxBufferedBytes);
    this.rng = typeof options.rng === 'function' ? options.rng : Math.random;
    this.logger = options.logger || console;
    this.now = typeof options.now === 'function' ? options.now : Date.now;

    this._state = STATES.IDLE;
    this.server = null;
    this.peerSocket = null;
    this.peer = null;
    this.actualPort = this.port;
    this.lastError = null;
    this.attempt = 0;
    this.retryAt = 0;
    this.retryDelayMs = 0;
    this.retryTimer = null;
    this.pingTimer = null;
    this.pongTimer = null;
    this.pongSeen = true;
    this.stopped = true;
    this.gen = 0;
    this.receivedBytes = 0;
    this.sentBytes = 0;
  }

  get state() {
    return this._state;
  }

  address() {
    const host = this.host === 'all' ? '0.0.0.0' : this.host;
    return `${host}:${this.actualPort}`;
  }

  status() {
    const retryInMs = this._state === STATES.RETRYING
      ? Math.max(0, this.retryAt - this.now())
      : null;
    return {
      name: this.name,
      label: this.label,
      state: this._state,
      retryInMs,
      retryDelayMs: this._state === STATES.RETRYING ? this.retryDelayMs : null,
      lastError: this.lastError,
      url: this.address(),
      host: this.host,
      port: this.actualPort,
      listening: Boolean(this.server),
      remote: this.peer ? this.peer.remote : null,
      peer: this.peer ? { ...this.peer } : null,
    };
  }

  start() {
    if (!this.stopped && this._state !== STATES.IDLE) return;
    this.stopped = false;
    this.attempt = 0;
    this.lastError = null;
    this._listen();
  }

  stop() {
    this.stopped = true;
    this.gen += 1;
    this._clearTimers();
    this._dropPeer(1001, 'listener-stop');
    this._closeServer();
    this.retryAt = 0;
    this._setState(STATES.IDLE);
  }

  restart() {
    this.stop();
    this.start();
  }

  _listen() {
    if (this.stopped) return;
    if (this.host === 'all' && !this.peerToken) {
      this.lastError = '监听全部网卡（all）时必须设置对端 token';
      this._setState(STATES.BLOCKED);
      this.emit('blocked', { reason: 'peer-token-required' });
      return;
    }
    if (!this.WebSocketServerImpl) {
      this.lastError = 'ws 包不可用，无法启动正向监听';
      this._setState(STATES.BLOCKED);
      this.emit('blocked', { reason: 'no-ws-server' });
      return;
    }

    const gen = ++this.gen;
    this._setState(STATES.LISTENING);
    const bindHost = this.host === 'all' ? '0.0.0.0' : this.host;
    let server;
    try {
      server = new this.WebSocketServerImpl({
        host: bindHost,
        port: this.port,
        maxPayload: this.maxFrameBytes,
        perMessageDeflate: false,
        clientTracking: true,
        verifyClient: (info) => {
          if (gen !== this.gen || this.stopped) return false;
          return this._verifyClient(info && info.req);
        },
      });
    } catch (err) {
      this._onListenError(gen, err);
      return;
    }
    this.server = server;

    server.on('listening', () => {
      if (gen !== this.gen) return;
      const addr = typeof server.address === 'function' ? server.address() : null;
      this.actualPort = addr && Number.isFinite(addr.port) ? addr.port : this.port;
      this.attempt = 0;
      this.lastError = null;
      this.emit('listening', this.status());
      this._setState(STATES.LISTENING);
    });

    server.on('connection', (socket, req) => {
      if (gen !== this.gen || this.stopped) {
        try {
          socket.terminate();
        } catch (_) {
          /* ignore */
        }
        return;
      }
      this._adopt(socket, req);
    });

    server.on('error', (err) => {
      if (gen !== this.gen || this.stopped) return;
      this._onListenError(gen, err);
    });
  }

  _onListenError(gen, err) {
    if (gen !== this.gen || this.stopped) return;
    this.lastError = `监听失败：${err && err.message ? err.message : err}`;
    this._closeServer();
    this._setState(STATES.RETRYING);
    this.emit('log', { level: 'warn', msg: `正向监听异常：${this.lastError}` });
    this._scheduleRetry();
  }

  _scheduleRetry() {
    if (this.stopped) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const delay = computeBackoff(this.attempt, { rng: this.rng });
    this.attempt += 1;
    this.retryDelayMs = delay;
    this.retryAt = this.now() + delay;
    this._setState(STATES.RETRYING);
    this.emit('retry-scheduled', { delay, attempt: this.attempt });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.stopped) return;
      this._listen();
    }, delay);
    if (this.retryTimer && typeof this.retryTimer.unref === 'function') this.retryTimer.unref();
  }

  _verifyClient(req) {
    if (!this.peerToken) return true;
    const headers = (req && req.headers) || {};
    const expected = `Bearer ${this.peerToken}`;
    if (safeEqual(headers.authorization || '', expected)) return true;
    if (safeEqual(headers['x-access-token'] || '', this.peerToken)) return true;
    try {
      const url = new URL(String(req.url || '/'), 'http://127.0.0.1');
      const token = url.searchParams.get('access_token') || '';
      if (token && safeEqual(token, this.peerToken)) return true;
    } catch (_) {
      /* ignore */
    }
    this.emit('auth-rejected', { remote: readRemoteFromRequest(req) });
    this.emit('log', { level: 'warn', msg: '对端 token 校验失败，已拒绝连接（401）' });
    return false;
  }

  _adopt(socket, req) {
    const remote = readRemoteFromRequest(req);
    if (this.peerSocket && this.peerSocket !== socket) {
      try {
        this.peerSocket.close(4410, 'replaced');
      } catch (_) {
        /* ignore */
      }
    }
    this.peerSocket = socket;
    const headerSelfId = req && req.headers ? req.headers['x-self-id'] : null;
    this.peer = {
      remote: remote || null,
      self_id: headerSelfId == null || headerSelfId === '' ? null : String(headerSelfId),
    };
    this.attempt = 0;
    this.lastError = null;
    this._setState(STATES.OPEN);
    this.emit('peer', { ...this.peer });
    this.emit('log', {
      level: 'info',
      msg: `正向对端已连入${remote ? `（${remote}）` : ''}`,
    });
    this._startHeartbeat(socket);

    socket.on('message', (data, isBinary) => {
      if (this.peerSocket !== socket) return;
      this._onMessage(data, isBinary);
    });
    socket.on('pong', () => {
      if (this.peerSocket !== socket) return;
      this.pongSeen = true;
      this._clearPongTimer();
    });
    socket.on('error', (err) => {
      if (this.peerSocket !== socket) return;
      this.emit('log', {
        level: 'warn',
        msg: `对端连接错误：${err && err.message ? err.message : err}`,
      });
    });
    socket.on('close', (code) => {
      if (this.peerSocket !== socket) return;
      this.peerSocket = null;
      this.peer = null;
      this._clearHeartbeat();
      this.emit('peer', null);
      if (this.stopped) {
        this._setState(STATES.IDLE);
        return;
      }
      this._setState(STATES.LISTENING);
      this.emit('log', { level: 'info', msg: `对端断开（${code}），继续监听` });
    });
  }

  _onMessage(data, isBinary) {
    if (isBinary === true) {
      this.emit('drop', { reason: 'binary' });
      return;
    }
    const text = toText(data);
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > this.maxFrameBytes) {
      this.emit('drop', { reason: 'oversize' });
      return;
    }
    this.receivedBytes += bytes;
    this.emit('message', { text, bytes });
  }

  send(text, bytes) {
    const socket = this.peerSocket;
    if (!socket || this._state !== STATES.OPEN || socket.readyState !== 1) {
      this.emit('drop', { reason: 'no-peer' });
      return false;
    }
    const size = Number.isFinite(bytes) ? Math.max(0, bytes) : Buffer.byteLength(text, 'utf8');
    if (
      size > this.maxBufferedBytes
      || Number(socket.bufferedAmount) > this.maxBufferedBytes - size
    ) {
      this.emit('drop', { reason: 'backpressure' });
      return false;
    }
    try {
      socket.send(text, (err) => {
        if (err) {
          this.lastError = `发送失败：${err.message}`;
          this.emit('log', { level: 'warn', msg: `对端：${this.lastError}` });
        }
      });
    } catch (err) {
      this.lastError = `发送失败：${err && err.message ? err.message : err}`;
      this.emit('send-error', err);
      return false;
    }
    this.sentBytes += size;
    this.emit('sent', { bytes: size });
    return true;
  }

  _dropPeer(code, reason) {
    const socket = this.peerSocket;
    this.peerSocket = null;
    this.peer = null;
    if (!socket) return;
    try {
      if (socket.readyState === 1) socket.close(code, reason);
      else socket.terminate();
    } catch (_) {
      /* ignore */
    }
  }

  _closeServer() {
    const server = this.server;
    this.server = null;
    if (!server) return;
    try {
      if (server.clients && typeof server.clients.forEach === 'function') {
        for (const client of server.clients) {
          try {
            client.terminate();
          } catch (_) {
            /* ignore */
          }
        }
      }
    } catch (_) {
      /* ignore */
    }
    try {
      server.close();
    } catch (_) {
      /* ignore */
    }
  }

  _startHeartbeat(socket) {
    this._clearHeartbeat();
    this.pongSeen = true;
    let pingPending = false;
    const waitForPong = () => {
      this._clearPongTimer();
      this.pongTimer = setTimeout(() => {
        if (this.pongSeen || this.stopped || this.peerSocket !== socket) return;
        this.lastError = '心跳超时（10s 未收到 pong）';
        this.emit('log', { level: 'warn', msg: '对端心跳超时，断开该连接并继续监听' });
        try {
          socket.terminate();
        } catch (_) {
          /* ignore */
        }
      }, this.pongTimeoutMs);
      if (this.pongTimer && typeof this.pongTimer.unref === 'function') this.pongTimer.unref();
    };
    this.pingTimer = setInterval(() => {
      if (
        this.stopped
        || this._state !== STATES.OPEN
        || this.peerSocket !== socket
        || pingPending
        || !this.pongSeen
      ) return;
      this.pongSeen = false;
      pingPending = true;
      try {
        socket.ping((err) => {
          pingPending = false;
          if (this.stopped || this._state !== STATES.OPEN || this.peerSocket !== socket || this.pongSeen) return;
          if (err) this.lastError = `心跳发送失败：${err && err.message ? err.message : err}`;
          waitForPong();
        });
      } catch (err) {
        pingPending = false;
        this.pongSeen = true;
        this.lastError = `心跳发送失败：${err && err.message ? err.message : err}`;
      }
    }, this.pingIntervalMs);
    if (this.pingTimer && typeof this.pingTimer.unref === 'function') this.pingTimer.unref();
  }

  _clearPongTimer() {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  _clearHeartbeat() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this._clearPongTimer();
  }

  _clearTimers() {
    this._clearHeartbeat();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  _setState(next) {
    if (!next || next === this._state) return;
    this._state = next;
    if (next !== STATES.OPEN) this._clearHeartbeat();
    if (next !== STATES.RETRYING) {
      this.retryAt = 0;
      this.retryDelayMs = 0;
    }
    this.emit('state', this.status());
  }
}

/** 两条腿 + 计数 + 双向路由（方向见 config.mode）。 */
class RelayManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.logger = options.logger || console;
    this.WebSocketImpl = options.WebSocketImpl;
    this.WebSocketServerImpl = options.WebSocketServerImpl;
    this.transformActionFrame = typeof options.transformActionFrame === 'function'
      ? options.transformActionFrame
      : transformActionFrame;
    this.rng = options.rng;
    this.config = {
      mode: 'reverse',
      platformUrl: '',
      astrbotUrl: '',
      // 直连模式（契约 §2）：peerUrl 覆盖 astrbotUrl；*SelfId / *Token 只在有值时进握手头。
      peerUrl: '',
      platformSelfId: '',
      platformToken: '',
      peerSelfId: '',
      listenHost: '127.0.0.1',
      listenPort: LIMITS.forwardDefaultPort,
      peerToken: '',
      botId: '',
      token: '',
      lookup: null,
    };
    this.counters = {
      from_peer_frames: 0,
      from_peer_bytes: 0,
      to_peer_frames: 0,
      to_peer_bytes: 0,
      dropped: 0,
      errors: 0,
    };
    this.droppedDetail = {
      binary: 0,
      backpressure: 0,
      noPeer: 0,
      oversize: 0,
    };
    this.running = false;
    this.peerRouteChain = Promise.resolve();
    this.peerRoutePendingFrames = 0;
    this.peerRoutePendingBytes = 0;
    this.startedAt = typeof options.now === 'function' ? options.now() : Date.now();

    this.platform = null;
    this.peer = null;
    this._buildLegs();
  }

  _buildLegs() {
    const common = {
      WebSocketImpl: this.WebSocketImpl,
      rng: this.rng,
      logger: this.logger,
    };
    this.platform = new RelayLeg({
      ...common,
      name: 'platform',
      label: '平台',
      getUrl: () => this.config.platformUrl,
      getHeaders: () => this._platformHeaders(),
      getSocketOptions: () => {
        const options = { headers: this._platformHeaders() };
        if (typeof this.config.lookup === 'function') options.lookup = this.config.lookup;
        return options;
      },
    });
    if (this.config.mode === 'forward') {
      this.peer = new ForwardLeg({
        ...common,
        name: 'astrbot',
        label: '对端',
        host: this.config.listenHost,
        port: this.config.listenPort,
        peerToken: this.config.peerToken,
        WebSocketServerImpl: this.WebSocketServerImpl,
      });
    } else {
      this.peer = new RelayLeg({
        ...common,
        name: 'astrbot',
        label: 'AstrBot',
        // 直连模式手填的对端地址优先；未填时保持 v1.3.x 的 astrbotUrl。
        getUrl: () => this.config.peerUrl || this.config.astrbotUrl,
        getHeaders: () => this._peerHeaders(),
        minReconnectDelayMs: LIMITS.astrbotMinReconnectMs,
      });
    }
    this._wireLeg(this.platform);
    this._wireLeg(this.peer);
  }

  /** 兼容旧代码/测试：反向腿曾叫 astrbot。 */
  get astrbot() {
    return this.peer;
  }

  /**
   * 平台腿握手头（契约 §2 / §3）：
   *   X-Self-ID = 手填 selfId || 配对 botId（都没有则不发送）；
   *   Authorization = 手填 token || 配对 token（有值才发）。
   * 配对模式（manual.enabled=false）下两个手填字段都为空，结果与 v1.3.x 一致。
   */
  _platformHeaders() {
    const headers = { 'X-Client-Role': 'Universal' };
    const selfId = this.config.platformSelfId || this.config.botId;
    if (selfId) headers['X-Self-ID'] = String(selfId);
    const token = this.config.platformToken || this.config.token;
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  /**
   * 对端腿握手头（契约 §2）：
   *   X-Self-ID 回退链：peerSelfId → platformSelfId → botId → 不发送；
   *   Authorization: Bearer <peerToken>（有值才发；配对复用时会被反向腿置空）。
   */
  _peerHeaders() {
    const headers = { 'X-Client-Role': 'Universal' };
    const selfId = this.config.peerSelfId || this.config.platformSelfId || this.config.botId;
    if (selfId) headers['X-Self-ID'] = String(selfId);
    if (this.config.peerToken) headers.Authorization = `Bearer ${this.config.peerToken}`;
    return headers;
  }

  _wireLeg(leg) {
    leg.on('state', (status) => {
      this._logState(leg, status);
      this.emit('state', this.snapshot());
    });
    leg.on('message', (message) => this._route(leg, message));
    leg.on('sent', () => this.emit('traffic'));
    leg.on('drop', ({ reason }) => {
      this.counters.dropped += 1;
      if (reason === 'binary') this.droppedDetail.binary += 1;
      else if (reason === 'backpressure') this.droppedDetail.backpressure += 1;
      else if (reason === 'no-peer') this.droppedDetail.noPeer += 1;
      else if (reason === 'oversize') this.droppedDetail.oversize += 1;
      else this.counters.errors += 1;
      this.emit('drop', { leg: leg.name, reason });
    });
    leg.on('revoked', (detail) => {
      this.emit('revoked', { leg: leg.name, ...detail });
    });
    leg.on('blocked', (detail) => {
      this.emit('blocked', { leg: leg.name, ...detail });
    });
    leg.on('log', (entry) => this.emit('log', entry));
    leg.on('retry-scheduled', ({ delay }) => {
      this.emit('log', {
        level: 'info',
        msg: `${leg.label}链路 ${Math.max(1, Math.round(delay / 1000))}s 后重试`,
      });
    });
    leg.on('auth-rejected', (detail) => {
      this.emit('auth-rejected', detail);
    });
    leg.on('peer', (peer) => {
      this.emit('peer', { peer });
      this.emit('state', this.snapshot());
    });
    leg.on('listening', (status) => {
      this.emit('state', this.snapshot());
      this.emit('log', {
        level: 'info',
        msg: `正向监听已启动：${status.url}（等待对端连入）`,
      });
    });
  }

  _logState(leg, status) {
    const at = this._describeTarget(leg);
    const isPeer = leg === this.peer;
    const forward = this.config.mode === 'forward';
    switch (status.state) {
      case STATES.OPEN:
        if (!isPeer) {
          this.emit('log', { level: 'info', msg: '已接入平台网关' });
        } else if (forward) {
          this.emit('log', { level: 'info', msg: '正向对端已连接' });
        } else {
          this.emit('log', { level: 'info', msg: `已连接本机 AstrBot（${at}）` });
        }
        break;
      case STATES.LISTENING:
        this.emit('log', { level: 'info', msg: `正在监听 ${at}，等待对端连入` });
        break;
      case STATES.CONNECTING:
        this.emit('log', { level: 'info', msg: `${leg.label}链路连接中…` });
        break;
      case STATES.RETRYING:
        this.emit('log', {
          level: 'warn',
          msg: `${leg.label}链路异常${status.lastError ? `：${status.lastError}` : ''}`,
        });
        break;
      case STATES.BLOCKED:
        this.emit('log', { level: 'error', msg: `${leg.label}链路已停止：${status.lastError}` });
        break;
      case STATES.REVOKED:
        this.emit('log', { level: 'error', msg: `${leg.label}链路鉴权失败：${status.lastError}` });
        break;
      default:
        break;
    }
  }

  _describeTarget(leg) {
    if (leg === this.peer) {
      if (this.config.mode === 'forward') {
        const host = this.config.listenHost === 'all' ? '0.0.0.0' : this.config.listenHost;
        return `${host}:${this.config.listenPort}`;
      }
      return this.config.peerUrl || this.config.astrbotUrl;
    }
    return this.config.platformUrl;
  }

  _route(sourceLeg, message) {
    const targetLeg = sourceLeg === this.peer ? this.platform : this.peer;
    if (sourceLeg === this.platform) {
      this.counters.from_peer_frames += 1;
      this.counters.from_peer_bytes += message.bytes;
    }
    if (sourceLeg !== this.peer) {
      const sent = targetLeg.send(message.text, message.bytes);
      if (!sent && targetLeg.state !== STATES.OPEN) this.emit('unrouted', { from: sourceLeg.name });
      return;
    }

    // Only the OneBot endpoint → platform leg may inspect action JSON. Platform
    // responses/events are returned untouched by the branch above. Serialize
    // asynchronous local-file reads to preserve action order and echo matching.
    const peerAtArrival = this.peer;
    const platformAtArrival = this.platform;
    if (this.peerRoutePendingFrames >= LIMITS.maxPendingPeerFrames
      || message.bytes > LIMITS.maxPendingPeerBytes - this.peerRoutePendingBytes) {
      let echo;
      try {
        const request = JSON.parse(message.text);
        echo = request && request.echo;
      } catch (_) {
        echo = undefined;
      }
      const response = JSON.stringify({
        status: 'failed', retcode: 100, data: null,
        message: 'bridge is busy processing earlier OneBot frames; retry this request',
        ...(echo !== undefined ? { echo } : {}),
      });
      peerAtArrival.send(response, Buffer.byteLength(response, 'utf8'));
      this.emit('drop', { leg: sourceLeg.name, reason: 'peer-route-queue-full' });
      return;
    }
    this.peerRoutePendingFrames += 1;
    this.peerRoutePendingBytes += message.bytes;
    this.peerRouteChain = this.peerRouteChain.then(async () => {
      if (!this.running || this.peer !== peerAtArrival || this.platform !== platformAtArrival) return;
      let outgoing = message.text;
      let outgoingBytes = message.bytes;
      try {
        const transformed = await this.transformActionFrame(message.text);
        if (transformed.error) {
          const responseText = JSON.stringify(transformed.error);
          const responseBytes = Buffer.byteLength(responseText, 'utf8');
          const responseSent = peerAtArrival.send(responseText, responseBytes);
          if (!responseSent && peerAtArrival.state !== STATES.OPEN) this.emit('unrouted', { from: 'platform' });
          this.emit('log', { level: 'warn', msg: transformed.error.message });
          return;
        }
        outgoing = transformed.text;
        outgoingBytes = Buffer.byteLength(outgoing, 'utf8');
        if (outgoingBytes > LIMITS.maxFrameBytes) {
          const frame = JSON.parse(message.text);
          const response = {
            status: 'failed', retcode: 100, data: null,
            message: 'converted file is too large for one bridge frame',
            ...(frame.echo !== undefined ? { echo: frame.echo } : {}),
          };
          const responseText = JSON.stringify(response);
          const responseSent = peerAtArrival.send(responseText, Buffer.byteLength(responseText, 'utf8'));
          if (!responseSent && peerAtArrival.state !== STATES.OPEN) this.emit('unrouted', { from: 'platform' });
          return;
        }
      } catch (_) {
        // Do not forward a path-containing frame after a local read/transform error.
        let echo;
        try {
          const request = JSON.parse(message.text);
          echo = request && request.echo;
        } catch (_) {
          echo = undefined;
        }
        const responseText = JSON.stringify({
          status: 'failed', retcode: 100, data: null,
          message: 'local file path could not be safely uploaded',
          ...(echo !== undefined ? { echo } : {}),
        });
        const responseSent = peerAtArrival.send(responseText, Buffer.byteLength(responseText, 'utf8'));
        if (!responseSent && peerAtArrival.state !== STATES.OPEN) this.emit('unrouted', { from: 'platform' });
        return;
      }
      if (!this.running || this.peer !== peerAtArrival || this.platform !== platformAtArrival) return;
      const sent = platformAtArrival.send(outgoing, outgoingBytes);
      if (sent) {
        this.counters.to_peer_frames += 1;
        this.counters.to_peer_bytes += outgoingBytes;
      } else if (platformAtArrival.state !== STATES.OPEN) {
        this.emit('unrouted', { from: sourceLeg.name });
      }
    }).catch(() => {
      let echo;
      try {
        const request = JSON.parse(message.text);
        echo = request && request.echo;
      } catch (_) {
        echo = undefined;
      }
      const responseText = JSON.stringify({
        status: 'failed', retcode: 100, data: null,
        message: 'local file path could not be safely uploaded',
        ...(echo !== undefined ? { echo } : {}),
      });
      peerAtArrival.send(responseText, Buffer.byteLength(responseText, 'utf8'));
      this.emit('drop', { leg: sourceLeg.name, reason: 'transform-error' });
    }).finally(() => {
      this.peerRoutePendingFrames = Math.max(0, this.peerRoutePendingFrames - 1);
      this.peerRoutePendingBytes = Math.max(0, this.peerRoutePendingBytes - message.bytes);
    });
  }

  /** 配置；方向/监听参数变化时重建腿。运行中调用会自动重启。 */
  configure(config = {}) {
    const wasRunning = this.running;
    if (wasRunning) this.stop();
    this.config = {
      mode: config.mode === 'forward' ? 'forward' : 'reverse',
      platformUrl: String(config.platformUrl || ''),
      astrbotUrl: String(config.astrbotUrl || ''),
      peerUrl: String(config.peerUrl || ''),
      platformSelfId: String(config.platformSelfId || ''),
      platformToken: String(config.platformToken || ''),
      peerSelfId: String(config.peerSelfId || ''),
      listenHost: config.listenHost === 'all' ? 'all' : '127.0.0.1',
      listenPort: Number.isFinite(Number(config.listenPort))
        ? Math.max(0, Math.trunc(Number(config.listenPort)))
        : LIMITS.forwardDefaultPort,
      peerToken: String(config.peerToken || ''),
      botId: String(config.botId || ''),
      token: String(config.token || ''),
      lookup: typeof config.lookup === 'function' ? config.lookup : null,
    };
    this._buildLegs();
    if (wasRunning) this.start();
    return this.snapshot();
  }

  /** 加速节点变化后重连平台腿（lookup 在每次建连时读取）。 */
  setLookup(lookup) {
    this.config.lookup = typeof lookup === 'function' ? lookup : null;
    if (this.running) this.platform.restart();
  }

  start() {
    this.running = true;
    this.platform.start();
    this.peer.start();
  }

  stop() {
    this.running = false;
    if (this.platform) this.platform.stop();
    if (this.peer) this.peer.stop();
  }

  restart() {
    this.stop();
    this.start();
  }

  /** 仅重启对端腿（改地址/方向/端口后）。 */
  restartPeer() {
    if (!this.running) return;
    this.peer.restart();
  }

  restartPlatform() {
    if (!this.running) return;
    this.platform.restart();
  }

  snapshot() {
    const peerStatus = this.peer ? this.peer.status() : null;
    const forward = this.config.mode === 'forward';
    const target = forward
      ? (peerStatus ? peerStatus.url : `${this.config.listenHost}:${this.config.listenPort}`)
      : (this.config.peerUrl || this.config.astrbotUrl);
    return {
      mode: this.config.mode,
      target,
      peer: peerStatus && peerStatus.peer ? { ...peerStatus.peer } : null,
      links: {
        platform: this.platform.status(),
        astrbot: peerStatus,
      },
      counters: { ...this.counters },
      dropped: { ...this.droppedDetail },
    };
  }
}

module.exports = {
  LIMITS,
  RelayLeg,
  ForwardLeg,
  RelayManager,
  readRemote,
  readRemoteFromRequest,
  toText,
  safeEqual,
};