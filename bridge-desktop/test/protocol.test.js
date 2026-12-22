'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const protocol = require('../src/shared/protocol');

test('normalizeCode：去分隔符、转大写、修正常见手误', () => {
  assert.equal(protocol.normalizeCode('abcd-efgh-jkmn'), 'ABCDEFGHJKMN');
  assert.equal(protocol.normalizeCode(' ABCD EFGH JKMN '), 'ABCDEFGHJKMN');
  assert.equal(protocol.normalizeCode('abcd_efgh.jkmn'), 'ABCDEFGHJKMN');
  assert.equal(protocol.normalizeCode('O'), '0');
  assert.equal(protocol.normalizeCode('I'), '1');
  assert.equal(protocol.normalizeCode('l'), '1');
  assert.equal(protocol.normalizeCode(''), '');
  assert.equal(protocol.normalizeCode(null), '');
  assert.equal(protocol.normalizeCode(12345), '');
});

test('formatCode：按 4 位分组', () => {
  assert.equal(protocol.formatCode('abcdefghjkmn'), 'ABCD-EFGH-JKMN');
  assert.equal(protocol.formatCode('ABCD-EFGH-JKMN'), 'ABCD-EFGH-JKMN');
  assert.equal(protocol.formatCode('abcd'), 'ABCD');
  assert.equal(protocol.formatCode(''), '');
});

test('isValidCode：12 位 Crockford Base32（不含 I/L/O/U）', () => {
  assert.equal(protocol.isValidCode('ABCD-EFGH-JKMN'), true);
  assert.equal(protocol.isValidCode('0000-0000-0000'), true);
  assert.equal(protocol.isValidCode('ABCD-EFGH-JKM'), false);
  assert.equal(protocol.isValidCode('ABCD-EFGH-JKMNU'), false);
  assert.equal(protocol.isValidCode(''), false);
});

test('deriveGatewayUrl：https→wss、http→ws', () => {
  assert.equal(
    protocol.deriveGatewayUrl('https://qiniao.us.ci', '20260926'),
    'wss://qiniao.us.ci/onebot/v11/ws/20260926',
  );
  assert.equal(
    protocol.deriveGatewayUrl('http://127.0.0.1:3100', '20260926'),
    'ws://127.0.0.1:3100/onebot/v11/ws/20260926',
  );
  assert.equal(
    protocol.deriveGatewayUrl('https://example.com:8443/base', 'bot/1'),
    'wss://example.com:8443/onebot/v11/ws/bot%2F1',
  );
});

test('isAllowedBase：https 任意；http 仅回环', () => {
  assert.equal(protocol.isAllowedBase('https://qiniao.us.ci'), true);
  assert.equal(protocol.isAllowedBase('https://example.com/'), true);
  assert.equal(protocol.isAllowedBase('http://127.0.0.1:3100'), true);
  assert.equal(protocol.isAllowedBase('http://localhost:8780'), true);
  assert.equal(protocol.isAllowedBase('http://[::1]:3100'), true);
  assert.equal(protocol.isAllowedBase('http://qiniao.us.ci'), false);
  assert.equal(protocol.isAllowedBase('ftp://qiniao.us.ci'), false);
  assert.equal(protocol.isAllowedBase('not-a-url'), false);
  assert.equal(protocol.isAllowedBase(''), false);
});

test('parseDeepLink：完整深链（reverse 默认）', () => {
  const raw = 'qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci&bot=20260926&v=1';
  const parsed = protocol.parseDeepLink(raw);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.code, 'ABCDEFGHJKMN');
  assert.equal(parsed.codeFormatted, 'ABCD-EFGH-JKMN');
  assert.equal(parsed.base, 'https://qiniao.us.ci');
  assert.equal(parsed.botId, '20260926');
  assert.equal(parsed.mode, 'reverse');
  assert.equal(parsed.version, 1);
});

test('parseDeepLink：mode=forward / 大小写 / 未知值回退 reverse', () => {
  const forward = protocol.parseDeepLink(
    'qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci&mode=forward',
  );
  assert.equal(forward.ok, true);
  assert.equal(forward.mode, 'forward');

  const upper = protocol.parseDeepLink(
    'qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci&mode=FORWARD',
  );
  assert.equal(upper.mode, 'forward');

  const unknown = protocol.parseDeepLink(
    'qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci&mode=proxy',
  );
  assert.equal(unknown.ok, true);
  assert.equal(unknown.mode, 'reverse');

  const reverse = protocol.parseDeepLink(
    'qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci&mode=reverse',
  );
  assert.equal(reverse.mode, 'reverse');
  assert.equal(protocol.normalizeMode('forward'), 'forward');
  assert.equal(protocol.normalizeMode('FORWARD '), 'forward');
  assert.equal(protocol.normalizeMode(undefined), 'reverse');
  assert.equal(protocol.normalizeMode('nope'), 'reverse');
});

