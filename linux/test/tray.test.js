'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const electronModulePath = require.resolve('electron');
const trayModulePath = require.resolve('../src/main/tray');

function makeImage(name, { empty = false, size = { width: 32, height: 32 } } = {}) {
  return {
    name,
    isEmpty: () => empty,
    getSize: () => size,
    resize(options) {
      return makeImage(`${name}-${options.width}`, {
        size: { width: options.width, height: options.height },
      });
    },
  };
}

function loadTray(images, { failPaths = [] } = {}) {
  const failures = new Set(failPaths);
  class FakeTray {
    constructor(image) {
      this.image = image;
      this.tooltip = '';
      this.images = [];
      this.destroyed = false;
      this.handlers = {};
      this.menu = null;
    }
    setToolTip(text) { this.tooltip = text; }
    setImage(image) { this.image = image; this.images.push(image); }
    on(event, handler) { this.handlers[event] = handler; }
    setContextMenu(menu) { this.menu = menu; }
    destroy() { this.destroyed = true; }
  }

  const original = require.cache[electronModulePath];
  require.cache[electronModulePath] = {
    id: electronModulePath,
    filename: electronModulePath,
    loaded: true,
    exports: {
      Tray: FakeTray,
      Menu: { buildFromTemplate: (template) => ({ template }) },
      nativeImage: {
        createFromPath(filePath) {
          if (failures.has(filePath)) throw new Error(`读取失败：${filePath}`);
          return images[filePath] || makeImage(`missing:${filePath}`, { empty: true });
        },
      },
    },
  };
  delete require.cache[trayModulePath];
  try {
    return require(trayModulePath).TrayController;
  } finally {
    delete require.cache[trayModulePath];
    if (original) require.cache[electronModulePath] = original;
    else delete require.cache[electronModulePath];
  }
}

function silentLogger() {
  const warnings = [];
  return { warnings, warn: (...args) => warnings.push(args.join(' ')) };
}

test('托盘：未读时切换红点图标，归零恢复原图标并更新 tooltip', () => {
  const normal = makeImage('tray');
  const unread = makeImage('tray-unread');
  const fallback = makeImage('icon');
  const TrayController = loadTray({
    'tray.png': normal,
    'tray-unread.png': unread,
    'icon.ico': fallback,
  });
  const controller = new TrayController({
    iconPath: 'tray.png',
    unreadIconPath: 'tray-unread.png',
    fallbackIconPath: 'icon.ico',
    logger: silentLogger(),
  });
  const tray = controller.create();

  assert.equal(tray.image, normal, '初始使用普通图标');
  assert.equal(tray.tooltip, '栖鸟');

  controller.setUnread(3);
  assert.equal(tray.image, unread, '未读时切到红点图标');
  assert.equal(tray.tooltip, '栖鸟 · 3 条未读');

  controller.setUnread(0);
  assert.equal(tray.image, normal, '归零恢复普通图标');
  assert.equal(tray.tooltip, '栖鸟');
  assert.deepEqual(tray.images, [unread, normal]);
});

test('托盘：未读图标缺失时保留普通图标，只更新 tooltip 并告警', () => {
  const normal = makeImage('tray');
  const TrayController = loadTray({ 'tray.png': normal });
  const logger = silentLogger();
  const controller = new TrayController({
    iconPath: 'tray.png',
    unreadIconPath: 'missing-tray-unread.png',
    logger,
  });
  const tray = controller.create();

  controller.setUnread(2);
  assert.equal(tray.image, normal);
  assert.equal(tray.tooltip, '栖鸟 · 2 条未读');
  assert.deepEqual(tray.images, [], '资源缺失时不应切换图标');
  assert.ok(logger.warnings.some((line) => line.includes('未读托盘图标为空')));
});

test('托盘：create 之前收到的未读数在创建时生效', () => {
  const normal = makeImage('tray');
  const unread = makeImage('tray-unread');
  const TrayController = loadTray({ 'tray.png': normal, 'tray-unread.png': unread });
  const controller = new TrayController({
    iconPath: 'tray.png',
    unreadIconPath: 'tray-unread.png',
    logger: silentLogger(),
  });

  controller.setUnread(5);
  const tray = controller.create();
  assert.equal(tray.image, unread);
  assert.equal(tray.tooltip, '栖鸟 · 5 条未读');
  assert.deepEqual(tray.images, [unread]);
});

test('托盘：普通图标缺失时回退 fallbackIconPath', () => {
  const fallback = makeImage('icon');
  const TrayController = loadTray({ 'icon.ico': fallback });
  const logger = silentLogger();
  const controller = new TrayController({
    iconPath: 'missing-tray.png',
    fallbackIconPath: 'icon.ico',
    logger,
  });
  const tray = controller.create();

  assert.equal(tray.image, fallback);
  assert.ok(logger.warnings.some((line) => line.includes('回退')));
});

test('托盘：大图标缩到 32px，未读数规范化', () => {
  const big = makeImage('big', { size: { width: 256, height: 256 } });
  const TrayController = loadTray({ 'big.png': big });
  const controller = new TrayController({ iconPath: 'big.png', logger: silentLogger() });
  const tray = controller.create();

  assert.equal(tray.image.name, 'big-32');
  assert.deepEqual(tray.image.getSize(), { width: 32, height: 32 });

  controller.setUnread(-6);
  assert.equal(tray.tooltip, '栖鸟');
  controller.setUnread('not-a-number');
  assert.equal(tray.tooltip, '栖鸟');
  controller.setUnread(4.9);
  assert.equal(tray.tooltip, '栖鸟 · 4 条未读');
});

test('托盘：未读图标读取抛错时不崩溃', () => {
  const normal = makeImage('tray');
  const TrayController = loadTray(
    { 'tray.png': normal },
    { failPaths: ['broken-tray-unread.png'] },
  );
  const controller = new TrayController({
    iconPath: 'tray.png',
    unreadIconPath: 'broken-tray-unread.png',
    logger: silentLogger(),
  });
  const tray = controller.create();

  assert.doesNotThrow(() => controller.setUnread(6));
  assert.equal(tray.image, normal);
  assert.equal(tray.tooltip, '栖鸟 · 6 条未读');
});

test('托盘：菜单与点击回调保持原样', () => {
  const normal = makeImage('tray');
  const TrayController = loadTray({ 'tray.png': normal });
  const calls = [];
  const controller = new TrayController({
    iconPath: 'tray.png',
    onShow: () => calls.push('show'),
    onRescan: () => calls.push('rescan'),
    onQuit: (source) => calls.push(`quit:${source}`),
    logger: silentLogger(),
  });
  const tray = controller.create();

  tray.handlers.click();
  assert.deepEqual(calls, ['show']);

  const template = tray.menu.template;
  const labels = template.filter((item) => item.label).map((item) => item.label);
  assert.deepEqual(labels, ['显示主窗口', '重新测速', '退出']);
  template.find((item) => item.label === '退出').click();
  assert.deepEqual(calls, ['show', 'quit:tray']);

  controller.setRescanEnabled(false);
  const disabled = tray.menu.template.find((item) => item.label === '重新测速');
  assert.equal(disabled.enabled, false);
});
