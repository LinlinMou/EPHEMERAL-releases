'use strict';

/**
 * --smoke 自测编排（v1.1：覆盖 reverse 与 forward 两种方向）：
 *
 *   1. 起假 AstrBot（WS）+ 假平台（HTTP + OneBot WS）；
 *   2. reverse：未配对截图 → 错误配对码 → 深链配对 → 双链 open → 双向透传 →
 *      状态上报（mode=reverse / target / peer=null）→ 断线重连 → 截图；
 *   3. forward：撤销配对 → 选方向为正向（临时端口 + 对端 token）→ 深链 mode=forward 配对 →
 *      监听中截图 → 无 token 连接被 401 → 带 token 连入 → peer.remote/self_id →
 *      双向透传 → 上报 peer → 对端断开后继续监听 → 查询串 token 重连 → 截图；
 *   4. 结果写入 run/（bridge-smoke-result.json + 截图）。
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const WebSocket = require('ws');
const { VERSION } = require('./paths');
const {
  startFakeAstrBot,
  startFakePlatform,
  PAIR_CODE,
  PEER_TOKEN,
} = require('./fakeServices');

const LEVELS = new Set(['info', 'warn', 'error']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

/** 正向：模拟 MaiBot 类 OneBot 客户端连入（可选 token 的位置）。 */
function connectPeer(url, options = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...(options.headers || {}) };
    let target = url;
    if (options.token && options.useQuery) {
      target = `${url}${url.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(options.token)}`;
    } else if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    const socket = new WebSocket(target, { headers });
    const received = [];
    const timer = setTimeout(() => {
      try {
        socket.terminate();
      } catch (_) {
        /* ignore */
      }
      reject(new Error('对端连接超时'));
    }, 8000);
    socket.on('open', () => {
      clearTimeout(timer);
      resolve({
        socket,
        received,
        send(text) {
          socket.send(text);
        },
        close() {
          try {
            socket.close(1000, 'peer-close');
          } catch (_) {
            /* ignore */
          }
        },
      });
    });
    socket.on('message', (data, isBinary) => {
      received.push({ text: String(data), isBinary: isBinary === true });
    });
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** 期望被 401 拒绝（返回错误信息）。 */
function expectUnauthorized(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      try {
        socket.terminate();
      } catch (_) {
        /* ignore */
      }
      reject(new Error('未授权连接未被拒绝（超时）'));
    }, 8000);
    socket.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      try {
        socket.terminate();
      } catch (_) {
        /* ignore */
      }
      resolve({ status: res.statusCode });
    });
    socket.on('open', () => {
      clearTimeout(timer);
      try {
        socket.terminate();
      } catch (_) {
        /* ignore */
      }
      reject(new Error('未授权连接竟然被接受'));
    });
    socket.on('error', (err) => {
      clearTimeout(timer);
      // Node 客户端把 handshake 失败也走 error：消息里带 statusCode=401
      const message = err && err.message ? err.message : String(err);
      if (/401/.test(message)) resolve({ status: 401 });
      else reject(err);
    });
  });
}