test('parseDeepLink：无连字符 / 无 v / 本机 http', () => {
  const parsed = protocol.parseDeepLink('qiniao-bridge://pair?code=abcdefghjkmn&base=http://127.0.0.1:3100&bot=42');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.code, 'ABCDEFGHJKMN');
  assert.equal(parsed.base, 'http://127.0.0.1:3100');
  assert.equal(parsed.botId, '42');
  assert.equal(parsed.version, 1);
});

test('parseDeepLink：错误路径', () => {
  assert.equal(protocol.parseDeepLink('').error, 'empty');
  assert.equal(protocol.parseDeepLink('not a link').error, 'malformed');
  assert.equal(protocol.parseDeepLink('https://qiniao.us.ci/pair?code=ABCD-EFGH-JKMN').error, 'scheme');
  assert.equal(
    protocol.parseDeepLink('qiniao-bridge://other?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci').error,
    'action',
  );
  assert.equal(
    protocol.parseDeepLink('qiniao-bridge://pair?code=BAD&base=https%3A%2F%2Fqiniao.us.ci').error,
    'code_invalid',
  );
  const version = protocol.parseDeepLink('qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci&v=2');
  assert.equal(version.error, 'unsupported_version');
  assert.equal(version.version, '2');
  assert.equal(protocol.parseDeepLink('qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=http%3A%2F%2Fevil.com').error, 'insecure_base');
});

test('findDeepLinkInArgv：从启动参数找深链', () => {
  assert.equal(
    protocol.findDeepLinkInArgv(['electron.exe', '.', 'qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci']),
    'qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci',
  );
  assert.equal(protocol.findDeepLinkInArgv(['--smoke']), null);
  assert.equal(protocol.findDeepLinkInArgv(null), null);
});

// ---------------------------------------------------------------------------
// v1.4 直连模式（manual）与 qiniao-bridge://direct
// ---------------------------------------------------------------------------

test('normalizeManual：undefined=不改、空串=清除、未知字段丢弃', () => {
  assert.deepEqual(protocol.normalizeManual(), {});
  assert.deepEqual(protocol.normalizeManual(null), {});
  assert.deepEqual(protocol.normalizeManual({ enabled: true, mode: 'FORWARD', extra: 'x' }), {
    enabled: true,
    mode: 'forward',
  });
  assert.deepEqual(
    protocol.normalizeManual({
      platform: { url: ' wss://qiniao.us.ci/onebot/v11/ws/1 ', token: ' TESTTOKEN ', selfId: ' 1 ' },
      peer: { token: '' },
      forward: { host: 'all', port: '8790', peerToken: '' },
    }),
    {
      platform: { url: 'wss://qiniao.us.ci/onebot/v11/ws/1', token: 'TESTTOKEN', selfId: '1' },
      peer: { token: '' },
      forward: { host: 'all', port: 8790, peerToken: '' },
    },
  );
  // 未知方向不写进补丁（由 applyManualConfig 报 mode_invalid，而不是静默回退 reverse）。
  assert.deepEqual(protocol.normalizeManual({ mode: 'proxy' }), {});
  assert.deepEqual(protocol.normalizeManual({ mode: ' Reverse ' }), { mode: 'reverse' });
});

test('buildDirectLink：拼装 direct 深链（token 编码、空值省略、v=1）', () => {
  const link = protocol.buildDirectLink({
    platform: {
      url: 'wss://qiniao.us.ci/onebot/v11/ws/20260926',
      token: 'TESTTOKEN',
      selfId: '20260926',
    },
    peer: { url: 'ws://127.0.0.1:8780/ws', token: 'PEERTOKEN', selfId: '20260926' },
    mode: 'reverse',
  });
  assert.match(link, /^qiniao-bridge:\/\/direct\?/);
  assert.ok(!link.includes(' '), '链接值应整体编码');
  const url = new URL(link);
  assert.equal(url.hostname, 'direct');
  assert.equal(url.searchParams.get('platform'), 'wss://qiniao.us.ci/onebot/v11/ws/20260926');
  assert.equal(url.searchParams.get('platform_token'), 'TESTTOKEN');
  assert.equal(url.searchParams.get('platform_self_id'), '20260926');
  assert.equal(url.searchParams.get('peer'), 'ws://127.0.0.1:8780/ws');
  assert.equal(url.searchParams.get('peer_token'), 'PEERTOKEN');
  assert.equal(url.searchParams.get('peer_self_id'), '20260926');
  assert.equal(url.searchParams.get('mode'), 'reverse');
  assert.equal(url.searchParams.get('v'), '1');

  const minimal = protocol.buildDirectLink({
    platform: { url: 'ws://127.0.0.1:3100/onebot/v11/ws/1', token: '', selfId: '' },
    peer: { url: 'ws://127.0.0.1:8780/ws' },
    mode: 'forward',
  });
  assert.ok(!minimal.includes('platform_token='));
  assert.ok(!minimal.includes('platform_self_id='));
  assert.ok(!minimal.includes('peer_token='));
  assert.equal(new URL(minimal).searchParams.get('v'), '1');
});

