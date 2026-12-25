'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const {
  UnreadBadgeController,
  normalizeUnreadCount,
  formatUnreadTooltip,
} = require('../src/main/unreadBadge');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const isWindowsClient = /Windows/.test(pkg.description);

function silentLogger() {
  const warnings = [];
  return {
    warnings,
    warn: (...args) => warnings.push(args.join(' ')),
  };
}

function fakeImage(name = 'overlay') {
  return { name, isEmpty: () => false };
}

function fakeTray(counts) {
  return {
    setUnread(count) {
      counts.push(count);
    },
  };
}

test('未读数规范化与 tooltip 文案保持既有约定', () => {
  assert.equal(normalizeUnreadCount(0), 0);
  assert.equal(normalizeUnreadCount(-9), 0);
  assert.equal(normalizeUnreadCount(4.9), 4);
  assert.equal(normalizeUnreadCount('12'), 12);
  assert.equal(normalizeUnreadCount(''), 0);
  assert.equal(normalizeUnreadCount(undefined), 0);
  assert.equal(normalizeUnreadCount(Number.NaN), 0);
  assert.equal(normalizeUnreadCount(Infinity), 0);

  assert.equal(formatUnreadTooltip(0), '栖鸟');
  assert.equal(formatUnreadTooltip(0, '栖鸟'), '栖鸟');
  assert.equal(formatUnreadTooltip(3), '栖鸟 · 3 条未读');
  assert.equal(formatUnreadTooltip('100', '七鸟'), '七鸟 · 100 条未读');
});

test('Windows: 未读 > 0 设置主窗口 overlay，归零清除，红点图标只读一次', () => {
  const events = [];
  const overlayImage = fakeImage('overlay-unread');
  let imageLoads = 0;
  const controller = new UnreadBadgeController({
    getTray: () => fakeTray(() => {}),
    getMainWindow: () => ({
      isDestroyed: () => false,
      setOverlayIcon(image, description) {
        events.push({ image, description });
      },
    }),
    overlayIconPath: 'assets/overlay-unread.png',
    createImage: (iconPath) => {
      imageLoads += 1;
      assert.equal(iconPath, 'assets/overlay-unread.png');
      return overlayImage;
    },
    platform: 'win32',
    logger: silentLogger(),
  });

  assert.equal(controller.setUnread(7), 7);
  assert.equal(events.length, 1);
  assert.equal(events[0].image, overlayImage);
  assert.match(events[0].description, /栖鸟 · 7 条未读/);
  assert.equal(imageLoads, 1);
  assert.equal(controller.lastError, null);

  controller.setUnread(0);
  assert.equal(events.length, 2);
  assert.equal(events[1].image, null);
  assert.equal(events[1].description, '');

  // 重新出现未读时复用缓存的 NativeImage，不重复读盘。
  controller.setUnread(99);
  assert.equal(events.length, 3);
  assert.equal(events[2].image, overlayImage);
  assert.match(events[2].description, /99 条未读/);
  assert.equal(imageLoads, 1);
});

test('Windows: 托盘同步更新未读数；主窗口不存在或销毁时安全跳过', () => {
  const trayCounts = [];
  const overlayCalls = [];
  let win = null;
  const controller = new UnreadBadgeController({
    getTray: () => fakeTray(trayCounts),
    getMainWindow: () => win,
    overlayIconPath: 'overlay.png',
    createImage: () => fakeImage(),
    platform: 'win32',
    logger: silentLogger(),
  });

  controller.setUnread(4);
  assert.deepEqual(trayCounts, [4]);
  assert.equal(overlayCalls.length, 0);

  win = {
    isDestroyed: () => false,
    setOverlayIcon(image, description) { overlayCalls.push({ image, description }); },
  };
  controller.refresh();
  assert.equal(overlayCalls.length, 1);
  assert.match(overlayCalls[0].description, /4 条未读/);

  win = { isDestroyed: () => true, setOverlayIcon() { throw new Error('不应调用已销毁窗口'); } };
  assert.doesNotThrow(() => controller.refresh());
  assert.doesNotThrow(() => controller.setUnread(5));
  assert.equal(overlayCalls.length, 1);
  assert.deepEqual(trayCounts, [4, 4, 4, 5]);
});

test('Windows: overlay 资源缺失、API 抛错都只影响角标，不影响未读链路', () => {
  const trayCounts = [];
  const warnings = [];
  const logger = { warn: (...args) => warnings.push(args.join(' ')) };
  const controller = new UnreadBadgeController({
    getTray: () => fakeTray(trayCounts),
    getMainWindow: () => ({
      isDestroyed: () => false,
      setOverlayIcon() { throw new Error('setOverlayIcon exploded'); },
    }),
    overlayIconPath: 'overlay.png',
    createImage: () => fakeImage(),
    platform: 'win32',
    logger,
  });

  assert.doesNotThrow(() => controller.setUnread(2));
  assert.doesNotThrow(() => controller.setUnread(3));
  assert.deepEqual(trayCounts, [2, 3]);
  assert.equal(warnings.length, 1, '同一类 overlay 错误只告警一次');
  assert.match(warnings[0], /任务栏未读角标失败/);
  assert.match(controller.lastError, /setOverlayIcon exploded/);

  const emptyWarnings = [];
  const emptyController = new UnreadBadgeController({
    getTray: () => fakeTray([]),
    getMainWindow: () => ({
      isDestroyed: () => false,
      setOverlayIcon() { throw new Error('空图片时不应调用'); },
    }),
    overlayIconPath: 'overlay.png',
    createImage: () => ({ isEmpty: () => true }),
    platform: 'win32',
    logger: { warn: (...args) => emptyWarnings.push(args.join(' ')) },
  });
  assert.doesNotThrow(() => emptyController.setUnread(8));
  assert.equal(emptyWarnings.length, 1);
  assert.match(emptyWarnings[0], /资源为空/);
});

