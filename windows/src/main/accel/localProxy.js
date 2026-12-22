'use strict';

const http = require('node:http');
const net = require('node:net');
const { URL } = require('node:url');

/**
 * 本地 CONNECT 代理（移植 Android LocalProxy.java）。
 *
 * 只监听 127.0.0.1，Chromium 通过 session.setProxy 把本应用 Session 的流量交给它。
 * 代理只对配置里的站点域名做「域名 → 优选 IP」替换，其余域名仍走系统解析；
 * TLS 由 Chromium 与源站端到端完成，因此证书、SNI、HTTP/2、WebSocket 都不受影响。
 *
 * 不修改 hosts / DNS / 系统代理，也不申请管理员权限。
 */

const CRLF = '\r\n';

function parseAuthority(authority) {
  if (!authority || typeof authority !== 'string') return null;
  let host;
  let portPart;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close < 0) return null;
    host = authority.slice(1, close);
    portPart = authority.slice(close + 1).replace(/^:/, '');
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon < 0) {
      host = authority;
      portPart = '';
    } else {
      host = authority.slice(0, colon);
      portPart = authority.slice(colon + 1);
    }
  }
  if (!host) return null;
  let port = 443;
  if (portPart) {
    port = Number(portPart);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  }
  return { host, port };
}

class LocalProxy {
  constructor({
    hosts,
    nodeSource,
    config,
    onNodeUnusable = null,
    logger = console,
  }) {
    this.config = config;
    this.nodeSource = nodeSource;
    this.onNodeUnusable = onNodeUnusable;
    this.logger = logger;
    this.tunnelHosts = new Set();
    for (const host of hosts || []) {
      const lower = String(host || '').toLowerCase();
      if (!lower) continue;
      this.tunnelHosts.add(lower);
      if (!lower.startsWith('www.')) this.tunnelHosts.add(`www.${lower}`);
    }

    this.server = null;
    this.port = 0;
    this.running = false;
    this.liveSockets = new Set();
    this.connections = 0;
    this.tunnelHits = 0;
    this.fallbacks = 0;
    this.failures = 0;
    this.consecutiveFailures = 0;
    this.lastUsedIp = null;
  }

  start() {
    if (this.server) return Promise.resolve(this.port);
    return new Promise((resolve, reject) => {
      const server = http.createServer();
      server.requestTimeout = 0;
      server.headersTimeout = 0;
      server.timeout = 0;
      server.keepAliveTimeout = 65000;

      server.on('connect', (req, socket, head) => {
        this.connections += 1;
        this.track(socket);
        try {
          this.handleConnect(req, socket, head);
        } catch (err) {
          this.logger.warn?.('[qiniao] CONNECT 处理失败：', err && err.message ? err.message : err);
          this.safeDestroy(socket);
        }
      });

      server.on('request', (req, res) => {
        this.connections += 1;
        try {
          this.handleRequest(req, res);
        } catch (err) {
          this.logger.warn?.('[qiniao] HTTP 代理处理失败：', err && err.message ? err.message : err);
          if (!res.headersSent) res.writeHead(502, { 'Content-Length': '0' });
          res.end();
        }
      });

      server.on('clientError', (err, socket) => {
        this.safeDestroy(socket);
      });

      server.on('connection', (socket) => this.track(socket));

      server.once('error', (err) => {
        this.server = null;
        reject(err);
      });

      server.listen(0, this.config.host, () => {
        this.server = server;
        this.running = true;
        this.port = server.address().port;
        this.logger.info?.(`[qiniao] 本地代理已启动：${this.config.host}:${this.port}`);
        resolve(this.port);
      });
    });
  }

  stop() {
    this.running = false;
    const server = this.server;
    this.server = null;
    if (server) {
      try { server.close(); } catch (_) { /* ignore */ }
      if (typeof server.closeAllConnections === 'function') {
        try { server.closeAllConnections(); } catch (_) { /* ignore */ }
      }
    }
    for (const socket of this.liveSockets) this.safeDestroy(socket);
    this.liveSockets.clear();
  }

  isTunnelHost(host) {
    return Boolean(host && this.tunnelHosts.has(String(host).toLowerCase()));
  }

