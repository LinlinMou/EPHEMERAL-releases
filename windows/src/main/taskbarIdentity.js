'use strict';

/**
 * Windows 任务栏身份（图标 / 右键名称）修复。
 *
 * 背景：
 *   - 任务栏按钮的名称与图标来自 Explorer 对 AppUserModelID（AUMID）的解析；
 *   - 若 Start Menu / 任务栏固定项里残留了同 AUMID 的 Electron 开发快捷方式
 *     （典型：测试旧版运行时留下的 `Electron.lnk`），Explorer 会把本应用显示成
 *     “Electron” + Electron 默认图标，即使 exe 自身已嵌入正确图标；
 *   - BrowserWindow.setAppDetails() 可以把窗口级身份（名称、图标、重启命令）
 *     显式写回任务栏，不依赖快捷方式解析，作为第一道防线。
 *
 * 本模块不直接 require('electron')，便于用 node:test 做无 Electron 单测。
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MAX_SCAN_DEPTH = 6;
const SHORTCUT_EXT = '.lnk';

function stripWrappingQuotes(value) {
  const text = String(value);
  return text.length >= 2 && text.startsWith('"') && text.endsWith('"')
    ? text.slice(1, -1)
    : text;
}

function normalizeWindowsPath(value) {
  if (typeof value !== 'string') return '';
  const text = stripWrappingQuotes(value.trim());
  if (!text) return '';
  try {
    return path.win32.resolve(text).replace(/[\\/]+$/, '').toLowerCase();
  } catch (_) {
    return '';
  }
}

function isElectronRuntimeTarget(value) {
  const normalized = normalizeWindowsPath(value);
  if (!normalized) return false;
  return /^electron(?:\.exe)?$/i.test(path.win32.basename(normalized));
}

function sameWindowsPath(left, right) {
  const a = normalizeWindowsPath(left);
  return Boolean(a) && a === normalizeWindowsPath(right);
}

/**
 * 只有“同 AUMID + 指向别的 electron 运行时”的快捷方式才会抢走本应用的任务栏身份。
 *
 * 不处理指向旧安装目录的 `栖鸟.exe` 快捷方式：那属于正常的旧版本/旧路径残留，
 * 名称和图标仍然正确，删除它反而可能让用户丢失旧入口。
 */
function isConflictingElectronShortcut(shortcut, { appId, currentExe } = {}) {
  if (!shortcut || typeof shortcut !== 'object') return false;
  const shortcutAppId = String(shortcut.appUserModelId || '');
  if (!appId || shortcutAppId !== String(appId)) return false;
  if (!shortcut.target) return false;
  if (sameWindowsPath(shortcut.target, currentExe)) return false;
  return isElectronRuntimeTarget(shortcut.target);
}

function listShortcutFiles(roots, { fsModule = fs, maxDepth = DEFAULT_MAX_SCAN_DEPTH } = {}) {
  const out = [];
  const seen = new Set();
  const walk = (dir, depth) => {
    if (!dir || depth > maxDepth) return;
    let entries;
    try {
      entries = fsModule.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(SHORTCUT_EXT)) {
        const key = full.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(full);
      }
    }
  };
  for (const root of roots || []) walk(root, 0);
  return out.sort((a, b) => a.localeCompare(b, 'en'));
}

function uniqueQuarantinePath(dir, file, now) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const base = path.basename(file, path.extname(file)).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '_');
  let counter = 0;
  for (;;) {
    const suffix = counter === 0 ? '' : `-${counter}`;
    const candidate = path.join(dir, `${stamp}-${base}${suffix}.lnk`);
    if (!fs.existsSync(candidate)) return candidate;
    counter += 1;
  }
}

function quarantineShortcut(file, quarantineDir, { fsModule = fs, now = new Date() } = {}) {
  fsModule.mkdirSync(quarantineDir, { recursive: true });
  const destination = uniqueQuarantinePath(quarantineDir, file, now);
  try {
    fsModule.renameSync(file, destination);
  } catch (renameErr) {
    try {
      fsModule.copyFileSync(file, destination);
      fsModule.unlinkSync(file);
    } catch (copyErr) {
      try {
        if (fsModule.existsSync(destination)) fsModule.unlinkSync(destination);
      } catch (_) { /* ignore cleanup failure */ }
      throw copyErr || renameErr;
    }
  }
  return destination;
}

