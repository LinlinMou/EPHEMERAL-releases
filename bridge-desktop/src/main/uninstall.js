'use strict';

/**
 * 应用内卸载：安装类型识别、卸载计划构建、清理脚本生成。
 *
 * 本文件保持**纯函数**（不 require electron、不读写文件），便于 `node --test` 直接单测：
 *   - detectInstallKind(options)：允许注入 platform / env / exePath / readdir；
 *   - buildUninstallPlan(input)：只根据入参计算 targets / detail / commands，不碰文件系统；
 *   - buildCleanupScript({plan, pid, platform})：生成 Windows .cmd 或 Linux .sh 文本。
 *
 * 真正的执行（dialog、写临时脚本、detached spawn）在 src/main/index.js。
 */

const path = require('node:path');

const PROTOCOL_REG_KEY = 'HKCU\\Software\\Classes\\qiniao-bridge';
const WINDOWS_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const LINUX_AUTOSTART_NAME = 'qiniao-bridge.desktop';
const LINUX_APP_DESKTOP_PATTERN = 'qiniao-bridge*.desktop';

const KINDS = Object.freeze(['installed', 'portable', 'linux', 'unknown']);
const KIND_LABELS = Object.freeze({
  installed: '安装版',
  portable: '便携版',
  linux: 'Linux 解压版',
  unknown: '开发运行',
});

/** Linux 解压目录绝对不能直接 rm -rf 的目录名（家目录 / 常见用户目录 / 盘根另行判断）。 */
const UNSAFE_LINUX_DIR_NAMES = Object.freeze([
  'downloads',
  'desktop',
  'documents',
  'pictures',
  'videos',
  'music',
  'home',
  'root',
  'bin',
  'etc',
  'usr',
  'opt',
  'var',
  'tmp',
  'lib',
  'lib64',
  'boot',
  'dev',
  'proc',
  'sys',
]);

function kindLabel(kind) {
  return KIND_LABELS[kind] || KIND_LABELS.unknown;
}

function safeReaddir(readdir, dir) {
  try {
    return readdir(dir);
  } catch (_) {
    return null;
  }
}

/** 在安装目录里找 electron-builder NSIS 生成的 `Uninstall *.exe`。 */
function findUninstaller(appDir, readdir = null) {
  const reader = readdir || require('node:fs').readdirSync;
  const entries = safeReaddir(reader, appDir);
  if (!entries) return null;
  const match = entries.find((name) => /^Uninstall .+\.exe$/i.test(String(name)));
  return match ? path.join(appDir, match) : null;
}

/**
 * 安装类型识别：
 *   - Linux → 'linux'（tar.gz 解压运行）
 *   - Windows portable（PORTABLE_EXECUTABLE_DIR/FILE 存在）→ 'portable'
 *   - Windows 且 exe 同目录有 `Uninstall *.exe` → 'installed'
 *   - 其它 Windows → 'portable'（绿色运行）
 */
function detectInstallKind(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const exePath = options.exePath || process.execPath;
  const readdir = options.readdir || null;

  if (platform === 'linux') return 'linux';
  if (platform !== 'win32') return 'unknown';
  if (env.PORTABLE_EXECUTABLE_DIR || env.PORTABLE_EXECUTABLE_FILE) return 'portable';

  const appDir = options.appDir || path.dirname(exePath);
  if (findUninstaller(appDir, readdir)) return 'installed';
  return 'portable';
}

/** Linux 解压目录是否满足「可整目录删除」的安全条件（纯函数）。 */
function isLinuxAppDirSafe(input = {}) {
  const appDir = String(input.appDir || '');
  if (!appDir) return false;
  if (input.appDirHasAsar !== true) return false;
  const parsed = path.parse(appDir);
  // 盘根（/）或 Windows 盘根（C:\）都不是解压目录
  if (!parsed.base || path.resolve(appDir) === path.parse(appDir).root) return false;
  const base = path.basename(path.resolve(appDir)).toLowerCase();
  const homeBase = input.homeDir ? path.basename(path.resolve(input.homeDir)).toLowerCase() : '';
  if (homeBase && base === homeBase) return false;
  if (UNSAFE_LINUX_DIR_NAMES.includes(base)) return false;
  return true;
}

