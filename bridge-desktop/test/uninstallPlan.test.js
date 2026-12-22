'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  detectInstallKind,
  findUninstaller,
  isLinuxAppDirSafe,
  buildUninstallPlan,
  buildCleanupScript,
  quoteWin,
  quoteSh,
  kindLabel,
} = require('../src/main/uninstall');

function actionsOf(plan) {
  return plan.commands.map((command) => command.action);
}

test('detectInstallKind：Linux / portable / installed', () => {
  assert.equal(detectInstallKind({ platform: 'linux', exePath: '/opt/qiniao-bridge/qiniao-bridge' }), 'linux');

  assert.equal(
    detectInstallKind({ platform: 'win32', env: { PORTABLE_EXECUTABLE_DIR: 'D:\\tools' } }),
    'portable',
  );
  assert.equal(
    detectInstallKind({ platform: 'win32', env: { PORTABLE_EXECUTABLE_FILE: 'D:\\tools\\栖鸟桥.exe' } }),
    'portable',
  );

  const installed = detectInstallKind({
    platform: 'win32',
    env: {},
    exePath: 'C:\\Program Files\\栖鸟桥\\栖鸟桥.exe',
    readdir: () => ['栖鸟桥.exe', 'Uninstall 栖鸟桥.exe', 'resources', 'locales'],
  });
  assert.equal(installed, 'installed');

  const green = detectInstallKind({
    platform: 'win32',
    env: {},
    exePath: 'D:\\qiniao\\栖鸟桥.exe',
    readdir: () => ['栖鸟桥.exe', 'resources'],
  });
  assert.equal(green, 'portable');

  assert.equal(kindLabel('installed'), '安装版');
  assert.equal(kindLabel('portable'), '便携版');
  assert.equal(kindLabel('linux'), 'Linux 解压版');
});

test('findUninstaller：只认 Uninstall *.exe', () => {
  assert.equal(
    findUninstaller('C:\\Apps', () => ['Uninstall 栖鸟桥.exe', 'other.exe']),
    'C:\\Apps\\Uninstall 栖鸟桥.exe',
  );
  assert.equal(findUninstaller('C:\\Apps', () => ['setup.exe']), null);
  assert.equal(findUninstaller('C:\\Apps', () => { throw new Error('boom'); }), null);
});

test('isLinuxAppDirSafe：家目录 / 用户目录 / 盘根 / 缺 app.asar 都拒绝', () => {
  const base = { homeDir: '/home/alice', appDirHasAsar: true };
  assert.equal(isLinuxAppDirSafe({ ...base, appDir: '/opt/qiniao-bridge' }), true);
  assert.equal(isLinuxAppDirSafe({ ...base, appDir: '/home/alice/qiniao-bridge' }), true);
  assert.equal(isLinuxAppDirSafe({ ...base, appDir: '/home/alice' }), false);
  assert.equal(isLinuxAppDirSafe({ ...base, appDir: '/' }), false);
  assert.equal(isLinuxAppDirSafe({ ...base, appDir: '/home/alice/Downloads' }), false);
  assert.equal(isLinuxAppDirSafe({ ...base, appDir: '/home/alice/Desktop' }), false);
  assert.equal(isLinuxAppDirSafe({ ...base, appDir: '/home/alice/Documents' }), false);
  assert.equal(isLinuxAppDirSafe({ ...base, appDir: '/opt/qiniao-bridge', appDirHasAsar: false }), false);
  assert.equal(isLinuxAppDirSafe({ ...base, appDir: '' }), false);
});

