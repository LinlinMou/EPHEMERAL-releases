'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  applyWindowTaskbarIdentity,
  buildAppDetails,
  buildWindowsRelaunchCommand,
  isConflictingElectronShortcut,
  listShortcutFiles,
  quarantineShortcut,
  repairWindowsTaskbarIdentity,
  resolveRelaunchExecutable,
  windowsStartMenuProgramsDir,
  windowsTaskbarShortcutRoots,
} = require('../src/main/taskbarIdentity');

const APP_ID = 'com.qiniao.ephemeral.desktop';
const APP_EXE = 'D:\\Apps\\qiniao-desktop\\栖鸟.exe';
const STALE_ELECTRON = 'L:\\QiNiao\\run\\electron-legacy\\44.13.1-ia32\\electron.exe';

function tempDir(t, name = 'taskbar-identity-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('isConflictingElectronShortcut 只命中同 AUMID 且指向其它 electron 运行时的快捷方式', () => {
  assert.equal(isConflictingElectronShortcut(
    { appUserModelId: APP_ID, target: STALE_ELECTRON },
    { appId: APP_ID, currentExe: APP_EXE },
  ), true);
  assert.equal(isConflictingElectronShortcut(
    { appUserModelId: APP_ID, target: APP_EXE },
    { appId: APP_ID, currentExe: APP_EXE },
  ), false);
  assert.equal(isConflictingElectronShortcut(
    { appUserModelId: APP_ID, target: 'd:\\apps\\QINIAO-DESKTOP\\栖鸟.exe' },
    { appId: APP_ID, currentExe: APP_EXE },
  ), false);
  assert.equal(isConflictingElectronShortcut(
    { appUserModelId: 'com.other.app', target: STALE_ELECTRON },
    { appId: APP_ID, currentExe: APP_EXE },
  ), false);
  assert.equal(isConflictingElectronShortcut(
    { appUserModelId: APP_ID, target: 'D:\\Apps\\other\\other.exe' },
    { appId: APP_ID, currentExe: APP_EXE },
  ), false);
  assert.equal(isConflictingElectronShortcut(
    { appUserModelId: APP_ID, target: '' },
    { appId: APP_ID, currentExe: APP_EXE },
  ), false);
  // 开发态：当前 exe 就是 electron.exe，同一路径不应被误判成冲突。
  assert.equal(isConflictingElectronShortcut(
    { appUserModelId: APP_ID, target: 'D:\\qiniao\\release\\windows\\node_modules\\electron\\dist\\electron.exe' },
    { appId: APP_ID, currentExe: 'D:\\qiniao\\release\\windows\\node_modules\\electron\\dist\\electron.exe' },
  ), false);
});

test('listShortcutFiles 递归查找 .lnk，忽略非快捷方式、缺失目录与符号链接', (t) => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, 'Nested', 'Deep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a.lnk'), 'a');
  fs.writeFileSync(path.join(root, 'Nested', 'b.LNK'), 'b');
  fs.writeFileSync(path.join(root, 'Nested', 'Deep', 'c.lnk'), 'c');
  fs.writeFileSync(path.join(root, 'Nested', 'not-a-shortcut.txt'), 'x');
  fs.writeFileSync(path.join(root, 'Electron.lnk.bak'), 'bak');

  const files = listShortcutFiles([root, path.join(root, 'missing')], { maxDepth: 4 });
  assert.deepEqual(files.map((file) => path.basename(file)), ['a.lnk', 'b.LNK', 'c.lnk']);

  const shallow = listShortcutFiles([root], { maxDepth: 1 });
  assert.deepEqual(shallow.map((file) => path.basename(file)), ['a.lnk', 'b.LNK']);
});

test('quarantineShortcut 把冲突文件移入备份目录且同名不覆盖', (t) => {
  const root = tempDir(t);
  const source = path.join(root, 'Electron.lnk');
  fs.writeFileSync(source, 'stale-shortcut');
  const quarantineDir = path.join(root, 'quarantine');
  const first = quarantineShortcut(source, quarantineDir, { now: new Date('2026-12-25T14:00:00.000Z') });
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.readFileSync(first, 'utf8'), 'stale-shortcut');

  fs.writeFileSync(source, 'stale-shortcut-2');
  const second = quarantineShortcut(source, quarantineDir, { now: new Date('2026-12-25T14:00:00.000Z') });
  assert.notEqual(first, second);
  assert.equal(fs.readFileSync(second, 'utf8'), 'stale-shortcut-2');
  assert.equal(path.basename(first), '2026-12-25T14-00-00-000Z-Electron.lnk');
  assert.equal(path.basename(second), '2026-12-25T14-00-00-000Z-Electron-1.lnk');
});