function validateReport(body) {
  const errors = [];
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return ['上报体不是对象'];
  }
  if (typeof body.version !== 'string' || !body.version) errors.push('version 缺失');
  if (!['windows', 'linux', 'darwin', 'macos'].includes(body.platform)) {
    errors.push(`platform 非法：${body.platform}`);
  }
  if (typeof body.device_name !== 'string' || !body.device_name) errors.push('device_name 缺失');
  if (!Number.isFinite(body.started_at) || body.started_at <= 0) errors.push('started_at 非法');
  if (body.mode !== 'reverse' && body.mode !== 'forward') errors.push(`mode 非法：${body.mode}`);
  if (typeof body.target !== 'string') errors.push('target 非法');
  if (body.peer !== null && (typeof body.peer !== 'object' || Array.isArray(body.peer))) {
    errors.push('peer 形状非法');
  }
  if (body.peer && body.peer.remote != null && typeof body.peer.remote !== 'string') {
    errors.push('peer.remote 非法');
  }
  if (body.peer && body.peer.self_id != null && typeof body.peer.self_id !== 'string') {
    errors.push('peer.self_id 非法');
  }
  if (!body.links || typeof body.links !== 'object') {
    errors.push('links 缺失');
  } else {
    for (const key of ['platform', 'astrbot']) {
      const link = body.links[key];
      if (!link || typeof link !== 'object') {
        errors.push(`links.${key} 缺失`);
      } else if (typeof link.state !== 'string') {
        errors.push(`links.${key}.state 非法`);
      } else if (link.retry_in_ms != null && !Number.isFinite(link.retry_in_ms)) {
        errors.push(`links.${key}.retry_in_ms 非法`);
      }
    }
  }
  if (!body.counters || typeof body.counters !== 'object') {
    errors.push('counters 缺失');
  } else {
    for (const key of ['from_peer_frames', 'from_peer_bytes', 'to_peer_frames', 'to_peer_bytes', 'dropped', 'errors']) {
      if (!Number.isFinite(body.counters[key])) errors.push(`counters.${key} 非法`);
    }
  }
  if (!Array.isArray(body.logs)) {
    errors.push('logs 不是数组');
  } else {
    if (body.logs.length > 40) errors.push(`logs 超过 40 条（${body.logs.length}）`);
    for (const entry of body.logs) {
      if (!entry || typeof entry !== 'object') {
        errors.push('logs 条目非法');
        break;
      }
      if (!Number.isFinite(entry.t)) errors.push('logs.t 非法');
      if (!LEVELS.has(entry.level)) errors.push(`logs.level 非法：${entry.level}`);
      if (typeof entry.msg !== 'string' || !entry.msg || entry.msg.length > 200) {
        errors.push('logs.msg 非法');
      }
    }
  }
  return errors;
}

function summarizeReport(body) {
  if (!body) return null;
  return {
    version: body.version,
    platform: body.platform,
    mode: body.mode,
    target: body.target,
    peer: body.peer,
    links: {
      platform: body.links && body.links.platform && body.links.platform.state,
      astrbot: body.links && body.links.astrbot && body.links.astrbot.state,
    },
    counters: body.counters,
    logCount: Array.isArray(body.logs) ? body.logs.length : 0,
  };
}

/**
 * @param {{
 *   waitFor:(fn:()=>boolean, timeoutMs:number, label:string)=>Promise<void>,
 *   capture:(name:string)=>Promise<string>,
 *   pairFromDeepLink:(url:string)=>Promise<object>,
 *   unpair:()=>Promise<object>,
 *   setAstrbotUrl:(url:string)=>Promise<object>,
 *   setForwardConfig:(config:object)=>Promise<object>,
 *   snapshot:()=>object,
 *   reportStats:()=>{count:number, last:object|null},
 *   log:(level:string,msg:string)=>void,
 *   sleep:(ms:number)=>Promise<void>,
 *   outputDir:string
 * }} ctx
 */