test('buildUninstallPlan：安装版 → 官方卸载程序 + 自启 + 协议', () => {
  const plan = buildUninstallPlan({
    kind: 'installed',
    appDir: 'C:\\Program Files\\栖鸟桥',
    exePath: 'C:\\Program Files\\栖鸟桥\\栖鸟桥.exe',
    userDataDir: 'C:\\Users\\alice\\AppData\\Roaming\\栖鸟桥',
    homeDir: 'C:\\Users\\alice',
    appName: '栖鸟桥',
    uninstallerPath: 'C:\\Program Files\\栖鸟桥\\Uninstall 栖鸟桥.exe',
    removeData: false,
  });
  assert.equal(plan.kind, 'installed');
  assert.deepEqual(actionsOf(plan), ['run-uninstaller', 'clear-autostart', 'clear-protocol']);
  const run = plan.commands[0];
  assert.equal(run.path, 'C:\\Program Files\\栖鸟桥\\Uninstall 栖鸟桥.exe');
  assert.deepEqual(run.args, ['/S']);
  assert.equal(plan.commands[1].key.includes('CurrentVersion\\Run'), true);
  assert.equal(plan.commands[2].key, 'HKCU\\Software\\Classes\\qiniao-bridge');
  assert.equal(plan.targets.some((line) => line.includes('Uninstall')), true);
  assert.equal(plan.targets.some((line) => line.includes('协议')), true);
  assert.equal(plan.commands.some((c) => c.action === 'delete-tree' && c.path.includes('Roaming')), false);
  assert.match(plan.detail, /将清理/);
  assert.match(plan.detail, /会保留/);
});

test('buildUninstallPlan：便携版 → 删 exe + 自启 + 协议；removeData 追加配置目录', () => {
  const input = {
    kind: 'portable',
    appDir: 'D:\\tools',
    exePath: 'D:\\tools\\栖鸟桥.exe',
    userDataDir: 'C:\\Users\\alice\\AppData\\Roaming\\栖鸟桥',
    homeDir: 'C:\\Users\\alice',
    appName: '栖鸟桥',
    removeData: false,
  };
  const plan = buildUninstallPlan(input);
  assert.deepEqual(actionsOf(plan), ['delete-file', 'clear-autostart', 'clear-protocol']);
  assert.equal(plan.commands[0].path, 'D:\\tools\\栖鸟桥.exe');
  assert.equal(plan.targets.some((line) => line.includes('D:\\tools\\栖鸟桥.exe')), true);

  const withData = buildUninstallPlan({ ...input, removeData: true });
  assert.deepEqual(actionsOf(withData), ['delete-file', 'clear-autostart', 'clear-protocol', 'delete-tree']);
  assert.equal(withData.commands[3].path, input.userDataDir);
  assert.equal(withData.targets.some((line) => line.includes('本地配置')), true);
  assert.match(withData.detail, /无法恢复/);
});

test('buildUninstallPlan：Linux 安全目录 → 整目录删除 + autostart + 协议', () => {
  const plan = buildUninstallPlan({
    kind: 'linux',
    platform: 'linux',
    appDir: '/opt/qiniao-bridge',
    exePath: '/opt/qiniao-bridge/qiniao-bridge',
    userDataDir: '/home/alice/.config/栖鸟桥',
    homeDir: '/home/alice',
    appName: '栖鸟桥',
    appDirHasAsar: true,
    removeData: true,
  });
  assert.deepEqual(actionsOf(plan), ['delete-file', 'delete-tree', 'clear-autostart', 'clear-protocol-linux', 'delete-tree']);
  assert.equal(plan.commands[1].path, '/opt/qiniao-bridge');
  assert.equal(plan.commands[2].path, '/home/alice/.config/autostart/qiniao-bridge.desktop');
  assert.equal(plan.commands[3].dir, '/home/alice/.local/share/applications');
  assert.equal(plan.commands[4].path, '/home/alice/.config/栖鸟桥');
  assert.equal(plan.targets.some((line) => line.includes('/opt/qiniao-bridge')), true);
});

