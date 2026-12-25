'use strict';

/**
 * 站点刷新询问 + 客户端自动更新（Windows 聊天端）。
 *
 * 两部分：
 *   1) 站点更新：网页 main.js 检测到 `/healthz` 的 build 变化后派发可取消事件，
 *      注入脚本转给主进程；这里决定「静默刷新 / 询问用户」，并持久化「不再询问」。
 *   2) 客户端更新：注入脚本把 `/api/site/download` 的 JSON 交上来；这里按本平台
 *      与客户端 edition（标准版 / 经典版）取链接、用 `app.getVersion()` 比较版本，弹「更新 / 取消 / 跳过本次更新」，
 *      更新时用应用 Session 下载到临时目录，校验 size/sha256 后再静默安装。
 *
 * 约束：
 *   - 页面内容一律视为不可信，链接/版本/大小都先过 update-core 清洗；
 *   - 失败必须给可读中文提示，不静默；临时文件失败即删，成功才留给安装器；
 *   - 下载使用 Electron 的会话网络栈（ses.fetch，回退 net.request），
 *     自动跟随重定向、带总超时与任务栏进度条。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { app, BrowserWindow, dialog, net, shell } = require('electron');

const {
  cleanText,
  classifyLinkKind,
  pickLinkForPlatform,
  sanitizeUpdatePayload,
  shouldOfferUpdate,
  getUpdatePromptOptions,
  getUpdateResponseAction,
  isWindowsPlatform,
} = require('./update-core');
const { APP_NAME, UPDATE_PLATFORM, EDITION } = require('./constants');

const PLATFORM = UPDATE_PLATFORM;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const PROGRESS_UPDATE_INTERVAL_MS = 120;
const UPDATE_TEMP_DIR = 'qiniao-updates';

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB'];
  let size = value / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size.toFixed(size >= 100 ? 0 : 1)} ${units[index]}`;
}

function createAbortError() {
  const err = new Error('下载超时');
  err.name = 'AbortError';
  return err;
}

/** 把 Error 翻成用户能看懂的中文（不含内部堆栈/URL） */
function readableError(err) {
  const message = err && err.message ? String(err.message) : '未知错误';
  if (err && err.name === 'AbortError') return '下载超时：网络太慢或安装包太大，请稍后重试。';
  if (/ENOSPC/i.test(message)) return '磁盘空间不足，无法保存安装包。请清理磁盘后重试。';
  if (/EACCES|EPERM/i.test(message)) return '没有写入权限，无法保存或安装更新。请检查安装目录权限后重试。';
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network/i.test(message)) {
    return '网络连接中断，下载安装包失败，请稍后重试。';
  }
  return message;
}

/* ========================================================================== *
 * 一、站点更新（build 变化 → 询问是否刷新）
 * ========================================================================== */

function createSiteUpdateController({ getMainWindow, getStore, syncSiteAssets, showMessageBox, logger = console }) {
  let dialogOpen = false;
  /** 已经处理过的 build：同一次更新只弹一次（不论用户点是/否/不再询问） */
  let lastBuild = '';

  async function reload(buildAssetsPromise) {
    await buildAssetsPromise;
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return;
    try {
      logger.log('[qiniao] 站点已更新，忽略缓存重新加载', { build: lastBuild });
      win.webContents.reloadIgnoringCache();
    } catch (err) {
      logger.warn('[qiniao] 刷新页面失败：', err && err.message);
    }
  }

  async function handle(rawDetail) {
    const detail = rawDetail && typeof rawDetail === 'object' ? rawDetail : {};
    const build = cleanText(detail.build, 80);
    if (!build) return;
    // 弹窗未关闭时收到重复事件直接忽略；同一个 build 也只处理一次。
    if (dialogOpen || build === lastBuild) {
      logger.log('[qiniao] 忽略重复的站点更新事件', { build, dialogOpen, lastBuild });
      return;
    }

    const store = getStore();
    if (!store) return;

    // 收到更新提示就开始同步；用户选择立即刷新时等待同步结束。
    const buildAssetsPromise = typeof syncSiteAssets === 'function'
      ? Promise.resolve().then(() => syncSiteAssets(detail)).then((result) => {
        if (result && result.ok === false) {
          logger.warn('[qiniao] 站点资源同步未完成，将使用已有缓存或内嵌资源', result.reason || 'unknown');
        }
        return result;
      }).catch((err) => {
        logger.warn('[qiniao] 站点资源同步失败，将使用已有缓存或内嵌资源：', err && err.message);
        return null;
      })
      : Promise.resolve();

    if (store.getSiteUpdatePolicy() === 'auto') {
      lastBuild = build;
      await reload(buildAssetsPromise);
      return;
    }

    dialogOpen = true;
    try {
      const win = getMainWindow();
      const options = {
        type: 'question',
        title: '站点已更新',
        message: '站点已更新',
        detail: '是否立即刷新页面？勾选「不再提醒」后，后续站点更新将自动刷新。',
        buttons: ['立即刷新', '稍后'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        checkboxLabel: '不再提醒',
        checkboxChecked: false,
      };
      const result = showMessageBox
        ? await showMessageBox(win, options)
        : (win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options));
      lastBuild = build;
      if (result && result.checkboxChecked) store.setSiteUpdatePolicy('auto');
      if (result && result.response === 0) await reload(buildAssetsPromise);
      logger.log('[qiniao] 站点更新询问结果', {
        build,
        response: result && result.response,
        remind: Boolean(result && result.checkboxChecked),
      });
    } finally {
      dialogOpen = false;
    }
  }

  return { handle };
}

