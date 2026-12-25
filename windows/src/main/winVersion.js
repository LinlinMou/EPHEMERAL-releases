'use strict';

const os = require('node:os');

/**
 * Windows 版本能力判断。
 *
 * Electron Legacy 44 在 Windows XP SP3 上可启动，但 AUMID
 * (`app.setAppUserModelId`) 与任务栏 overlay (`BrowserWindow.setOverlayIcon`)
 * 是 Windows 7 才有的能力；XP 上调用可能无效或报错，必须在调用点之前守卫。
 *
 * `os.release()` 在 Windows 上返回内核版本：
 *   XP SP3 → 5.1.2600；Vista → 6.0；Win7 → 6.1；Win8 → 6.2；Win8.1 → 6.3；Win10/11 → 10.0。
 */
function parseWindowsRelease(release) {
  if (typeof release !== 'string') return null;
  const match = /^(\d+)\.(\d+)(?:\.|$)/.exec(release.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
  return { major, minor };
}

function isWindows7OrLater(release = os.release()) {
  const version = parseWindowsRelease(release);
  if (!version) return false;
  return version.major > 6 || (version.major === 6 && version.minor >= 1);
}

/** 当前进程是否运行在支持 Windows 7+ 桌面 API 的环境。 */
function supportsWindows7Apis({ platform = process.platform, release = os.release() } = {}) {
  return platform === 'win32' && isWindows7OrLater(release);
}

module.exports = {
  parseWindowsRelease,
  isWindows7OrLater,
  supportsWindows7Apis,
};