  track(socket) {
    this.liveSockets.add(socket);
    socket.once('close', () => this.liveSockets.delete(socket));
  }

  safeDestroy(socket) {
    try { socket.destroy(); } catch (_) { /* ignore */ }
  }

  handleConnect(req, clientSocket, head) {
    const authority = parseAuthority(req.url);
    if (!authority) {
      clientSocket.end(`HTTP/1.1 400 Bad Request${CRLF}Content-Length: 0${CRLF}${CRLF}`);
      return;
    }

    this.dialTarget(authority.host, authority.port).then((upstream) => {
      if (!upstream) {
        clientSocket.end(`HTTP/1.1 502 Bad Gateway${CRLF}Content-Length: 0${CRLF}${CRLF}`);
        return;
      }
      if (clientSocket.destroyed) {
        this.safeDestroy(upstream);
        return;
      }
      this.track(upstream);
      upstream.once('error', () => this.safeDestroy(clientSocket));
      clientSocket.once('error', () => this.safeDestroy(upstream));
      try {
        clientSocket.write(
          `HTTP/1.1 200 Connection Established${CRLF}`
          + `Proxy-Agent: QiNiao${CRLF}${CRLF}`,
        );
        if (head && head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      } catch (_) {
        this.safeDestroy(upstream);
        this.safeDestroy(clientSocket);
      }
    }).catch(() => {
      clientSocket.end(`HTTP/1.1 502 Bad Gateway${CRLF}Content-Length: 0${CRLF}${CRLF}`);
    });
  }

  handleRequest(req, res) {
    let target;
    try {
      target = new URL(req.url);
    } catch (_) {
      if (!res.headersSent) res.writeHead(400, { 'Content-Length': '0' });
      res.end();
      return;
    }
    if (target.protocol !== 'http:') {
      if (!res.headersSent) res.writeHead(501, { 'Content-Length': '0' });
      res.end();
      return;
    }

    const host = target.hostname;
    const port = Number(target.port || 80);
    this.dialTarget(host, port).then((upstream) => {
      if (!upstream) {
        if (!res.headersSent) res.writeHead(502, { 'Content-Length': '0' });
        res.end();
        return;
      }
      const headers = { ...req.headers, host: target.host, connection: 'close' };
      const outbound = http.request({
        host: upstream.remoteAddress || host,
        port,
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers,
        timeout: this.config.systemConnectTimeoutMs * 4,
        createConnection: () => upstream,
      }, (upstreamRes) => {
        if (!res.headersSent) res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      });
      outbound.on('error', () => {
        this.safeDestroy(upstream);
        if (!res.headersSent) res.writeHead(502, { 'Content-Length': '0' });
        res.end();
      });
      req.pipe(outbound);
    }).catch(() => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Length': '0' });
      res.end();
    });
  }

  async dialTarget(host, port) {
    if (this.isTunnelHost(host)) {
      const ip = this.nodeSource ? this.nodeSource.preferredIp() : null;
      if (ip) {
        const socket = await this.dialHost(ip, port, this.config.tunnelConnectTimeoutMs);
        if (socket) {
          this.consecutiveFailures = 0;
          this.tunnelHits += 1;
          this.lastUsedIp = ip;
          return socket;
        }
        this.failures += 1;
        this.consecutiveFailures += 1;
        if (this.onNodeUnusable && this.consecutiveFailures >= this.config.maxConsecutiveFailures) {
          this.consecutiveFailures = 0;
          try { this.onNodeUnusable(ip); } catch (_) { /* ignore */ }
        }
      }
      this.fallbacks += 1;
    }
    return this.dialHost(host, port, this.config.systemConnectTimeoutMs);
  }

  dialHost(host, port, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const socket = net.connect({ host, port });
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 30000);
      socket.on('error', () => {});

      const finish = (connected) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (!connected) this.safeDestroy(socket);
        resolve(connected ? socket : null);
      };

      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
      timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    });
  }

  stats() {
    return {
      port: this.port,
      connections: this.connections,
      tunnelHits: this.tunnelHits,
      fallbacks: this.fallbacks,
      failures: this.failures,
      lastUsedIp: this.lastUsedIp,
    };
  }
}

module.exports = {
  LocalProxy,
  parseAuthority,
};