/* ========================================================================== *
 * 二、客户端更新（下载 → 校验 → 安装）
 * ========================================================================== */

const PROGRESS_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>正在更新${APP_NAME}</title>
<style>
  :root { color-scheme: dark; }
  html, body { margin: 0; height: 100%; background: #0a0b0c; color: #e8eadf;
    font: 14px/1.5 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
  .box { box-sizing: border-box; height: 100%; padding: 20px 22px;
    display: flex; flex-direction: column; gap: 10px; border: 1px solid #2a2f26; }
  .title { font-size: 15px; font-weight: 600; letter-spacing: .02em; }
  .ver { font-size: 12px; color: #8d9684; }
  .track { height: 8px; border-radius: 999px; background: #1b1f19; overflow: hidden; }
  .bar { width: 0; height: 100%; background: #b7d47f; transition: width .18s linear; }
  .status { font-size: 12px; color: #aab2a0; overflow-wrap: anywhere; }
</style></head>
<body><div class="box">
  <div class="title">正在下载更新</div>
  <div class="ver" id="ver"></div>
  <div class="track"><div class="bar" id="bar"></div></div>
  <div class="status" id="status">准备中…</div>
</div>
<script>
  window.__qnProgress = function (percent, status) {
    var bar = document.getElementById('bar');
    var text = document.getElementById('status');
    var pct = typeof percent === 'number' && isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0;
    if (bar) bar.style.width = pct + '%';
    if (text && typeof status === 'string') text.textContent = status;
  };
</script></body></html>`;

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
  if (!key) return '';
  const value = headers[key];
  return Array.isArray(value) ? String(value[0] || '') : String(value == null ? '' : value);
}

/** 用应用 Session 发请求：优先 ses.fetch（遵循会话代理），否则回退 net.request。 */
async function requestUpdateFile(ses, url, signal) {
  if (typeof ses.fetch === 'function') {
    return ses.fetch(url, {
      method: 'GET',
      redirect: 'follow',
      cache: 'no-store',
      headers: { Accept: 'application/octet-stream' },
      signal,
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const request = net.request({ url, session: ses, redirect: 'follow' });
    const onAbort = () => {
      if (settled) return;
      settled = true;
      try { request.abort(); } catch (_) { /* ignore */ }
      reject(createAbortError());
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    request.on('response', (response) => {
      if (settled) {
        try { response.resume(); } catch (_) { /* ignore */ }
        return;
      }
      settled = true;
      const ok = response.statusCode >= 200 && response.statusCode < 300;
      resolve({
        ok,
        status: response.statusCode,
        headers: response.headers,
        body: Readable.toWeb(response),
      });
    });
    request.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    request.end();
  });
}

/** 检查文件头，拒绝把错误页 / HTML 当成安装包执行 */
function verifyMagic(file, kind) {
  let header;
  try {
    const fd = fs.openSync(file, 'r');
    header = Buffer.alloc(8);
    fs.readSync(fd, header, 0, 8, 0);
    fs.closeSync(fd);
  } catch (_) {
    return false;
  }
  if (kind === 'exe') return header[0] === 0x4d && header[1] === 0x5a; // MZ
  if (kind === 'deb') return header.toString('latin1', 0, 8) === '!<arch>\n';
  if (kind === 'tar.gz') return header[0] === 0x1f && header[1] === 0x8b;
  return true;
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function createClientUpdateController({
  platform = PLATFORM,
  edition = EDITION,
  getMainWindow,
  getStore,
  getSession,
  quitApp,
  showMessageBox,
  logger = console,
} = {}) {
  let promptOpen = false;
  let busy = false;
  let pendingLink = null;
  let forcedLink = null;
  let stopped = false;
  let blockedWindow = null;
  let wasWindowEnabled = true;
  let progressWindow = null;
  let lastProgress = { percent: 0, text: '' };

  function destroy() {
    stopped = true;
    pendingLink = null;
    forcedLink = null;
    if (blockedWindow && !blockedWindow.isDestroyed()) blockedWindow.setEnabled(wasWindowEnabled);
    blockedWindow = null;
    closeProgressWindow();
    clearTaskbarProgress();
  }

  function blockMainWindow() {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return;
    if (blockedWindow === win) return;
    wasWindowEnabled = win.isEnabled();
    win.setEnabled(false);
    blockedWindow = win;
  }

  function showMessage(options) {
    const win = getMainWindow();
    if (showMessageBox) return showMessageBox(win, options);
    if (win && !win.isDestroyed()) return dialog.showMessageBox(win, options);
    return dialog.showMessageBox(options);
  }

  /* -------------------------------- 进度 UI -------------------------------- */

  function setTaskbarProgress(percent) {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return;
    try {
      if (percent == null) win.setProgressBar(2, { mode: 'indeterminate' });
      else win.setProgressBar(Math.max(0, Math.min(1, percent / 100)), { mode: 'normal' });
    } catch (_) {
      /* 某些桌面环境不支持进度条：忽略，不影响下载 */
    }
  }

  function clearTaskbarProgress() {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return;
    try { win.setProgressBar(-1); } catch (_) { /* ignore */ }
  }

  function renderProgress() {
    if (!progressWindow || progressWindow.isDestroyed()) return;
    if (progressWindow.webContents.isLoading()) return;
    const percent = Number.isFinite(lastProgress.percent) ? lastProgress.percent : 0;
    const text = String(lastProgress.text || '');
    progressWindow.webContents.executeJavaScript(
      `window.__qnProgress && window.__qnProgress(${JSON.stringify(percent)}, ${JSON.stringify(text)});`,
    ).catch(() => { /* 窗口已关闭 */ });
  }

  function showProgressWindow(link) {
    if (progressWindow && !progressWindow.isDestroyed()) {
      renderProgress();
      return;
    }
    lastProgress = { percent: 0, text: `正在下载 v${link.version}` };
    progressWindow = new BrowserWindow({
      width: 420,
      height: 150,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      backgroundColor: '#0a0b0c',
      title: `正在更新${APP_NAME}`,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        devTools: false,
      },
    });
    progressWindow.on('closed', () => {
      progressWindow = null;
    });
    progressWindow.webContents.once('did-finish-load', () => {
      if (!progressWindow || progressWindow.isDestroyed()) return;
      renderProgress();
      try { progressWindow.showInactive(); } catch (_) {
        try { progressWindow.show(); } catch (_) { /* ignore */ }
      }
    });
    progressWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PROGRESS_HTML)}`)
      .catch((err) => logger.warn('[qiniao] 进度窗口加载失败：', err && err.message));
  }

  function updateProgress(percent, text) {
    lastProgress = { percent: Number.isFinite(percent) ? percent : 0, text: String(text || '') };
    setTaskbarProgress(Number.isFinite(percent) ? percent : null);
    renderProgress();
  }

  function closeProgressWindow() {
    if (!progressWindow) return;
    const win = progressWindow;
    progressWindow = null;
    try { win.destroy(); } catch (_) { /* ignore */ }
  }

  /* -------------------------------- 检查 -------------------------------- */

  async function check(rawPayload) {
    if (stopped) return;
    const payload = sanitizeUpdatePayload(rawPayload);
    if (!payload) return;
    const currentVersion = app.getVersion();
    // 标准版 / 经典版共用 windows 平台，用 edition 选自己的链接；旧平台 windows-classic
    // 会被 update-core 归一为 windows + 强制 classic。
    const link = pickLinkForPlatform(payload, platform, currentVersion, edition);
    if (!link) return;
    if (!shouldOfferUpdate({ link, currentVersion })) return;
    if (link.forceUpdate) {
      forcedLink = link;
      blockMainWindow();
    } else {
      pendingLink = link;
    }
    if (promptOpen || busy) return;

    promptOpen = true;
    let browserStatus = '';
    try {
      while (!stopped && (forcedLink || pendingLink)) {
        const nextLink = forcedLink || pendingLink;
        pendingLink = null;
        const detailLines = [`当前版本 ${currentVersion} → 新版本 ${nextLink.version}`];
        if (nextLink.size > 0) detailLines.push(`安装包大小：${formatBytes(nextLink.size)}`);
        if (nextLink.note) detailLines.push(nextLink.note);
        detailLines.push('', '更新将在系统浏览器中打开对应平台的客户端下载链接。');
        if (nextLink.forceUpdate) {
          blockMainWindow();
          detailLines.push('此版本必须更新。完成安装并重启新版前，当前客户端不可继续使用。');
        }
        if (browserStatus) detailLines.push(browserStatus);
        const options = {
          type: 'question',
          title: '发现新版本',
          message: nextLink.forceUpdate ? '必须更新后才能继续使用' : '发现新版本',
          detail: detailLines.join('\n'),
          ...getUpdatePromptOptions(nextLink.forceUpdate),
          noLink: true,
        };
        const result = await showMessage(options);
        if (stopped) return;
        if (forcedLink) blockMainWindow();
        logger.log('[qiniao] 客户端更新询问结果', { version: nextLink.version, response: result.response });
        const action = getUpdateResponseAction(result.response, nextLink.forceUpdate);
        browserStatus = '';
        if (action === 'open') {
          try {
            await shell.openExternal(nextLink.url);
            browserStatus = '已请求打开浏览器；请完成安装并重启新版，也可再次点击更新重试。';
          } catch (err) {
            logger.warn('[qiniao] open download page failed:', err && err.message);
            browserStatus = '无法打开系统浏览器，请点击更新重试，或退出应用。';
          }
        } else if (action === 'quit') {
          stopped = true;
          pendingLink = null;
          quitApp();
          return;
        }
      }
    } catch (err) {
      logger.warn('[qiniao] 客户端更新提示失败：', err && err.message);
      if (forcedLink && !stopped) {
        stopped = true;
        quitApp();
      }
    } finally {
      promptOpen = false;
    }
  }

  function isForceUpdateActive() {
    return Boolean(forcedLink) && !stopped;
  }

  /* -------------------------------- 下载 -------------------------------- */

  function tempFileFor(link) {
    const dir = path.join(app.getPath('temp'), UPDATE_TEMP_DIR);
    fs.mkdirSync(dir, { recursive: true });
    let base = 'qiniao-update';
    try {
      base = path.basename(new URL(link.url).pathname) || base;
    } catch (_) {
      /* 用默认名 */
    }
    base = base.replace(/[^\w.-]+/g, '-').slice(0, 90) || 'qiniao-update';
    return path.join(dir, `${Date.now()}-${base}`);
  }

  async function download(link, kind) {
    const ses = getSession();
    if (!ses) throw new Error('没有可用的网络会话，请重启应用后重试。');
    const target = tempFileFor(link);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    let received = 0;
    let total = Number(link.size) || 0;
    const hash = crypto.createHash('sha256');
    let lastReportAt = 0;

    try {
      const response = await requestUpdateFile(ses, link.url, controller.signal);
      if (!response || !response.ok) {
        throw new Error(`下载失败：服务器返回 ${response ? response.status : '无响应'}。`);
      }
      if (!response.body) throw new Error('下载失败：服务器没有返回文件内容。');
      const headerLength = Number(headerValue(response.headers, 'content-length')) || 0;
      if (!total && headerLength > 0) total = headerLength;

      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          hash.update(chunk);
          received += chunk.length;
          const now = Date.now();
          if (now - lastReportAt >= PROGRESS_UPDATE_INTERVAL_MS) {
            lastReportAt = now;
            reportProgress(received, total);
          }
          callback(null, chunk);
        },
      });

      await pipeline(
        Readable.fromWeb(response.body),
        meter,
        fs.createWriteStream(target, { flags: 'w' }),
      );
      reportProgress(received, total);

      if (link.size > 0 && received !== link.size) {
        throw new Error(`安装包大小校验失败：期望 ${formatBytes(link.size)}，实际 ${formatBytes(received)}。`);
      }
      const digest = hash.digest('hex');
      if (link.sha256 && digest !== link.sha256) {
        throw new Error('安装包 SHA-256 校验失败，文件可能不完整或被篡改，请重试。');
      }
      if (!verifyMagic(target, kind)) {
        throw new Error('下载到的文件不是预期的安装包格式（可能是错误页），已取消安装。');
      }
      return { file: target, sha256: digest, size: received };
    } catch (err) {
      try { fs.rmSync(target, { force: true }); } catch (_) { /* ignore */ }
      throw err;
    } finally {
      clearTimeout(timer);
      try { controller.abort(); } catch (_) { /* ignore */ }
    }
  }

  function reportProgress(receivedBytes, totalBytes) {
    const percent = totalBytes > 0 ? Math.min(100, (receivedBytes / totalBytes) * 100) : null;
    const text = totalBytes > 0
      ? `${formatBytes(receivedBytes)} / ${formatBytes(totalBytes)}（${Math.round(percent)}%）`
      : formatBytes(receivedBytes);
    updateProgress(percent, text);
  }

  /* -------------------------------- 安装 -------------------------------- */

  async function installWindows(_link, file) {
    await new Promise((resolve, reject) => {
      const child = spawn(file, ['/S'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      let settled = false;
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        reject(new Error(`无法启动安装程序：${err.message}`));
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      child.unref();
      // spawn 事件在极慢磁盘上可能晚于这里；1.5s 后仍无事件则视为已启动。
      setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve();
      }, 1500).unref?.();
    });
    updateProgress(100, '安装程序已启动，应用即将退出…');
    setTimeout(() => quitApp(), 900).unref?.();
  }

  async function installLinuxDeb(_link, file) {
    await new Promise((resolve, reject) => {
      const child = spawn('xdg-open', [file], { detached: true, stdio: 'ignore' });
      let settled = false;
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        reject(new Error(`无法打开系统安装器：${err.message}`));
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      child.unref();
      setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve();
      }, 1500).unref?.();
    });
    await showMessage({
      type: 'info',
      title: '更新已下载',
      message: '安装包已交给系统安装器',
      detail: `请在系统安装器中完成安装，安装完成后重新打开${APP_NAME}即可。`,
      buttons: ['知道了'],
      noLink: true,
    });
  }

  async function installLinuxTarGz(_link, file) {
    if (!app.isPackaged) {
      await showMessage({
        type: 'info',
        title: '更新已下载',
        message: '开发模式下不自动替换文件',
        detail: '当前不是打包版本，安装包已保存到临时目录。',
        buttons: ['知道了'],
        noLink: true,
      });
      shell.showItemInFolder(file);
      return;
    }

    const appDir = path.dirname(app.getPath('exe'));
    let writable = false;
    try {
      fs.accessSync(appDir, fs.constants.W_OK);
      writable = true;
    } catch (_) {
      writable = false;
    }
    if (!writable) {
      await showMessage({
        type: 'info',
        title: '更新已下载',
        message: '当前安装目录没有写权限',
        detail: `更新包已保存到：\n${file}\n\n当前安装目录（${appDir}）需要管理员权限，无法自动替换。已为你打开文件所在目录，请手动解压覆盖后重新打开${APP_NAME}。`,
        buttons: ['知道了'],
        noLink: true,
      });
      shell.showItemInFolder(file);
      return;
    }

    const extractDir = fs.mkdtempSync(path.join(app.getPath('temp'), 'qiniao-update-extract-'));
    const result = spawnSync('tar', ['-xzf', file, '-C', extractDir], {
      stdio: 'ignore',
      timeout: 120 * 1000,
    });
    if (result.error || result.status !== 0) {
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
      throw new Error('解压更新包失败：系统缺少 tar 或安装包已损坏。');
    }

    let newDir = '';
    try {
      const entries = fs.readdirSync(extractDir)
        .map((name) => path.join(extractDir, name))
        .filter((entry) => {
          try { return fs.statSync(entry).isDirectory(); } catch (_) { return false; }
        });
      newDir = entries.find((dir) => (
        fs.existsSync(path.join(dir, 'qiniao')) && fs.existsSync(path.join(dir, 'qiniao-bin'))
      )) || entries[0] || '';
    } catch (_) {
      newDir = '';
    }
    if (!newDir) {
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
      throw new Error('更新包内容不完整（找不到启动器），已取消安装。');
    }

    const scriptPath = path.join(app.getPath('temp'), `qiniao-update-${Date.now()}.sh`);
    const script = [
      '#!/bin/sh',
      'set -eu',
      `PID=${process.pid}`,
      `APP_DIR=${shQuote(appDir)}`,
      `NEW_DIR=${shQuote(newDir)}`,
      'i=0',
      'while kill -0 "$PID" 2>/dev/null; do',
      '  i=$((i+1))',
      '  [ "$i" -ge 150 ] && break',
      '  sleep 0.2',
      'done',
      'cp -a "$NEW_DIR"/. "$APP_DIR"/',
      'chmod +x "$APP_DIR/qiniao" "$APP_DIR/qiniao-bin" 2>/dev/null || true',
      'rm -rf "$NEW_DIR"',
      'nohup "$APP_DIR/qiniao" >/dev/null 2>&1 &',
      '',
    ].join('\n');
    fs.writeFileSync(scriptPath, script, { encoding: 'utf8', mode: 0o755 });

    await new Promise((resolve, reject) => {
      const child = spawn('/bin/sh', [scriptPath], { detached: true, stdio: 'ignore' });
      let settled = false;
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        reject(new Error(`无法启动更新脚本：${err.message}`));
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      child.unref();
      setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve();
      }, 1500).unref?.();
    });

    updateProgress(100, '正在替换并重启应用…');
    setTimeout(() => quitApp(), 700).unref?.();
  }

  async function install(link, file, kind) {
    if (isWindowsPlatform(platform) || kind === 'exe') return installWindows(link, file);
    if (kind === 'deb') return installLinuxDeb(link, file);
    if (kind === 'tar.gz') return installLinuxTarGz(link, file);
    throw new Error('不支持的安装包类型，已取消自动安装。');
  }

  async function startInstall(link) {
    if (busy) return;
    busy = true;
    const kind = classifyLinkKind(platform, link);
    let downloaded = null;
    try {
      if (!kind) {
        throw new Error(isWindowsPlatform(platform)
          ? '更新链接不是 .exe 安装包，已取消自动更新。'
          : '更新链接不是 .deb / .tar.gz 安装包，已取消自动更新。');
      }
      showProgressWindow(link);
      downloaded = await download(link, kind);
      updateProgress(100, '下载完成，正在校验安装包…');
      await install(link, downloaded.file, kind);
      if (!isWindowsPlatform(platform)) closeProgressWindow();
    } catch (err) {
      closeProgressWindow();
      if (downloaded && downloaded.file) {
        try { fs.rmSync(downloaded.file, { force: true }); } catch (_) { /* ignore */ }
      }
      logger.warn('[qiniao] 客户端更新失败：', err && err.message);
      await showMessage({
        type: 'error',
        title: '更新失败',
        message: '更新失败',
        detail: readableError(err),
        buttons: ['知道了'],
        noLink: true,
      });
    } finally {
      busy = false;
      clearTaskbarProgress();
    }
  }

  return { check, destroy, isBusy: () => busy, isForceUpdateActive };
}

module.exports = {
  PLATFORM,
  createSiteUpdateController,
  createClientUpdateController,
  formatBytes,
  verifyMagic,
};
