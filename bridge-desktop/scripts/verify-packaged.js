'use strict';

/**
 * 打包产物端到端验证（在 Windows 上手动运行，不属于打包内容）：
 *
 *   1. 起假平台（HTTP + OneBot WS）；
 *   2. 用深链参数启动 portable exe → 校验冷启动深链 → 兑换 → 网关连接 → 状态上报；
 *   3. 再启动第二个 portable exe（带深链）→ 校验单实例：第二个实例退出且深链被转给首实例；
 *   4. 校验 %APPDATA%\栖鸟桥\bridge-prefs.json 已落盘配对信息；
 *   5. 清理进程与测试 userData。
 *
 * 用法：node scripts/verify-packaged.js "L:\\...\\qiniao-bridge-1.0.0-win-portable.exe"
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { startFakePlatform, startFakeAstrBot, PAIR_CODE } = require('../src/main/fakeServices');

const exe = process.argv[2];
if (!exe) {
  console.error('用法：node scripts/verify-packaged.js <portable.exe>');
  process.exit(2);
}

const customUserData = process.env.QINIAO_BRIDGE_USER_DATA
  ? path.resolve(process.env.QINIAO_BRIDGE_USER_DATA)
  : null;
const userData = customUserData || path.join(process.env.APPDATA, '栖鸟桥');
const prefsFile = path.join(userData, 'bridge-prefs.json');
const childEnv = {
  ...process.env,
  ...(customUserData ? { QINIAO_BRIDGE_USER_DATA: customUserData } : {}),
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(250);
  }
  throw new Error(`等待超时：${label}`);
}

function readPrefs() {
  return JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
}

(async () => {
  const result = { ok: false, checks: {}, steps: {} };
  let first = null;
  let platform = null;
  let astrbot = null;
  try {
    fs.rmSync(userData, { recursive: true, force: true });
    platform = await startFakePlatform();
    astrbot = await startFakeAstrBot();
    // 预置 astrbotUrl，避免测试连到本机真实的 8780 服务
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(prefsFile, `${JSON.stringify({
      version: 2,
      pair: null,
      astrbotUrl: astrbot.url,
      close: { ask: false },
      autoLaunch: false,
      window: { bounds: null },
    }, null, 2)}\n`, 'utf8');
    const link = (code) => `qiniao-bridge://pair?code=${code}&base=${encodeURIComponent(platform.base)}&bot=20260926&v=1`;

    const startedAt = Date.now();
    first = spawn(exe, [link(PAIR_CODE)], { stdio: 'ignore', env: childEnv });
    result.checks.firstSpawned = typeof first.pid === 'number';
    await waitFor(() => platform.state.redeemRequests.length >= 1, 150000, '冷启动深链兑换');
    result.steps.coldStartMs = Date.now() - startedAt;
    await waitFor(() => platform.state.wsHandshakes.length >= 1, 60000, '平台网关连接');
    await waitFor(() => astrbot.state.handshakes.length >= 1, 60000, 'AstrBot 链路连接');
    await waitFor(() => platform.state.reports.length >= 1, 60000, '状态上报');
    await waitFor(
      () => platform.state.reports.some((r) => r.body && r.body.links && r.body.links.platform.state === 'open'),
      20000,
      '平台 open 后的状态上报',
    );
    result.checks.astrbotHandshake = Boolean(
      astrbot.state.handshakes[0]
      && astrbot.state.handshakes[0].selfId === '20260926'
      && astrbot.state.handshakes[0].role === 'Universal',
    );

    const prefs = readPrefs();
    result.steps.prefs = {
      hasPair: Boolean(prefs.pair),
      botId: prefs.pair && prefs.pair.botId,
      gatewayUrl: prefs.pair && prefs.pair.gatewayUrl,
      base: prefs.pair && prefs.pair.base,
      hasAstrbotUrl: Boolean(prefs.pair && prefs.pair.astrbotUrl),
    };
    result.checks.pairPersisted = Boolean(
      prefs.pair
      && prefs.pair.botId === '20260926'
      && prefs.pair.base === platform.base
      && String(prefs.pair.gatewayUrl).startsWith('ws://127.0.0.1'),
    );
    result.checks.tokenEncryptedFile = fs.existsSync(path.join(userData, 'bridge-token.bin'));
    const openReport = platform.state.reports.find(
      (r) => r.body && r.body.links && r.body.links.platform.state === 'open',
    ) || null;
    result.checks.reportShape = Boolean(openReport);
    result.steps.reportMode = openReport ? openReport.body.mode : null;
    result.checks.reportModeReverse = result.steps.reportMode === 'reverse';

    const second = spawn(exe, [link(PAIR_CODE)], { stdio: 'ignore', env: childEnv });
    result.checks.secondSpawned = typeof second.pid === 'number';
    await waitFor(() => platform.state.redeemRequests.length >= 2, 150000, '第二实例深链转发');
    result.checks.deepLinkForwarded = platform.state.redeemRequests.length >= 2;

    const secondExited = new Promise((resolve) => {
      if (second.exitCode !== null) {
        resolve(true);
        return;
      }
      second.once('exit', () => resolve(true));
      setTimeout(() => resolve(second.exitCode !== null), 60000);
    });
    result.checks.secondExited = await secondExited;

    await sleep(1500);
    result.checks.firstStillRunning = first.exitCode === null;
    result.checks.singleInstance = result.checks.secondExited && result.checks.firstStillRunning;

    const protocolQuery = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Classes\\qiniao-bridge\\shell\\open\\command', '/ve'],
      { encoding: 'utf8' },
    );
    result.steps.registry = protocolQuery.trim();
    result.checks.registryPointsToExe = protocolQuery.toLowerCase().includes(exe.toLowerCase());

    result.ok = Object.values(result.checks).every((value) => value === true);
  } catch (err) {
    result.error = err && err.message ? err.message : String(err);
    result.failedStep = result.error;
  } finally {
    if (first && first.exitCode === null) {
      try {
        execFileSync('taskkill', ['/PID', String(first.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch (_) {
        /* ignore */
      }
    }
    if (platform) {
      try {
        await platform.close();
      } catch (_) {
        /* ignore */
      }
    }
    if (astrbot) {
      try {
        await astrbot.close();
      } catch (_) {
        /* ignore */
      }
    }
    try {
      fs.rmSync(userData, { recursive: true, force: true });
    } catch (_) {
      /* ignore */
    }
    console.log(JSON.stringify(result, null, 2));
  }
  process.exit(result.ok ? 0 : 1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});