'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

test('linux: 打包配置使用 qiniao-bin + dir target', () => {
  assert.equal(pkg.build.linux.executableName, 'qiniao-bin');
  assert.equal(pkg.build.linux.target[0].target, 'dir');
  assert.equal(pkg.build.linux.icon, 'assets/icon.png');
  assert.match(pkg.build.linux.category, /Network/);
});

test('linux: 512px 图标和托盘 PNG 存在', () => {
  for (const name of ['icon.png', 'logo.png', 'tray.png', 'tray-unread.png', 'config.json', 'cf-nodes.txt']) {
    const file = path.join(root, 'assets', name);
    assert.ok(fs.existsSync(file), `${name} 不存在`);
    assert.ok(fs.statSync(file).size > 0, `${name} 为空`);
  }
});

test('linux: 主进程使用 Linux 桌面名与 PNG 图标', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'main', 'index.js'), 'utf8');
  assert.match(source, /setDesktopName\('qiniao\.desktop'\)/);
  assert.match(source, /icon\.png/);
  assert.match(source, /ozone-platform-hint/);
});