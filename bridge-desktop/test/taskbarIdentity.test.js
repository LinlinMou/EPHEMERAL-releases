'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  quoteWindowsArgument,
  buildWindowsRelaunchCommand,
  buildAppDetails,
  applyWindowTaskbarIdentity,
} = require('../src/main/taskbarIdentity');

const APP_ID = 'com.qiniao.ephemeral.bridge';
const APP_EXE = 'C:\\Apps\\QiNiao Bridge\\栖鸟桥.exe';
const APP_ICON = 'C:\\Apps\\QiNiao Bridge\\resources\\assets\\icon.ico';

test('任务栏重启命令：按 Windows 规则引用 exe 与参数', () => {
  assert.equal(quoteWindowsArgument('C:\\Apps\\栖鸟桥.exe'), 'C:\\Apps\\栖鸟桥.exe');
  assert.equal(quoteWindowsArgument(''), '""');
  assert.equal(
    buildWindowsRelaunchCommand(APP_EXE),
    '"C:\\Apps\\QiNiao Bridge\\栖鸟桥.exe"',
  );
  assert.equal(
    buildWindowsRelaunchCommand('D:\\qiniao\\release\\bridge-desktop\\node_modules\\electron\\dist\\electron.exe', ['D:\\qiniao\\release\\bridge-desktop']),
    'D:\\qiniao\\release\\bridge-desktop\\node_modules\\electron\\dist\\electron.exe D:\\qiniao\\release\\bridge-desktop',
  );
  assert.equal(
    buildWindowsRelaunchCommand('electron.exe', ['C:\\Project Files\\qiniao']),
    'electron.exe "C:\\Project Files\\qiniao"',
  );
  assert.equal(
    buildWindowsRelaunchCommand('C:\\Program Files\\app.exe', ['say "hi"']),
    '"C:\\Program Files\\app.exe" "say \\"hi\\""',
  );
  assert.equal(
    buildWindowsRelaunchCommand('C:\\Program Files\\QiNiao\\', []),
    '"C:\\Program Files\\QiNiao\\\\"',
  );
  // 空参数（如未打包应用目录）会被丢弃，不产生多余空格。
  assert.equal(buildWindowsRelaunchCommand('C:\\app.exe', ['', null, undefined]), 'C:\\app.exe');
  assert.equal(buildWindowsRelaunchCommand('C:\\app.exe'), 'C:\\app.exe');
});

test('任务栏 AppDetails：名称、图标与重启命令', () => {
  const details = buildAppDetails({
    appId: APP_ID,
    displayName: '栖鸟桥',
    iconPath: APP_ICON,
    executable: APP_EXE,
    args: [],
  });
  assert.deepEqual(details, {
    appId: APP_ID,
    relaunchCommand: `"${APP_EXE}"`,
    relaunchDisplayName: '栖鸟桥',
    appIconPath: APP_ICON,
    appIconIndex: 0,
  });

  const withoutIcon = buildAppDetails({
    appId: APP_ID,
    displayName: '栖鸟桥',
    executable: APP_EXE,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(withoutIcon, 'appIconPath'), false);
  assert.equal('appIconIndex' in withoutIcon, false);
});

test('任务栏 AppDetails：仅 Windows 且窗口有效时写入，失败返回 false', () => {
  const options = {
    appId: APP_ID,
    displayName: '栖鸟桥',
    iconPath: APP_ICON,
    executable: APP_EXE,
    args: [],
    platform: 'win32',
    supported: true,
  };
  const calls = [];
  const win = {
    setAppDetails(value) { calls.push(value); },
    isDestroyed() { return false; },
  };
  assert.equal(applyWindowTaskbarIdentity(win, options), true);
  assert.deepEqual(calls, [buildAppDetails(options)]);

  assert.equal(applyWindowTaskbarIdentity(win, { ...options, platform: 'linux' }), false);
  assert.equal(applyWindowTaskbarIdentity(win, { ...options, supported: false }), false);
  assert.equal(applyWindowTaskbarIdentity({ setAppDetails() {}, isDestroyed: () => true }, options), false);
  assert.equal(applyWindowTaskbarIdentity({}, options), false);
  assert.equal(applyWindowTaskbarIdentity(null, options), false);
  assert.equal(applyWindowTaskbarIdentity(win, { ...options, appId: '' }), false);
  assert.equal(applyWindowTaskbarIdentity(win, { ...options, executable: '' }), false);
  assert.equal(calls.length, 1);
});
