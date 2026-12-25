'use strict';

/**
 * Windows 任务栏身份（图标 / 右键名称 / 重启命令）设置。
 *
 * 背景：任务栏按钮的名称与图标来自 Explorer 对 AppUserModelID（AUMID）的解析；
 * 若旧快捷方式或缓存把同一 AUMID 指向 Electron 运行时，任务栏会显示 Electron
 * 默认图标与名称。BrowserWindow.setAppDetails() 可以把窗口级身份显式写回任务栏，
 * 不依赖快捷方式解析（与聊天端 taskbarIdentity.js 的窗口级修复保持一致）。
 *
 * 不直接 require('electron')，便于用 node:test 做无 Electron 单测。
 */

/** 按 Windows 命令行规则给单个参数加引号（只处理路径/简单参数）。 */
function quoteWindowsArgument(value) {
  const text = String(value);
  if (text.length > 0 && !/[\s"]/.test(text)) return text;
  let quoted = '"';
  let backslashes = 0;
  for (const char of text) {
    if (char === '\\') {
      backslashes += 1;
      continue;
    }
    if (char === '"') {
      quoted += `${'\\'.repeat(backslashes * 2 + 1)}"`;
      backslashes = 0;
      continue;
    }
    quoted += `${'\\'.repeat(backslashes)}${char}`;
    backslashes = 0;
  }
  quoted += `${'\\'.repeat(backslashes * 2)}"`;
  return quoted;
}

function buildWindowsRelaunchCommand(executable, args = []) {
  const parts = [executable, ...(Array.isArray(args) ? args : [])]
    .filter((part) => part !== undefined && part !== null && part !== '')
    .map(quoteWindowsArgument);
  return parts.join(' ');
}

function buildAppDetails({
  appId,
  displayName,
  iconPath,
  executable,
  args = [],
} = {}) {
  const details = {
    appId,
    relaunchCommand: buildWindowsRelaunchCommand(executable, args),
    relaunchDisplayName: displayName,
  };
  if (iconPath) {
    details.appIconPath = iconPath;
    details.appIconIndex = 0;
  }
  return details;
}

/**
 * 把窗口的任务栏身份显式设为应用自己的名称与图标。
 * 需要在 BrowserWindow 创建后、show 之前调用；调用方负责 try/catch，
 * 设置失败不能影响窗口创建与启动。
 */
function applyWindowTaskbarIdentity(win, {
  appId,
  displayName,
  iconPath,
  executable,
  args = [],
  platform = process.platform,
  supported = true,
} = {}) {
  if (platform !== 'win32' || !supported) return false;
  if (!win || typeof win.setAppDetails !== 'function') return false;
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return false;
  if (!appId || !executable) return false;
  win.setAppDetails(buildAppDetails({
    appId,
    displayName,
    iconPath,
    executable,
    args,
  }));
  return true;
}

module.exports = {
  quoteWindowsArgument,
  buildWindowsRelaunchCommand,
  buildAppDetails,
  applyWindowTaskbarIdentity,
};
