/**
 * 栖鸟 Windows 注入桥（qiniao-inject.js）
 * ============================================
 *
 * 复用 Android release/android/app/src/main/assets/inject/qiniao-bridge.js 的
 * WebSocket 帧解析、消息预览清洗、标题未读逻辑，只保留 Windows 桌面端需要的部分：
 *
 *   - 钩住 window.WebSocket，监听 op === 'message' 的下行帧；
 *   - 自己发出的 self_copy 不通知，重投帧按 id 去重；
 *   - 标题 `(3) 栖鸟 · Ephemeral` 解析成未读数；
 *   - 通过 contextBridge 暴露的 window.qiniaoHost 把 payload 交给主进程显示 Toast。
 *
 * 约束：绝不影响站点；任何异常只吞掉；重复注入幂等。
 */
(function installQiNiaoInject() {
  'use strict';

  var W = typeof window !== 'undefined' ? window : null;
  if (!W) return;

  var VERSION = '1.0.11-windows';
  var MAX_SEEN = 300;
  var PREVIEW_LIMIT = 60;
  var TITLE_LIMIT = 80;
  var EMPTY_PREVIEW = '你收到一条新消息';

  var existing = null;
  try {
    existing = W.__QN_BRIDGE__ || null;
  } catch (_) {
    existing = null;
  }
  if (existing && existing.version) {
    try {
      if (typeof existing.resumeDom === 'function') existing.resumeDom();
    } catch (_) { /* ignore */ }
    return;
  }

  var info = { version: VERSION, installedAt: Date.now(), features: {} };
  W.__QN_BRIDGE__ = info;

  function debug() {
    if (W.QN_DEBUG !== true) return;
    try {
      var parts = [];
      for (var i = 0; i < arguments.length; i += 1) {
        parts.push(typeof arguments[i] === 'string' ? arguments[i] : JSON.stringify(arguments[i]));
      }
      if (W.console && W.console.debug) W.console.debug('[qn-bridge] ' + parts.join(' '));
    } catch (_) { /* ignore */ }
  }

  function host() {
    try {
      return W.qiniaoHost || null;
    } catch (_) {
      return null;
    }
  }

  function nativeCall(method, args) {
    try {
      var api = host();
      if (!api) return undefined;
      var fn = api[method];
      if (typeof fn !== 'function') return undefined;
      return fn.apply(api, args || []);
    } catch (_) {
      return undefined;
    }
  }

  function doc() {
    try {
      return W.document || null;
    } catch (_) {
      return null;
    }
  }

  function cleanInline(value) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/\s+/g, ' ').trim();
  }

  function clip(value, limit) {
    var text = value === null || value === undefined ? '' : String(value);
    if (!text) return '';
    var chars = typeof Array.from === 'function' ? Array.from(text) : text.split('');
    if (chars.length <= limit) return text;
    return chars.slice(0, limit).join('') + '…';
  }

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

  function previewOf(envelope) {
    var env = envelope && typeof envelope === 'object' ? envelope : {};
    var type = typeof env.type === 'string' && env.type ? env.type : 'text';
    var body = typeof env.body === 'string' ? env.body : '';
    var meta = env.meta && typeof env.meta === 'object' ? env.meta : null;

    if (type === 'image') return '[图片]';
    if (type === 'file') return '[文件]';
    if (type === 'audio') return '[语音]';
    if (type === 'redpacket') {
      var note = meta && typeof meta.note === 'string' ? cleanInline(meta.note) : '';
      return note ? '[Token 红包] ' + clip(note, 30) : '[Token 红包]';
    }
    if (type === 'markdown') return clip(markdownToText(body), PREVIEW_LIMIT) || EMPTY_PREVIEW;
    return clip(cleanInline(body), PREVIEW_LIMIT) || EMPTY_PREVIEW;
  }

  var seen = new Set();
  var mutedTargets = new Set();
  var mutedUsers = new Set();
  var mutedGroups = new Set();
  var contactPrefsReady = false;
  var pendingFrames = [];

  function flushPendingFrames() {
    if (!contactPrefsReady || pendingFrames.length === 0) return;
    var queued = pendingFrames.splice(0, pendingFrames.length);
    for (var i = 0; i < queued.length; i += 1) {
      try { handleFrame(queued[i]); } catch (_) { /* ignore */ }
    }
  }

  function applyContactPrefs(detail) {
    mutedTargets.clear();
    mutedUsers.clear();
    mutedGroups.clear();
    var prefs = detail && Array.isArray(detail.prefs) ? detail.prefs : [];
    for (var i = 0; i < prefs.length; i += 1) {
      var pref = prefs[i];
      if (!pref || pref.muted !== true) continue;
      var id = pref.targetId === undefined || pref.targetId === null ? '' : String(pref.targetId);
      if (!id) continue;
      var kind = pref.targetKind === 'group' ? 'group' : 'user';
      mutedTargets.add(kind + ':' + id);
      if (kind === 'group') mutedGroups.add(id);
      else mutedUsers.add(id);
    }
    contactPrefsReady = true;
    debug('contact prefs updated', { muted: mutedTargets.size });
    flushPendingFrames();
  }

  function applyContactPref(detail) {
    contactPrefsReady = true;
    if (!detail || detail.muted === undefined) {
      flushPendingFrames();
      return;
    }
    var id = detail.targetId === undefined || detail.targetId === null ? '' : String(detail.targetId);
    if (!id) return;
    var kind = detail.targetKind === 'group' ? 'group' : 'user';
    var key = kind + ':' + id;
    if (detail.muted === true) {
      mutedTargets.add(key);
      if (kind === 'group') mutedGroups.add(id);
      else mutedUsers.add(id);
    } else {
      mutedTargets.delete(key);
      if (kind === 'group') mutedGroups.delete(id);
      else mutedUsers.delete(id);
    }
    debug('contact pref updated', { key: key, muted: detail.muted === true });
    flushPendingFrames();
  }

  function installContactPrefsWatcher() {
    try {
      W.addEventListener('eim:contact-prefs', function (event) {
        try { applyContactPrefs(event && event.detail); } catch (_) { /* ignore */ }
      });
      W.addEventListener('eim:contact-pref', function (event) {
        try { applyContactPref(event && event.detail); } catch (_) { /* ignore */ }
      });
    } catch (_) { /* ignore */ }
  }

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
    var from = typeof frame.from === 'string' ? frame.from : '';
    var createdAt = frame.created_at === undefined || frame.created_at === null ? '' : String(frame.created_at);
    var body = frame.envelope && typeof frame.envelope.body === 'string' ? frame.envelope.body : '';
    if (!from && !createdAt && !body) return '';
    return from + '|' + createdAt + '|' + body.slice(0, 32);
  }

  function conversationPath(frame, isGroup) {
    if (isGroup) return '/chat/group/' + encodeURIComponent(String(frame.group_id));
    var from = frame.from === undefined || frame.from === null ? '' : frame.from;
    return '/chat/' + encodeURIComponent(String(from));
  }

  function readUnreadFromTitle() {
    var d = doc();
    if (!d) return 0;
    var raw = '';
    try { raw = String(d.title || ''); } catch (_) { return 0; }
    var match = /^\(\s*(\d+)\s*\+?\s*\)/.exec(raw);
    if (!match) return 0;
    var count = parseInt(match[1], 10);
    return isFinite(count) && count > 0 ? count : 0;
  }

  function handleFrame(raw) {
    if (!contactPrefsReady) {
      if (typeof raw === 'string' && raw.length > 0 && pendingFrames.length < MAX_SEEN) pendingFrames.push(raw);
      return;
    }
    if (typeof raw !== 'string' || raw.length === 0) return;
    var frame;
    try { frame = JSON.parse(raw); } catch (_) { return; }
    if (!frame || typeof frame !== 'object' || frame.op !== 'message') return;
    if (frame.self_copy === true) return;

    var key = frameKey(frame);
    if (key && seen.has(key)) return;
    if (key) rememberSeen(key);

    var isGroup = typeof frame.group_id === 'string' && frame.group_id.length > 0;
    var muteKey = isGroup
      ? 'group:' + String(frame.group_id)
      : 'user:' + String(frame.from === undefined || frame.from === null ? '' : frame.from);
    if (mutedTargets.has(muteKey) || (isGroup && mutedGroups.has(String(frame.group_id)))
      || (!isGroup && mutedUsers.has(String(frame.from ?? '')))) {
      debug('muted notification skipped', muteKey);
      return;
    }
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
      tag: 'qn:' + path,
      title: title,
      body: body,
      path: path,
      group: isGroup,
      muted: mutedTargets.has(muteKey),
      count: readUnreadFromTitle(),
    };
    nativeCall('notify', [payload]);
    debug('notify', payload);
  }

  function attachSocket(socket) {
    if (!socket || typeof socket.addEventListener !== 'function') return;
    try {
      if (socket.__qnBound === true) return;
      socket.__qnBound = true;
    } catch (_) { /* ignore */ }
    socket.addEventListener('message', function (event) {
      try { handleFrame(event && event.data); } catch (err) { debug('frame failed', err); }
    });
  }

  function installWebSocketHook() {
    var NativeWS = W.WebSocket;
    if (typeof NativeWS !== 'function') return;
    if (NativeWS.__qnHooked === true) return;
    var ProxyCtor = W.Proxy || (typeof Proxy === 'function' ? Proxy : null);
    var ReflectObj = W.Reflect || (typeof Reflect === 'object' ? Reflect : null);
    if (typeof ProxyCtor !== 'function' || !ReflectObj || typeof ReflectObj.construct !== 'function') return;

    var wrapped = new ProxyCtor(NativeWS, {
      construct: function (target, args, newTarget) {
        var ctor = newTarget && newTarget !== wrapped ? newTarget : target;
        var instance;
        try {
          instance = ReflectObj.construct(target, args, ctor);
        } catch (_) {
          instance = ReflectObj.construct(target, args, target);
        }
        try { attachSocket(instance); } catch (_) { /* ignore */ }
        return instance;
      },
    });

    var constants = ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'];
    for (var i = 0; i < constants.length; i += 1) {
      try {
        var name = constants[i];
        if (!(name in wrapped)) {
          Object.defineProperty(wrapped, name, {
            value: NativeWS[name],
            enumerable: true,
            configurable: true,
          });
        }
      } catch (_) { /* ignore */ }
    }

    try { Object.defineProperty(NativeWS, '__qnHooked', { value: true, configurable: true }); } catch (_) { /* ignore */ }
    try {
      W.WebSocket = wrapped;
      info.features.webSocket = true;
    } catch (_) { /* ignore */ }
  }

  var lastUnread = -1;

  function syncUnread() {
    var next = readUnreadFromTitle();
    if (next === lastUnread) return;
    lastUnread = next;
    nativeCall('setUnread', [next]);
    debug('unread ->', next);
  }

  function installTitleFeature() {
    if (info.features.title === true) return;
    var d = doc();
    if (!d) return;
    var MO = W.MutationObserver;
    if (typeof MO !== 'function') {
      syncUnread();
      return;
    }
    try {
      var target = d.head || d.documentElement || d;
      if (!target) return;
      var observer = new MO(function () {
        try { syncUnread(); } catch (_) { /* ignore */ }
      });
      observer.observe(target, { childList: true, subtree: true, characterData: true });
      info.features.title = true;
      info.features.titleObserver = true;
    } catch (_) { /* ignore */ }
    syncUnread();
  }

  function ensureDomReady() {
    var d = doc();
    if (!d) return;
    if (d.readyState === 'loading') return;
    try { installTitleFeature(); } catch (_) { /* ignore */ }
    try { syncUnread(); } catch (_) { /* ignore */ }
  }

  /* ---------------------- v76：站点更新 / 客户端更新检查 ---------------------- */

  var SITE_UPDATE_EVENT = 'qiniao:site-update';
  var CLIENT_CHECK_DELAY_MS = 4000;
  var clientCheckStarted = false;

  /**
   * 网页 main.js 检测到 `/healthz` build 变化时派发可取消事件。
   * 有原生宿主时 `preventDefault()` 表示「客户端已接管」，网页不再弹自己的 toast；
   * 纯浏览器（没有宿主）不拦，原 toast 照常出现。
   * 同一个 build 的去重交给主进程（这里不吞事件，避免连发时丢掉真正的新 build）。
   */
  function forwardSiteUpdate(event) {
    var api = host();
    if (!api || typeof api.siteUpdate !== 'function') return;
    var detail = event && event.detail && typeof event.detail === 'object' ? event.detail : {};
    var build = clip(cleanInline(detail.build), 80);
    var previous = clip(cleanInline(detail.previous), 80);
    if (!build) return;
    try {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
    } catch (_) { /* ignore */ }
    nativeCall('siteUpdate', [{ build: build, previous: previous }]);
    info.features.siteUpdate = true;
    debug('site update ->', build);
  }

  function installSiteUpdateWatcher() {
    if (info.features.siteUpdateWatcher === true) return;
    try {
      if (typeof W.addEventListener !== 'function') return;
      W.addEventListener(SITE_UPDATE_EVENT, forwardSiteUpdate, true);
      info.features.siteUpdateWatcher = true;
    } catch (_) { /* ignore */ }
  }

  /**
   * 页面加载后约 4 秒请求一次站点下载配置，把 JSON 交给主进程比较版本。
   * 公开接口：`cache: 'no-store'` + `credentials: 'omit'`，不缓存、不带登录态；
   * 每次页面加载只检查一次；刷新/重新进入页面会重新检查（契约允许），
   * 新网页接管时不查询；取消与忽略只关闭当次提示。
   */
  function runClientUpdateCheck() {
    if (W.__qiniaoClientUpdateManaged === true) return;
    var api = host();
    if (!api || typeof api.clientUpdate !== 'function') return;
    var fetchFn = W.fetch;
    if (typeof fetchFn !== 'function') return;
    var request;
    try {
      request = fetchFn.call(W, '/api/site/download', {
        cache: 'no-store',
        credentials: 'omit',
        headers: { Accept: 'application/json' },
      });
    } catch (_) {
      return;
    }
    if (!request || typeof request.then !== 'function') return;
    request.then(function (response) {
      if (!response || !response.ok) return null;
      return typeof response.json === 'function' ? response.json() : null;
    }).then(function (data) {
      if (W.__qiniaoClientUpdateManaged === true) return;
      if (!data || typeof data !== 'object') return;
      try {
        api.clientUpdate(data);
        info.features.clientUpdate = true;
        debug('client update payload forwarded');
      } catch (_) { /* ignore */ }
    }).catch(function () {
      /* 检查失败静默：后台行为，不打扰聊天 */
    });
  }

  function scheduleClientUpdateCheck() {
    if (clientCheckStarted) return;
    clientCheckStarted = true;
    var timer = W.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null);
    if (!timer) return;
    var d = doc();
    var start = function () { timer(runClientUpdateCheck, CLIENT_CHECK_DELAY_MS); };
    try {
      if (d && d.readyState === 'loading' && typeof d.addEventListener === 'function') {
        d.addEventListener('DOMContentLoaded', start, { once: true });
      } else {
        start();
      }
    } catch (_) { /* ignore */ }
  }

  info.resumeDom = ensureDomReady;
  try { installContactPrefsWatcher(); } catch (err) { debug('contact prefs watcher failed', err); }
  try { installSiteUpdateWatcher(); } catch (err) { debug('site update watcher failed', err); }
  try { scheduleClientUpdateCheck(); } catch (err) { debug('client update check failed', err); }
  try { installWebSocketHook(); } catch (err) { debug('ws hook failed', err); }
  try {
    if (doc() && doc().readyState !== 'loading') ensureDomReady();
    else {
      var d = doc();
      if (d && typeof d.addEventListener === 'function') {
        d.addEventListener('DOMContentLoaded', ensureDomReady, { once: true });
      }
    }
  } catch (_) { /* ignore */ }
  debug('installed', info.version);
})();
