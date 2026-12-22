'use strict';

/**
 * 栖鸟桥桌面端自动更新（v1.3.0）。
 *
 * 职责边界：
 *   - src/main/update.js：纯函数 + 通用 http/https 下载（可 node --test）；
 *   - 本文件：Electron 侧编排（dialog、下载进度、spawn 安装、退出/重启）。
 *
 * 契约（docs/handoff/v76-client-update.md §3）：
 *   - 启动约 5 秒后检查一次 `GET {base}/api/site/bridge`，之后每 6 小时一次（unref）；
 *   - base 优先使用已配对平台地址，否则用默认站点 https://qiniao.us.ci；
 *   - 只提示「远端版本 > 当前版本」；「取消」只在本次启动隐藏，「跳过」持久化到 store；
 *   - 失败必须写日志 + 原生可读提示，不静默。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, dialog, shell } = require('electron');

const update = require('./update');
const { VERSION } = require('./paths');
const protocol = require('../shared/protocol');
const { isLinuxAppDirSafe } = require('./uninstall');

const START_DELAY_MS = 5000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 10000;
const DOWNLOAD_TIMEOUT_MS = 120000;

function errorMessage(err) {
  if (!err) return '未知错误';
  return err.message ? String(err.message) : String(err);
}

/**
 * @param {{
 *   store: object,
 *   accelerator?: object|null,
 *   addLog: (level:string, message:string) => void,
 *   getWindow: () => object|null,
 *   quit: () => void,
 *   getExePath?: () => string,
 *   getVersion?: () => string,
 *   getPlatform?: () => string,
 *   baseUrl?: string,
 *   smoke?: boolean,
 *   appImpl?: object,
 *   dialogImpl?: object,
 *   shellImpl?: object,
 *   spawnImpl?: Function,
 *   setTimeoutImpl?: Function,
 *   setIntervalImpl?: Function,
 *   clearTimeoutImpl?: Function,
 *   clearIntervalImpl?: Function,
 * }} options
 */
