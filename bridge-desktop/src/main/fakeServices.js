'use strict';

/**
 * --smoke 自测用的假服务：
 *   - 假 AstrBot：WebSocket 服务端，校验 X-Self-ID / X-Client-Role，记录收帧；
 *   - 假平台：HTTP（兑换配对码 / 接收状态上报）+ OneBot 网关 WS（校验 Bearer token）。
 * 全部监听 127.0.0.1 的临时端口，不占用 3100 / 8780 / 6199。
 */

const http = require('node:http');
const { once } = require('node:events');
const { WebSocketServer } = require('ws');

const BOT_ID = '20260926';
const PAIR_CODE = 'ABCD-EFGH-JKMN';
const PAIR_CODE_NORMALIZED = PAIR_CODE.replace(/-/g, '');
const TOKEN = 'qnb_smoke_0123456789abcdefghijklmnop';
const PEER_TOKEN = 'smoke-peer-token-1.1';

function readBody(req, limitBytes = 1024 * 1024) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        req.destroy();
        resolve('');
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function startFakeAstrBot(options = {}) {
  const logger = options.logger || console;
  const state = {
    handshakes: [],
    connections: [],
    received: [],
    closed: 0,
  };
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');

  wss.on('connection', (ws, req) => {
    state.handshakes.push({
      url: req.url,
      selfId: req.headers['x-self-id'] || null,
      role: req.headers['x-client-role'] || null,
    });
    state.connections.push(ws);
    ws.on('message', (data, isBinary) => {
      state.received.push({ text: String(data), isBinary: isBinary === true });
    });
    ws.on('close', () => {
      state.closed += 1;
    });
  });

  const port = wss.address().port;
  logger.log?.('[smoke] 假 AstrBot 已启动：', `ws://127.0.0.1:${port}/ws`);

  return {
    url: `ws://127.0.0.1:${port}/ws`,
    port,
    state,
    send(text) {
      let sent = 0;
      for (const ws of state.connections) {
        if (ws.readyState === 1) {
          ws.send(text);
          sent += 1;
        }
      }
      return sent;
    },
    async close() {
      for (const ws of state.connections) {
        try {
          ws.terminate();
        } catch (_) {
          /* ignore */
        }
      }
      await new Promise((resolve) => wss.close(resolve));
    },
  };
}

async function startFakePlatform(options = {}) {
  const logger = options.logger || console;
  const state = {
    redeemRequests: [],
    reports: [],
    reportAuthFailures: 0,
    unpairRequests: [],
    wsHandshakes: [],
    wsConnections: [],
    received: [],
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/api/bridge/pair/redeem') {
      const raw = await readBody(req);
      let body = {};
      try {
        body = JSON.parse(raw || '{}');
      } catch (_) {
        body = {};
      }
      state.redeemRequests.push({ headers: req.headers, body });
      const normalized = String(body.code || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
      if (normalized !== PAIR_CODE_NORMALIZED) {
        sendJson(res, 400, {
          error: { code: 'pair_code_invalid', message: '配对码无效或已过期' },
        });
        return;
      }
      sendJson(res, 200, {
        token: TOKEN,
        agent_id: 'agent-smoke-1',
        bot_id: BOT_ID,
        bot_name: '冒烟 Bot',
        base: platform.base,
        gateway_url: platform.gatewayUrl,
        ttl_seconds: 180,
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/bridge/agent/report') {
      const raw = await readBody(req);
      const auth = String(req.headers.authorization || '');
      if (auth !== `Bearer ${TOKEN}`) {
        state.reportAuthFailures += 1;
        res.writeHead(401).end();
        return;
      }
      let body = null;
      try {
        body = JSON.parse(raw || 'null');
      } catch (_) {
        body = null;
      }
      state.reports.push({ at: Date.now(), body });
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/bridge/agent/unpair') {
      const raw = await readBody(req);
      const auth = String(req.headers.authorization || '');
      if (auth !== `Bearer ${TOKEN}`) {
        state.reportAuthFailures += 1;
        res.writeHead(401).end();
        return;
      }
      let body = null;
      try {
        body = JSON.parse(raw || 'null');
      } catch (_) {
        body = null;
      }
      state.unpairRequests.push({ at: Date.now(), body });
      res.writeHead(204).end();
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }));
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = String(req.headers.authorization || '');
    const selfId = req.headers['x-self-id'] || '';
    const role = req.headers['x-client-role'] || '';
    const expectedPath = `/onebot/v11/ws/${BOT_ID}`;
    state.wsHandshakes.push({ path: url.pathname, auth, selfId, role });

    if (
      url.pathname !== expectedPath
      || auth !== `Bearer ${TOKEN}`
      || String(selfId) !== BOT_ID
      || role !== 'Universal'
    ) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    state.wsConnections.push(ws);
    ws.on('message', (data, isBinary) => {
      state.received.push({ text: String(data), isBinary: isBinary === true });
    });
  });

  const port = await listen(server);
  const platform = {
    port,
    base: `http://127.0.0.1:${port}`,
    gatewayUrl: `ws://127.0.0.1:${port}/onebot/v11/ws/${BOT_ID}`,
    token: TOKEN,
    botId: BOT_ID,
    code: PAIR_CODE,
    state,
    send(text) {
      let sent = 0;
      for (const ws of state.wsConnections) {
        if (ws.readyState === 1) {
          ws.send(text);
          sent += 1;
        }
      }
      return sent;
    },
    terminateClients() {
      const count = state.wsConnections.length;
      for (const ws of state.wsConnections) {
        try {
          ws.terminate();
        } catch (_) {
          /* ignore */
        }
      }
      state.wsConnections.length = 0;
      return count;
    },
    async close() {
      for (const ws of state.wsConnections) {
        try {
          ws.terminate();
        } catch (_) {
          /* ignore */
        }
      }
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    },
  };

  logger.log?.('[smoke] 假平台已启动：', platform.base);
  return platform;
}

module.exports = {
  BOT_ID,
  PAIR_CODE,
  TOKEN,
  PEER_TOKEN,
  startFakeAstrBot,
  startFakePlatform,
};