function linuxAutostartPath(homeDir) {
  return path.posix.join(homeDir, '.config', 'autostart', LINUX_AUTOSTART_NAME);
}

function linuxApplicationsDir(homeDir) {
  return path.posix.join(homeDir, '.local', 'share', 'applications');
}

function clearAutostartCommand(platform, homeDir, appName) {
  if (platform === 'linux') {
    return { action: 'clear-autostart', platform: 'linux', path: linuxAutostartPath(homeDir) };
  }
  return { action: 'clear-autostart', platform: 'win32', key: WINDOWS_RUN_KEY, appName };
}

function clearProtocolCommand(platform, homeDir) {
  if (platform === 'linux') {
    return {
      action: 'clear-protocol-linux',
      platform: 'linux',
      dir: linuxApplicationsDir(homeDir),
      pattern: LINUX_APP_DESKTOP_PATTERN,
    };
  }
  return { action: 'clear-protocol', platform: 'win32', key: PROTOCOL_REG_KEY };
}

/** 已知的 Electron Linux 解压目录顶层条目（安全模式下逐个删除）。 */
function linuxKnownEntries(appDir, exeName) {
  const join = (...parts) => path.posix.join(appDir, ...parts);
  const entries = [
    { type: 'file', path: join(exeName) },
    { type: 'dir', path: join('resources') },
    { type: 'dir', path: join('locales') },
    { type: 'file', path: join('chrome-sandbox') },
    { type: 'file', path: join('icudtl.dat') },
    { type: 'file', path: join('libffmpeg.so') },
    { type: 'file', path: join('LICENSE.electron.txt') },
    { type: 'file', path: join('LICENSES.chromium.html') },
  ];
  return entries;
}

/**
 * 构建卸载计划（纯函数）。
 *
 * @param {{
 *   kind: 'installed'|'portable'|'linux',
 *   appDir: string,
 *   exePath: string,
 *   userDataDir: string,
 *   removeData?: boolean,
 *   platform?: 'win32'|'linux',
 *   homeDir?: string,
 *   appName?: string,
 *   uninstallerPath?: string|null,
 *   appDirHasAsar?: boolean
 * }} input
 * @returns {{kind:string, targets:string[], detail:string, commands:object[]}}
 */