function createUpdater(options = {}) {
  const store = options.store;
  const accelerator = options.accelerator || null;
  const addLog = typeof options.addLog === 'function' ? options.addLog : (level, message) => {
    console.log(`[bridge][${level}] ${message}`);
  };
  const getWindow = typeof options.getWindow === 'function' ? options.getWindow : () => null;
  const quit = typeof options.quit === 'function' ? options.quit : () => app.quit();
  const getExePath = typeof options.getExePath === 'function'
    ? options.getExePath
    : () => process.execPath;
  const getVersion = typeof options.getVersion === 'function' ? options.getVersion : () => VERSION;
  const getPlatform = typeof options.getPlatform === 'function'
    ? options.getPlatform
    : () => process.platform;
  const baseUrl = options.baseUrl || protocol.DEFAULT_BASE;
  const smoke = options.smoke === true;
  const appImpl = options.appImpl || app;
  const dialogImpl = options.dialogImpl || dialog;
  const shellImpl = options.shellImpl || shell;
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const setTimeoutImpl = options.setTimeoutImpl || setTimeout;
  const setIntervalImpl = options.setIntervalImpl || setInterval;
  const clearTimeoutImpl = options.clearTimeoutImpl || clearTimeout;
  const clearIntervalImpl = options.clearIntervalImpl || clearInterval;

  /** 本次启动内被「取消」隐藏的版本 */
  const hiddenVersions = new Set();
  let startTimer = null;
  let intervalTimer = null;
  let busy = false;
  let started = false;

  function showWindowProgress(value) {
    const win = getWindow();
    if (!win || typeof win.isDestroyed === 'function' && win.isDestroyed()) return;
    try {
      win.setProgressBar(value);
    } catch (_) {
      /* 任务栏进度条不可用（部分 Linux 桌面）不影响下载 */
    }
  }

  function showBox(boxOptions) {
    const win = getWindow();
    if (win && !(typeof win.isDestroyed === 'function' && win.isDestroyed())) {
      return dialogImpl.showMessageBox(win, boxOptions);
    }
    return dialogImpl.showMessageBox(boxOptions);
  }

  async function showErrorBox(message, detail) {
    addLog('error', detail ? `${message}（${detail}）` : message);
    try {
      await showBox({
        type: 'error',
        title: '自动更新失败',
        message,
        detail: detail || '可以稍后重试，或到站点下载页手动安装。',
        buttons: ['知道了'],
        defaultId: 0,
        noLink: true,
      });
    } catch (_) {
      /* 连原生弹窗都失败时日志已经留下 */
    }
  }

  function currentBase() {
    try {
      const pair = store && typeof store.getPairing === 'function' ? store.getPairing() : null;
      const raw = pair && pair.base ? String(pair.base) : String(baseUrl || protocol.DEFAULT_BASE);
      const parsed = new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return protocol.DEFAULT_BASE;
      return raw.replace(/\/+$/, '');
    } catch (_) {
      return protocol.DEFAULT_BASE;
    }
  }

  /** CF 优选已生效时给请求带上 Agent / lookup；否则系统 DNS。 */
  function accelOptions() {
    if (!accelerator) return {};
    try {
      const status = typeof accelerator.status === 'function' ? accelerator.status() : null;
      if (!status || status.state !== 'applied' || !status.ip) return {};
      return {
        agent: accelerator.getAgent(),
        lookup: accelerator.getLookup(),
      };
    } catch (_) {
      return {};
    }
  }

  async function checkNow({ reason = 'timer' } = {}) {
    if (smoke) return { ok: false, reason: 'smoke' };
    if (busy) return { ok: false, reason: 'busy' };
    if (!appImpl.isPackaged) {
      addLog('info', '开发模式（未打包）：跳过自动更新检查');
      return { ok: false, reason: 'dev' };
    }
    busy = true;
    try {
      const base = currentBase();
      let payload;
      try {
        const result = await update.fetchJson(`${base}/api/site/bridge`, {
          timeoutMs: CHECK_TIMEOUT_MS,
          ...accelOptions(),
        });
        payload = result.data;
      } catch (err) {
        // 检查失败静默重试：只在日志里留痕，不打扰用户
        addLog('warn', `检查更新失败（下次再试）：${errorMessage(err).slice(0, 160)}`);
        return { ok: false, error: errorMessage(err) };
      }

      const plan = update.buildUpdatePlan({
        payload,
        platform: getPlatform(),
        currentVersion: getVersion(),
        skippedVersion: store && typeof store.getSkipUpdateVersion === 'function'
          ? store.getSkipUpdateVersion()
          : '',
        sessionHiddenVersions: [...hiddenVersions],
      });

      if (plan.status !== 'available') {
        if (plan.status === 'skipped') {
          addLog('info', `更新检查：${plan.remoteVersion} 已被跳过，不再提示`);
        } else if (plan.status === 'up-to-date') {
          addLog('info', `更新检查：已是最新版本（${plan.currentVersion}）`);
        } else {
          addLog('info', '更新检查：站点没有为当前平台配置可用的新版本');
        }
        return { ok: true, ...plan };
      }

      addLog('info', `发现新版本 ${plan.remoteVersion}（当前 ${plan.currentVersion}）`);
      const result = await showBox(update.buildUpdateDialog(plan));
      const response = Number(result && result.response);
      if (response === 1) {
        hiddenVersions.add(plan.remoteVersion);
        addLog('info', `已取消更新 ${plan.remoteVersion}（本次启动不再提示）`);
        return { ok: true, action: 'cancel', plan };
      }
      if (response === 2) {
        hiddenVersions.add(plan.remoteVersion);
        if (store && typeof store.setSkipUpdateVersion === 'function') {
          store.setSkipUpdateVersion(plan.remoteVersion);
        }
        addLog('info', `已跳过版本 ${plan.remoteVersion}，之后不再提示`);
        return { ok: true, action: 'skip', plan };
      }

      await downloadAndInstall(plan);
      return { ok: true, action: 'update', plan };
    } finally {
      busy = false;
    }
  }

  async function downloadAndInstall(plan) {
    const strategy = update.installStrategy({ platform: getPlatform(), url: plan.link.url });
    if (!strategy) {
      await showErrorBox(
        '这个安装包格式暂不支持自动更新',
        `平台 ${update.platformKey(getPlatform())}，地址：${plan.link.url}\n请到站点下载页手动选择对应安装包。`,
      );
      return;
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniao-bridge-update-'));
    const extension = strategy === 'exe' ? '.exe' : strategy === 'deb' ? '.deb' : '.tar.gz';
    const fileName = update.fileNameFromUrl(
      plan.link.url,
      `qiniao-bridge-${plan.remoteVersion}${extension}`,
    );
    const filePath = path.join(workDir, fileName);

    addLog('info', `开始下载 ${plan.remoteVersion}：${filePath}`);
    showWindowProgress(0.01);
    try {
      const downloaded = await update.downloadUpdateFile(plan.link.url, {
        filePath,
        size: plan.link.size,
        sha256: plan.link.sha256,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        ...accelOptions(),
        onProgress: (ratio) => {
          showWindowProgress(Math.max(0.01, Math.min(1, Number(ratio) || 0)));
        },
      });
      showWindowProgress(-1);
      addLog(
        'info',
        `下载完成并通过校验：${update.formatBytes(downloaded.bytes)}`
          + (plan.link.sha256 ? '（SHA-256 一致）' : '（站点未提供 SHA-256）'),
      );

      if (strategy === 'exe') await installWindows(filePath, plan);
      else if (strategy === 'deb') await installDeb(filePath, plan);
      else await installTar(filePath, plan, workDir);
    } catch (err) {
      showWindowProgress(-1);
      const message = errorMessage(err);
      await showErrorBox(
        `自动更新没有完成：${message}`,
        `下载地址：${plan.link.url}\n临时文件：${filePath}\n可以稍后重试，或到站点下载页手动安装。`,
      );
    }
  }

  /** Windows：静默安装器启动后退出当前进程（安装器负责替换并重新启动）。 */
  async function installWindows(filePath, plan) {
    addLog('info', '正在启动静默安装程序，栖鸟桥即将退出');
    const child = spawnImpl(filePath, ['/S'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      let settled = false;
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        resolve();
      });
    });
    child.unref();
    addLog('info', `安装程序已启动（v${plan.remoteVersion}），正在退出；安装完成后会自动重新打开`);
    // 让安装器先拿到进程句柄，再退出；安装器负责替换文件并重新启动。
    setTimeoutImpl(() => quit(), 900);
  }

  /** Linux .deb：交给系统安装器（xdg-open），提示用户完成后重新打开。 */
  async function installDeb(filePath, plan) {
    let opened = false;
    try {
      const child = spawnImpl('xdg-open', [filePath], {
        detached: true,
        stdio: 'ignore',
      });
      child.once('error', () => {});
      child.unref();
      opened = true;
    } catch (_) {
      opened = false;
    }
    addLog(
      opened ? 'info' : 'warn',
      opened ? '已调用系统安装器打开 .deb 安装包' : '无法调用 xdg-open，请手动打开 .deb 安装包',
    );

    let response = 1;
    try {
      const result = await showBox({
        type: 'info',
        title: '更新已下载',
        message: `已下载 v${plan.remoteVersion} 的 .deb 安装包`,
        detail: opened
          ? '已尝试用系统安装器打开。完成安装后请重新打开栖鸟桥。'
          : '当前系统没有可用的 xdg-open，请打开所在文件夹手动安装，完成后重新打开栖鸟桥。',
        buttons: ['打开所在文件夹', '知道了'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      response = Number(result && result.response);
    } catch (_) {
      /* ignore */
    }
    if (response === 0) {
      try {
        shellImpl.showItemInFolder(filePath);
      } catch (_) {
        /* ignore */
      }
    }
  }

  /** Linux .tar.gz：退出后覆盖当前目录并重启；权限不足退回收起目录 + 手动提示。 */
  async function installTar(filePath, plan, workDir) {
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniao-bridge-extract-'));
    addLog('info', '正在解压更新包');
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawnImpl('tar', ['-xzf', filePath, '-C', extractDir], {
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once('error', reject);
      child.once('close', (code) => resolve(code));
    });
    if (exitCode !== 0) {
      throw new Error(`解压失败（tar 退出码 ${exitCode}）`);
    }

    // electron-builder 的 tar.gz 根目录就是应用目录；有些打包机多包一层同名目录
    let srcDir = extractDir;
    const exeName = path.basename(getExePath());
    if (!fs.existsSync(path.join(srcDir, exeName))) {
      const entries = fs.readdirSync(extractDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory());
      if (entries.length === 1) srcDir = path.join(extractDir, entries[0].name);
    }
    if (!fs.existsSync(path.join(srcDir, exeName))) {
      await tarManualFallback(filePath, '解压后的目录里没有找到程序入口');
      return;
    }

    const appDir = path.dirname(getExePath());
    const appDirHasAsar = fs.existsSync(path.join(appDir, 'resources', 'app.asar'));
    if (!appImpl.isPackaged || !isLinuxAppDirSafe({
      homeDir: os.homedir(),
      appDir,
      appDirHasAsar,
    })) {
      await tarManualFallback(filePath, '当前运行目录不是可安全覆盖的安装目录');
      return;
    }
    try {
      await fs.promises.access(appDir, fs.constants.W_OK);
    } catch (_) {
      await tarManualFallback(filePath, '当前安装目录没有写入权限');
      return;
    }

    let script;
    try {
      script = update.buildLinuxSwapScript({
        pid: process.pid,
        srcDir,
        destDir: appDir,
        exeName,
      });
    } catch (err) {
      await tarManualFallback(filePath, errorMessage(err));
      return;
    }

    const scriptFile = path.join(workDir, 'qiniao-bridge-update.sh');
    fs.writeFileSync(scriptFile, script, { encoding: 'utf8', mode: 0o700 });
    try {
      fs.chmodSync(scriptFile, 0o700);
    } catch (_) {
      /* ignore */
    }
    addLog('info', `已安排退出后覆盖 ${appDir} 并重启`);
    const child = spawnImpl('/bin/sh', [scriptFile], {
      detached: true,
      stdio: 'ignore',
    });
    child.once('error', (err) => {
      addLog('error', `更新脚本启动失败：${errorMessage(err)}`);
    });
    child.unref();
    setTimeoutImpl(() => quit(), 900);
  }

  async function tarManualFallback(filePath, reason) {
    addLog('warn', `无法自动替换程序目录：${reason}；安装包已下载到 ${filePath}`);
    let response = 1;
    try {
      const result = await showBox({
        type: 'warning',
        title: '更新已下载',
        message: '需要手动完成更新',
        detail: `${reason}。\n\n安装包已下载到：${filePath}\n请解压后覆盖当前栖鸟桥目录，然后重新打开。`,
        buttons: ['打开所在文件夹', '知道了'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      response = Number(result && result.response);
    } catch (_) {
      /* ignore */
    }
    if (response === 0) {
      try {
        shellImpl.showItemInFolder(filePath);
      } catch (_) {
        /* ignore */
      }
    }
  }

  function start() {
    if (started) return;
    started = true;
    if (smoke) return;
    startTimer = setTimeoutImpl(() => {
      checkNow({ reason: 'startup' }).catch((err) => {
        addLog('warn', `启动更新检查异常：${errorMessage(err).slice(0, 160)}`);
      });
    }, START_DELAY_MS);
    if (startTimer && typeof startTimer.unref === 'function') startTimer.unref();

    intervalTimer = setIntervalImpl(() => {
      checkNow({ reason: 'interval' }).catch((err) => {
        addLog('warn', `定时更新检查异常：${errorMessage(err).slice(0, 160)}`);
      });
    }, CHECK_INTERVAL_MS);
    if (intervalTimer && typeof intervalTimer.unref === 'function') intervalTimer.unref();
  }

  function stop() {
    started = false;
    if (startTimer) clearTimeoutImpl(startTimer);
    if (intervalTimer) clearIntervalImpl(intervalTimer);
    startTimer = null;
    intervalTimer = null;
  }

  return {
    start,
    stop,
    checkNow,
    // 供测试/排查：当前会话已隐藏的版本
    hiddenVersions,
  };
}

module.exports = {
  START_DELAY_MS,
  CHECK_INTERVAL_MS,
  createUpdater,
};