test('parseDeepLink：direct 深链（含 token / 默认 reverse / v1）', () => {
  const raw = protocol.buildDirectLink({
    platform: { url: 'wss://qiniao.us.ci/onebot/v11/ws/20260926', token: 'TESTTOKEN', selfId: '20260926' },
    peer: { url: 'ws://127.0.0.1:8780/ws', token: 'PEERTOKEN', selfId: '20260926' },
    mode: 'reverse',
  });
  const parsed = protocol.parseDeepLink(raw);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.action, 'direct');
  assert.deepEqual(parsed.platform, {
    url: 'wss://qiniao.us.ci/onebot/v11/ws/20260926',
    token: 'TESTTOKEN',
    selfId: '20260926',
  });
  assert.deepEqual(parsed.peer, {
    url: 'ws://127.0.0.1:8780/ws',
    token: 'PEERTOKEN',
    selfId: '20260926',
  });
  assert.equal(parsed.mode, 'reverse');
  assert.equal(parsed.version, 1);

  // mode 省略 → reverse；大小写归一化
  const defaults = protocol.parseDeepLink(
    'qiniao-bridge://direct?platform=wss%3A%2F%2Fexample.com%2Fws&peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws&v=1',
  );
  assert.equal(defaults.mode, 'reverse');
  const forward = protocol.parseDeepLink(
    'qiniao-bridge://direct?platform=wss%3A%2F%2Fexample.com%2Fws&mode=FORWARD&v=1',
  );
  assert.equal(forward.ok, true);
  assert.equal(forward.mode, 'forward');
});

test('parseDeepLink：direct 缺字段 / 非法地址整条拒绝', () => {
  const missingPlatform = protocol.parseDeepLink('qiniao-bridge://direct?v=1&peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws');
  assert.equal(missingPlatform.ok, false);
  assert.equal(missingPlatform.error, 'url_invalid');
  assert.equal(missingPlatform.field, 'platform');

  const httpPlatform = protocol.parseDeepLink(
    'qiniao-bridge://direct?v=1&platform=https%3A%2F%2Fexample.com&peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws',
  );
  assert.equal(httpPlatform.error, 'url_invalid');
  assert.equal(httpPlatform.field, 'platform');

  const badPeer = protocol.parseDeepLink(
    'qiniao-bridge://direct?v=1&platform=wss%3A%2F%2Fexample.com%2Fws&peer=ftp%3A%2F%2F127.0.0.1',
  );
  assert.equal(badPeer.error, 'url_invalid');
  assert.equal(badPeer.field, 'peer');

  // 反向模式必须给对端地址（否则一键配置只做半套）。
  const missingPeer = protocol.parseDeepLink('qiniao-bridge://direct?v=1&platform=wss%3A%2F%2Fexample.com%2Fws');
  assert.equal(missingPeer.error, 'url_invalid');
  assert.equal(missingPeer.field, 'peer');

  // forward 模式可以只给平台腿（监听参数走本地已有配置）。
  const forward = protocol.parseDeepLink(
    'qiniao-bridge://direct?v=1&platform=wss%3A%2F%2Fexample.com%2Fws&mode=forward',
  );
  assert.equal(forward.ok, true);
  assert.equal(forward.peer.url, '');
});

test('parseDeepLink：direct 未知版本提示升级；缺 v 仍按 v1', () => {
  const v2 = protocol.parseDeepLink(
    'qiniao-bridge://direct?v=2&platform=wss%3A%2F%2Fexample.com%2Fws&peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws',
  );
  assert.equal(v2.ok, false);
  assert.equal(v2.error, 'unsupported_version');
  assert.equal(v2.version, '2');

  const noV = protocol.parseDeepLink(
    'qiniao-bridge://direct?platform=wss%3A%2F%2Fexample.com%2Fws&peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws',
  );
  assert.equal(noV.ok, true);
  assert.equal(noV.version, 1);
});

