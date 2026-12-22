'use strict';

/* 渲染进程：只通过 preload 暴露的 window.qiniao 与主进程通信。 */

const api = window.qiniao;
const $ = (id) => document.getElementById(id);
const numberFormat = new Intl.NumberFormat('zh-CN');
const MAX_LOGS = 200;

const appState = {
  paired: false,
  mode: 'reverse',
  version: '1.4.5',
  closeBehavior: 'ask',
  installKind: 'unknown',
  dataDir: '',
  forward: { host: '127.0.0.1', port: 8781, peerToken: '' },
  manual: null,
  peer: null,
  accel: { enabled: true, state: 'idle', ip: null, ttfbMs: null },
  links: {
    platform: { state: 'idle', retryInMs: null, lastError: null, remote: null, url: '' },
    astrbot: {
      state: 'idle', retryInMs: null, lastError: null, target: '', listening: false, peer: null,
    },
  },
  counters: {
    from_peer_frames: 0,
    from_peer_bytes: 0,
    to_peer_frames: 0,
    to_peer_bytes: 0,
    dropped: 0,
    errors: 0,
  },
  logs: [],
};

const STATE_LABELS = {
  idle: '未连接',
  connecting: '连接中',
  listening: '监听中',
  open: '已连接',
  retrying: '重连中',
  blocked: '已停止',
  revoked: '已失效',
  closed: '已断开',
};

const MODE_LABELS = { reverse: '反向', forward: '正向' };

const CLOSE_BEHAVIOR_META = {
  ask: { label: '每次询问' },
  tray: { label: '隐藏到托盘' },
  quit: { label: '退出栖鸟桥' },
};

const INSTALL_KIND_LABELS = {
  installed: '安装版',
  portable: '便携版',
  linux: 'Linux 解压版',
  dev: '开发运行',
  unknown: '未知',
};

let toastTimer = null;
let pairNoticeTimer = null;
let unpairTimer = null;
let pairBusy = false;
let manualBusy = false;
let unpairedMode = 'reverse';
let editMode = 'reverse';

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function stateLabel(state) {
  return STATE_LABELS[state] || '未知';
}

function modeLabel(mode) {
  return MODE_LABELS[mode === 'forward' ? 'forward' : 'reverse'];
}

function timeText(t) {
  const date = new Date(t || Date.now());
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function showToast(text, kind = 'info') {
  const toast = $('toast');
  if (!text) return;
  toast.textContent = text;
  toast.className = `toast${kind === 'error' ? ' error' : ''}`;
  toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
    toastTimer = null;
  }, 3200);
}

function showPairNotice(text, kind = 'error') {
  const notice = $('pair-notice');
  notice.textContent = text;
  notice.className = `notice${kind === 'info' ? ' info' : ''}`;
  notice.hidden = false;
  if (pairNoticeTimer) clearTimeout(pairNoticeTimer);
  pairNoticeTimer = setTimeout(() => {
    notice.hidden = true;
    pairNoticeTimer = null;
  }, 8000);
}

function clearPairNotice() {
  const notice = $('pair-notice');
  if (!notice) return;
  notice.hidden = true;
  notice.textContent = '';
}

function countCodeChars(value) {
  return String(value || '').replace(/[^0-9A-Za-z]/g, '').length;
}

function caretForCodeChars(value, charCount) {
  if (charCount <= 0) return 0;
  let seen = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (/[0-9A-Za-z]/.test(value[i])) {
      seen += 1;
      if (seen >= charCount) return i + 1;
    }
  }
  return value.length;
}

function accelText(accel) {
  if (!accel) return '';
  if (accel.enabled === false) return 'CF 加速已关闭';
  if (accel.state === 'applied' && accel.ip) {
    return `CF ${accel.ip}${Number.isFinite(accel.ttfbMs) ? ` · ${accel.ttfbMs}ms` : ''}`;
  }
  if (accel.state === 'scanning') return 'CF 测速中…';
  if (accel.state === 'fallback') return '系统 DNS（加速不可用）';
  if (accel.state === 'skipped') return '系统 DNS';
  return '系统 DNS';
}

// ---------------------------------------------------------------------------
// 方向切换 / 字段
// ---------------------------------------------------------------------------

function applyModeButtons(container, mode) {
  if (!container) return;
  for (const button of container.querySelectorAll('[data-mode]')) {
    button.dataset.active = button.dataset.mode === mode ? '1' : '0';
  }
}

function applyFieldMode(scope, mode) {
  if (!scope) return;
  for (const node of scope.querySelectorAll('[data-field-mode]')) {
    node.hidden = node.dataset.fieldMode !== mode;
  }
}