function buildUninstallPlan(input = {}) {
  const kind = KINDS.includes(input.kind) ? input.kind : 'portable';
  const platform = input.platform || (kind === 'linux' ? 'linux' : 'win32');
  const appName = input.appName || '栖鸟桥';
  const exePath = String(input.exePath || '');
  const appDir = String(input.appDir || (exePath ? path.dirname(exePath) : ''));
  const userDataDir = String(input.userDataDir || '');
  const homeDir = String(input.homeDir || '');
  const removeData = input.removeData === true;
  const uninstallerPath = input.uninstallerPath || null;

  const targets = [];
  const commands = [];

  if (kind === 'installed') {
    targets.push(`程序文件（调用官方卸载程序：${uninstallerPath || path.join(appDir, 'Uninstall *.exe')}）`);
    targets.push('开机自启项（HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run）');
    targets.push('qiniao-bridge:// 协议注册（HKCU\\Software\\Classes\\qiniao-bridge）');
    commands.push({ action: 'run-uninstaller', path: uninstallerPath || path.join(appDir, 'Uninstall.exe'), args: ['/S'] });
    commands.push(clearAutostartCommand('win32', homeDir, appName));
    commands.push(clearProtocolCommand('win32', homeDir));
  } else if (kind === 'portable') {
    targets.push(`便携版程序文件（${exePath || '当前 exe'}）`);
    targets.push('开机自启项（HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run）');
    targets.push('qiniao-bridge:// 协议注册（HKCU\\Software\\Classes\\qiniao-bridge）');
    if (exePath) commands.push({ action: 'delete-file', path: exePath });
    commands.push(clearAutostartCommand('win32', homeDir, appName));
    commands.push(clearProtocolCommand('win32', homeDir));
  } else {
    // linux
    const safeDir = isLinuxAppDirSafe({
      appDir,
      homeDir,
      appDirHasAsar: input.appDirHasAsar === true,
    });
    const exeName = exePath ? path.basename(exePath) : 'qiniao-bridge';
    if (safeDir) {
      targets.push(`应用目录（${appDir}）`);
      if (exePath) commands.push({ action: 'delete-file', path: exePath });
      commands.push({ action: 'delete-tree', path: appDir });
    } else {
      targets.push(`程序文件（${exePath || path.join(appDir, exeName)}）`);
      targets.push('resources/、locales/、*.pak/*.so 等已知运行文件（安全模式：不整目录删除）');
      if (exePath) commands.push({ action: 'delete-file', path: exePath });
      for (const entry of linuxKnownEntries(appDir, exeName)) {
        if (entry.type === 'dir') {
          commands.push({ action: 'delete-tree', path: entry.path });
        } else {
          commands.push({ action: 'delete-file', path: entry.path });
        }
      }
      commands.push({
        action: 'delete-glob',
        dir: appDir,
        patterns: ['*.pak', '*.dat', '*.so', 'LICENSE*', 'vk_swiftshader*', 'snapshot_blob.bin'],
      });
    }
    targets.push(`开机自启文件（${linuxAutostartPath(homeDir)}）`);
    targets.push(`qiniao-bridge:// 协议注册（${path.join(linuxApplicationsDir(homeDir), LINUX_APP_DESKTOP_PATTERN)}）`);
    commands.push(clearAutostartCommand('linux', homeDir, appName));
    commands.push(clearProtocolCommand('linux', homeDir));
  }

  if (removeData && userDataDir) {
    targets.push(`本地配置与配对信息（${userDataDir}）`);
    commands.push({ action: 'delete-tree', path: userDataDir });
  }

  const detailLines = [
    '将清理：',
    ...targets.map((line) => `· ${line}`),
    '',
    removeData
      ? '本地配置与配对信息（含 agent token）将被删除，无法恢复。'
      : '本地配置与配对信息会保留；如需彻底清理，请勾选下方复选框。',
    '卸载过程中客户端会退出，稍后自动完成清理。',
  ];

  return {
    kind,
    targets,
    detail: detailLines.join('\n'),
    commands,
  };
}

// ---------------------------------------------------------------------------
// 清理脚本生成（纯函数；Windows 用 cmd，Linux 用 /bin/sh，绝不使用 PowerShell）
// ---------------------------------------------------------------------------

function quoteWin(value) {
  // cmd 里 % 需要转义成 %%；路径统一用双引号包住，避免空格/中文/括号问题。
  return `"${String(value == null ? '' : value).replace(/%/g, '%%')}"`;
}