async function runSmoke(ctx) {
  const result = {
    ok: false,
    at: new Date().toISOString(),
    steps: { reverse: {}, forward: {} },
    screenshots: {},
    checks: {},
    errors: [],
  };
  const astrbot = await startFakeAstrBot();
  const platform = await startFakePlatform();
  let currentStep = 'init';
  let peer = null;

  try {
    await ctx.sleep(300);
    currentStep = 'reverse:unpaired-ui';
    const initial = ctx.snapshot();
    result.checks.initialUnpaired = initial.paired === false && initial.mode === 'reverse';
    result.screenshots.reverseUnpaired = await ctx.capture('bridge-smoke-reverse-unpaired.png');

    // 错误配对码：格式合法但平台拒绝
    currentStep = 'reverse:invalid-code';
    const badLink = `qiniao-bridge://pair?code=ZZZZ-ZZZZ-ZZZZ&base=${encodeURIComponent(platform.base)}&bot=20260926&v=1`;
    const bad = await ctx.pairFromDeepLink(badLink);
    result.steps.reverse.invalidCode = bad;
    result.checks.invalidCodeHandled = bad && bad.ok === false
      && bad.error && bad.error.code === 'pair_code_invalid';

    // reverse 配对
    currentStep = 'reverse:pair';
    await ctx.setAstrbotUrl(astrbot.url);
    const reverseLink = `qiniao-bridge://pair?code=${PAIR_CODE}&base=${encodeURIComponent(platform.base)}&bot=20260926&v=1`;
    const reversed = await ctx.pairFromDeepLink(reverseLink);
    result.steps.reverse.pair = reversed;
    if (!reversed || reversed.ok !== true) {
      throw new Error(`reverse 配对失败：${JSON.stringify(reversed)}`);
    }
    result.checks.reverseMode = reversed.pair.mode === 'reverse';

    currentStep = 'reverse:redeem-request';
    const expectedCode = PAIR_CODE.replace(/-/g, '');
    const redeem = platform.state.redeemRequests.find(
      (request) => String((request.body && request.body.code) || '').replace(/-/g, '') === expectedCode,
    ) || null;
    result.steps.reverse.redeem = redeem
      ? { body: redeem.body, hasContentType: Boolean(redeem.headers['content-type']) }
      : null;
    result.checks.redeemBody = Boolean(
      redeem
      && redeem.body
      && redeem.body.platform
      && redeem.body.version === VERSION
      && redeem.body.device_name,
    );

    currentStep = 'reverse:links-open';
    await ctx.waitFor(
      () => {
        const snap = ctx.snapshot();
        return snap.links.platform.state === 'open' && snap.links.astrbot.state === 'open';
      },
      15000,
      'reverse 双链 open',
    );

    currentStep = 'reverse:handshake';
    const astrbotHandshake = astrbot.state.handshakes[0] || null;
    const platformHandshake = platform.state.wsHandshakes[0] || null;
    result.steps.reverse.handshake = { astrbot: astrbotHandshake, platform: platformHandshake };
    result.checks.handshake = Boolean(
      astrbotHandshake
      && astrbotHandshake.selfId === '20260926'
      && astrbotHandshake.role === 'Universal'
      && platformHandshake
      && platformHandshake.auth === `Bearer ${platform.token}`
      && platformHandshake.selfId === '20260926'
      && platformHandshake.role === 'Universal',
    );

    currentStep = 'reverse:relay';
    const fromAstrbot = '{"post_type":"message","smoke":"from-astrbot"}';
    astrbot.send(fromAstrbot);
    await ctx.waitFor(
      () => platform.state.received.some((m) => m.text === fromAstrbot && m.isBinary === false),
      6000,
      'AstrBot → 平台 透传',
    );
    const fromPlatform = '{"post_type":"meta_event","smoke":"from-platform"}';
    platform.send(fromPlatform);
    await ctx.waitFor(
      () => astrbot.state.received.some((m) => m.text === fromPlatform && m.isBinary === false),
      6000,
      '平台 → AstrBot 透传',
    );
    result.steps.reverse.relay = {
      astrbotToPlatform: platform.state.received.filter((m) => m.text === fromAstrbot).length,
      platformToAstrbot: astrbot.state.received.filter((m) => m.text === fromPlatform).length,
    };

    currentStep = 'reverse:report';
    await ctx.waitFor(() => ctx.reportStats().count >= 1, 12000, 'reverse 首份状态上报');
    const reverseReport = ctx.reportStats().last;
    const reverseErrors = validateReport(reverseReport);
    result.steps.reverse.report = summarizeReport(reverseReport);
    result.checks.reportShapeReverse = reverseErrors.length === 0;
    result.steps.reverse.reportErrors = reverseErrors;
    if (reverseErrors.length > 0) {
      throw new Error(`reverse 上报体形状不符：${reverseErrors.join('；')}`);
    }
    result.checks.reverseReportFields = reverseReport.mode === 'reverse'
      && reverseReport.peer === null
      && typeof reverseReport.target === 'string'
      && reverseReport.target.length > 0;

    currentStep = 'reverse:screenshot';
    await ctx.sleep(500);
    result.screenshots.reversePaired = await ctx.capture('bridge-smoke-reverse-paired.png');
    const reverseSnap = ctx.snapshot();
    result.steps.reverse.counters = reverseSnap.counters;
    result.checks.reverseCounters = Boolean(
      reverseSnap.counters.from_peer_frames >= 1 && reverseSnap.counters.to_peer_frames >= 1,
    );

    // 断线重连（平台侧掐掉网关连接）
    currentStep = 'reverse:reconnect';
    const reportsBefore = ctx.reportStats().count;
    const closed = platform.terminateClients();
    result.checks.terminatedConnections = closed > 0;
    await ctx.waitFor(() => platform.state.wsConnections.length > 0, 15000, '平台网关重连');
    await ctx.waitFor(() => ctx.snapshot().links.platform.state === 'open', 10000, '平台链路恢复 open');
    result.checks.reconnected = true;
    await ctx.waitFor(
      () => ctx.reportStats().count > reportsBefore
        && ctx.reportStats().last
        && ctx.reportStats().last.links.platform.state === 'open',
      12000,
      '重连后上报',
    );

    // ---------------------------------------------------------------- forward
    currentStep = 'forward:switch';
    await ctx.unpair();
    await ctx.waitFor(() => ctx.snapshot().paired === false, 5000, '撤销配对');
    result.checks.unpairApiCalled = platform.state.unpairRequests.length >= 1;
    const port = await freePort();
    await ctx.setForwardConfig({ host: '127.0.0.1', port, peerToken: PEER_TOKEN });
    result.steps.forward.port = port;

    currentStep = 'forward:pair';
    const forwardLink = `qiniao-bridge://pair?code=${PAIR_CODE}&base=${encodeURIComponent(platform.base)}&bot=20260926&mode=forward&v=1`;
    const forwarded = await ctx.pairFromDeepLink(forwardLink);
    result.steps.forward.pair = forwarded;
    if (!forwarded || forwarded.ok !== true) {
      throw new Error(`forward 配对失败：${JSON.stringify(forwarded)}`);
    }
    result.checks.forwardMode = forwarded.pair.mode === 'forward';

    currentStep = 'forward:listening';
    await ctx.waitFor(
      () => {
        const snap = ctx.snapshot();
        return snap.links.astrbot.state === 'listening' && snap.links.astrbot.listening === true;
      },
      20000,
      '正向监听启动',
    );
    await ctx.waitFor(() => ctx.snapshot().links.platform.state === 'open', 15000, '平台链路 open');
    result.screenshots.forwardListening = await ctx.capture('bridge-smoke-forward-listening.png');
    const listenUrl = `ws://127.0.0.1:${port}`;

    // 无 token 必须 401
    currentStep = 'forward:auth';
    const unauthorized = await expectUnauthorized(listenUrl);
    result.steps.forward.unauthorized = unauthorized;
    result.checks.forwardRejectsNoToken = unauthorized.status === 401;

    currentStep = 'forward:peer-connect';
    const peerSelfId = '987654321';
    peer = await connectPeer(listenUrl, { token: PEER_TOKEN, headers: { 'X-Self-ID': peerSelfId } });
    peer.send(JSON.stringify({ post_type: 'meta_event', self_id: peerSelfId, meta_event_type: 'lifecycle' }));
    await ctx.waitFor(
      () => ctx.snapshot().links.astrbot.state === 'open' && ctx.snapshot().peer,
      10000,
      '对端连入',
    );
    await ctx.waitFor(
      () => {
        const snap = ctx.snapshot();
        return snap.peer && snap.peer.self_id === peerSelfId;
      },
      6000,
      'peer.self_id 识别',
    );
    result.checks.forwardPeer = Boolean(
      ctx.snapshot().peer
      && ctx.snapshot().peer.remote
      && ctx.snapshot().peer.self_id === peerSelfId,
    );

    currentStep = 'forward:relay';
    const fromPeer = '{"post_type":"message","smoke":"from-mai"}';
    peer.send(fromPeer);
    await ctx.waitFor(
      () => platform.state.received.some((m) => m.text === fromPeer && m.isBinary === false),
      6000,
      '对端 → 平台 透传',
    );
    const toPeer = '{"post_type":"message","smoke":"to-mai"}';
    platform.send(toPeer);
    await ctx.waitFor(
      () => peer.received.some((m) => m.text === toPeer && m.isBinary === false),
      6000,
      '平台 → 对端 透传',
    );
    result.steps.forward.relay = {
      peerToPlatform: platform.state.received.filter((m) => m.text === fromPeer).length,
      platformToPeer: peer.received.filter((m) => m.text === toPeer).length,
    };

    currentStep = 'forward:report';
    await ctx.waitFor(
      () => {
        const last = ctx.reportStats().last;
        return ctx.reportStats().count >= 1
          && last
          && last.mode === 'forward'
          && last.peer
          && last.peer.self_id === peerSelfId;
      },
      15000,
      'forward 上报含 peer',
    );
    const forwardReport = ctx.reportStats().last;
    const forwardErrors = validateReport(forwardReport);
    result.steps.forward.report = summarizeReport(forwardReport);
    result.checks.reportShapeForward = forwardErrors.length === 0;
    result.steps.forward.reportErrors = forwardErrors;
    result.checks.forwardReportFields = forwardReport.mode === 'forward'
      && Boolean(forwardReport.peer)
      && forwardReport.target.includes(String(port));

    currentStep = 'forward:screenshot';
    await ctx.sleep(600);
    result.screenshots.forwardPaired = await ctx.capture('bridge-smoke-forward-paired.png');

    // 对端断开 → 继续监听 → 用查询串 token 重连
    currentStep = 'forward:peer-reconnect';
    peer.close();
    peer = null;
    await ctx.waitFor(
      () => {
        const snap = ctx.snapshot();
        return snap.links.astrbot.state === 'listening' && snap.links.astrbot.listening === true;
      },
      10000,
      '对端断开后继续监听',
    );
    result.checks.forwardKeepsListening = true;
    peer = await connectPeer(listenUrl, { token: PEER_TOKEN, useQuery: true });
    await ctx.waitFor(
      () => ctx.snapshot().links.astrbot.state === 'open',
      10000,
      '查询串 token 重连成功',
    );
    result.checks.forwardReconnect = true;

    currentStep = 'done';
    const booleanChecks = Object.entries(result.checks).filter(([, value]) => typeof value === 'boolean');
    result.ok = booleanChecks.every(([, value]) => value === true);
    if (!result.ok) {
      result.errors.push('存在未通过的检查项');
    }
  } catch (err) {
    result.error = err && err.message ? err.message : String(err);
    result.failedStep = currentStep;
    try {
      result.screenshots.failure = await ctx.capture(`bridge-smoke-failure-${currentStep.replace(/[:]/g, '-')}.png`);
    } catch (_) {
      /* ignore */
    }
  } finally {
    if (peer) {
      try {
        peer.close();
      } catch (_) {
        /* ignore */
      }
    }
    try {
      await astrbot.close();
    } catch (_) {
      /* ignore */
    }
    try {
      await platform.close();
    } catch (_) {
      /* ignore */
    }
    try {
      fs.mkdirSync(ctx.outputDir, { recursive: true });
      fs.writeFileSync(
        path.join(ctx.outputDir, 'bridge-smoke-result.json'),
        `${JSON.stringify(result, null, 2)}\n`,
        'utf8',
      );
    } catch (err) {
      result.writeError = err && err.message;
    }
    ctx.log(result.ok ? 'info' : 'error', `[smoke] ${result.ok ? '通过（reverse + forward）' : '失败'}${result.error ? `：${result.error}` : ''}`);
  }

  return result;
}

module.exports = {
  runSmoke,
  validateReport,
  summarizeReport,
  freePort,
  sleep,
};