'use strict';

/**
 * 客户端更新检查纯函数单测（Windows / Linux 同一份实现）。
 * 这些函数是「页面内容 → 主进程决策」之间唯一的安全边界：
 * 版本比较错了会导致旧版本覆盖新版本，链接清洗漏了会执行任意文件/地址。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MAX_LINK_COUNT,
  normalizeVersion,
  parseVersion,
  compareVersions,
  normalizeHttpUrl,
  sanitizeLink,
  sanitizeUpdatePayload,
  pickLinkForPlatform,
  shouldOfferUpdate,
  getUpdatePromptOptions,
  getUpdateResponseAction,
  isWindowsPlatform,
  classifyLinkKind,
} = require('../src/main/update-core');

test('版本：只接受 x.y.z，v 前缀与前导零归一化', () => {
  assert.equal(normalizeVersion('1.0.4'), '1.0.4');
  assert.equal(normalizeVersion(' v1.02.000 '), '1.2.0');
  assert.equal(normalizeVersion('1.0'), '');
  assert.equal(normalizeVersion('1.0.4-beta'), '');
  assert.equal(normalizeVersion('1.0.4.5'), '');
  assert.equal(normalizeVersion(104), '');
  assert.equal(normalizeVersion(null), '');
  assert.deepEqual(parseVersion('v1.2.3'), [1, 2, 3]);
  assert.equal(parseVersion('bad'), null);
});

test('版本比较：逐段按数字比，不受字符串排序影响', () => {
  assert.equal(compareVersions('1.0.4', '1.0.3'), 1);
  assert.equal(compareVersions('1.0.3', '1.0.4'), -1);
  assert.equal(compareVersions('v1.0.10', '1.0.9'), 1);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.0.4', 'v1.0.4'), 0);
  assert.equal(compareVersions('1.0.4', 'oops'), null);
});

test('链接清洗：只接受带平台的绝对 http(s) 地址', () => {
  assert.equal(normalizeHttpUrl('https://example.com/a.exe').startsWith('https://example.com/'), true);
  assert.equal(normalizeHttpUrl('http://example.com/a.exe').startsWith('http://example.com/'), true);
  for (const bad of ['javascript:alert(1)', 'file:///C:/Windows/calc.exe', 'data:text/html,x', '/a.exe', 'not a url', '']) {
    assert.equal(normalizeHttpUrl(bad), '', `应拒绝 ${bad}`);
  }

  assert.equal(sanitizeLink({ platform: 'windows', url: 'https://example.com/a.exe' }).url, 'https://example.com/a.exe');
  assert.equal(sanitizeLink({ platform: 'windows', url: 'javascript:alert(1)' }), null);
  assert.equal(sanitizeLink({ platform: 'windows', url: 'file:///C:/a.exe' }), null);
  assert.equal(sanitizeLink({ url: 'https://example.com/a.exe' }), null, '缺平台应丢弃');
  assert.equal(sanitizeLink({ platform: 'w', url: 'https://example.com/a.exe' }), null, '平台名太短应丢弃');
});

test('链接清洗：version / sha256 / size 可选，非法时只丢字段', () => {
  const link = sanitizeLink({
    platform: 'Windows',
    label: 'Windows',
    url: 'https://example.com/qiniao-1.0.4-setup.exe',
    note: 'v1.0.4 · 安装版',
    version: 'v1.0.4',
    sha256: 'A'.repeat(64),
    size: 121913398,
  });
  assert.equal(link.platform, 'windows');
  assert.equal(link.version, '1.0.4');
  assert.equal(link.sha256, 'a'.repeat(64));
  assert.equal(link.size, 121913398);
  assert.equal(link.forceUpdate, false);
  assert.equal(link.note, 'v1.0.4 · 安装版');

  const noOptional = sanitizeLink({ platform: 'linux', url: 'https://example.com/qiniao.deb' });
  assert.equal(noOptional.version, '');
  assert.equal(noOptional.sha256, '');
  assert.equal(noOptional.size, 0);

  const badOptional = sanitizeLink({
    platform: 'linux',
    url: 'https://example.com/qiniao.deb',
    version: '1.0',
    sha256: 'xyz',
    size: -5,
  });
  assert.equal(badOptional.version, '');
  assert.equal(badOptional.sha256, '');
  assert.equal(badOptional.size, 0);
  assert.equal(badOptional.url, 'https://example.com/qiniao.deb', '可选字段非法不应丢整条链接');
});

test('强制更新标记：只接受布尔 true', () => {
  assert.equal(sanitizeLink({ platform: 'windows', url: 'https://example.com/a.exe', forceUpdate: true }).forceUpdate, true);
  assert.equal(sanitizeLink({ platform: 'windows', url: 'https://example.com/a.exe', forceUpdate: 'true' }).forceUpdate, false);
});

test('payload 清洗：过滤非法链接、限制条数、configured 只认 true', () => {
  const links = [
    { platform: 'windows', url: 'https://example.com/a.exe' },
    { platform: 'linux', url: 'javascript:alert(1)' },
    { platform: 'linux', url: 'https://example.com/qiniao.deb' },
  ];
  const payload = sanitizeUpdatePayload({ configured: 'yes', links });
  assert.equal(payload.configured, false);
  assert.equal(payload.links.length, 2);
  assert.deepEqual(payload.links.map((link) => link.platform), ['windows', 'linux']);

  const many = Array.from({ length: MAX_LINK_COUNT + 5 }, (_, index) => ({
    platform: `p${String(index).padStart(2, '0')}`,
    url: `https://example.com/${index}.exe`,
  }));
  assert.equal(sanitizeUpdatePayload({ configured: true, links: many }).links.length, MAX_LINK_COUNT);
  assert.equal(sanitizeUpdatePayload(null), null);
  assert.equal(sanitizeUpdatePayload({ links: 'x' }).links.length, 0);
});

test('按平台取链接：找对应 platform，找不到返回 null', () => {
  const payload = sanitizeUpdatePayload({
    configured: true,
    links: [
      { platform: 'windows', url: 'https://example.com/setup.exe', version: '1.0.4' },
      { platform: 'linux', url: 'https://example.com/qiniao.deb', version: '1.0.4' },
    ],
  });
  assert.equal(pickLinkForPlatform(payload, 'windows').url, 'https://example.com/setup.exe');
  assert.equal(pickLinkForPlatform(payload, 'linux').url, 'https://example.com/qiniao.deb');
  assert.equal(pickLinkForPlatform(payload, 'android'), null);
  assert.equal(pickLinkForPlatform(null, 'linux'), null);
});

test('windows 与 windows-classic 的更新链接互不串用', () => {
  const payload = sanitizeUpdatePayload({
    configured: true,
    links: [
      { platform: 'windows', label: '标准版', url: 'https://example.com/qiniao-setup.exe', version: '1.0.11' },
      { platform: 'windows-classic', label: '经典版', url: 'https://example.com/qiniao-classic-setup.exe', version: '1.0.11' },
    ],
  });
  assert.equal(payload.links.length, 2);
  assert.equal(pickLinkForPlatform(payload, 'windows').url, 'https://example.com/qiniao-setup.exe');
  assert.equal(pickLinkForPlatform(payload, 'windows-classic').url, 'https://example.com/qiniao-classic-setup.exe');
  assert.equal(pickLinkForPlatform(payload, 'windows-classic').label, '经典版');
  assert.equal(pickLinkForPlatform(payload, 'linux'), null);
});

test('同平台多个更新包优先取最高可用新版本并支持备用镜像', () => {
  const payload = sanitizeUpdatePayload({
    configured: true,
    links: [
      { platform: 'windows', label: '旧包', url: 'https://example.com/old.exe', version: '1.0.9' },
      { platform: 'windows', label: '新包', url: 'https://example.com/new.exe', version: '1.0.10' },
      { platform: 'windows', label: '新包镜像', url: 'https://mirror.example.com/new.exe', version: '1.0.10' },
    ],
  });
  const selected = pickLinkForPlatform(payload, 'windows', '1.0.9');
  assert.equal(selected.version, '1.0.10');
  assert.equal(['https://example.com/new.exe', 'https://mirror.example.com/new.exe'].includes(selected.url), true);
});

test('是否提示：只有远端更新、且不是已跳过的版本才提示', () => {
  const link = (version) => ({ platform: 'windows', url: 'https://example.com/a.exe', version });
  assert.equal(shouldOfferUpdate({ link: link('1.0.4'), currentVersion: '1.0.3' }), true);
  assert.equal(shouldOfferUpdate({ link: link('1.0.4'), currentVersion: '1.0.4' }), false);
  assert.equal(shouldOfferUpdate({ link: link('1.0.3'), currentVersion: '1.0.4' }), false);
  assert.equal(shouldOfferUpdate({ link: link(''), currentVersion: '1.0.3' }), false, '没有 version 不能提示');
  assert.equal(
    shouldOfferUpdate({ link: link('1.0.4'), currentVersion: '1.0.3' }),
    true,
  );
  assert.equal(
    shouldOfferUpdate({ link: link('1.0.5'), currentVersion: '1.0.3', skipVersion: '1.0.4' }),
    true,
    '跳过的是旧版本，新版本仍应提示',
  );
  assert.equal(shouldOfferUpdate(null), false);
});

test('更新弹窗策略：强制更新没有取消或忽略，普通更新允许忽略', () => {
  assert.deepEqual(getUpdatePromptOptions(true), { buttons: ['更新', '退出应用'], defaultId: 0, cancelId: 1 });
  assert.deepEqual(getUpdatePromptOptions(false), { buttons: ['更新', '取消', '忽略本次更新'], defaultId: 0, cancelId: 1 });
});

test('更新按钮打开下载链接；强制弹窗拒绝或关闭时退出', () => {
  assert.equal(getUpdateResponseAction(0, false), 'open');
  assert.equal(getUpdateResponseAction(0, true), 'open');
  assert.equal(getUpdateResponseAction(1, false), 'cancel');
  assert.equal(getUpdateResponseAction(2, false), 'ignore');
  assert.equal(getUpdateResponseAction(-1, true), 'quit');
});

test('安装包类型：Windows 只认 .exe，Linux 认 .deb / .tar.gz', () => {
  assert.equal(classifyLinkKind('windows', { url: 'https://example.com/a.exe' }), 'exe');
  assert.equal(classifyLinkKind('windows', { url: 'https://example.com/a.exe?x=1' }), 'exe');
  assert.equal(classifyLinkKind('windows', { url: 'https://example.com/a.deb' }), '');
  assert.equal(classifyLinkKind('linux', { url: 'https://example.com/a.deb' }), 'deb');
  assert.equal(classifyLinkKind('linux', { url: 'https://example.com/a.tar.gz' }), 'tar.gz');
  assert.equal(classifyLinkKind('linux', { url: 'https://example.com/a.tgz' }), 'tar.gz');
  assert.equal(classifyLinkKind('linux', { url: 'https://example.com/a.exe' }), '');
  assert.equal(classifyLinkKind('linux', { url: 'javascript:alert(1)' }), '');
});

test('安装包类型：windows-classic 与 windows 一致只接受 .exe', () => {
  assert.equal(classifyLinkKind('windows-classic', { url: 'https://example.com/qiniao-classic-setup.exe' }), 'exe');
  assert.equal(classifyLinkKind('Windows-Classic', { url: 'https://example.com/a.exe?x=1' }), 'exe');
  assert.equal(classifyLinkKind('windows-classic', { url: 'https://example.com/a.deb' }), '');
  assert.equal(classifyLinkKind('windows-classic', { url: 'https://example.com/a.tar.gz' }), '');
  assert.equal(classifyLinkKind('windows-classic', { url: 'https://example.com/a.portable' }), '');
  assert.equal(classifyLinkKind('windows-classic', { url: 'javascript:alert(1)' }), '');

  assert.equal(isWindowsPlatform('windows'), true);
  assert.equal(isWindowsPlatform('windows-classic'), true);
  assert.equal(isWindowsPlatform('Windows-Classic'), true);
  assert.equal(isWindowsPlatform('linux'), false);
  assert.equal(isWindowsPlatform('windows-classic-extra'), false);
  assert.equal(isWindowsPlatform(''), false);
});