test('buildUninstallPlan：Linux 危险目录 → 安全模式只删已知条目', () => {
  const plan = buildUninstallPlan({
    kind: 'linux',
    platform: 'linux',
    appDir: '/home/alice/Downloads',
    exePath: '/home/alice/Downloads/qiniao-bridge',
    userDataDir: '/home/alice/.config/栖鸟桥',
    homeDir: '/home/alice',
    appName: '栖鸟桥',
    appDirHasAsar: true,
    removeData: false,
  });
  assert.equal(plan.commands.some((c) => c.action === 'delete-tree' && c.path === '/home/alice/Downloads'), false);
  assert.equal(plan.commands.some((c) => c.action === 'delete-file' && c.path === '/home/alice/Downloads/qiniao-bridge'), true);
  assert.equal(plan.commands.some((c) => c.action === 'delete-tree' && c.path.endsWith('/resources')), true);
  assert.equal(plan.commands.some((c) => c.action === 'delete-glob'), true);
  assert.equal(plan.targets.some((line) => line.includes('安全模式')), true);

  const missingAsar = buildUninstallPlan({
    kind: 'linux',
    platform: 'linux',
    appDir: '/opt/qiniao-bridge',
    exePath: '/opt/qiniao-bridge/qiniao-bridge',
    userDataDir: '/home/alice/.config/栖鸟桥',
    homeDir: '/home/alice',
    appName: '栖鸟桥',
    appDirHasAsar: false,
  });
  assert.equal(missingAsar.commands.some((c) => c.action === 'delete-tree' && c.path === '/opt/qiniao-bridge'), false);
});

test('清理脚本：Windows 等待 PID + 引号/百分号转义 + 注册表清理', () => {
  const plan = buildUninstallPlan({
    kind: 'installed',
    appDir: 'C:\\Program Files\\栖鸟桥',
    exePath: 'C:\\Program Files\\栖鸟桥\\栖鸟桥.exe',
    userDataDir: 'C:\\Users\\alice\\AppData\\Roaming\\栖鸟桥',
    homeDir: 'C:\\Users\\alice',
    appName: '栖鸟桥',
    uninstallerPath: 'C:\\Program Files\\栖鸟桥\\Uninstall 栖鸟桥.exe',
    removeData: true,
  });
  const script = buildCleanupScript({ plan, pid: 4242, platform: 'win32' });
  assert.equal(script.file, 'qiniao-bridge-uninstall.cmd');
  assert.match(script.content, /@echo off/);
  assert.match(script.content, /tasklist \/FI "PID eq 4242" \/NH/);
  assert.match(script.content, /if not errorlevel 1/);
  assert.match(script.content, /"C:\\Program Files\\栖鸟桥\\Uninstall 栖鸟桥\.exe" \/S/);
  assert.match(script.content, /reg delete "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" \/v "栖鸟桥" \/f/);
  assert.match(script.content, /reg delete "HKCU\\Software\\Classes\\qiniao-bridge" \/f/);
  assert.match(script.content, /rmdir \/s \/q "C:\\Users\\alice\\AppData\\Roaming\\栖鸟桥"/);
  assert.equal(script.content.includes('powershell'), false);

  assert.equal(quoteWin('C:\\a b\\100%.exe'), '"C:\\a b\\100%%.exe"');
  assert.equal(quoteSh('/opt/a b/$HOME/"x"'), '"/opt/a b/\\$HOME/\\"x\\""');
});

test('清理脚本：Linux 等待 PID + rm 清理 + 自启/协议 .desktop', () => {
  const plan = buildUninstallPlan({
    kind: 'linux',
    platform: 'linux',
    appDir: '/opt/qiniao-bridge',
    exePath: '/opt/qiniao-bridge/qiniao-bridge',
    userDataDir: '/home/alice/.config/栖鸟桥',
    homeDir: '/home/alice',
    appName: '栖鸟桥',
    appDirHasAsar: true,
    removeData: true,
  });
  const script = buildCleanupScript({ plan, pid: 777, platform: 'linux' });
  assert.equal(script.file, 'qiniao-bridge-uninstall.sh');
  assert.match(script.content, /^#!\/bin\/sh/);
  assert.match(script.content, /while kill -0 777 2>\/dev\/null; do sleep 0\.5; done/);
  assert.match(script.content, /rm -rf "\/opt\/qiniao-bridge"/);
  assert.match(script.content, /rm -f "\/home\/alice\/\.config\/autostart\/qiniao-bridge\.desktop"/);
  assert.match(script.content, /rm -f "\/home\/alice\/\.local\/share\/applications"\/qiniao-bridge\*\.desktop/);
  assert.match(script.content, /rm -rf "\/home\/alice\/\.config\/栖鸟桥"/);
  assert.equal(script.content.includes('powershell'), false);
});