test('Windows XP: 不支持 taskbar overlay 时跳过 setOverlayIcon，托盘仍更新', () => {
  const trayCounts = [];
  let overlayCalls = 0;
  let imageLoads = 0;
  const controller = new UnreadBadgeController({
    getTray: () => fakeTray(trayCounts),
    getMainWindow: () => ({
      isDestroyed: () => false,
      setOverlayIcon() { overlayCalls += 1; },
    }),
    overlayIconPath: 'overlay.png',
    createImage: () => { imageLoads += 1; return fakeImage(); },
    platform: 'win32',
    supportsTaskbarOverlay: false,
    logger: silentLogger(),
  });

  controller.setUnread(5);
  controller.setUnread(0);
  assert.equal(overlayCalls, 0);
  assert.equal(imageLoads, 0);
  assert.deepEqual(trayCounts, [5, 0]);
});

test('Linux: setBadgeCount(total) 并归零清除；不使用 overlay', () => {
  const trayCounts = [];
  const badgeCounts = [];
  const overlayCalls = [];
  const controller = new UnreadBadgeController({
    getTray: () => fakeTray(trayCounts),
    getMainWindow: () => ({
      isDestroyed: () => false,
      setOverlayIcon(...args) { overlayCalls.push(args); },
    }),
    app: {
      setBadgeCount(count) {
        badgeCounts.push(count);
        return true;
      },
    },
    overlayIconPath: 'overlay.png',
    createImage: () => { throw new Error('Linux 不应读取 overlay 资源'); },
    platform: 'linux',
    logger: silentLogger(),
  });

  controller.setUnread(12);
  controller.setUnread(0);
  assert.deepEqual(badgeCounts, [12, 0]);
  assert.deepEqual(trayCounts, [12, 0]);
  assert.equal(overlayCalls.length, 0);
});

test('Linux: 不支持 Launcher 角标（返回 false / 抛错 / 无 API）时静默忽略', () => {
  const warnings = [];
  const logger = { warn: (...args) => warnings.push(args.join(' ')) };
  const apps = [
    { setBadgeCount: () => false },
    { setBadgeCount: () => { throw new Error('launcher unavailable'); } },
    {},
    null,
  ];

  for (const app of apps) {
    const controller = new UnreadBadgeController({
      getTray: () => fakeTray([]),
      app,
      platform: 'linux',
      logger,
    });
    assert.doesNotThrow(() => {
      assert.equal(controller.setUnread(5), 5);
      assert.equal(controller.setUnread(0), 0);
    });
  }

  // 仅抛错那一种会告警，且 warnOnce 保证同实例只记一次。
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Launcher 数字角标/);
});

test('托盘控制器抛错不会阻断 overlay / Launcher 角标', () => {
  const warnings = [];
  const overlayCalls = [];
  const controller = new UnreadBadgeController({
    getTray: () => ({
      setUnread() { throw new Error('tray exploded'); },
    }),
    getMainWindow: () => ({
      isDestroyed: () => false,
      setOverlayIcon(...args) { overlayCalls.push(args); },
    }),
    overlayIconPath: 'overlay.png',
    createImage: () => fakeImage(),
    platform: 'win32',
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
  });

  assert.doesNotThrow(() => controller.setUnread(4));
  assert.equal(overlayCalls.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /更新托盘未读角标失败/);
});

test('未读图标资产存在且可由脚本复现', () => {
  const required = ['tray-unread.png'];
  if (isWindowsClient) required.push('overlay-unread.png');
  for (const name of required) {
    const file = path.join(root, 'assets', name);
    assert.ok(fs.existsSync(file), `${name} 不存在`);
    assert.ok(fs.statSync(file).size > 0, `${name} 为空`);
  }

  const result = spawnSync(
    process.execPath,
    [path.join(root, 'scripts', 'make-unread-icons.mjs'), '--check'],
    { cwd: root, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, `${result.stdout || ''}\n${result.stderr || ''}`);
});

test('打包配置会带上 assets 目录下的未读图标', () => {
  const extras = (pkg.build && pkg.build.extraResources) || [];
  const assetsExtra = extras.find((entry) => entry.from === 'assets' && entry.to === 'assets');
  assert.ok(assetsExtra, 'extraResources 未包含 assets → assets');
  assert.ok(Array.isArray(assetsExtra.filter));
  assert.ok(assetsExtra.filter.includes('**/*'));
  assert.ok(assetsExtra.filter.includes('!cf-nodes-offline.txt'));
});
