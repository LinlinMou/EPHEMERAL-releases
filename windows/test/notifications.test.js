'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const notificationsModulePath = require.resolve('../src/main/notifications');
const electronModulePath = require.resolve('electron');

class FakeTray extends EventEmitter {
  constructor() {
    super();
    this.balloons = [];
  }
  displayBalloon(options) {
    this.balloons.push(options);
  }
}

function loadBus({ supported = true } = {}) {
  const original = require.cache[electronModulePath];
  require.cache[electronModulePath] = {
    id: electronModulePath,
    filename: electronModulePath,
    loaded: true,
    exports: { Notification: class extends EventEmitter {
      static isSupported() { return supported; }
      constructor(options) { super(); this.options = options; }
      show() { this.emit('show'); }
      close() { this.closed = true; }
    } },
  };
  delete require.cache[notificationsModulePath];
  const result = require(notificationsModulePath);
  delete require.cache[notificationsModulePath];
  if (original) require.cache[electronModulePath] = original;
  else delete require.cache[electronModulePath];
  return result.NotificationBus;
}

function silentLogger() {
  return { info() {}, warn() {} };
}

test('notification click focuses app and routes to safe conversation path', () => {
  const NotificationBus = loadBus();
  let opened;
  const bus = new NotificationBus({ iconPath: 'icon.ico', showMain: (path) => { opened = path; } });
  assert.equal(bus.show({ tag: 't', path: '/chat/123', title: 'hi' }), true);
  bus.active.get('t').emit('click');
  assert.equal(opened, '/chat/123');
});

test('DND suppresses system notification', () => {
  const NotificationBus = loadBus();
  const bus = new NotificationBus({ isDoNotDisturb: () => true });
  assert.equal(bus.show({ title: 'hi' }), false);
  assert.equal(bus.lastResult.reason, 'dnd');
});

test('Toast 可用时不走托盘气泡（Win7/10 既有行为不变）', () => {
  const NotificationBus = loadBus({ supported: true });
  const tray = new FakeTray();
  const bus = new NotificationBus({
    iconPath: 'icon.ico',
    getTray: () => tray,
    logger: silentLogger(),
  });
  assert.equal(bus.show({ tag: 't', title: 'hi', body: 'body' }), true);
  assert.equal(tray.balloons.length, 0);
  assert.equal(bus.lastResult.via, undefined);
});

test('Toast 不支持时回退托盘气泡，并在点击后跳转受信任路径', () => {
  const NotificationBus = loadBus({ supported: false });
  const tray = new FakeTray();
  let opened;
  const bus = new NotificationBus({
    iconPath: 'icon.ico',
    getTray: () => tray,
    showMain: (path) => { opened = path; },
    logger: silentLogger(),
  });
  assert.equal(bus.show({ tag: 't', path: '/chat/456', title: '新消息', body: '正文' }), true);
  assert.equal(tray.balloons.length, 1);
  assert.equal(tray.balloons[0].title, '新消息');
  assert.equal(tray.balloons[0].content, '正文');
  assert.equal(tray.balloons[0].iconType, 'custom');
  assert.equal(bus.lastResult.via, 'balloon');
  tray.emit('balloon-click');
  assert.equal(opened, '/chat/456');
});

test('Toast 不支持且没有托盘时返回 unsupported', () => {
  const NotificationBus = loadBus({ supported: false });
  const bus = new NotificationBus({ iconPath: 'icon.ico', logger: silentLogger() });
  assert.equal(bus.show({ title: 'hi' }), false);
  assert.equal(bus.lastResult.reason, 'unsupported');
});

test('Toast 不支持时 DND 仍优先于托盘气泡', () => {
  const NotificationBus = loadBus({ supported: false });
  const tray = new FakeTray();
  const bus = new NotificationBus({
    iconPath: 'icon.ico',
    getTray: () => tray,
    isDoNotDisturb: () => true,
    logger: silentLogger(),
  });
  assert.equal(bus.show({ title: 'hi' }), false);
  assert.equal(bus.lastResult.reason, 'dnd');
  assert.equal(tray.balloons.length, 0);
});
