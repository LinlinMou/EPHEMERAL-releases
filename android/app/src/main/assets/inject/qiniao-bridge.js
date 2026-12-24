/**
 * 栖鸟 Ephemeral · Android WebView 注入桥接（qiniao-bridge.js）
 * ============================================================
 *
 * 站点（https://qiniao.us.ci）是一个纯前端 SPA：消息只存在于本地 IndexedDB，
 * 新消息靠 WebSocket 帧推过来，未读只体现在 document.title 的 `(3)` 角标上。
 * WebView 里没有 Web Notification，所以这一层把「页面里发生的事」翻译成
 * 原生通知 / 状态栏颜色：
 *
 *   1. 钩住 window.WebSocket（Proxy construct 包装，保留原型与静态常量），
 *      给每个新建实例挂一个 message 监听（用 addEventListener，不碰站点自己的
 *      onmessage / 监听器），把 `op === 'message'` 的下行帧转成通知。
 *   2. MutationObserver 盯 <title>，解析 `(12) 栖鸟 · Ephemeral` 的未读数，
 *      交给原生 setUnread()（用于应用角标 / 通知计数）。
 *   3. 读 <meta name="theme-color">（含 media 变体），规范成 #rrggbb 交给原生
 *      setThemeColor()，让状态栏跟页面配色一致。
 *   4. 暴露 window.QiNiaoHost，让原生反向下发 'foreground' / 'openPath'。
 *   5. 文档 capture 阶段拦下 `blob:` + `<a download>` 的点击（站点导出备份、
 *      下载媒体都这么干），按 512KB 分块交给原生存到下载目录 ——
 *      WebView 自己处理 blob: 下载会直接失败。
 *   6. 在 document-start 包住 URL.createObjectURL / revokeObjectURL 缓存 Blob 对象。
 *      站点 CSP 的 connect-src 没有 `blob:`，`fetch(blobUrl)` 会被拦，所以
 *      blob 的真实来源是这份缓存，而不是 fetch。
 *   7. （v76）接管站点派发的可取消事件 `qiniao:site-update`：preventDefault 后
 *      调用原生 siteUpdate()，由 Activity 决定「是 / 否 / 不再询问」或静默刷新。
 *   8. （v76）页面加载约 4 秒后请求一次 `GET /api/site/download`，把 JSON 原样交给
 *      原生 clientUpdate()；版本比较、跳过记录、下载安装都在原生侧完成。
 *
 * 设计约束（每一条都很重要）：
 *   - **绝不影响站点**：所有逻辑包 try/catch，任何异常都只吞掉；原生方法不存在
 *     （普通浏览器）时静默跳过。
 *   - **幂等**：重复注入只装一次（window.__QN_BRIDGE__ 作为标记）。
 *   - **无外部依赖 / ES2017**：只用 Proxy / Reflect / Set / Map / MutationObserver /
 *     Promise 这些 Android WebView（Chromium 60+）都有的东西。
 *   - 默认静默；`window.QN_DEBUG = true` 时才往 console.debug（并镜像到
 *     原生 log）打日志。
 *
 * 原生接口（Java 端 addJavascriptInterface 名 QN_NATIVE，见 NativeBridge）：
 *   notifyMessage(json) / cancelMessage(tag) / cancelAllMessages() /
 *   setUnread(count) / setThemeColor("#RRGGBB") / openExternal(url) / log(msg)
 *   —— v76 站点刷新与客户端更新：
 *   siteUpdate(json: {build, previous}) / clientUpdate(json: GET /api/site/download 原文)
 *   —— blob 下载（均同步返回）：
 *   beginBlobSave(fileName, mimeType) -> token / appendBlobChunk(token, base64)
 *   -> boolean / finishBlobSave(token) -> boolean / cancelBlobSave(token)
 *
 * 原生 -> 页面（由原生 evaluateJavascript 调用）：
 *   window.QiNiaoHost && window.QiNiaoHost.emit('foreground', true|false)
 *   window.QiNiaoHost && window.QiNiaoHost.emit('openPath', '/chat/123')
 *   window.QiNiaoHost && window.QiNiaoHost.emit('siteUpdateDone', true)
 */