function setupModeSwitch(container, onChange) {
  if (!container) return;
  container.addEventListener('click', (event) => {
    const button = event.target.closest('[data-mode]');
    if (!button) return;
    onChange(api.normalizeMode(button.dataset.mode));
  });
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

function setView(paired) {
  $('view-unpaired').hidden = paired;
  $('view-paired').hidden = !paired;
}

function renderTopbar() {
  const version = appState.version || '1.3.2';
  $('version-pill').textContent = `v${version}`;
  $('version-foot').textContent = version;
  $('device-line').textContent = appState.deviceName
    ? `${appState.platform === 'windows' ? 'Windows' : appState.platform === 'linux' ? 'Linux' : appState.platform} · ${appState.deviceName}`
    : '';

  const closeButton = $('btn-hide');
  if (closeButton) {
    const label = CLOSE_BEHAVIOR_META[appState.closeBehavior]
      ? CLOSE_BEHAVIOR_META[appState.closeBehavior].label
      : '关闭';
    const title = appState.closeBehavior === 'ask' ? '关闭' : `关闭（${label}）`;
    closeButton.title = title;
    closeButton.setAttribute('aria-label', title);
  }

  let text = '未配对';
  if (appState.paired) {
    const platformState = appState.links.platform.state;
    const peerState = appState.links.astrbot.state;
    if (platformState === 'blocked') text = '平台被占用';
    else if (platformState === 'revoked') text = '配对已失效';
    else if (appState.mode === 'forward' && peerState === 'listening') {
      text = platformState === 'open' ? '等待对端连入' : '监听中';
    } else if (platformState === 'open' && peerState === 'open') text = '在线';
    else if (platformState === 'connecting' || peerState === 'connecting') text = '连接中';
    else if (platformState === 'retrying' || peerState === 'retrying') text = '重连中';
    else text = '离线';
  }
  $('topbar-status').textContent = text;
}

function renderLinkCard(prefix, link, mode) {
  const dot = $(`dot-${prefix}`);
  const badge = $(`badge-${prefix}`);
  const meta = $(`meta-${prefix}`);
  const card = $(`card-${prefix}`);
  if (!dot || !badge || !meta) return;

  const state = link.state || 'idle';
  dot.dataset.state = state === 'listening' ? 'connecting' : state;
  badge.dataset.state = state;
  badge.textContent = state === 'listening' ? '监听中' : stateLabel(state);

  let text = '';
  let tone = '';
  if (prefix === 'platform') {
    const accel = accelText(appState.accel);
    if (state === 'open') {
      text = `${link.remote ? `远端 ${link.remote}` : '已建立连接'} · ${accel}`;
    } else if (state === 'connecting') {
      text = `正在握手… · ${accel}`;
    } else if (state === 'retrying') {
      const seconds = link.retryInMs != null ? Math.max(1, Math.ceil(link.retryInMs / 1000)) : null;
      text = seconds ? `${seconds}s 后重连` : '等待重连';
      if (link.lastError) text += ` · ${link.lastError}`;
      tone = 'is-warn';
    } else if (state === 'blocked' || state === 'revoked') {
      text = link.lastError || stateLabel(state);
      tone = 'is-error';
    } else {
      text = '未连接';
    }
  } else if (mode === 'forward') {
    const peer = link.peer || appState.peer;
    if (state === 'listening') {
      text = `监听 ${link.target || '—'} · 等待对端连入`;
    } else if (state === 'open') {
      text = peer && peer.remote ? `对端 ${peer.remote}` : '对端已连接';
      if (peer && peer.self_id) text += ` · self_id ${peer.self_id}`;
    } else if (state === 'retrying') {
      text = `监听异常${link.lastError ? `：${link.lastError}` : ''}`;
      tone = 'is-error';
    } else {
      text = '未开始监听';
    }
  } else if (state === 'open') {
    text = `已连接${link.target ? ` · ${link.target}` : ''}`;
  } else if (state === 'connecting') {
    text = '正在连接…';
  } else if (state === 'retrying') {
    const seconds = link.retryInMs != null ? Math.max(1, Math.ceil(link.retryInMs / 1000)) : null;
    text = seconds ? `${seconds}s 后重连` : '等待重连';
    if (link.lastError) text += ` · ${link.lastError}`;
    tone = 'is-warn';
  } else if (state === 'blocked' || state === 'revoked') {
    text = link.lastError || stateLabel(state);
    tone = 'is-error';
  } else {
    text = '未连接';
  }

  meta.className = `link-meta${tone ? ` ${tone}` : ''}`;
  meta.textContent = text;
  if (card) card.classList.toggle('is-error', state === 'blocked' || state === 'revoked');
}

function renderLinks() {
  renderLinkCard('platform', appState.links.platform, appState.mode);
  renderLinkCard('astrbot', appState.links.astrbot, appState.mode);

  const platformUrl = appState.pair ? appState.pair.gatewayUrl : '';
  const peerUrl = appState.mode === 'forward'
    ? appState.links.astrbot.target || ''
    : (appState.astrbotUrl || appState.links.astrbot.target || '');
  const platformEl = $('url-platform');
  const peerEl = $('url-astrbot');
  platformEl.textContent = platformUrl || '—';
  platformEl.title = platformUrl;
  peerEl.textContent = peerUrl || '—';
  peerEl.title = peerUrl;

  $('peer-name').textContent = appState.mode === 'forward' ? '对端' : 'AstrBot';
  const chip = $('mode-chip');
  chip.textContent = modeLabel(appState.mode);
  chip.dataset.mode = appState.mode;
}

function renderCounters() {
  const counters = appState.counters || {};
  $('c-rec-frames').textContent = numberFormat.format(counters.from_peer_frames || 0);
  $('c-sent-frames').textContent = numberFormat.format(counters.to_peer_frames || 0);
  $('c-rec-bytes').textContent = numberFormat.format(counters.from_peer_bytes || 0);
  $('c-sent-bytes').textContent = numberFormat.format(counters.to_peer_bytes || 0);
  $('c-rec-bytes').title = `${numberFormat.format(counters.from_peer_bytes || 0)} 字节`;
  $('c-sent-bytes').title = `${numberFormat.format(counters.to_peer_bytes || 0)} 字节`;
}

function renderToggles() {
  const auto = $('toggle-auto-launch');
  if (auto) auto.checked = appState.autoLaunch === true;
  const accel = $('toggle-accel');
  if (accel) accel.checked = !appState.accel || appState.accel.enabled !== false;
}

function renderSettings() {
  const behavior = CLOSE_BEHAVIOR_META[appState.closeBehavior] ? appState.closeBehavior : 'ask';
  for (const button of document.querySelectorAll('#close-choices [data-behavior]')) {
    const active = button.dataset.behavior === behavior;
    button.dataset.active = active ? '1' : '0';
    button.setAttribute('aria-checked', active ? 'true' : 'false');
  }
  const meta = $('settings-meta');
  if (meta) {
    const kind = INSTALL_KIND_LABELS[appState.installKind] || INSTALL_KIND_LABELS.unknown;
    meta.textContent = `栖鸟桥 v${appState.version || '1.3.2'} · ${kind}`;
  }
  const dataLabel = $('data-dir-label');
  if (dataLabel) {
    dataLabel.textContent = appState.dataDir || '';
    dataLabel.title = appState.dataDir || '';
  }
}

function createLogLine(entry) {
  const line = document.createElement('div');
  line.className = 'log-line';
  line.dataset.level = entry.level || 'info';

  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = timeText(entry.t);

  const level = document.createElement('span');
  level.className = 'log-level';
  level.textContent = entry.level === 'warn' ? 'WARN' : entry.level === 'error' ? 'ERR' : 'INFO';

  const message = document.createElement('span');
  message.className = 'log-msg';
  message.textContent = entry.msg;

  line.append(time, level, message);
  return line;
}

function isConsoleAtBottom() {
  const consoleEl = $('log-console');
  return consoleEl.scrollHeight - consoleEl.scrollTop - consoleEl.clientHeight < 36;
}

function scrollConsoleToBottom() {
  const consoleEl = $('log-console');
  consoleEl.scrollTop = consoleEl.scrollHeight;
}

function updateLogCount() {
  $('log-count').textContent = `${appState.logs.length} / ${MAX_LOGS}`;
  $('log-empty').hidden = appState.logs.length > 0;
}

function appendLog(entry) {
  if (!entry || typeof entry.msg !== 'string') return;
  const consoleEl = $('log-console');
  const atBottom = isConsoleAtBottom();
  appState.logs.push(entry);
  consoleEl.appendChild(createLogLine(entry));
  while (appState.logs.length > MAX_LOGS) {
    appState.logs.shift();
    const first = consoleEl.querySelector('.log-line');
    if (first) first.remove();
  }
  updateLogCount();
  if (atBottom) scrollConsoleToBottom();
}

function seedLogs(logs) {
  const consoleEl = $('log-console');
  consoleEl.querySelectorAll('.log-line').forEach((node) => node.remove());
  appState.logs = [];
  for (const entry of Array.isArray(logs) ? logs : []) {
    appState.logs.push(entry);
    consoleEl.appendChild(createLogLine(entry));
  }
  while (appState.logs.length > MAX_LOGS) appState.logs.shift();
  updateLogCount();
  scrollConsoleToBottom();
}

function renderUnpairedMeta() {
  const base = $('pair-base');
  if (!base.value) base.value = appState.pair ? appState.pair.base : 'https://qiniao.us.ci';
  const astrbot = $('unpaired-astrbot');
  if (astrbot && !astrbot.dataset.touched) astrbot.value = appState.astrbotUrl || 'ws://127.0.0.1:8780/ws';
  const host = $('unpaired-host');
  if (host && !host.dataset.touched) host.value = appState.forward.host === 'all' ? 'all' : '127.0.0.1';
  const port = $('unpaired-port');
  if (port && !port.dataset.touched) port.value = String(appState.forward.port || 8781);
  const token = $('unpaired-peer-token');
  if (token && !token.dataset.touched) token.value = appState.forward.peerToken || '';
  applyModeButtons($('unpaired-mode'), unpairedMode);
  applyFieldMode($('unpaired-fields'), unpairedMode);
}

function fillPeerEditor() {
  editMode = appState.mode;
  applyModeButtons($('edit-mode'), editMode);
  applyFieldMode($('edit-fields'), editMode);
  $('edit-astrbot').value = appState.astrbotUrl || 'ws://127.0.0.1:8780/ws';
  $('edit-host').value = appState.forward.host === 'all' ? 'all' : '127.0.0.1';
  $('edit-port').value = String(appState.forward.port || 8781);
  $('edit-peer-token').value = appState.forward.peerToken || '';
}

function applyState(next, options = {}) {
  if (!next) return;
  const previousPaired = appState.paired;
  const previousMode = appState.mode;
  Object.assign(appState, next);
  // 旧版主进程的 state 没有 manual 段：显式清空，避免残留上一次读到的配置
  if (!Object.prototype.hasOwnProperty.call(next, 'manual')) appState.manual = null;
  if (Array.isArray(next.logs)) seedLogs(next.logs);

  if (!appState.paired && next.mode) unpairedMode = next.mode;
  if (appState.paired && previousMode !== appState.mode) $('peer-edit').hidden = true;

  setView(appState.paired === true);
  renderTopbar();
  renderUnpairedMeta();
  renderLinks();
  renderCounters();
  renderToggles();
  renderSettings();
  renderManual();

  if (appState.paired && !previousPaired) {
    $('peer-edit').hidden = true;
    clearPairNotice();
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    $('toast').hidden = true;
  }

  // 契约 §8.2：配对成功 / 深链 qiniao-bridge://config → 打开配置页（展开直连面板 + 滚到接入向导）
  if (next.openConfig === true) {
    setManualExpanded(true);
    if (next.configTab === 'astrbot' || next.configTab === 'maibot') {
      setWizardTab(next.configTab);
    }
    const panel = $('manual-panel');
    if (panel && typeof panel.scrollIntoView === 'function') {
      panel.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
    renderWizard();
  }

  if (next.notice && next.notice.text) {
    showToast(next.notice.text, next.notice.level === 'error' ? 'error' : 'info');
    if (!appState.paired && next.notice.level === 'error') {
      showPairNotice(next.notice.text, 'error');
    }
  }
  if (options.forceLogs) scrollConsoleToBottom();
}

// ---------------------------------------------------------------------------
// 直连模式（手动配置）
// ---------------------------------------------------------------------------

const MANUAL_FIELD_IDS = [
  'manual-platform-url',
  'manual-platform-token',
  'manual-platform-self',
  'manual-peer-url',
  'manual-peer-token',
  'manual-peer-self',
];

const MANUAL_TOKEN_LEGS = ['platform', 'peer'];

/* 主进程没有 manual 段（旧版本）或 preload 没有暴露通道时，面板只读并禁用按钮。 */
function manualSupported() {
  return typeof api.applyManual === 'function'
    && Boolean(appState.manual && typeof appState.manual === 'object');
}

function manualMode() {
  const manual = appState.manual;
  const raw = manual && manual.mode ? manual.mode : appState.mode;
  return raw === 'forward' ? 'forward' : 'reverse';
}

function isWsUrl(value) {
  const text = String(value || '').trim();
  if (!/^wss?:\/\//i.test(text)) return false;
  try {
    const url = new URL(text);
    return (url.protocol === 'ws:' || url.protocol === 'wss:') && Boolean(url.host);
  } catch (_) {
    return false;
  }
}

function showManualNotice(text, kind = 'error') {
  const notice = $('manual-notice');
  if (!notice) return;
  if (!text) {
    notice.hidden = true;
    notice.textContent = '';
    return;
  }
  notice.className = `notice${kind === 'info' ? ' info' : ''}`;
  notice.textContent = text;
  notice.hidden = false;
}

function applyManualBusyState() {
  const supported = manualSupported();
  const applyButton = $('manual-apply');
  if (applyButton) {
    applyButton.disabled = !supported || manualBusy;
    applyButton.textContent = manualBusy ? '应用中…' : '应用并连接';
  }
  const clearButton = $('manual-clear');
  if (clearButton) clearButton.disabled = !supported || manualBusy;
  const modeSelect = $('manual-mode-select');
  if (modeSelect) modeSelect.disabled = !supported || manualBusy;
  const enabled = $('manual-enabled');
  if (enabled) enabled.disabled = !supported || manualBusy;
  // 快速配置那一组输入/tab 也要跟着禁用（旧主进程不支持直连时整块只读）
  for (const id of QUICK_IDS) {
    const el = $(id);
    if (!el) continue;
    el.disabled = !supported || manualBusy;
  }
}

/* token 只进不出：这里只读 tokenSet，永远不把明文写回输入框。 */
function renderManualTokenState(leg, tokenSet) {
  const stateEl = $(`manual-${leg}-token-state`);
  if (stateEl) {
    stateEl.textContent = tokenSet === true ? '已设置 ••••' : '未设置';
    stateEl.dataset.set = tokenSet === true ? '1' : '0';
  }
  const clearButton = $(`manual-${leg}-token-clear`);
  if (clearButton) clearButton.hidden = tokenSet !== true;
}

function renderManual() {
  const panel = $('manual-panel');
  if (!panel) return;
  const supported = manualSupported();
  const manual = supported ? appState.manual : null;

  const unsupported = $('manual-unsupported');
  if (unsupported) unsupported.hidden = supported;

  for (const id of MANUAL_FIELD_IDS) {
    const el = $(id);
    if (el) el.disabled = !supported;
  }

  const enabled = $('manual-enabled');
  if (enabled) {
    enabled.disabled = !supported;
    if (supported && !enabled.dataset.touched) enabled.checked = manual.enabled === true;
  }

  const badge = $('manual-state');
  if (badge) {
    if (!supported) {
      badge.textContent = '不可用';
      badge.dataset.on = '0';
    } else if (manual.enabled === true) {
      const linkState = appState.links && appState.links.platform
        ? appState.links.platform.state
        : 'idle';
      badge.textContent = `已启用 · ${stateLabel(linkState)}`;
      badge.dataset.on = '1';
    } else {
      badge.textContent = '未启用';
      badge.dataset.on = '0';
    }
  }

  // 方向既可以在面板里选（写进补丁），也会被 state 回填：用户改过就不要被广播覆盖
  const modeSelect = $('manual-mode-select');
  if (modeSelect && supported) {
    modeSelect.disabled = manualBusy;
    if (!modeSelect.dataset.touched) modeSelect.value = manualMode();
  }
  const draftMode = modeSelect && !modeSelect.dataset.touched
    ? (modeSelect.value === 'forward' ? 'forward' : 'reverse')
    : manualMode();
  const mode = draftMode;
  const modeEl = $('manual-mode');
  if (modeEl) {
    modeEl.textContent = mode === 'forward' ? '正向（本机监听，等对端连入）' : '反向（本机拨对端地址）';
  }
  const listenEl = $('manual-listen');
  if (listenEl) {
    const forward = appState.forward || { host: '127.0.0.1', port: 8781 };
    listenEl.textContent = mode === 'forward'
      ? `${forward.host === 'all' ? '0.0.0.0' : forward.host}:${forward.port || 8781}`
      : '不监听（反向模式）';
  }
  const peerHint = $('manual-peer-hint');
  if (peerHint) {
    peerHint.textContent = mode === 'reverse'
      ? '反向模式必填：本机拨这个地址'
      : '正向模式不拨对端地址，监听参数沿用上方「方向 / 对端」';
  }

  applyManualBusyState();
  if (!supported) return;

  const platform = manual.platform || {};
  const peer = manual.peer || {};
  const fill = (id, value) => {
    const el = $(id);
    if (!el || el.dataset.touched) return;
    el.value = value || '';
  };
  fill('manual-platform-url', platform.url);
  fill('manual-platform-self', platform.selfId);
  fill('manual-peer-url', peer.url);
  fill('manual-peer-self', peer.selfId);

  renderManualTokenState('platform', platform.tokenSet === true);
  renderManualTokenState('peer', peer.tokenSet === true);
  fillQuickFromState(manual);
  renderQuickPreview();
  if (manualEditor === 'detail') applyQuickReverse();
}

/**
 * 对端腿的两种填法（v1.4.1）：
 *   - quick（快速）：只填「监听方的 IP + 端口」。拨出方向拼成 `<ws|wss>://<ip>:<端口>/ws`；
 *     监听方向只写 forward.host/port。适合绝大多数人；
 *   - detail（详细）：直接编辑完整 ws(s) 地址，路径不是 /ws 时（OneBot 别的网关路径）用这个。
 *
 * 单一真源：反向的「主机/端口/加密」永远写进 `manual-peer-url`（快速只是它的可视化编辑器），
 * 所以切到详细就能直接改 URL，切回快速也能从 URL 反解出来 —— 不会出现两份配置打架。
 */
let manualEditor = 'quick';

const QUICK_IDS = [
  'manual-quick-host',
  'manual-quick-port',
  'manual-quick-secure',
  'manual-quick-token',
  'manual-quick-listen',
  'manual-quick-listen-port',
  'manual-quick-listen-token',
  'manual-tab-quick',
  'manual-tab-detail',
];

function manualModeFromSelect() {
  const modeEl = $('manual-mode-select');
  return modeEl && modeEl.value === 'forward' ? 'forward' : 'reverse';
}

/** `ws://host:port/ws` → { scheme, host, port }；不是这个形状就返回 null（交给详细配置）。 */
function parseQuickPeerUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return null;
    const port = url.port ? Number(url.port) : (url.protocol === 'wss:' ? 443 : 80);
    return {
      scheme: url.protocol === 'wss:' ? 'wss' : 'ws',
      host: url.hostname,
      port,
      path: url.pathname || '/',
    };
  } catch (_) {
    return null;
  }
}

/** 把快速配置的「主机 + 端口 + 加密」拼成对端 URL，写回详细配置那个输入框。 */
function applyQuickReverse() {
  const hostValue = ($('manual-quick-host') || {}).value || '';
  const host = String(hostValue).trim();
  const portRaw = String(($('manual-quick-port') || {}).value || '').trim();
  const scheme = ($('manual-quick-secure') || {}).value === 'wss' ? 'wss' : 'ws';
  const target = $('manual-peer-url');
  if (!target) return;
  if (!host || !portRaw) {
    // 清空快速输入时不要把用户手写的 URL 抹掉：只有在「它本来就是快速拼出来的」才跟着清
    if (target.dataset.quick === '1' && !host && !portRaw) {
      target.value = '';
      delete target.dataset.quick;
    }
    return;
  }
  target.value = `${scheme}://${host}:${portRaw}/ws`;
  target.dataset.quick = '1';
  delete target.dataset.touched;
}

/** 预览行：拨出方向展示「将连接 …」，监听方向展示「对端请连 …」。 */
function renderQuickPreview() {
  const mode = manualModeFromSelect();
  const reverseEl = $('manual-quick-preview');
  if (reverseEl) {
    const host = String(($('manual-quick-host') || {}).value || '').trim();
    const port = String(($('manual-quick-port') || {}).value || '').trim();
    const scheme = ($('manual-quick-secure') || {}).value === 'wss' ? 'wss' : 'ws';
    reverseEl.textContent = host && port
      ? `将连接 ${scheme}://${host}:${port}/ws`
      : '填上对端的 IP（或域名）与端口，会自动拼出 ws 地址';
  }
  const forwardEl = $('manual-quick-listen-preview');
  if (forwardEl) {
    const rawHost = String(($('manual-quick-listen') || {}).value || '').trim();
    const port = String(($('manual-quick-listen-port') || {}).value || '').trim();
    const host = !rawHost || rawHost === '0.0.0.0' || rawHost === 'all' ? '0.0.0.0' : rawHost;
    // 绑非回环地址就等于对局域网开放：只有 all 会强制 token，这里给出明确提醒
    const exposeHint = host !== '127.0.0.1'
      ? '（对局域网开放，强烈建议填桥的 token）'
      : '';
    forwardEl.textContent = port
      ? `对端请连 ws://${host === '0.0.0.0' ? '<本机 IP>' : host}:${port}${exposeHint}`
      : '填上本机监听 IP 与端口，对端就连这个地址';
  }
  const revBlock = $('manual-quick-reverse');
  const fwdBlock = $('manual-quick-forward');
  if (revBlock) revBlock.hidden = mode !== 'reverse';
  if (fwdBlock) fwdBlock.hidden = mode !== 'forward';
  // 向导跟着方向走：拨对端看 AstrBot 那页，对端连本机看 MaiBot 那页
  if (!manualWizardPinned) setWizardTab(mode === 'forward' ? 'maibot' : 'astrbot');
  else renderWizard();
}

/** 快速 ↔ 详细 切换：把快速里拼出来的 URL 带给详细配置，或从 URL 反解回快速。 */
function setManualEditor(next) {
  manualEditor = next === 'detail' ? 'detail' : 'quick';
  const quickEl = $('manual-peer-quick');
  const detailEl = $('manual-peer-detail');
  const quickTab = $('manual-tab-quick');
  const detailTab = $('manual-tab-detail');
  if (quickEl) quickEl.hidden = manualEditor !== 'quick';
  if (detailEl) detailEl.hidden = manualEditor !== 'detail';
  if (quickTab) quickTab.setAttribute('aria-selected', manualEditor === 'quick' ? 'true' : 'false');
  if (detailTab) detailTab.setAttribute('aria-selected', manualEditor === 'detail' ? 'true' : 'false');

  if (manualEditor === 'detail') {
    applyQuickReverse();
    renderQuickPreview();
    return;
  }
  // 回快速：尽量从详细里的 URL 反解出主机/端口/加密
  const parsed = parseQuickPeerUrl(($('manual-peer-url') || {}).value);
  if (parsed) {
    const hostEl = $('manual-quick-host');
    const portEl = $('manual-quick-port');
    const secureEl = $('manual-quick-secure');
    if (hostEl) hostEl.value = parsed.host;
    if (portEl) portEl.value = String(parsed.port);
    if (secureEl) secureEl.value = parsed.scheme;
    const hint = $('manual-peer-hint');
    if (hint && parsed.path !== '/ws') {
      hint.textContent = `当前地址路径是 ${parsed.path}，快速配置只改主机与端口（会写成 /ws）——要保留自定义路径请用「详细配置」`;
    } else if (hint) {
      hint.textContent = '反向模式必填';
    }
  }
  renderQuickPreview();
}

/** 从 state 回填快速配置（用户改过的字段不覆盖）。 */
function fillQuickFromState(manual) {
  if (!manual) return;
  const peer = manual.peer || {};
  const parsed = parseQuickPeerUrl(peer.url);
  if (parsed) {
    const hostEl = $('manual-quick-host');
    const portEl = $('manual-quick-port');
    const secureEl = $('manual-quick-secure');
    if (hostEl && !hostEl.dataset.touched) hostEl.value = parsed.host;
    if (portEl && !portEl.dataset.touched) portEl.value = String(parsed.port);
    if (secureEl && !secureEl.dataset.touched) secureEl.value = parsed.scheme;
  }
  const forward = manual.forward || {};
  const listenEl = $('manual-quick-listen');
  const listenPortEl = $('manual-quick-listen-port');
  if (listenEl && !listenEl.dataset.touched) {
    listenEl.value = forward.host === 'all' ? '0.0.0.0' : (forward.host || '');
  }
  if (listenPortEl && !listenPortEl.dataset.touched) {
    listenPortEl.value = forward.port ? String(forward.port) : '';
  }
}

/* ------------------------------------------------------------------------- */
/* 接入向导：AstrBot / MaiBot 怎么填（值跟着当前配置实时变）                    */
/* ------------------------------------------------------------------------- */

let wizardTab = 'astrbot';
// 用户手动点过向导 tab 之后就不再随方向自动切换（避免「我刚点开 MaiBot 就被切走」）
let manualWizardPinned = false;

/** 切换向导目标：astrbot（本机连对端）/ maibot（对端连本机）。 */
function setWizardTab(tab) {
  wizardTab = tab === 'maibot' ? 'maibot' : 'astrbot';
  const astrbotPanel = $('manual-wizard-astrbot');
  const maibotPanel = $('manual-wizard-maibot');
  const astrbotTab = $('manual-wizard-tab-astrbot');
  const maibotTab = $('manual-wizard-tab-maibot');
  if (astrbotPanel) astrbotPanel.hidden = wizardTab !== 'astrbot';
  if (maibotPanel) maibotPanel.hidden = wizardTab !== 'maibot';
  if (astrbotTab) astrbotTab.setAttribute('aria-selected', wizardTab === 'astrbot' ? 'true' : 'false');
  if (maibotTab) maibotTab.setAttribute('aria-selected', wizardTab === 'maibot' ? 'true' : 'false');
  renderWizard();
}

/** 把「将连接 / 对端请连」这类实时值算出来（与快速配置同源，都是读当前输入）。 */
function currentWizardValues() {
  const reverse = manualModeFromSelect() === 'reverse';
  const host = String(($('manual-quick-host') || {}).value || '').trim();
  const port = String(($('manual-quick-port') || {}).value || '').trim();
  const scheme = ($('manual-quick-secure') || {}).value === 'wss' ? 'wss' : 'ws';
  const detailUrl = String(($('manual-peer-url') || {}).value || '').trim();
  // 详细配置里手写了 URL 时以它为准（快速只是它的编辑器）
  const target = reverse
    ? (detailUrl || (host && port ? `${scheme}://${host}:${port}/ws` : ''))
    : '';
  const listenHost = String(($('manual-quick-listen') || {}).value || '').trim() || '127.0.0.1';
  const listenPort = String(($('manual-quick-listen-port') || {}).value || '').trim() || '8781';
  const shownListen = listenHost === '0.0.0.0' || listenHost === 'all' ? '0.0.0.0' : listenHost;
  const peerTokenSet = Boolean(($('manual-quick-token') || {}).value)
    || Boolean(appState.manual && appState.manual.peer && appState.manual.peer.tokenSet);
  const bridgeTokenSet = Boolean(($('manual-quick-listen-token') || {}).value)
    || Boolean(appState.manual && appState.manual.forward && appState.manual.forward.peerTokenSet);
  const selfId = String(($('manual-platform-self') || {}).value || '').trim()
    || String((appState.manual && appState.manual.platform && appState.manual.platform.selfId) || '')
    || String((appState.pair && appState.pair.botId) || '');
  return { reverse, target, shownListen, listenPort, peerTokenSet, bridgeTokenSet, selfId };
}

/** 刷新向导里的实时值（地址行 + token 状态提示）。 */
function renderWizard() {
  const values = currentWizardValues();
  const targetEl = $('manual-wizard-target');
  if (targetEl) {
    targetEl.textContent = values.target || '（先在上面填对端地址）';
    targetEl.dataset.empty = values.target ? '0' : '1';
  }
  const tokenHint = $('manual-wizard-token-hint');
  if (tokenHint) {
    tokenHint.textContent = `token：${values.peerTokenSet ? '已设置（本桥会自动带 Authorization）' : '未设置（AstrBot 那边没开 access token 就留空）'}`;
  }
  const listenEl = $('manual-wizard-listen');
  if (listenEl) {
    listenEl.textContent = `ws://${values.shownListen === '0.0.0.0' ? '<本机局域网 IP>' : values.shownListen}:${values.listenPort}`;
  }
  const lanHint = $('manual-wizard-lan-hint');
  if (lanHint) {
    const open = values.shownListen !== '127.0.0.1';
    const tokenText = values.bridgeTokenSet ? '已设置（MaiBot 侧要带同样的 Bearer token）' : '未设置（本机/受信局域网可直接连）';
    const exposeText = open ? '当前对局域网开放，记得放行防火墙端口。' : '当前只监听本机。';
    lanHint.textContent = `token：${tokenText}${exposeText}`;
  }
  if (values.selfId && targetEl && !targetEl.dataset.empty) {
    targetEl.title = `握手时会带 X-Self-ID: ${values.selfId}`;
  }
}

/** 复制向导里的地址（token 永不进剪贴板）。 */
async function copyWizardValue(which) {
  const values = currentWizardValues();
  const text = which === 'listen'
    ? `ws://${values.shownListen === '0.0.0.0' ? '127.0.0.1' : values.shownListen}:${values.listenPort}`
    : values.target;
  if (!text) { showManualNotice('上面还没有可复制的地址', 'info'); return; }
  try {
    await navigator.clipboard.writeText(text);
    showToast('已复制地址', 'ok');
  } catch (_) {
    showManualNotice(`复制失败，请手动抄：${text}`, 'info');
  }
}
function readManualDraft() {
  const value = (id) => {
    const el = $(id);
    return el ? el.value.trim() : '';
  };
  const mode = manualModeFromSelect();
  const draft = {
    editor: manualEditor,
    enabled: $('manual-enabled') ? $('manual-enabled').checked === true : false,
    // 方向必须跟着提交：只有「上传到主进程的补丁里带 mode」才能在纯直连（没有配对）时
    // 从 reverse 切到 forward —— 配对面板那条路径要求已配对，直连用户走不到。
    mode,
    platformUrl: value('manual-platform-url'),
    platformToken: value('manual-platform-token'),
    platformSelfId: value('manual-platform-self'),
    peerUrl: value('manual-peer-url'),
    peerToken: value('manual-peer-token'),
    peerSelfId: value('manual-peer-self'),
  };
  if (manualEditor === 'quick') {
    // 快速配置的 token 与详细那份是同一个输入框的真源：这里把快速框里的值镜像过去
    const quickToken = value('manual-quick-token');
    if (quickToken) draft.peerToken = quickToken;
    if (mode === 'forward') {
      draft.forwardHost = value('manual-quick-listen');
      draft.forwardPort = value('manual-quick-listen-port');
      draft.forwardToken = value('manual-quick-listen-token');
    }
  }
  return draft;
}

function hasForwardPeerToken(draft) {
  const forward = appState.forward || {};
  const manualForward = appState.manual && appState.manual.forward ? appState.manual.forward : null;
  return Boolean(
    draft.peerToken
    || draft.forwardToken
    || forward.peerToken
    || (manualForward && manualForward.peerTokenSet === true),
  );
}

/** 监听 IP：只认 127.0.0.1 / 0.0.0.0 / all / 具体 IPv4 —— 与主进程的校验口径一致。 */
function isListenHost(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return true;
  if (text === 'all' || text === '0.0.0.0' || text === '127.0.0.1' || text === 'localhost') return true;
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(text) && text.split('.').every((part) => Number(part) <= 255);
}

function validateManualDraft(draft, mode) {
  if (!draft.platformUrl) return '请填写平台腿的 ws(s) 地址';
  if (!isWsUrl(draft.platformUrl)) return '平台腿地址必须是 ws:// 或 wss:// 开头的地址';
  if (draft.editor === 'quick') {
    if (mode === 'reverse') {
      const host = String(($('manual-quick-host') || {}).value || '').trim();
      const port = String(($('manual-quick-port') || {}).value || '').trim();
      if (!host) return '请填写对端监听 IP 或域名';
      if (!port) return '请填写对端端口';
      if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return '端口需为 1-65535 的整数';
      if (/(::|@|\/)/.test(host)) return 'IP / 域名里不要带协议、路径或端口';
    } else {
      const listen = String(($('manual-quick-listen') || {}).value || '').trim();
      const port = String(($('manual-quick-listen-port') || {}).value || '').trim();
      if (listen && !isListenHost(listen)) return '监听 IP 需为 127.0.0.1、0.0.0.0 或具体 IPv4';
      if (!port) return '请填写监听端口';
      if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return '端口需为 1-65535 的整数';
      const listenNormalized = listen === '0.0.0.0' || listen === 'all'
        ? 'all'
        : (listen === '' ? '127.0.0.1' : listen);
      if (listenNormalized === 'all' && !hasForwardPeerToken(draft)) {
        return '监听全部网卡时必须设置桥的 token';
      }
    }
    return '';
  }
  if (mode === 'reverse' && !draft.peerUrl) return '反向模式需要填写对端腿的 ws(s) 地址';
  if (draft.peerUrl && !isWsUrl(draft.peerUrl)) return '对端腿地址必须是 ws:// 或 wss:// 开头的地址';
  if (mode === 'forward') {
    const forward = appState.forward || {};
    if (forward.host === 'all' && !hasForwardPeerToken(draft)) {
      return '监听全部网卡时必须设置对端 token';
    }
  }
  return '';
}

function buildManualPayload(draft, mode) {
  const payload = {
    enabled: draft.enabled,
    // 契约 §4：mode 显式提交，主进程会用它切换方向并重连（缺省则沿用已存方向）
    mode,
    platform: { url: draft.platformUrl, selfId: draft.platformSelfId },
    peer: { url: draft.peerUrl, selfId: draft.peerSelfId },
  };
  // 只有用户真输了新值才提交 token：留空 = 不改，绝不从 state 回填
  if (draft.platformToken) payload.platform.token = draft.platformToken;
  if (draft.peerToken) payload.peer.token = draft.peerToken;
  if (mode === 'forward') {
    const forward = appState.forward || {};
    // 快速配置自己带监听 IP/端口/桥 token；详细配置沿用「方向 / 对端」面板里已存的值
    const quick = draft.editor === 'quick';
    const rawHost = quick ? String(draft.forwardHost || '').trim() : forward.host;
    const host = rawHost === 'all' || rawHost === '0.0.0.0'
      ? 'all'
      : (rawHost === '' || rawHost === undefined ? '127.0.0.1' : rawHost);
    const port = Number(quick ? draft.forwardPort : forward.port) || 8781;
    payload.forward = { host, port };
    const forwardToken = quick ? draft.forwardToken : draft.peerToken;
    if (forwardToken) payload.forward.peerToken = forwardToken;
    // 正向监听不拨对端，url 留空（主进程会忽略）
    payload.peer.url = '';
  }
  return payload;
}

/* ------------------------------------------------------------------------- */
/* 直连模式面板：可折叠卡片                                                   */
/* ------------------------------------------------------------------------- */

/**
 * 展开/收起直连面板。
 *
 * 为什么不用 details：Chromium 把 details 的可见内容包在 ::details-content 匿名节点里，
 * 那个节点既不是 flex 容器也不吃 .manual-body 的 flex:1，展开后高度约束失效、
 * 内容会把整个窗口顶开。改成「section + 标题按钮 + hidden」就完全可控。
 */
function setManualExpanded(expanded) {
  const body = $('manual-body');
  const toggle = $('manual-toggle');
  const panel = $('manual-panel');
  const open = expanded === true;
  if (body) body.hidden = !open;
  if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (panel) panel.classList.toggle('is-open', open);
  if (open) {
    renderManual();
    renderWizard();
  }
  return open;
}

function isManualExpanded() {
  const body = $('manual-body');
  return Boolean(body && body.hidden === false);
}

function clearManualTokenInputs() {
  for (const leg of MANUAL_TOKEN_LEGS) {
    const input = $(`manual-${leg}-token`);
    if (input) input.value = '';
  }
}

function resetManualTouched() {
  for (const id of MANUAL_FIELD_IDS) {
    const el = $(id);
    if (el) delete el.dataset.touched;
  }
  const enabled = $('manual-enabled');
  if (enabled) delete enabled.dataset.touched;
  const modeSelect = $('manual-mode-select');
  if (modeSelect) delete modeSelect.dataset.touched;
  for (const id of QUICK_IDS) {
    const el = $(id);
    if (el) delete el.dataset.touched;
  }
}

async function submitManual() {
  if (manualBusy) return;
  if (!manualSupported()) {
    showManualNotice('当前版本不支持直连模式', 'info');
    return;
  }
  const draft = readManualDraft();
  const mode = draft.mode;
  showManualNotice('');
  const invalid = validateManualDraft(draft, mode);
  if (invalid) {
    showManualNotice(invalid);
    const focusId = invalid.includes('token')
      ? 'manual-peer-token'
      : (invalid.includes('平台腿') ? 'manual-platform-url' : 'manual-peer-url');
    const target = $(focusId);
    if (target) target.focus();
    return;
  }

  manualBusy = true;
  applyManualBusyState();
  let result = null;
  try {
    result = await api.applyManual(buildManualPayload(draft, mode));
  } catch (_) {
    result = null;
  }
  manualBusy = false;
  applyManualBusyState();

  if (!result || result.ok !== true) {
    const message = (result && result.error && result.error.message) || '应用直连配置失败，请稍后重试';
    showManualNotice(message);
    showToast(message, 'error');
    return;
  }

  // 成功：输入框里的 token 立刻清掉，面板收起
  clearManualTokenInputs();
  for (const id of ['manual-quick-token', 'manual-quick-listen-token']) {
    const el = $(id);
    if (el) el.value = '';
  }
  resetManualTouched();
  showManualNotice('');
  setManualExpanded(false);
  showToast(draft.enabled ? '已应用直连配置，正在连接…' : '已保存直连配置（未启用）');
}

async function clearManualToken(leg) {
  if (manualBusy || !manualSupported()) return;
  manualBusy = true;
  applyManualBusyState();
  let result = null;
  try {
    // 空串 = 清除该 token（契约：undefined 不改，"" 清除）
    result = await api.applyManual({ [leg]: { token: '' } });
  } catch (_) {
    result = null;
  }
  manualBusy = false;
  applyManualBusyState();

  if (!result || result.ok !== true) {
    const message = (result && result.error && result.error.message) || '清除 token 失败，请稍后重试';
    showManualNotice(message);
    showToast(message, 'error');
    return;
  }
  const input = $(`manual-${leg}-token`);
  if (input) input.value = '';
  showManualNotice('');
  showToast(leg === 'platform' ? '已清除平台腿 token' : '已清除对端腿 token');
}

async function clearManualConfig() {
  if (manualBusy || !manualSupported()) return;
  manualBusy = true;
  applyManualBusyState();
  let result = null;
  try {
    result = await api.clearManual();
  } catch (_) {
    result = null;
  }
  manualBusy = false;
  applyManualBusyState();

  if (!result || result.ok !== true) {
    const message = (result && result.error && result.error.message) || '清除直连配置失败，请稍后重试';
    showManualNotice(message);
    showToast(message, 'error');
    return;
  }

  for (const id of MANUAL_FIELD_IDS) {
    const el = $(id);
    if (!el) continue;
    el.value = '';
  }
  resetManualTouched();
  showManualNotice('');
  setManualExpanded(false);
  showToast('已清除直连配置，回到配对状态');
}

// ---------------------------------------------------------------------------
// 交互
// ---------------------------------------------------------------------------

function readForwardDraft(prefix) {
  const hostEl = $(`${prefix}-host`);
  const portEl = $(`${prefix}-port`);
  const tokenEl = $(`${prefix}-peer-token`);
  return {
    host: hostEl && hostEl.value === 'all' ? 'all' : '127.0.0.1',
    port: portEl ? Number(portEl.value) : 8781,
    peerToken: tokenEl ? tokenEl.value.trim() : '',
  };
}

async function submitPair() {
  if (pairBusy) return;
  const input = $('pair-code');
  const code = input.value;
  if (!api.isValidCode(code)) {
    showPairNotice('配对码应为 12 位字母数字，例如 ABCD-EFGH-JKMN', 'error');
    input.focus();
    return;
  }
  const base = $('pair-base').value.trim() || undefined;
  const mode = unpairedMode;
  const forward = readForwardDraft('unpaired');
  const astrbotUrl = $('unpaired-astrbot').value.trim();
  if (mode === 'forward') {
    if (!Number.isInteger(forward.port) || forward.port < 1 || forward.port > 65535) {
      showPairNotice('监听端口需为 1-65535 的整数', 'error');
      return;
    }
    if (forward.host === 'all' && !forward.peerToken) {
      showPairNotice('监听全部网卡时必须设置对端 token', 'error');
      return;
    }
  }
  pairBusy = true;
  const button = $('btn-connect');
  const original = button.textContent;
  button.disabled = true;
  button.textContent = '连接中…';
  try {
    const result = await api.pair(code, base, { mode, forward, astrbotUrl });
    if (!result || result.ok !== true) {
      const message = (result && result.error && result.error.message) || '配对失败，请稍后重试';
      showPairNotice(message, 'error');
      showToast(message, 'error');
      return;
    }
    showPairNotice('配对成功，正在连接平台与对端…', 'info');
    input.value = '';
  } catch (err) {
    showPairNotice('配对失败，请稍后重试', 'error');
  } finally {
    pairBusy = false;
    button.disabled = false;
    button.textContent = original;
  }
}

function resetUnpairConfirm() {
  const button = $('btn-unpair');
  button.classList.remove('confirming');
  button.textContent = '撤销配对';
  if (unpairTimer) {
    clearTimeout(unpairTimer);
    unpairTimer = null;
  }
}

async function handleUnpairClick() {
  const button = $('btn-unpair');
  if (!button.classList.contains('confirming')) {
    button.classList.add('confirming');
    button.textContent = '再次点击确认撤销';
    if (unpairTimer) clearTimeout(unpairTimer);
    unpairTimer = setTimeout(resetUnpairConfirm, 3500);
    return;
  }
  resetUnpairConfirm();
  try {
    const result = await api.unpair();
    if (result && result.ok) showToast('已在本地撤销配对');
  } catch (_) {
    showToast('撤销失败，请重试', 'error');
  }
}

async function savePeerConfig() {
  const mode = editMode;
  const forward = readForwardDraft('edit');
  const astrbotUrl = $('edit-astrbot').value.trim();
  if (mode === 'forward') {
    if (!Number.isInteger(forward.port) || forward.port < 1 || forward.port > 65535) {
      showToast('监听端口需为 1-65535 的整数', 'error');
      return;
    }
    if (forward.host === 'all' && !forward.peerToken) {
      showToast('监听全部网卡时必须设置对端 token', 'error');
      return;
    }
  }
  const result = await api.applyConfig({ mode, forward, astrbotUrl });
  if (!result || result.ok !== true) {
    showToast((result && result.error && result.error.message) || '保存失败', 'error');
    return;
  }
  $('peer-edit').hidden = true;
  showToast(mode === 'forward' ? '已切换为正向监听，正在重连…' : '已切换为反向连接，正在重连…');
}

function bindEvents() {
  $('btn-min').addEventListener('click', () => api.minimize());
  $('btn-hide').addEventListener('click', () => api.requestClose());
  $('btn-hide-2').addEventListener('click', () => api.hide());

  const settingsBackdrop = $('settings-backdrop');
  const openSettings = () => {
    renderSettings();
    settingsBackdrop.hidden = false;
    $('btn-settings-close').focus();
  };
  const closeSettings = () => {
    settingsBackdrop.hidden = true;
  };
  $('btn-settings').addEventListener('click', openSettings);
  $('btn-settings-close').addEventListener('click', closeSettings);
  settingsBackdrop.addEventListener('click', (event) => {
    if (event.target === settingsBackdrop) closeSettings();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !settingsBackdrop.hidden) {
      event.preventDefault();
      closeSettings();
    }
  });

  for (const button of document.querySelectorAll('#close-choices [data-behavior]')) {
    button.addEventListener('click', async () => {
      const behavior = button.dataset.behavior;
      let result = null;
      try {
        result = await api.setCloseBehavior(behavior);
      } catch (_) {
        result = null;
      }
      if (!result || result.ok !== true) {
        showToast('保存关闭行为失败', 'error');
        return;
      }
      appState.closeBehavior = result.behavior;
      renderSettings();
      renderTopbar();
      showToast(`关闭窗口时：${CLOSE_BEHAVIOR_META[result.behavior].label}`);
    });
  }

  $('btn-open-data').addEventListener('click', async () => {
    try {
      const result = await api.openDataDir();
      if (!result || result.ok !== true) {
        showToast((result && result.error && result.error.message) || '打开数据目录失败', 'error');
      }
    } catch (_) {
      showToast('打开数据目录失败', 'error');
    }
  });

  $('btn-uninstall').addEventListener('click', async () => {
    const button = $('btn-uninstall');
    if (button.disabled) return;
    button.disabled = true;
    try {
      const result = await api.uninstall();
      if (result && result.ok) showToast('正在退出并卸载…');
      else if (result && result.canceled) showToast('已取消卸载');
      else showToast((result && result.error && result.error.message) || '卸载失败', 'error');
    } catch (_) {
      // 卸载确认后主进程会退出，渲染进程可能先被销毁
    } finally {
      button.disabled = false;
    }
  });

  setupModeSwitch($('unpaired-mode'), (mode) => {
    unpairedMode = mode;
    applyModeButtons($('unpaired-mode'), mode);
    applyFieldMode($('unpaired-fields'), mode);
  });
  setupModeSwitch($('edit-mode'), (mode) => {
    editMode = mode;
    applyModeButtons($('edit-mode'), mode);
    applyFieldMode($('edit-fields'), mode);
  });

  ['unpaired-host', 'unpaired-port', 'unpaired-peer-token', 'unpaired-astrbot'].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener('input', () => { el.dataset.touched = '1'; });
  });

  const codeInput = $('pair-code');
  codeInput.addEventListener('input', () => {
    const caret = codeInput.selectionStart || 0;
    const digitsBefore = countCodeChars(codeInput.value.slice(0, caret));
    codeInput.value = api.formatCode(codeInput.value);
    const position = caretForCodeChars(codeInput.value, digitsBefore);
    codeInput.setSelectionRange(position, position);
  });
  codeInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submitPair();
    }
  });

  $('btn-paste').addEventListener('click', async () => {
    try {
      const text = await api.readClipboard();
      if (!text) {
        showPairNotice('剪贴板为空', 'info');
        return;
      }
      const normalized = api.normalizeCode(text);
      if (!normalized) {
        showPairNotice('剪贴板里没有找到配对码', 'error');
        return;
      }
      codeInput.value = api.formatCode(normalized);
      codeInput.focus();
      showPairNotice(
        api.isValidCode(normalized) ? '已从剪贴板整理配对码，按回车或点击「连接」' : '配对码不足 12 位，请检查',
        api.isValidCode(normalized) ? 'info' : 'error',
      );
    } catch (_) {
      showPairNotice('读取剪贴板失败', 'error');
    }
  });

  $('btn-connect').addEventListener('click', () => submitPair());

  $('btn-reconnect').addEventListener('click', async () => {
    try {
      await api.reconnect();
      showToast('正在重新连接…');
    } catch (_) {
      showToast('重新连接失败', 'error');
    }
  });

  $('btn-unpair').addEventListener('click', () => handleUnpairClick());

  $('toggle-auto-launch').addEventListener('change', async (event) => {
    const target = event.target.checked === true;
    const result = await api.setAutoLaunch(target);
    if (!result || result.ok !== true) {
      event.target.checked = !target;
      showToast((result && result.error && result.error.message) || '设置开机自启失败', 'error');
    } else {
      showToast(target ? '已开启开机自启' : '已关闭开机自启');
    }
  });

  $('toggle-accel').addEventListener('change', async (event) => {
    const target = event.target.checked === true;
    const result = await api.setAccelEnabled(target);
    if (!result || result.ok !== true) {
      event.target.checked = !target;
      showToast('设置 CF 加速失败', 'error');
    } else {
      showToast(target ? '已开启 CF 加速（仅对 wss:// 平台域名生效）' : '已关闭 CF 加速');
    }
  });

  $('btn-copy-logs').addEventListener('click', async () => {
    try {
      const result = await api.copyLogs();
      showToast(result && result.ok ? `已复制 ${result.count} 行日志` : '复制失败', result && result.ok ? 'info' : 'error');
    } catch (_) {
      showToast('复制失败', 'error');
    }
  });

  $('btn-edit-astrbot').addEventListener('click', () => {
    const editor = $('peer-edit');
    if (editor.hidden) {
      fillPeerEditor();
      editor.hidden = false;
    } else {
      editor.hidden = true;
    }
  });

  $('btn-cancel-peer').addEventListener('click', () => {
    $('peer-edit').hidden = true;
  });

  $('btn-save-peer').addEventListener('click', () => savePeerConfig());

  ['edit-astrbot', 'edit-port', 'edit-peer-token'].forEach((id) => {
    $(id).addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        savePeerConfig();
      } else if (event.key === 'Escape') {
        $('peer-edit').hidden = true;
      }
    });
  });

  // 直连模式
  $('manual-toggle').addEventListener('click', () => setManualExpanded(!isManualExpanded()));
  $('manual-tab-quick').addEventListener('click', () => setManualEditor('quick'));
  $('manual-wizard-tab-astrbot').addEventListener('click', () => { manualWizardPinned = true; setWizardTab('astrbot'); });
  $('manual-wizard-tab-maibot').addEventListener('click', () => { manualWizardPinned = true; setWizardTab('maibot'); });
  $('manual-wizard-copy').addEventListener('click', () => { void copyWizardValue('target'); });
  $('manual-wizard-copy-listen').addEventListener('click', () => { void copyWizardValue('listen'); });
  $('manual-tab-detail').addEventListener('click', () => setManualEditor('detail'));
  // 快速配置：主机/端口/加密一改就拼 URL（`manual-peer-url` 是单一真源）并刷新预览
  for (const id of ['manual-quick-host', 'manual-quick-port']) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener('input', () => {
      el.dataset.touched = '1';
      applyQuickReverse();
      renderQuickPreview();
    });
  }
  const quickSecure = $('manual-quick-secure');
  if (quickSecure) {
    quickSecure.addEventListener('change', () => {
      quickSecure.dataset.touched = '1';
      applyQuickReverse();
      renderQuickPreview();
    });
  }
  for (const id of ['manual-quick-token', 'manual-quick-listen', 'manual-quick-listen-port', 'manual-quick-listen-token']) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener('input', () => {
      el.dataset.touched = '1';
      renderQuickPreview();
    });
  }
  $('manual-apply').addEventListener('click', () => submitManual());
  $('manual-clear').addEventListener('click', () => clearManualConfig());
  for (const leg of MANUAL_TOKEN_LEGS) {
    const clearButton = $(`manual-${leg}-token-clear`);
    if (clearButton) clearButton.addEventListener('click', () => clearManualToken(leg));
  }

  const manualModeSelect = $('manual-mode-select');
  if (manualModeSelect) {
    manualModeSelect.addEventListener('change', () => {
      manualModeSelect.dataset.touched = '1';
      renderQuickPreview();
      renderManual();
    });
  }

  $('manual-enabled').addEventListener('change', () => {
    const enabled = $('manual-enabled');
    enabled.dataset.touched = '1';
    const saved = appState.manual && appState.manual.enabled === true;
    showManualNotice(
      enabled.checked === saved ? '' : '启用开关已修改，点「应用并连接」生效',
      'info',
    );
  });

  for (const id of MANUAL_FIELD_IDS) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener('input', () => { el.dataset.touched = '1'; });
    el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submitManual();
      }
    });
  }

}

async function bootstrap() {
  if (!api) {
    document.body.textContent = '客户端初始化失败：preload 未加载';
    return;
  }
  bindEvents();
  api.onState((state) => applyState(state));
  api.onLog((entry) => appendLog(entry));
  try {
    const state = await api.getState();
    unpairedMode = state && state.mode ? state.mode : 'reverse';
    applyState(state, { forceLogs: true });
  } catch (err) {
    showPairNotice('读取客户端状态失败，请重启应用', 'error');
  }
}

bootstrap();