test('repairWindowsTaskbarIdentity 隔离 Electron.lnk，保留正确的栖鸟.lnk 与无关快捷方式', (t) => {
  const root = tempDir(t);
  const programs = path.join(root, 'Programs');
  fs.mkdirSync(programs, { recursive: true });
  const stalePath = path.join(programs, 'Electron.lnk');
  const correctPath = path.join(programs, '栖鸟.lnk');
  const otherPath = path.join(programs, 'Other.lnk');
  const unreadablePath = path.join(programs, 'Broken.lnk');
  for (const file of [stalePath, correctPath, otherPath, unreadablePath]) fs.writeFileSync(file, path.basename(file));

  const shortcuts = new Map([
    [stalePath, { target: STALE_ELECTRON, appUserModelId: APP_ID }],
    [correctPath, { target: APP_EXE, appUserModelId: APP_ID }],
    [otherPath, { target: 'C:\\Other\\other.exe', appUserModelId: 'com.other.app' }],
  ]);
  const shell = {
    readShortcutLink(file) {
      if (!shortcuts.has(file)) throw new Error('not a shortcut');
      return shortcuts.get(file);
    },
  };
  const quarantineDir = path.join(root, 'quarantine');

  const result = repairWindowsTaskbarIdentity({
    appId: APP_ID,
    currentExe: APP_EXE,
    shortcutRoots: [programs],
    quarantineDir,
    shell,
    platform: 'win32',
    supported: true,
  });

  assert.equal(result.skipped, false);
  assert.equal(result.scanned, 4);
  assert.equal(result.kept, 2);
  assert.equal(result.unreadable, 1);
  assert.equal(result.quarantined.length, 1);
  assert.equal(result.quarantined[0].from, stalePath);
  assert.equal(result.quarantined[0].target, STALE_ELECTRON);
  assert.equal(fs.existsSync(stalePath), false);
  assert.equal(fs.existsSync(correctPath), true);
  assert.equal(fs.existsSync(otherPath), true);
  assert.equal(fs.existsSync(unreadablePath), true);
  assert.equal(fs.readFileSync(result.quarantined[0].to, 'utf8'), 'Electron.lnk');

  const again = repairWindowsTaskbarIdentity({
    appId: APP_ID,
    currentExe: APP_EXE,
    shortcutRoots: [programs],
    quarantineDir,
    shell,
    platform: 'win32',
    supported: true,
  });
  assert.equal(again.quarantined.length, 0);
  assert.equal(again.kept, 2);
  assert.equal(again.unreadable, 1);
});

test('repairWindowsTaskbarIdentity 在非 Windows / 不支持环境直接跳过', (t) => {
  const root = tempDir(t);
  const stalePath = path.join(root, 'Electron.lnk');
  fs.writeFileSync(stalePath, 'stale');
  let reads = 0;
  const shell = { readShortcutLink() { reads += 1; return {}; } };

  const skippedByPlatform = repairWindowsTaskbarIdentity({
    appId: APP_ID,
    currentExe: APP_EXE,
    shortcutRoots: [root],
    quarantineDir: path.join(root, 'quarantine'),
    shell,
    platform: 'linux',
    supported: true,
  });
  assert.equal(skippedByPlatform.skipped, true);
  assert.equal(reads, 0);
  assert.equal(fs.existsSync(stalePath), true);

  const skippedBySupport = repairWindowsTaskbarIdentity({
    appId: APP_ID,
    currentExe: APP_EXE,
    shortcutRoots: [root],
    quarantineDir: path.join(root, 'quarantine'),
    shell,
    platform: 'win32',
    supported: false,
  });
  assert.equal(skippedBySupport.skipped, true);
  assert.equal(reads, 0);
});

test('repairWindowsTaskbarIdentity 缺少配置时不会误删文件', (t) => {
  const root = tempDir(t);
  const shortcut = path.join(root, 'Electron.lnk');
  fs.writeFileSync(shortcut, 'stale');
  const result = repairWindowsTaskbarIdentity({
    appId: APP_ID,
    currentExe: APP_EXE,
    shortcutRoots: [root],
    quarantineDir: '',
    shell: { readShortcutLink: () => ({ target: STALE_ELECTRON, appUserModelId: APP_ID }) },
    platform: 'win32',
    supported: true,
  });
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'missing-config');
  assert.equal(fs.existsSync(shortcut), true);
});

test('resolveRelaunchExecutable 在 portable 下优先使用原始单文件 exe', () => {
  assert.equal(resolveRelaunchExecutable({
    env: { PORTABLE_EXECUTABLE_FILE: 'D:\\Apps\\qiniao-1.0.12-portable.exe' },
    execPath: 'C:\\Users\\Tester\\AppData\\Local\\Temp\\qiniao\\栖鸟.exe',
  }), 'D:\\Apps\\qiniao-1.0.12-portable.exe');
  assert.equal(resolveRelaunchExecutable({
    env: { PORTABLE_EXECUTABLE_FILE: '  ' },
    execPath: 'D:\\Apps\\qiniao-desktop\\栖鸟.exe',
  }), 'D:\\Apps\\qiniao-desktop\\栖鸟.exe');
  assert.equal(resolveRelaunchExecutable({
    env: {},
    execPath: 'D:\\Apps\\qiniao-desktop\\栖鸟.exe',
  }), 'D:\\Apps\\qiniao-desktop\\栖鸟.exe');
});