(function () {
  'use strict';

  var VERSION = '1.3.2';
  var NATIVE = 'QiNiaoNative';
  /** 消息去重集合上限（重连/补收会重投同一条） */
  var MAX_SEEN = 300;
  /** 通知正文预览字数上限 */
  var PREVIEW_LIMIT = 60;
  /** 通知标题字数上限（防御性，正常名字不会这么长） */
  var TITLE_LIMIT = 80;
  /** blob 落盘分块大小：512KB 原始字节（base64 后约 683KB，仍在 JSBridge 可承受范围） */
  var BLOB_CHUNK = 512 * 1024;
  /** 下载文件名长度上限 */
  var MAX_FILE_NAME = 128;
  /** createObjectURL 缓存条数上限（站点给媒体/封面临时建 URL，未必 revoke） */
  var MAX_BLOB_CACHE = 200;
  /** createObjectURL 缓存总字节上限 */
  var MAX_BLOB_CACHE_BYTES = 256 * 1024 * 1024;

  /**
   * 安装桥接。
   *
   * 分两段，因为原生用 androidx.webkit 的 addDocumentStartJavaScript 在
   * **文档开始**就注入（必须赶在站点 new WebSocket() 之前），此时 DOM 还没解析：
   *   - 立即装：QiNiaoHost 事件总线 / WebSocket 钩子 / visibility 监听；
   *   - DOM 就绪后再装：标题未读 watcher、主题色 watcher、blob 下载点击拦截，
   *     以及首轮 syncUnread / syncThemeColor。
   * 第二次注入（onPageFinished 再 eval 一次）只触发「补装」，不会重复注册。
   *
   * @param {Window} W 页面全局对象
   */
  function install(W) {
    if (!W) return;

    var existing = null;
    try {
      existing = W.__QN_BRIDGE__ || null;
    } catch (e) {
      existing = null;
    }
    if (existing && existing.version) {
      // 已经装过：不再装第二份事件总线 / WS 钩子，只让第一份闭包补装 DOM 相关能力
      try {
        if (typeof existing.resumeDom === 'function') existing.resumeDom();
      } catch (err) {
        /* 补装失败也不影响站点；下一次注入还会再试 */
      }
      return;
    }

    var info = { version: VERSION, installedAt: Date.now(), features: {} };
    W.__QN_BRIDGE__ = info;
    // 第一份闭包的「DOM 就绪补装」入口；第二份注入通过它触发同一份逻辑（feature 级幂等）
    info.resumeDom = ensureDomReady;

    /* ---------------------------------------------------------------- *
     * 基础工具：原生通道 / 调试日志 / 文档访问
     * ---------------------------------------------------------------- */

    /** 仅当页面显式打开 window.QN_DEBUG 时输出；否则完全静默 */
    function debug() {
      if (W.QN_DEBUG !== true) return;
      try {
        var parts = [];
        for (var i = 0; i < arguments.length; i++) parts.push(describe(arguments[i]));
        var line = parts.join(' ');
        if (W.console && typeof W.console.debug === 'function') W.console.debug('[qn-bridge] ' + line);
        // 同时镜像到原生 log，方便应用内 WebView 调试面板抓取
        nativeCall('log', ['[qn-bridge] ' + line]);
      } catch (e) {
        /* ignore */
      }
    }

    function describe(value) {
      if (typeof value === 'string') return value;
      try {
        return JSON.stringify(value);
      } catch (e) {
        try {
          return String(value);
        } catch (e2) {
          return '[unserializable]';
        }
      }
    }

    /**
     * 调用原生方法：对象不存在（普通浏览器）、方法缺失、调用抛异常，
     * 一律静默返回 undefined —— 桥接层的任何失败都不能冒泡到站点。
     */
    function nativeCall(method, args) {
      try {
        var api = W[NATIVE];
        if (!api) return undefined;
        var fn = api[method];
        if (typeof fn !== 'function') return undefined;
        return fn.apply(api, args || []);
      } catch (err) {
        try {
          if (W.QN_DEBUG === true && W.console && W.console.warn) {
            W.console.warn('[qn-bridge] native.' + method + ' failed', err);
          }
        } catch (e) {
          /* ignore */
        }
        return undefined;
      }
    }

    var mutedContacts = new Set();

    function contactMuteKey(kind, id) {
      if ((kind !== 'user' && kind !== 'group') || typeof id !== 'string'
          || !id || id.length > 128 || id.indexOf(':') !== -1) return '';
      return kind + ':' + id;
    }

    function applyContactPref(pref) {
      if (!pref || typeof pref !== 'object') return;
      var kind = pref.targetKind || pref.kind;
      var id = pref.targetId || pref.id;
      var key = contactMuteKey(kind, id);
      if (!key || typeof pref.muted !== 'boolean') return;
      if (pref.muted) mutedContacts.add(key);
      else mutedContacts.delete(key);
      nativeCall('setContactMuted', [kind, id, pref.muted]);
    }

    function applyContactPrefsSnapshot(event) {
      var prefs = event && event.detail && event.detail.prefs;
      if (!Array.isArray(prefs)) return;
      mutedContacts.clear();
      for (var i = 0; i < prefs.length; i++) {
        var pref = prefs[i];
        var key = pref && contactMuteKey(pref.targetKind, pref.targetId);
        if (key && pref.muted === true) mutedContacts.add(key);
      }
      nativeCall('setMutedContacts', [JSON.stringify(Array.from(mutedContacts))]);
    }

    function isContactMuted(frame) {
      var groupId = typeof frame.group_id === 'string' ? frame.group_id : '';
      var kind = groupId ? 'group' : 'user';
      var id = groupId || (typeof frame.from === 'string' ? frame.from : '');
      var key = contactMuteKey(kind, id);
      return !!key && mutedContacts.has(key);
    }

    if (typeof W.addEventListener === 'function') {
      W.addEventListener('eim:contact-pref', function (event) {
        applyContactPref(event && event.detail);
      }, false);
      W.addEventListener('eim:contact-prefs', applyContactPrefsSnapshot, false);
    }

    function doc() {
      try {
        return W.document || null;
      } catch (e) {
        return null;
      }
    }

    function addEvent(target, type, fn) {
      try {
        if (target && typeof target.addEventListener === 'function') {
          target.addEventListener(type, fn, false);
        }
      } catch (err) {
        debug('listen failed: ' + type, err);
      }
    }

    /* ---------------------------------------------------------------- *
     * 前台状态
     *
     * native 通过 emit('foreground', bool) 告诉我们应用是否在前台；
     * 页面自身的 visibilityState 也算一票 —— 两者都「显示中」才算用户
     * 正在看这个会话，才抑制通知。
     * ---------------------------------------------------------------- */

    var foreground = true; // 默认前台：刚打开 WebView 时原生还没下发
    var backgroundSocketTimer = 0;
    var backgroundSocketExpired = false;

    function isDocumentVisible() {
      var d = doc();
      if (!d) return true;
      try {
        return d.visibilityState === undefined ? true : d.visibilityState === 'visible';
      } catch (e) {
        return true;
      }
    }

    function isInForeground() {
      return foreground && isDocumentVisible();
    }

    /* ---------------------------------------------------------------- *
     * 原生 -> 页面事件总线（window.QiNiaoHost）
     * ---------------------------------------------------------------- */

    var listeners = Object.create(null);

    function dispatchLifecycleEvent(name, detail) {
      var eventName;
      if (name === 'foreground') eventName = 'qiniao:host-foreground';
      else if (name === 'backgroundSocketExpired') eventName = 'qiniao:host-background-socket-expired';
      else return;
      try {
        var event;
        if (typeof W.CustomEvent === 'function') {
          event = new W.CustomEvent(eventName, { detail: detail });
        } else if (typeof W.Event === 'function') {
          event = new W.Event(eventName);
          event.detail = detail;
        } else if (doc() && typeof doc().createEvent === 'function') {
          event = doc().createEvent('CustomEvent');
          event.initCustomEvent(eventName, false, false, detail);
        }
        if (event && typeof W.dispatchEvent === 'function') W.dispatchEvent(event);
      } catch (err) {
        debug('lifecycle event dispatch failed', err);
      }
    }

    function on(name, fn) {
      if (typeof name !== 'string' || typeof fn !== 'function') return function () {};
      var list = listeners[name] || (listeners[name] = []);
      list.push(fn);
      return function () {
        var arr = listeners[name];
        if (!arr) return;
        var index = arr.indexOf(fn);
        if (index >= 0) arr.splice(index, 1);
      };
    }

    function emit(name, detail) {
      if (typeof name !== 'string') return;
      if (name === 'foreground') {
        foreground = detail !== false;
        if (foreground) {
          W.clearTimeout(backgroundSocketTimer);
          backgroundSocketTimer = 0;
          backgroundSocketExpired = false;
        }
        debug('foreground ->', foreground);
        // 回到前台时强制刷新一次标题未读与状态栏色（站点/后台 Worker 可能在这期间改过，
        // 原生也可能刚清掉通知；即使数字没变也要重新对齐）。
        try {
          syncUnread(foreground);
        } catch (e) {
          /* ignore */
        }
        try {
          syncThemeColor();
        } catch (e) {
          /* ignore */
        }
      } else if (name === 'backgroundConnection') {
        W.clearTimeout(backgroundSocketTimer);
        backgroundSocketExpired = false;
        var requestedGrace = Number(detail && detail.graceMs);
        var graceMs = Math.max(5000, Math.min(120000,
          Number.isFinite(requestedGrace) ? requestedGrace : 30000));
        backgroundSocketTimer = W.setTimeout(function () {
          backgroundSocketTimer = 0;
          if (!foreground && !backgroundSocketExpired) {
            emit('backgroundSocketExpired', { source: 'bridge' });
          }
        }, graceMs);
      } else if (name === 'backgroundSocketExpired') {
        if (foreground || backgroundSocketExpired) return;
        W.clearTimeout(backgroundSocketTimer);
        backgroundSocketTimer = 0;
        backgroundSocketExpired = true;
      }
      dispatchLifecycleEvent(name, detail);
      var list = listeners[name];
      if (!list || !list.length) return;
      var snapshot = list.slice();
      for (var i = 0; i < snapshot.length; i++) {
        try {
          snapshot[i](detail);
        } catch (err) {
          debug('listener failed: ' + name, err);
        }
      }
    }

    W.QiNiaoHost = {
      isBackgroundSocketExpired: function () {
        return backgroundSocketExpired;
      },
      emit: function (name, detail) {
        try {
          emit(name, detail);
        } catch (err) {
          debug('emit failed', err);
        }
      },
      on: function (name, fn) {
        try {
          return on(name, fn);
        } catch (err) {
          debug('on failed', err);
          return function () {};
        }
      }
    };
    info.features.hostBus = true;

    /* ---------------------------------------------------------------- *
     * openPath：通知点击 / 深链
     *
     * 站点用 History API 软路由（router.js 监听 popstate），所以站内路径
     * 必须 pushState + 手动派发 popstate，不能赋值 location（那会整页刷新，
     * 丢掉内存里的会话状态）。
     * ---------------------------------------------------------------- */

    function dispatchPopState() {
      try {
        var event = null;
        if (typeof W.PopStateEvent === 'function') {
          event = new W.PopStateEvent('popstate');
        } else if (typeof W.Event === 'function') {
          event = new W.Event('popstate');
        }
        if (!event) return;
        if (typeof W.dispatchEvent === 'function') {
          W.dispatchEvent(event);
        } else if (doc() && typeof doc().dispatchEvent === 'function') {
          doc().dispatchEvent(event);
        }
      } catch (err) {
        debug('popstate dispatch failed', err);
      }
    }

    function handleOpenPath(path) {
      // 用户点了通知：先清掉所有消息通知；原生保留未读总数，回到前台 / 切到后台时
      // 再按标题总数重新对齐（静默角标载体负责把剩余未读带回来）。
      try {
        nativeCall('cancelAllMessages', []);
      } catch (e) {
        /* ignore */
      }
      if (typeof path !== 'string' || path.length === 0) return;
      if (path.charAt(0) === '/') {
        try {
          if (W.history && typeof W.history.pushState === 'function') {
            W.history.pushState({ soft: true }, '', path);
          }
          dispatchPopState();
          debug('openPath soft ->', path);
        } catch (err) {
          debug('soft navigate failed', err);
          try {
            W.location.href = path;
          } catch (e2) {
            /* ignore */
          }
        }
        return;
      }
      try {
        W.location.href = path;
        debug('openPath hard ->', path);
      } catch (err) {
        debug('hard navigate failed', err);
      }
    }

    on('openPath', handleOpenPath);
    info.features.openPath = true;

    /* ---------------------------------------------------------------- *
     * 站点更新：接管 `qiniao:site-update`（v76）
     *
     * 站点检测到 `/healthz` 的 build 变化时派发一个**可取消**事件：
     *   window.dispatchEvent(new CustomEvent('qiniao:site-update',
     *     { cancelable: true, detail: { build, previous } }));
     * 我们 preventDefault 就表示「客户端已接管」，站点不再弹自己的 toast；
     * 普通浏览器里没有 QiNiaoNative，此时**不拦**，让站点走原来的提示。
     *
     * 同一次 build 只交给原生一次：站点可能因为多次探测重复派发；
     * 原生对话框关闭后回调 siteUpdateDone，才允许下一轮 build 再弹。
     * ---------------------------------------------------------------- */

    /** 原生是否暴露了某个方法（普通浏览器里整个对象都不存在） */
    function hasNative(method) {
      try {
        var api = W[NATIVE];
        return !!(api && typeof api[method] === 'function');
      } catch (e) {
        return false;
      }
    }

    var siteUpdateSeen = Object.create(null);
    var siteUpdatePending = false;
    var siteUpdateTimer = 0;

    function handleSiteUpdate(event) {
      try {
        // 普通浏览器：什么都不做，站点照常弹自己的 toast
        if (!hasNative('siteUpdate')) return;
        var detail = event && event.detail && typeof event.detail === 'object' ? event.detail : {};
        var build = detail.build === undefined || detail.build === null ? '' : String(detail.build);
        var previous = detail.previous === undefined || detail.previous === null
          ? '' : String(detail.previous);
        if (!build) return;
        // 已经接管过：仍然 preventDefault（否则站点会再弹一次自己的提示）
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        if (siteUpdateSeen[build] === true || siteUpdatePending) {
          debug('site update ignored (duplicate)', build);
          return;
        }
        siteUpdateSeen[build] = true;
        siteUpdatePending = true;
        // 兜底：原生对话框万一没回调 siteUpdateDone（进程被回收等），30 秒后允许下一轮
        if (typeof W.setTimeout === 'function') {
          siteUpdateTimer = W.setTimeout(function () {
            siteUpdatePending = false;
            siteUpdateTimer = 0;
          }, 30000);
        }
        nativeCall('siteUpdate', [JSON.stringify({
          build: build,
          previous: previous,
          at: Date.now()
        })]);
        debug('site update ->', build, previous);
      } catch (err) {
        debug('site update handler failed', err);
      }
    }

    try {
      if (typeof W.addEventListener === 'function') {
        W.addEventListener('qiniao:site-update', handleSiteUpdate, false);
        info.features.siteUpdate = true;
      }
    } catch (err) {
      debug('site update listen failed', err);
    }

    /** 原生处理完（弹窗关闭 / 自动刷新）后回调，放行下一轮 build */
    on('siteUpdateDone', function () {
      siteUpdatePending = false;
      if (siteUpdateTimer) {
        try {
          if (typeof W.clearTimeout === 'function') W.clearTimeout(siteUpdateTimer);
        } catch (e) {
          /* ignore */
        }
        siteUpdateTimer = 0;
      }
      debug('site update done');
    });

    /* ---------------------------------------------------------------- *
     * 客户端更新检查（v76）
     *
     * 页面加载约 4 秒后请求一次公开配置 `GET /api/site/download`，
     * 把返回的 JSON **原样**交给原生；版本比较、跳过记录、下载安装全在原生做。
     * 每个页面加载只查一次；失败静默（更新提示不该影响聊天）。
     * ---------------------------------------------------------------- */

    /** 页面加载后延迟多久检查（3–5 秒之间；避开首屏高峰） */
    var CLIENT_UPDATE_DELAY = 4000;
    /** 配置 JSON 大小上限：正常只有几百字节，超过说明不是我们要的东西 */
    var CLIENT_UPDATE_MAX_BYTES = 64 * 1024;
    /** idle -> scheduled -> done */
    var clientUpdateState = 'idle';

    function clientUpdateUrl() {
      try {
        var loc = W.location || {};
        var origin = '';
        if (loc.origin && loc.origin !== 'null') {
          origin = String(loc.origin);
        } else if (loc.protocol && loc.host) {
          origin = String(loc.protocol) + '//' + String(loc.host);
        }
        return origin + '/api/site/download';
      } catch (e) {
        return '/api/site/download';
      }
    }

    function checkClientUpdate() {
      clientUpdateState = 'done';
      if (W.__qiniaoClientUpdateManaged === true) return;
      if (!hasNative('clientUpdate')) return;
      var fetcher = null;
      try {
        fetcher = W.fetch;
      } catch (e) {
        fetcher = null;
      }
      if (typeof fetcher !== 'function') return;

      var task;
      try {
        task = fetcher.call(W, clientUpdateUrl(), {
          method: 'GET',
          // 契约：公开、不缓存、不带凭证
          cache: 'no-store',
          credentials: 'omit',
          headers: { Accept: 'application/json' }
        });
      } catch (err) {
        debug('client update fetch failed', err);
        return;
      }
      if (!task || typeof task.then !== 'function') return;

      task
        .then(function (res) {
          if (!res || res.ok === false || (typeof res.status === 'number' && res.status >= 400)) {
            debug('client update http', res && res.status);
            return null;
          }
          if (typeof res.text === 'function') return res.text();
          if (typeof res.json === 'function') {
            return res.json().then(function (data) { return JSON.stringify(data); });
          }
          return null;
        })
        .then(function (text) {
          if (typeof text !== 'string' || text.length === 0) return;
          if (text.length > CLIENT_UPDATE_MAX_BYTES) {
            debug('client update payload too large', text.length);
            return;
          }
          var parsed = null;
          try {
            parsed = JSON.parse(text);
          } catch (e) {
            debug('client update bad json');
            return;
          }
          if (!parsed || typeof parsed !== 'object') return;
          nativeCall('clientUpdate', [text]);
          debug('client update -> native');
        })
        .catch(function (err) {
          debug('client update request failed', err);
        });
    }

    function scheduleClientUpdate() {
      if (clientUpdateState !== 'idle') return;
      clientUpdateState = 'scheduled';
      try {
        if (typeof W.setTimeout === 'function') {
          W.setTimeout(checkClientUpdate, CLIENT_UPDATE_DELAY);
        } else {
          checkClientUpdate();
        }
        info.features.clientUpdate = true;
      } catch (err) {
        clientUpdateState = 'done';
        debug('client update schedule failed', err);
      }
    }

    /* ---------------------------------------------------------------- *
     * 标题未读数：`(12) 栖鸟 · Ephemeral`
     * ---------------------------------------------------------------- */

    var lastUnread = -1; // -1 表示从未上报过；0 也要上报一次

    function readUnreadFromTitle() {
      var d = doc();
      if (!d) return 0;
      var raw = '';
      try {
        raw = String(d.title || '');
      } catch (e) {
        return 0;
      }
      // 站点在超过 99 时写 `(99+)`，这里一并兼容
      var match = /^\(\s*(\d+)\s*\+?\s*\)/.exec(raw);
      if (!match) return 0;
      var count = parseInt(match[1], 10);
      return isFinite(count) && count > 0 ? count : 0;
    }

    function syncUnread(force) {
      var next = readUnreadFromTitle();
      // force=true 用于回到前台：原生可能刚被后台 Worker 更新过（或刚被
      // cancelAllMessages 清过显示），即使标题数字没变也要重新对齐一次总数。
      if (!force && next === lastUnread) return;
      lastUnread = next;
      nativeCall('setUnread', [next]);
      debug('unread ->', next, force ? '(force)' : '');
    }

    /** 装 <title> 的 MutationObserver；DOM 没就绪就先跳过，等 ensureDomReady 再补 */
    function installTitleFeature() {
      if (info.features.title === true) return;
      var d = doc();
      if (!d) return;
      var MO = W.MutationObserver;
      if (typeof MO !== 'function') {
        // 没有 MutationObserver：至少把当前值报一次（每轮补装都可重试）
        syncUnread();
        return;
      }
      try {
        var target = d.head || d.documentElement || d;
        if (!target || typeof target !== 'object') return;
        var observer = new MO(function () {
          try {
            syncUnread();
          } catch (e) {
            /* ignore */
          }
        });
        observer.observe(target, { childList: true, subtree: true, characterData: true });
        info.features.title = true;
        info.features.titleObserver = true;
      } catch (err) {
        debug('title watcher failed', err);
      }
    }

    /* ---------------------------------------------------------------- *
     * 主题色：<meta name="theme-color">（深/浅两个 media 变体）
     * ---------------------------------------------------------------- */

    var lastTheme = '';

    function toHexByte(value) {
      var n = Math.max(0, Math.min(255, Math.round(value)));
      var s = n.toString(16);
      return s.length === 1 ? '0' + s : s;
    }

    function toHex(r, g, b) {
      return '#' + toHexByte(r) + toHexByte(g) + toHexByte(b);
    }

    function parseChannel(raw) {
      var s = String(raw == null ? '' : raw).trim();
      if (!s) return null;
      if (s.charAt(s.length - 1) === '%') {
        var percent = parseFloat(s);
        return isFinite(percent) ? (percent / 100) * 255 : null;
      }
      var value = parseFloat(s);
      return isFinite(value) ? value : null;
    }

    /**
     * 规范成 #rrggbb。支持 #rgb / #rgba / #rrggbb / #rrggbbaa / rgb()/rgba()，
     * 其余（颜色名、oklch()…）交给 canvas 兜底解析。
     */
    function normalizeColor(input, allowCanvas) {
      if (typeof input !== 'string') return '';
      var value = input.trim().toLowerCase();
      if (!value) return '';

      if (value.charAt(0) === '#') {
        var hex = value.slice(1);
        if (hex.length === 3 || hex.length === 4) {
          hex = hex.charAt(0) + hex.charAt(0) + hex.charAt(1) + hex.charAt(1) + hex.charAt(2) + hex.charAt(2);
        } else if (hex.length === 8) {
          hex = hex.slice(0, 6);
        }
        return /^[0-9a-f]{6}$/.test(hex) ? '#' + hex : '';
      }

      var rgb = /^rgba?\(([^)]+)\)$/.exec(value);
      if (rgb) {
        var parts = rgb[1].split(/[\s,/]+/).filter(function (part) {
          return part.length > 0;
        });
        if (parts.length >= 3) {
          var r = parseChannel(parts[0]);
          var g = parseChannel(parts[1]);
          var b = parseChannel(parts[2]);
          if (r !== null && g !== null && b !== null) return toHex(r, g, b);
        }
        return '';
      }

      if (allowCanvas === false) return '';
      return resolveViaCanvas(value);
    }

    /** 浏览器里可以借 canvas 把颜色名 / 新语法颜色规范成 rgb */
    function resolveViaCanvas(value) {
      try {
        var d = doc();
        if (!d || typeof d.createElement !== 'function') return '';
        var canvas = d.createElement('canvas');
        if (!canvas || typeof canvas.getContext !== 'function') return '';
        var context = canvas.getContext('2d');
        if (!context) return '';
        context.fillStyle = '#000000';
        context.fillStyle = value;
        var resolved = String(context.fillStyle || '');
        if (!resolved || resolved === value) return '';
        return normalizeColor(resolved, false);
      } catch (e) {
        return '';
      }
    }

    function currentScheme() {
      // 站点主题切换靠 <html data-theme="light|dark">，它比系统偏好更权威
      try {
        var d = doc();
        var element = d && d.documentElement;
        if (element && typeof element.getAttribute === 'function') {
          var attr = element.getAttribute('data-theme');
          if (attr === 'light' || attr === 'dark') return attr;
        }
      } catch (e) {
        /* ignore */
      }
      try {
        if (typeof W.matchMedia === 'function') {
          if (W.matchMedia('(prefers-color-scheme: light)').matches) return 'light';
          if (W.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
        }
      } catch (e) {
        /* ignore */
      }
      return 'dark';
    }

    function mediaMatchesScheme(media, scheme) {
      var normalized = String(media == null ? '' : media).toLowerCase();
      if (!normalized) return true;
      // 与配色无关的 media（如 (min-width: 900px)）当作命中
      if (normalized.indexOf('prefers-color-scheme') < 0) return true;
      try {
        return new RegExp('prefers-color-scheme\\s*:\\s*' + scheme).test(normalized);
      } catch (e) {
        return normalized.indexOf(scheme) >= 0;
      }
    }

    function readThemeColor() {
      var d = doc();
      if (!d || typeof d.querySelectorAll !== 'function') return '';
      var nodes;
      try {
        nodes = d.querySelectorAll('meta[name="theme-color"]');
      } catch (e) {
        return '';
      }
      if (!nodes || !nodes.length) return '';

      var scheme = currentScheme();
      var fallback = ''; // 无 media 的变体
      var first = ''; // 兜底：首个能解析出颜色的变体

      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        if (!node) continue;
        var content = '';
        try {
          content = node.getAttribute('content');
          if (content === null || content === undefined) content = node.content || '';
        } catch (e) {
          content = '';
        }
        var color = normalizeColor(content);
        if (!color) continue;
        if (!first) first = color;
        var media = '';
        try {
          media = node.getAttribute('media') || '';
        } catch (e) {
          media = '';
        }
        if (!media) {
          if (!fallback) fallback = color;
          continue;
        }
        if (mediaMatchesScheme(media, scheme)) return color;
      }
      return fallback || first;
    }

    function syncThemeColor() {
      var color = readThemeColor();
      if (!color || color === lastTheme) return;
      lastTheme = color;
      nativeCall('setThemeColor', [color]);
      debug('theme-color ->', color);
    }

    function installThemeFeature() {
      if (info.features.theme === true) {
        // 已装过：只刷新一次颜色（syncThemeColor 自己会去重）
        syncThemeColor();
        return;
      }
      var d = doc();
      if (!d) return;
      try {
        addEvent(d, 'visibilitychange', syncThemeColor);

        // 系统深/浅色切换
        if (typeof W.matchMedia === 'function') {
          var queries = ['(prefers-color-scheme: dark)', '(prefers-color-scheme: light)'];
          for (var i = 0; i < queries.length; i++) {
            var mql = W.matchMedia(queries[i]);
            if (!mql) continue;
            if (typeof mql.addEventListener === 'function') {
              mql.addEventListener('change', syncThemeColor);
            } else if (typeof mql.addListener === 'function') {
              mql.addListener(syncThemeColor);
            }
          }
        }

        var MO = W.MutationObserver;
        if (typeof MO === 'function') {
          var observer = new MO(function () {
            try {
              syncThemeColor();
            } catch (e) {
              /* ignore */
            }
          });
          // meta 可能在页面运行期被插入 / 改 content：盯 head（没有 head 时退到根节点）
          var metaRoot = d.head || d.documentElement;
          if (metaRoot) {
            observer.observe(metaRoot, {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ['content', 'media'],
            });
          }
          // 站点主题切换只改 <html data-theme>，也要跟着更新状态栏色
          if (d.documentElement) {
            observer.observe(d.documentElement, {
              attributes: true,
              attributeFilter: ['data-theme', 'class'],
            });
          }
          info.features.themeObserver = true;
        }

        info.features.theme = true;
        syncThemeColor();
      } catch (err) {
        debug('theme watcher failed', err);
      }
    }

    /* ---------------------------------------------------------------- *
     * 消息预览（envelope -> 一行通知文案）
     * ---------------------------------------------------------------- */

    function cleanInline(value) {
      if (value === null || value === undefined) return '';
      return String(value).replace(/\s+/g, ' ').trim();
    }

    /** 按「字」截断（emoji 不会被切成半个） */
    function clip(value, limit) {
      var text = value === null || value === undefined ? '' : String(value);
      if (!text) return '';
      var chars;
      if (typeof Array.from === 'function') {
        chars = Array.from(text);
      } else {
        chars = text.split('');
      }
      if (chars.length <= limit) return text;
      return chars.slice(0, limit).join('') + '…';
    }

    /** 去 Markdown 符号：通知栏里不该出现 `**`、`[]()`、代码围栏 */
    function markdownToText(source) {
      var text = source === null || source === undefined ? '' : String(source);
      text = text.replace(/```[\s\S]*?(```|$)/g, ' ');
      text = text.replace(/~~~[\s\S]*?(~~~|$)/g, ' ');
      text = text.replace(/`([^`]*)`/g, '$1');
      text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
      text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
      text = text.replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1');
      text = text.replace(/<[^>]*>/g, ' ');
      text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
      text = text.replace(/^\s{0,3}>\s?/gm, '');
      text = text.replace(/^\s{0,3}[-*+]\s+/gm, '');
      text = text.replace(/^\s{0,3}\d+[.)]\s+/gm, '');
      text = text.replace(/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/gm, ' ');
      text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
      text = text.replace(/__([^_]+)__/g, '$1');
      text = text.replace(/\*([^*]+)\*/g, '$1');
      text = text.replace(/~~([^~]+)~~/g, '$1');
      text = text.replace(/(^|[\s(])_([^_]+)_(?=[\s).,!?:;]|$)/g, '$1$2');
      return cleanInline(text);
    }

    var EMPTY_PREVIEW = '你收到一条新消息';

    function previewOf(envelope) {
      var env = envelope && typeof envelope === 'object' ? envelope : {};
      var type = typeof env.type === 'string' && env.type ? env.type : 'text';
      var body = typeof env.body === 'string' ? env.body : '';
      var meta = env.meta && typeof env.meta === 'object' ? env.meta : null;

      if (type === 'image') return '[图片]';
      if (type === 'file') return '[文件]';
      if (type === 'audio') return '[语音]';
      if (type === 'redpacket') {
        // body 只是红包 id，绝不能当预览；备注在 meta.note
        var note = meta && typeof meta.note === 'string' ? cleanInline(meta.note) : '';
        return note ? '[Token 红包] ' + clip(note, 30) : '[Token 红包]';
      }
      if (type === 'markdown') {
        return clip(markdownToText(body), PREVIEW_LIMIT) || EMPTY_PREVIEW;
      }
      // text / system / 未知类型：正文已经是明文
      return clip(cleanInline(body), PREVIEW_LIMIT) || EMPTY_PREVIEW;
    }

    /* ---------------------------------------------------------------- *
     * WebSocket 钩子 + 通知
     * ---------------------------------------------------------------- */

    var seen = new Set();

    function rememberSeen(key) {
      seen.add(key);
      while (seen.size > MAX_SEEN) {
        var iterator = seen.values().next();
        if (!iterator || iterator.done) break;
        seen.delete(iterator.value);
      }
    }

    function frameKey(frame) {
      if (typeof frame.id === 'string' && frame.id) return frame.id;
      if (typeof frame.id === 'number') return String(frame.id);
      if (typeof frame.message_id === 'string' && frame.message_id) return frame.message_id;
      // 没有 id 的兜底：from + created_at + body 片段
      var from = typeof frame.from === 'string' ? frame.from : '';
      var createdAt = frame.created_at === undefined || frame.created_at === null ? '' : String(frame.created_at);
      var body = frame.envelope && typeof frame.envelope.body === 'string' ? frame.envelope.body : '';
      if (!from && !createdAt && !body) return '';
      return from + '|' + createdAt + '|' + body.slice(0, 32);
    }

    function conversationPath(frame, isGroup) {
      if (isGroup) return '/chat/group/' + encodeURIComponent(String(frame.group_id));
      return '/chat/' + encodeURIComponent(String(frame.from === undefined || frame.from === null ? '' : frame.from));
    }

    /**
     * 处理一条下行帧。任何解析失败都静默丢弃。
     * @param {*} raw WebSocket message 事件的 data
     */
    function handleFrame(raw) {
      if (typeof raw !== 'string' || raw.length === 0) return;
      var frame;
      try {
        frame = JSON.parse(raw);
      } catch (e) {
        return;
      }
      if (!frame || typeof frame !== 'object' || frame.op !== 'message') return;
      // 自己发出的消息补收副本：不通知
      if (frame.self_copy === true) return;
      if (isContactMuted(frame)) return;

      var key = frameKey(frame);
      if (key && seen.has(key)) return; // 同一帧重投：只处理一次
      if (key) rememberSeen(key);

      // 用户就在应用内（前台 + 页面可见）：站点自己有未读角标，不打扰
      if (isInForeground()) {
        var seenId = typeof frame.message_id === 'string' && frame.message_id
          ? frame.message_id : key;
        if (seenId) nativeCall('markMessageSeen', [seenId]);
        debug('skip notify (in app):', key);
        return;
      }

      var isGroup = typeof frame.group_id === 'string' && frame.group_id.length > 0;
      var preview = previewOf(frame.envelope);
      var title;
      var body;

      if (isGroup) {
        title = clip(cleanInline(frame.group_name) || '群聊', TITLE_LIMIT) || '群聊';
        var sender = cleanInline(frame.sender_card) || cleanInline(frame.from_name) || '群成员';
        body = sender + ': ' + preview;
      } else {
        title = clip(cleanInline(frame.from_name) || '新消息', TITLE_LIMIT) || '新消息';
        body = preview;
      }

      var path = conversationPath(frame, isGroup);
      var payload = {
        id: key || 'qn-' + Date.now(),
        tag: 'qn:' + path,
        title: title,
        body: body,
        path: path,
        group: isGroup,
        // 通知里的计数用「当前标题未读数」（原生 setUnread 同步的是同一份）
        count: readUnreadFromTitle(),
        silent: false,
      };

      nativeCall('notifyMessage', [JSON.stringify(payload)]);
      debug('notify', payload);
    }

    function attachSocket(socket) {
      if (!socket || typeof socket.addEventListener !== 'function') return;
      try {
        if (socket.__qnBound === true) return;
        socket.__qnBound = true;
      } catch (e) {
        // 某些内建对象不可扩展：仍然继续挂监听（可能重复挂，但 addEventListener 去重）
      }
      socket.addEventListener('message', function (event) {
        try {
          handleFrame(event && event.data);
        } catch (err) {
          debug('frame handling failed', err);
        }
      });
    }

    function installWebSocketHook() {
      var NativeWS = W.WebSocket;
      if (typeof NativeWS !== 'function') {
        debug('no WebSocket, skip');
        return;
      }
      if (NativeWS.__qnHooked === true) return;

      var ProxyCtor = W.Proxy || (typeof Proxy === 'function' ? Proxy : null);
      var ReflectObj = W.Reflect || (typeof Reflect === 'object' ? Reflect : null);
      if (typeof ProxyCtor !== 'function' || !ReflectObj || typeof ReflectObj.construct !== 'function') {
        debug('no Proxy/Reflect, skip ws hook');
        return;
      }

      var wrapped = new ProxyCtor(NativeWS, {
        construct: function (target, args, newTarget) {
          // 站点正常 `new WebSocket(url)` 时 newTarget 就是这层 Proxy，
          // 直接用 target 构造，保证内建 WebSocket 的行为完全不变；
          // 子类化时才透传真正的 newTarget。
          var ctor = newTarget && newTarget !== wrapped ? newTarget : target;
          var instance;
          try {
            instance = ReflectObj.construct(target, args, ctor);
          } catch (err) {
            instance = ReflectObj.construct(target, args, target);
          }
          try {
            attachSocket(instance);
          } catch (err2) {
            debug('attach socket failed', err2);
          }
          return instance;
        },
      });

      // 静态常量（CONNECTING/OPEN/CLOSING/CLOSED）Proxy 默认会透传到 target，
      // 这里再补一次 own 属性，兼容用 Object.keys 枚举常量的代码。
      var constants = ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'];
      for (var i = 0; i < constants.length; i++) {
        try {
          var name = constants[i];
          if (!(name in wrapped)) {
            Object.defineProperty(wrapped, name, {
              value: NativeWS[name],
              enumerable: true,
              configurable: true,
            });
          }
        } catch (e) {
          /* ignore */
        }
      }

      try {
        Object.defineProperty(NativeWS, '__qnHooked', { value: true, configurable: true });
      } catch (e) {
        debug('mark ws hook failed', e);
      }

      W.WebSocket = wrapped;
      info.features.webSocket = true;
    }

    /* ---------------------------------------------------------------- *
     * blob: 下载接管
     *
     * 站点导出备份 / 下载媒体都是「URL.createObjectURL(blob) + <a download>` +
     * anchor.click()`（backup.js saveBlob、media.js downloadMedia、
     * history-transfer.js triggerDownload）。WebView 对 blob: 下载支持很差：
     * 点击会落到 DownloadListener，弹「下载失败」。
     *
     * 这里在 document 的 **capture** 阶段拦截：
     *   1. 只有「href 是 blob: 且带 download 属性」的 <a> 才算，其它一律放行；
     *   2. 原生没实现这套接口（普通浏览器 / 未注入）时直接 return，不
     *      preventDefault —— 站点行为保持原样；
     *   3. blob 的真实字节从 URL.createObjectURL 缓存里取（站点 CSP 的
     *      connect-src 不含 blob:，fetch(blobUrl) 会被拦截）；缓存缺失时才用
     *      fetch 兜底。拿到 blob 后按 512KB 切片转 base64，逐块 appendBlobChunk，
     *      最后 finishBlobSave 落盘；任何一步失败 cancelBlobSave 收尾；
     *   4. 全程异步，不阻塞点击手势；异常只 log，绝不抛回站点。
     * ---------------------------------------------------------------- */

    /** blob: URL -> 正在保存中（同一 anchor 重复点击只保存一次） */
    var savingBlobs = new Set();

    /** blob: URL -> { blob, size, at }（createObjectURL 时登记，revoke 时删除） */
    var blobUrlCache = new Map();
    var blobUrlCacheBytes = 0;

    function forgetCachedBlob(url) {
      if (!url) return;
      var entry = blobUrlCache.get(url);
      if (!entry) return;
      blobUrlCache.delete(url);
      blobUrlCacheBytes -= Number(entry.size) || 0;
      if (blobUrlCacheBytes < 0) blobUrlCacheBytes = 0;
    }

    function rememberCachedBlob(url, blob) {
      if (!url) return;
      // 同一个 url 被重复登记时先扣掉旧值，避免字节数算重
      forgetCachedBlob(url);
      var size = Number(blob && blob.size) || 0;
      blobUrlCache.set(url, { blob: blob, size: size, at: Date.now() });
      blobUrlCacheBytes += size;
      // Map 迭代顺序 = 插入顺序：从最旧的开始淘汰
      while (
        blobUrlCache.size > MAX_BLOB_CACHE ||
        (blobUrlCacheBytes > MAX_BLOB_CACHE_BYTES && blobUrlCache.size > 1)
      ) {
        var iterator = blobUrlCache.keys().next();
        if (!iterator || iterator.done) break;
        forgetCachedBlob(iterator.value);
      }
    }

    function cachedBlobFor(href, anchor) {
      if (!href) return null;
      var entry = blobUrlCache.get(href);
      if (entry && entry.blob) return entry.blob;
      // 兜底：anchor.getAttribute('href') 的原始字符串（理论上与 .href 一致，
      // 站点是直接赋值 blob: 绝对 URL，这里只是防御）
      try {
        var raw =
          anchor && typeof anchor.getAttribute === 'function' ? anchor.getAttribute('href') : null;
        if (raw && String(raw) !== href) {
          entry = blobUrlCache.get(String(raw));
          if (entry && entry.blob) return entry.blob;
        }
      } catch (e) {
        /* ignore */
      }
      return null;
    }

    /**
     * 包装 URL.createObjectURL / revokeObjectURL。
     * 必须装在「立即段」：站点所有 blob URL 都是经它创建的，晚一步就漏。
     */
    function installBlobUrlCache() {
      var UrlCtor = W.URL;
      if (!UrlCtor || typeof UrlCtor.createObjectURL !== 'function') {
        debug('no URL.createObjectURL, blob cache disabled');
        return;
      }
      if (UrlCtor.__qnBlobCacheHooked === true) return;

      var originalCreate = UrlCtor.createObjectURL;
      var originalRevoke = UrlCtor.revokeObjectURL;

      /** 有的内建对象属性不可写：先直接赋值，失败再 defineProperty */
      function replaceMethod(name, value) {
        try {
          UrlCtor[name] = value;
          return true;
        } catch (err) {
          try {
            Object.defineProperty(UrlCtor, name, {
              value: value,
              writable: true,
              configurable: true,
            });
            return true;
          } catch (err2) {
            debug('cannot replace URL.' + name, err2);
            return false;
          }
        }
      }

      try {
        var patchedCreate = replaceMethod('createObjectURL', function (blob) {
          // 完全保持原语义（this / 参数 / 返回值），成功后才登记缓存
          var url = originalCreate.apply(this, arguments);
          try {
            rememberCachedBlob(url, blob);
            debug('blob cached', url);
          } catch (err) {
            debug('blob cache failed', err);
          }
          return url;
        });

        var patchedRevoke = false;
        if (typeof originalRevoke === 'function') {
          patchedRevoke = replaceMethod('revokeObjectURL', function (url) {
            // 先删缓存再转发：站点释放后我们也不该再持有 Blob
            try {
              forgetCachedBlob(url);
            } catch (err) {
              debug('blob cache drop failed', err);
            }
            return originalRevoke.apply(this, arguments);
          });
        }

        if (!patchedCreate) {
          debug('blob cache disabled (createObjectURL not writable)');
          return;
        }

        try {
          Object.defineProperty(UrlCtor, '__qnBlobCacheHooked', {
            value: true,
            configurable: true,
          });
        } catch (e) {
          /* 内建对象不可扩展也无所谓：一个 window 只会装一次 */
        }
        info.features.blobCache = true;
        info.features.blobCacheRevoke = patchedRevoke;
      } catch (err) {
        debug('blob cache install failed', err);
      }
    }

    function hasNative(method) {
      try {
        var api = W[NATIVE];
        return !!api && typeof api[method] === 'function';
      } catch (e) {
        return false;
      }
    }

    function errorText(err) {
      if (!err) return 'unknown';
      return err && err.message ? err.message : String(err);
    }

    /** 事件目标 -> 最近的 <a download>；没有就返回 null */
    function findDownloadAnchor(event) {
      var target = event ? event.target : null;
      if (!target) return null;
      try {
        if (typeof target.closest === 'function') {
          var found = target.closest('a[download]');
          if (found) return found;
        }
      } catch (e) {
        /* 非 Element（文本节点等）忽略 */
      }
      try {
        if (
          target.tagName &&
          String(target.tagName).toUpperCase() === 'A' &&
          typeof target.getAttribute === 'function' &&
          target.getAttribute('download') !== null
        ) {
          return target;
        }
      } catch (e) {
        /* ignore */
      }
      return null;
    }

    /** 文件名：anchor.download，缺省 'download'；去掉下载目录里非法的字符 */
    function downloadFileName(anchor) {
      var raw = '';
      try {
        raw = anchor.download;
      } catch (e) {
        raw = '';
      }
      if (!raw) {
        try {
          raw = anchor.getAttribute('download') || '';
        } catch (e) {
          raw = '';
        }
      }
      var name = cleanInline(raw)
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
        .slice(0, MAX_FILE_NAME);
      return name || 'download';
    }

    /** 去掉 FileReader.readAsDataURL 的 `data:*;base64,` 前缀 */
    function stripDataUrl(dataUrl) {
      var text = String(dataUrl == null ? '' : dataUrl);
      var comma = text.indexOf(',');
      if (comma < 0) return '';
      return text.slice(comma + 1);
    }

    /** Blob 片段 -> base64（无前缀）；FileReader 为主，arrayBuffer 兜底 */
    function blobToBase64(chunk) {
      return new Promise(function (resolve, reject) {
        var FileReaderCtor = W.FileReader;
        if (typeof FileReaderCtor === 'function') {
          try {
            var reader = new FileReaderCtor();
            reader.onload = function () {
              try {
                resolve(stripDataUrl(reader.result));
              } catch (err) {
                reject(err);
              }
            };
            reader.onerror = function () {
              reject(new Error('FileReader failed'));
            };
            reader.readAsDataURL(chunk);
            return;
          } catch (err) {
            debug('FileReader unavailable, fallback to arrayBuffer', err);
          }
        }
        if (chunk && typeof chunk.arrayBuffer === 'function') {
          chunk.arrayBuffer().then(function (buffer) {
            try {
              resolve(bytesToBase64(new Uint8Array(buffer)));
            } catch (err) {
              reject(err);
            }
          }, reject);
          return;
        }
        reject(new Error('no base64 encoder'));
      });
    }

    function bytesToBase64(bytes) {
      var binary = '';
      var step = 0x8000;
      for (var i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
      }
      if (typeof W.btoa !== 'function') throw new Error('btoa unavailable');
      return W.btoa(binary);
    }

    /** 顺序切片上传；任何一块被原生拒绝就抛错（外层负责 cancel） */
    function saveBlobChunks(token, blob) {
      var total = Number(blob.size) || 0;
      var offset = 0;
      function step() {
        if (offset >= total) return Promise.resolve(true);
        var end = Math.min(offset + BLOB_CHUNK, total);
        var chunk = blob.slice(offset, end);
        offset = end;
        return blobToBase64(chunk).then(function (base64) {
          var accepted = nativeCall('appendBlobChunk', [token, base64]);
          if (accepted === false) {
            throw new Error('appendBlobChunk rejected at byte ' + offset);
          }
          debug('blob chunk', offset + '/' + total);
          return step();
        });
      }
      return step();
    }

    function startBlobSave(anchor, href) {
      var fileName = downloadFileName(anchor);
      var token = '';
      debug('blob save start', fileName, href);

      function fail(err) {
        // token 拿到之后任何一步失败都要让原生删掉半成品
        if (token) {
          nativeCall('cancelBlobSave', [token]);
          token = '';
        }
        nativeCall('log', ['[qn-bridge] blob save failed: ' + errorText(err)]);
        debug('blob save failed', err);
      }

      function finish() {
        savingBlobs.delete(href);
      }

      /**
       * 取 blob：
       *   1) 优先 URL.createObjectURL 缓存（站点 CSP 的 connect-src 没有 blob:，
       *      fetch(blobUrl) 会被 CSP 拦掉 —— 实测真实 Chromium 就是 Failed to fetch）；
       *   2) 缓存缺失才回退 fetch（普通浏览器 / 站点没走 createObjectURL 的情况）。
       */
      function resolveBlob() {
        var cached = cachedBlobFor(href, anchor);
        if (cached) {
          debug('blob from createObjectURL cache', href);
          return Promise.resolve(cached);
        }
        var fetchFn = typeof W.fetch === 'function' ? W.fetch : null;
        if (!fetchFn) return Promise.reject(new Error('blob not cached and fetch unavailable'));
        debug('blob not cached, fallback to fetch', href);
        return fetchFn.call(W, href).then(function (response) {
          if (!response || response.ok === false) {
            throw new Error('fetch status ' + (response && response.status));
          }
          return response.blob();
        });
      }

      Promise.resolve()
        .then(resolveBlob)
        .then(function (blob) {
          if (!blob || typeof blob.size !== 'number') throw new Error('invalid blob');
          token = nativeCall('beginBlobSave', [fileName, blob.type || 'application/octet-stream']);
          if (typeof token !== 'string' || !token) {
            token = '';
            throw new Error('beginBlobSave refused');
          }
          return saveBlobChunks(token, blob).then(function () {
            var done = nativeCall('finishBlobSave', [token]);
            if (done === false) throw new Error('finishBlobSave rejected');
            // 成功后清掉 token：catch 里就不会误 cancel 一个已经落盘的东西
            token = '';
            debug('blob save done', fileName, Number(blob.size) || 0);
          });
        })
        .catch(fail)
        .then(finish);
    }

    function onDocumentClick(event) {
      try {
        if (!event || event.defaultPrevented === true) return;
        var anchor = findDownloadAnchor(event);
        if (!anchor) return;

        var href = '';
        try {
          href = String(anchor.href || '');
        } catch (e) {
          href = '';
        }
        if (!href) {
          try {
            href = String(anchor.getAttribute('href') || '');
          } catch (e) {
            href = '';
          }
        }
        if (!/^blob:/i.test(href)) return;

        // 原生没这套接口：完全放行，让站点/WebView 按原样处理
        if (
          !hasNative('beginBlobSave') ||
          !hasNative('appendBlobChunk') ||
          !hasNative('finishBlobSave')
        ) {
          debug('blob download left untouched (no native)');
          return;
        }

        // 拦下来：避免 WebView 再走 DownloadListener 报「下载失败」
        try {
          if (typeof event.preventDefault === 'function') event.preventDefault();
        } catch (e) {
          /* ignore */
        }
        try {
          if (typeof event.stopPropagation === 'function') event.stopPropagation();
        } catch (e) {
          /* ignore */
        }

        if (savingBlobs.has(href)) {
          debug('blob save already running', href);
          return;
        }
        savingBlobs.add(href);
        try {
          startBlobSave(anchor, href);
        } catch (err) {
          // 同步阶段就炸了：把去重标记撤掉，用户还能重试
          savingBlobs.delete(href);
          debug('blob save start failed', err);
        }
      } catch (err) {
        debug('download intercept failed', err);
      }
    }

    function installDownloadFeature() {
      if (info.features.download === true) return;
      var d = doc();
      if (!d || typeof d.addEventListener !== 'function') return;
      try {
        // capture=true：在任何站点自己的 click 处理（以及 WebView 的默认下载）
        // 之前拿到事件；站点 anchor 通常 click 完就 remove，这里必须同步取 href。
        d.addEventListener('click', onDocumentClick, true);
        info.features.download = true;
      } catch (err) {
        debug('download bridge failed', err);
      }
    }

    /* ---------------------------------------------------------------- *
     * 两段式安装：DOM 就绪补装
     * ---------------------------------------------------------------- */

    /** DOM 结构是否已经能装 watcher（head 有节点、且不在 loading） */
    function domLooksReady() {
      var d = doc();
      if (!d) return false;
      var state = '';
      try {
        state = String(d.readyState || '');
      } catch (e) {
        state = '';
      }
      if (state === 'loading') return false;
      return !!d.head;
    }

    /** 只在 DOM 就绪后执行的那批：标题、主题色、blob 下载、首轮同步 */
    function runDomFeatures() {
      try {
        installTitleFeature();
      } catch (err) {
        debug('title feature failed', err);
      }
      try {
        installThemeFeature();
      } catch (err) {
        debug('theme feature failed', err);
      }
      try {
        installDownloadFeature();
      } catch (err) {
        debug('download feature failed', err);
      }
      try {
        syncUnread();
      } catch (err) {
        debug('unread sync failed', err);
      }
      try {
        syncThemeColor();
      } catch (err) {
        debug('theme sync failed', err);
      }
      info.features.domReady = domLooksReady();
    }

    /**
     * 确保 DOM 相关能力已装。
     * 由三处触发（都是幂等的）：
     *   1) 本份注入的结尾；
     *   2) 本份注入挂的 DOMContentLoaded（document-start 场景）；
     *   3) 原生在 onPageFinished 再次 eval 这份脚本时（走 __QN_BRIDGE__.resumeDom）。
     */
    function ensureDomReady() {
      try {
        var d = doc();
        if (!d) return;
        if (domLooksReady()) {
          runDomFeatures();
          return;
        }
        var state = '';
        try {
          state = String(d.readyState || '');
        } catch (e) {
          state = '';
        }
        // 已经错过 DOMContentLoaded（interactive/complete）但 head 还没出现：
        // 照样补跑一次，watcher 自己的兜底逻辑会接管后续变化。
        if (state === 'interactive' || state === 'complete') {
          runDomFeatures();
          return;
        }
        // loading：等 DOMContentLoaded（once）
        if (info.features.domHook !== true) {
          info.features.domHook = true;
          addEvent(d, 'DOMContentLoaded', function () {
            info.features.domHook = false;
            try {
              ensureDomReady();
            } catch (err) {
              debug('DOMContentLoaded install failed', err);
            }
          });
        }
      } catch (err) {
        debug('ensureDomReady failed', err);
      }
    }

    /* ---------------- 立即安装（不依赖 DOM 结构） ---------------- */

    /** visibility 监听：不依赖 DOM 结构，document-start 就能挂 */
    function installVisibility() {
      addEvent(doc(), 'visibilitychange', function () {
        debug('visibility ->', isDocumentVisible());
        try {
          syncUnread();
        } catch (e) {
          /* ignore */
        }
        try {
          syncThemeColor();
        } catch (e) {
          /* ignore */
        }
      });
      info.features.visibility = true;
    }

    /** createObjectURL 缓存：必须最先装，站点所有 blob URL 都经过它 */
    try {
      installBlobUrlCache();
    } catch (err) {
      debug('blob cache hook failed', err);
    }

    try {
      installWebSocketHook();
    } catch (err) {
      debug('ws hook failed', err);
    }
    try {
      installVisibility();
    } catch (err) {
      debug('visibility hook failed', err);
    }
    try {
      // 客户端更新检查只排一次定时器；不依赖 DOM 结构
      scheduleClientUpdate();
    } catch (err) {
      debug('client update schedule failed', err);
    }

    info.installed = true;
    debug('installed v' + VERSION + ' (domPending=' + !domLooksReady() + ')');

    // 已经加载完（onPageFinished 二次注入 / 常规晚注入）就立刻补装；
    // 文档开始注入时这里只会挂上 DOMContentLoaded。
    ensureDomReady();
  }

  try {
    var W = typeof window !== 'undefined' ? window : null;
    if (W) install(W);
  } catch (err) {
    // 桥接自身初始化失败绝不影响站点；只在调试开关打开或原生在时留一条线索
    try {
      var root = typeof window !== 'undefined' ? window : null;
      if (root) {
        if (root.QN_DEBUG === true && root.console && typeof root.console.warn === 'function') {
          root.console.warn('[qn-bridge] init failed', err);
        }
        var api = root[NATIVE];
        if (api && typeof api.log === 'function') {
          api.log('[qn-bridge] init failed: ' + (err && err.message ? err.message : String(err)));
        }
      }
    } catch (e) {
      /* ignore */
    }
  }
})();
