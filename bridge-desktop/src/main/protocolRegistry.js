'use strict';

/**
 * 协议注册：
 *   - 安装版：NSIS 安装时写注册表（build/installer.nsh），应用启动时再校验一次；
 *   - 绿色版（portable）：首次运行时写 HKCU\Software\Classes\qiniao-bridge；
 *   - 同时调用 app.setAsDefaultProtocolClient('qiniao-bridge')。
 *
 * 绿色版注意：electron-builder portable target 会把应用解压到临时目录，
 * process.execPath 指向临时副本（退出即失效），因此优先使用
 * PORTABLE_EXECUTABLE_FILE（portable 启动器设置的原始 exe 路径）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { app } = require('electron');

// qiniao-bridge 这一个 scheme 同时承载 pair 与 direct 两个动作（由 URL 的 host 区分），
// 现有注册已经覆盖整个 scheme，v1.4 的 direct 深链无需额外注册。
const REG_KEY = 'HKCU\\Software\\Classes\\qiniao-bridge';
const REG_KEY_PATH = 'Software\\Classes\\qiniao-bridge';

function execFileAsync(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 10000 }, (error, stdout, stderr) => {
      resolve({ ok: !error, error, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** 便携版真实 exe 路径（portable 目标会注入环境变量）。 */
function resolveExecutablePath() {
  const portable = process.env.PORTABLE_EXECUTABLE_FILE;
  if (portable && portable.trim()) return portable.trim();
  return process.execPath;
}

function escapeRegValue(value) {
  // .reg 文件里反斜杠与引号需要转义；值本身用双引号包裹。
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function ensureWindowsRegistry(exePath, logger) {
  const command = `"${exePath}" "%1"`;
  const query = await execFileAsync('reg.exe', ['query', `${REG_KEY}\\shell\\open\\command`, '/ve']);
  if (query.ok && query.stdout.includes(exePath)) {
    return { ok: true, changed: false };
  }

  const lines = [
    'Windows Registry Editor Version 5.00',
    '',
    `[HKEY_CURRENT_USER\\${REG_KEY_PATH}]`,
    '@="URL:qiniao-bridge Protocol"',
    '"URL Protocol"=""',
    '',
    `[HKEY_CURRENT_USER\\${REG_KEY_PATH}\\DefaultIcon]`,
    `@="${escapeRegValue(`"${exePath}",0`)}"`,
    '',
    `[HKEY_CURRENT_USER\\${REG_KEY_PATH}\\shell\\open\\command]`,
    `@="${escapeRegValue(command)}"`,
    '',
  ];
  const tmpFile = path.join(os.tmpdir(), `qiniao-bridge-${process.pid}-${Date.now()}.reg`);
  try {
    // UTF-16LE + BOM：兼容路径中出现中文等非 ASCII 字符。
    fs.writeFileSync(tmpFile, `\uFEFF${lines.join('\r\n')}`, 'utf16le');
    const imported = await execFileAsync('reg.exe', ['import', tmpFile]);
    if (!imported.ok) {
      logger?.warn?.('[bridge] 注册协议失败：', imported.stderr.trim() || imported.error?.message);
      return { ok: false, changed: false };
    }
    logger?.log?.('[bridge] 已注册 qiniao-bridge 协议 →', exePath);
    return { ok: true, changed: true };
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch (_) {
      /* ignore */
    }
  }
}

/**
 * 注册 qiniao-bridge:// 协议。
 * @param {{logger?:Console, allowDev?:boolean}} [options]
 */
async function registerProtocolClient(options = {}) {
  const logger = options.logger || console;
  const protocol = 'qiniao-bridge';

  if (!app.isPackaged) {
    if (process.env.QINIAO_BRIDGE_REGISTER_DEV !== '1') {
      return { ok: true, skipped: true, mode: 'dev' };
    }
    const exe = process.execPath;
    const script = path.resolve(process.argv[1] || '.');
    const ok = app.setAsDefaultProtocolClient(protocol, exe, [script]);
    return { ok, skipped: false, mode: 'dev' };
  }

  let ok = false;
  try {
    ok = app.setAsDefaultProtocolClient(protocol);
  } catch (err) {
    logger.warn?.('[bridge] setAsDefaultProtocolClient 失败：', err.message);
  }

  if (process.platform === 'win32') {
    const exePath = resolveExecutablePath();
    const registry = await ensureWindowsRegistry(exePath, logger);
    return { ok: ok || registry.ok, registry, mode: 'packaged', exePath };
  }
  return { ok, mode: 'packaged' };
}

module.exports = {
  REG_KEY,
  registerProtocolClient,
  resolveExecutablePath,
  ensureWindowsRegistry,
};