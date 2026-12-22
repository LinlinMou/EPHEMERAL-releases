'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const notificationsModulePath = require.resolve('../src/main/notifications');
const electronModulePath = require.resolve('electron');

function loadBus() {
  const original = require.cache[electronModulePath];
  require.cache[electronModulePath] = {
    id: electronModulePath,
    filename: electronModulePath,
    loaded: true,
    exports: { Notification: class extends EventEmitter {
      static isSupported() { return true; }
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