/**
 * 扫描并隔离与本应用 AUMID 冲突的 Electron 开发快捷方式。
 * 返回结构化结果，调用方负责记录日志；单个快捷方式失败不影响启动。
 */
function repairWindowsTaskbarIdentity({
  appId,
  currentExe,
  shortcutRoots = [],
  quarantineDir,
  shell,
  fsModule = fs,
  platform = process.platform,
  supported = true,
  maxDepth = DEFAULT_MAX_SCAN_DEPTH,
  now = () => new Date(),
} = {}) {
  const result = {
    skipped: false,
    scanned: 0,
    kept: 0,
    unreadable: 0,
    quarantined: [],
    errors: [],
  };
  if (platform !== 'win32' || !supported) {
    result.skipped = true;
    result.reason = 'unsupported-platform';
    return result;
  }
  if (!appId || !currentExe || !quarantineDir || !shell || typeof shell.readShortcutLink !== 'function') {
    result.skipped = true;
    result.reason = 'missing-config';
    return result;
  }

  for (const file of listShortcutFiles(shortcutRoots, { fsModule, maxDepth })) {
    result.scanned += 1;
    let shortcut;
    try {
      shortcut = shell.readShortcutLink(file);
    } catch (_) {
      result.unreadable += 1;
      continue;
    }
    if (!isConflictingElectronShortcut(shortcut, { appId, currentExe })) {
      result.kept += 1;
      continue;
    }
    try {
      const to = quarantineShortcut(file, quarantineDir, { fsModule, now: now() });
      result.quarantined.push({
        from: file,
        to,
        target: shortcut.target,
        appUserModelId: shortcut.appUserModelId,
      });
    } catch (err) {
      result.errors.push({ file, message: err && err.message ? err.message : String(err) });
    }
  }
  return result;
}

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
 * 需要在 BrowserWindow 创建后、show 之前调用。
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

/**
 * 任务栏“重启/固定”命令使用的 exe。
 * electron-builder portable 在临时目录解压运行，process.execPath 指向临时副本；
 * 必须优先使用 PORTABLE_EXECUTABLE_FILE（原始单文件 exe），否则固定到任务栏后失效。
 */
function resolveRelaunchExecutable({ env = process.env, execPath = process.execPath } = {}) {
  const portable = env && typeof env.PORTABLE_EXECUTABLE_FILE === 'string'
    ? env.PORTABLE_EXECUTABLE_FILE.trim()
    : '';
  return portable || execPath;
}

function windowsStartMenuProgramsDir(appData) {
  return appData ? path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : '';
}

function windowsPinnedTaskbarDir(appData) {
  return appData
    ? path.join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar')
    : '';
}

/**
 * 本机所有可能注册本应用 AUMID 的快捷方式目录（当前用户 + 所有用户）。
 * 只用于只读扫描/隔离冲突项，不会创建或覆盖正常快捷方式。
 */
function windowsTaskbarShortcutRoots({ appData, programData } = {}) {
  const roots = [];
  const userPrograms = windowsStartMenuProgramsDir(appData);
  const userPinned = windowsPinnedTaskbarDir(appData);
  if (userPrograms) roots.push(userPrograms);
  if (userPinned) roots.push(userPinned);
  if (programData) {
    const commonPrograms = windowsStartMenuProgramsDir(programData);
    if (commonPrograms) roots.push(commonPrograms);
  }
  return Array.from(new Set(roots));
}

module.exports = {
  DEFAULT_MAX_SCAN_DEPTH,
  normalizeWindowsPath,
  isElectronRuntimeTarget,
  sameWindowsPath,
  isConflictingElectronShortcut,
  listShortcutFiles,
  quarantineShortcut,
  repairWindowsTaskbarIdentity,
  quoteWindowsArgument,
  buildWindowsRelaunchCommand,
  buildAppDetails,
  applyWindowTaskbarIdentity,
  resolveRelaunchExecutable,
  windowsStartMenuProgramsDir,
  windowsPinnedTaskbarDir,
  windowsTaskbarShortcutRoots,
};