test('buildWindowsRelaunchCommand 按 Windows 规则引用 exe 与参数', () => {
  assert.equal(buildWindowsRelaunchCommand('C:\\Apps\\qiniao\\栖鸟.exe'), 'C:\\Apps\\qiniao\\栖鸟.exe');
  assert.equal(
    buildWindowsRelaunchCommand('C:\\Program Files\\QiNiao\\栖鸟.exe'),
    '"C:\\Program Files\\QiNiao\\栖鸟.exe"',
  );
  assert.equal(
    buildWindowsRelaunchCommand('D:\\qiniao\\release\\windows\\node_modules\\electron\\dist\\electron.exe', ['D:\\qiniao\\release\\windows']),
    'D:\\qiniao\\release\\windows\\node_modules\\electron\\dist\\electron.exe D:\\qiniao\\release\\windows',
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
});

test('buildAppDetails / applyWindowTaskbarIdentity 设置名称、图标与重启命令', () => {
  const options = {
    appId: APP_ID,
    displayName: '栖鸟',
    iconPath: 'C:\\Apps\\qiniao-desktop\\resources\\assets\\icon.ico',
    executable: APP_EXE,
    args: [],
    platform: 'win32',
    supported: true,
  };
  const details = buildAppDetails(options);
  assert.deepEqual(details, {
    appId: APP_ID,
    appIconPath: options.iconPath,
    appIconIndex: 0,
    relaunchCommand: APP_EXE,
    relaunchDisplayName: '栖鸟',
  });

  const calls = [];
  const win = {
    setAppDetails(value) { calls.push(value); },
    isDestroyed() { return false; },
  };
  assert.equal(applyWindowTaskbarIdentity(win, options), true);
  assert.deepEqual(calls, [details]);

  assert.equal(applyWindowTaskbarIdentity(win, { ...options, platform: 'linux' }), false);
  assert.equal(applyWindowTaskbarIdentity(win, { ...options, supported: false }), false);
  assert.equal(applyWindowTaskbarIdentity({ setAppDetails() {}, isDestroyed: () => true }, options), false);
  assert.equal(applyWindowTaskbarIdentity(null, options), false);
  assert.equal(applyWindowTaskbarIdentity(win, { ...options, appId: '' }), false);
  assert.equal(calls.length, 1);
});

test('快捷方式目录解析覆盖当前用户、所有用户与任务栏固定项', () => {
  const appData = 'C:\\Users\\Tester\\AppData\\Roaming';
  const programData = 'C:\\ProgramData';
  assert.equal(
    windowsStartMenuProgramsDir(appData),
    'C:\\Users\\Tester\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs',
  );
  assert.equal(windowsStartMenuProgramsDir(''), '');
  assert.deepEqual(windowsTaskbarShortcutRoots({ appData, programData }), [
    'C:\\Users\\Tester\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs',
    'C:\\Users\\Tester\\AppData\\Roaming\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar',
    'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs',
  ]);
  assert.deepEqual(windowsTaskbarShortcutRoots({ appData: '', programData: '' }), []);
});

test('启动接线：设置 AUMID、隔离冲突快捷方式、所有窗口应用 AppDetails', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.js'), 'utf8');
  const bridge = fs.readFileSync(path.join(__dirname, '..', 'src/main/bridgeWindows.js'), 'utf8');
  assert.match(main, /app\.setAppUserModelId\(APP_ID\)/);
  assert.match(main, /repairTaskbarShortcutIdentity\(\);\s*\n\s*configureDevelopmentToastShortcut\(\);/);
  assert.match(main, /applyTaskbarIdentity\(splashWindow\);/);
  assert.match(main, /applyTaskbarIdentity\(mainWindow\);/);
  assert.match(main, /applyWindowIdentity: applyTaskbarIdentity/);
  assert.match(bridge, /this\.applyWindowIdentity\(win\)/);
  // app.getPath('startMenu') 在 Electron 上无效，开发快捷方式必须走 %APPDATA% 计算。
  const codeLines = main.split(/\r?\n/).filter((line) => !/^\s*\/\//.test(line));
  assert.equal(codeLines.some((line) => /app\.getPath\('startMenu'\)/.test(line)), false);
  assert.match(main, /栖鸟 开发版|APP_NAME\} 开发版/);
});
