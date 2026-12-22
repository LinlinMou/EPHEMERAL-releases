'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');

const LINUX_DESKTOP_NAME = 'qiniao-bridge.desktop';

function linuxAutostartPath() {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, 'autostart', LINUX_DESKTOP_NAME);
}

/** Linux 下 Electron 的 setLoginItemSettings 不可用，写 XDG autostart .desktop。 */
function writeLinuxAutostart(enabled) {
  const file = linuxAutostartPath();
  if (!enabled) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return true;
  }
  const exe = process.execPath;
  const content = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=栖鸟桥`,
    'Comment=栖鸟桥 OneBot 转接客户端',
    `Exec="${exe}" --hidden`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return true;
}

/**
 * 设置开机自启：Windows/macOS 走 app.setLoginItemSettings（--hidden 静默启动到托盘）；
 * Linux 写 ~/.config/autostart/qiniao-bridge.desktop。
 */
function applyAutoLaunch(enabled) {
  const value = enabled === true;
  try {
    if (process.platform === 'linux') {
      writeLinuxAutostart(value);
      return { ok: true, enabled: value, method: 'autostart-file' };
    }
    app.setLoginItemSettings({
      openAtLogin: value,
      openAsHidden: true,
      path: process.execPath,
      args: ['--hidden'],
    });
    return { ok: true, enabled: value, method: 'login-item' };
  } catch (err) {
    return { ok: false, enabled: value, error: err && err.message ? err.message : String(err) };
  }
}

function readAutoLaunch(prefValue) {
  try {
    if (process.platform === 'linux') {
      return fs.existsSync(linuxAutostartPath());
    }
    return app.getLoginItemSettings().openAtLogin === true;
  } catch (_) {
    return prefValue === true;
  }
}

module.exports = {
  LINUX_DESKTOP_NAME,
  linuxAutostartPath,
  applyAutoLaunch,
  readAutoLaunch,
};