function quoteSh(value) {
  // 双引号内转义 $ ` " \，路径按字面量处理；不使用单引号以便与字面量变量拼接。
  return `"${String(value == null ? '' : value).replace(/([\\$`"])/g, '\\$1')}"`;
}

function commandToWinLine(command) {
  switch (command.action) {
    case 'run-uninstaller': {
      const args = Array.isArray(command.args) ? command.args.map((arg) => String(arg)).join(' ') : '';
      return `${quoteWin(command.path)}${args ? ` ${args}` : ''}`;
    }
    case 'delete-file':
      return `del /f /q ${quoteWin(command.path)} >nul 2>nul`;
    case 'delete-tree':
      return `rmdir /s /q ${quoteWin(command.path)} >nul 2>nul`;
    case 'delete-glob': {
      const parts = (command.patterns || []).map((p) => `del /f /q "${String(command.dir).replace(/%/g, '%%')}\\${p}" >nul 2>nul`);
      return parts.join('\r\n');
    }
    case 'clear-autostart':
      return `reg delete ${quoteWin(command.key)} /v ${quoteWin(command.appName)} /f >nul 2>nul`;
    case 'clear-protocol':
      return `reg delete ${quoteWin(command.key)} /f >nul 2>nul`;
    default:
      return `rem unknown action: ${command.action}`;
  }
}

function commandToShLine(command) {
  switch (command.action) {
    case 'delete-file':
      return `rm -f ${quoteSh(command.path)} 2>/dev/null || true`;
    case 'delete-tree':
      return `rm -rf ${quoteSh(command.path)} 2>/dev/null || true`;
    case 'delete-glob': {
      const dir = quoteSh(command.dir);
      const parts = (command.patterns || []).map((p) => `rm -rf ${dir}/${p} 2>/dev/null || true`);
      return parts.join('\n');
    }
    case 'clear-autostart':
      return `rm -f ${quoteSh(command.path)} 2>/dev/null || true`;
    case 'clear-protocol-linux': {
      const dir = quoteSh(command.dir);
      return `rm -f ${dir}/${command.pattern || LINUX_APP_DESKTOP_PATTERN} 2>/dev/null || true`;
    }
    default:
      return `# unknown action: ${command.action}`;
  }
}

/**
 * 生成等待本进程退出后再执行的清理脚本。
 * @param {{plan:object, pid:number, platform?:string}} input
 * @returns {{file:string, content:string, platform:string}}
 */
function buildCleanupScript(input = {}) {
  const plan = input.plan || {};
  const pid = Number.isFinite(input.pid) ? Math.trunc(input.pid) : process.pid;
  const platform = input.platform || (plan.kind === 'linux' ? 'linux' : 'win32');
  const lines = [];

  if (platform === 'linux') {
    lines.push('#!/bin/sh');
    lines.push(`# 等待栖鸟桥主进程（PID ${pid}）退出后再清理，避免删到正在运行的程序。`);
    lines.push(`while kill -0 ${pid} 2>/dev/null; do sleep 0.5; done`);
    for (const command of plan.commands || []) {
      lines.push(commandToShLine(command));
    }
    lines.push('rm -f "$0" 2>/dev/null || true');
    lines.push('exit 0');
    lines.push('');
    return { file: 'qiniao-bridge-uninstall.sh', content: lines.join('\n'), platform };
  }

  lines.push('@echo off');
  lines.push('setlocal');
  lines.push(`rem 等待栖鸟桥主进程（PID ${pid}）退出后再清理，避免删到正在运行的程序。`);
  lines.push(':qn_wait');
  lines.push(`tasklist /FI "PID eq ${pid}" /NH 2>nul | findstr /C:" ${pid} " >nul`);
  lines.push('if not errorlevel 1 (');
  lines.push('  >nul ping -n 2 127.0.0.1');
  lines.push('  goto qn_wait');
  lines.push(')');
  for (const command of plan.commands || []) {
    lines.push(commandToWinLine(command));
  }
  lines.push('del "%~f0" >nul 2>nul');
  lines.push('exit /b 0');
  lines.push('');
  return { file: 'qiniao-bridge-uninstall.cmd', content: lines.join('\r\n'), platform };
}

module.exports = {
  PROTOCOL_REG_KEY,
  WINDOWS_RUN_KEY,
  LINUX_AUTOSTART_NAME,
  LINUX_APP_DESKTOP_PATTERN,
  KINDS,
  KIND_LABELS,
  kindLabel,
  detectInstallKind,
  findUninstaller,
  isLinuxAppDirSafe,
  linuxAutostartPath,
  linuxApplicationsDir,
  buildUninstallPlan,
  buildCleanupScript,
  quoteWin,
  quoteSh,
};