test('parseDeepLink：direct 正向监听参数（forward_host / forward_port / forward_token）', () => {
  const link = protocol.buildDirectLink({
    platform: { url: 'wss://example.com/onebot/v11/ws/1', token: 'PT', selfId: '1' },
    peer: {},
    mode: 'forward',
    forward: { host: 'all', port: 8781, peerToken: 'FT' },
  });
  const parsed = protocol.parseDeepLink(link);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.mode, 'forward');
  assert.equal(parsed.forward.host, 'all');
  assert.equal(parsed.forward.port, 8781);
  assert.equal(parsed.forward.peerToken, 'FT');
  // 只给 loopback 别名也认
  const loop = protocol.parseDeepLink(
    'qiniao-bridge://direct?platform=wss%3A%2F%2Fx%2Fws&mode=forward&forward_host=localhost&v=1',
  );
  assert.equal(loop.ok, true);
  assert.equal(loop.forward.host, '127.0.0.1');
  // 没给就保持空（沿用客户端已存监听设置）
  assert.equal(loop.forward.port, null);
  // 具体网卡 IP 也认（快速配置里「桥的监听 IP」可以填局域网地址），非法 IP 整条拒绝
  const lanHost = protocol.parseDeepLink(
    'qiniao-bridge://direct?platform=wss%3A%2F%2Fx%2Fws&mode=forward&forward_host=192.168.1.5&v=1',
  );
  assert.equal(lanHost.ok, true);
  assert.equal(lanHost.forward.host, '192.168.1.5');
  // 非法监听地址 / 端口整条拒绝
  const badHost = protocol.parseDeepLink(
    'qiniao-bridge://direct?platform=wss%3A%2F%2Fx%2Fws&mode=forward&forward_host=999.1.1.1&v=1',
  );
  assert.equal(badHost.ok, false);
  assert.equal(badHost.error, 'port_invalid');
  assert.equal(badHost.field, 'forward_host');
  const badPort = protocol.parseDeepLink(
    'qiniao-bridge://direct?platform=wss%3A%2F%2Fx%2Fws&mode=forward&forward_port=70000&v=1',
  );
  assert.equal(badPort.ok, false);
  assert.equal(badPort.field, 'forward_port');
});

test('parseDeepLink：config 深链只打开配置页（可带 tab，不改配置）', () => {
  const plain = protocol.parseDeepLink('qiniao-bridge://config');
  assert.equal(plain.ok, true);
  assert.equal(plain.action, 'config');
  assert.equal(plain.tab, '');
  const tabbed = protocol.parseDeepLink('qiniao-bridge://config?tab=maibot');
  assert.equal(tabbed.action, 'config');
  assert.equal(tabbed.tab, 'maibot');
  // 未知 tab 不当错误，只当没指定
  const unknown = protocol.parseDeepLink('qiniao-bridge://config?tab=wechat');
  assert.equal(unknown.ok, true);
  assert.equal(unknown.tab, '');
  // pair 深链不再需要 mode（页面不再预选方向）
  const pair = protocol.parseDeepLink(
    'qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci&bot=20260926&v=1',
  );
  assert.equal(pair.ok, true);
  assert.equal(pair.mode, 'reverse');
});

test('监听地址归一化（正向监听时的「桥的监听 IP」）', () => {
  assert.equal(protocol.normalizeListenHost('0.0.0.0'), 'all');
  assert.equal(protocol.normalizeListenHost('all'), 'all');
  assert.equal(protocol.normalizeListenHost('127.0.0.1'), '127.0.0.1');
  assert.equal(protocol.normalizeListenHost('localhost'), '127.0.0.1');
  assert.equal(protocol.normalizeListenHost(''), '127.0.0.1');
  assert.equal(protocol.normalizeListenHost('192.168.1.5'), '192.168.1.5');
  assert.equal(protocol.isValidListenHost('192.168.1.5'), true);
  assert.equal(protocol.isValidListenHost('10.0.0.255'), true);
  assert.equal(protocol.isValidListenHost('192.168.1.300'), false);
  assert.equal(protocol.isValidListenHost('example.com'), false);
  assert.equal(protocol.isValidListenHost(''), false);
  // 非法值归一化回 loopback（不静默绑 0.0.0.0）
  assert.equal(protocol.normalizeListenHost('999.1.1.1'), '127.0.0.1');
});

test('parseDeepLink：pair 返回结构不回归（仅新增 action）', () => {
  const parsed = protocol.parseDeepLink(
    'qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci&bot=20260926&mode=reverse&v=1',
  );
  assert.equal(parsed.action, 'pair');
  assert.equal(parsed.code, 'ABCDEFGHJKMN');
  assert.equal(parsed.codeFormatted, 'ABCD-EFGH-JKMN');
  assert.equal(parsed.base, 'https://qiniao.us.ci');
  assert.equal(parsed.botId, '20260926');
  assert.equal(parsed.mode, 'reverse');
  assert.equal(parsed.version, 1);
  // pair 方向仍保持宽松回退
  const unknown = protocol.parseDeepLink(
    'qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci&mode=proxy',
  );
  assert.equal(unknown.mode, 'reverse');
});