'use strict';

/**
 * 状态上报 payload 构造 + 日志环形缓冲。纯模块，可单测。
 *
 * 契约 §4.1：
 *   状态变化立即上报，无变化每 5s 一次；
 *   logs 只发上次上报后的新日志（最多 40 条，msg ≤ 200 字，禁含帧内容）。
 */

const MAX_LOG_LINES = 200;
const MAX_LOGS_PER_REPORT = 40;
const MAX_LOG_MESSAGE = 200;
const LEVELS = new Set(['info', 'warn', 'error']);

function clampText(value, max = MAX_LOG_MESSAGE) {
  let text = String(value == null ? '' : value).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (text.length > max) text = `${text.slice(0, max - 1)}…`;
  return text;
}

function normalizeLevel(level) {
  return LEVELS.has(level) ? level : 'info';
}

/**
 * 环形日志缓冲：保留最近 limit 条供 UI 展示；
 * pending 队列记录“尚未上报”的新日志，单次最多取 40 条。
 */
class LogRing {
  constructor(options = {}) {
    this.limit = Number.isFinite(options.limit) ? Math.max(1, Math.trunc(options.limit)) : MAX_LOG_LINES;
    this.reportLimit = Number.isFinite(options.reportLimit)
      ? Math.max(1, Math.trunc(options.reportLimit))
      : MAX_LOGS_PER_REPORT;
    this.entries = [];
    this.pending = [];
    this.now = typeof options.now === 'function' ? options.now : Date.now;
  }

  add(level, message) {
    const entry = {
      t: this.now(),
      level: normalizeLevel(level),
      msg: clampText(message),
    };
    this.entries.push(entry);
    if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit);
    this.pending.push(entry);
    // pending 同样封顶，避免长期离线时无限增长（丢弃最旧的未上报日志）
    if (this.pending.length > this.limit) this.pending.splice(0, this.pending.length - this.limit);
    return entry;
  }

  /** UI 展示用快照（最近 limit 条，按时间升序）。 */
  snapshot() {
    return this.entries.map((entry) => ({ ...entry }));
  }

  /** 待上报数量。 */
  pendingCount() {
    return this.pending.length;
  }

  /** 预览下一份上报里的日志（不消费）。 */
  peekPending() {
    return this.pending.slice(0, this.reportLimit).map((entry) => ({ ...entry }));
  }

  /** 上报成功后消费已取走的条数。 */
  consume(count) {
    const n = Math.max(0, Math.min(Math.trunc(count) || 0, this.pending.length));
    if (n > 0) this.pending.splice(0, n);
    return n;
  }

  /** 一并取走（测试/调试用）。 */
  drain() {
    const logs = this.peekPending();
    this.consume(logs.length);
    return logs;
  }

  clear() {
    this.entries.length = 0;
    this.pending.length = 0;
  }
}

function finiteNumber(value) {
  return Number.isFinite(value) ? value : 0;
}

function firstDefined(a, b) {
  return a === undefined ? b : a;
}

function normalizePlatformLink(link = {}) {
  const retry = firstDefined(link.retry_in_ms, link.retryInMs);
  const lastError = firstDefined(link.last_error, link.lastError);
  const remote = firstDefined(link.remote, link.remote_address);
  return {
    state: typeof link.state === 'string' ? link.state : 'idle',
    retry_in_ms: retry == null ? null : Math.max(0, Math.trunc(finiteNumber(retry))),
    last_error: lastError == null ? null : String(lastError).slice(0, 200),
    remote: remote == null ? null : String(remote).slice(0, 120),
  };
}

function normalizeAstrbotLink(link = {}) {
  const retry = firstDefined(link.retry_in_ms, link.retryInMs);
  const lastError = firstDefined(link.last_error, link.lastError);
  const target = firstDefined(link.target, link.url);
  return {
    state: typeof link.state === 'string' ? link.state : 'idle',
    retry_in_ms: retry == null ? null : Math.max(0, Math.trunc(finiteNumber(retry))),
    last_error: lastError == null ? null : String(lastError).slice(0, 200),
    target: target == null ? null : String(target).slice(0, 300),
  };
}

function normalizePeer(peer) {
  if (!peer || typeof peer !== 'object') return null;
  const remote = peer.remote == null ? null : clampText(peer.remote, 64);
  const selfId = firstDefined(peer.self_id, peer.selfId);
  const cleanedSelfId = selfId == null ? null : clampText(selfId, 64);
  if (!remote && !cleanedSelfId) return null;
  return { remote: remote || null, self_id: cleanedSelfId || null };
}

/**
 * 构造 §4.1 上报体（v1.1 扩展见 §11.3：mode / target / peer）。
 * @param {{version:string, platform:string, deviceName:string, startedAt:number,
 *          mode?:'reverse'|'forward', target?:string, peer?:object|null,
 *          links?:{platform?:object, astrbot?:object}, counters?:object, logs?:object[]}} input
 */
function buildReport(input = {}) {
  const counters = input.counters || {};
  const logs = Array.isArray(input.logs) ? input.logs.slice(0, MAX_LOGS_PER_REPORT) : [];
  const mode = String(input.mode || '').trim().toLowerCase() === 'forward' ? 'forward' : 'reverse';
  return {
    version: String(input.version || '1.0.0'),
    platform: String(input.platform || 'unknown'),
    device_name: clampText(input.deviceName || '', 80),
    started_at: Math.max(0, Math.trunc(finiteNumber(input.startedAt))),
    mode,
    target: clampText(input.target || '', 200),
    peer: normalizePeer(input.peer),
    links: {
      platform: normalizePlatformLink((input.links && input.links.platform) || {}),
      astrbot: normalizeAstrbotLink((input.links && input.links.astrbot) || {}),
    },
    counters: {
      from_peer_frames: Math.max(0, Math.trunc(finiteNumber(counters.from_peer_frames))),
      from_peer_bytes: Math.max(0, Math.trunc(finiteNumber(counters.from_peer_bytes))),
      to_peer_frames: Math.max(0, Math.trunc(finiteNumber(counters.to_peer_frames))),
      to_peer_bytes: Math.max(0, Math.trunc(finiteNumber(counters.to_peer_bytes))),
      dropped: Math.max(0, Math.trunc(finiteNumber(counters.dropped))),
      errors: Math.max(0, Math.trunc(finiteNumber(counters.errors))),
    },
    logs: logs.map((entry) => ({
      t: Math.max(0, Math.trunc(finiteNumber(entry && entry.t))),
      level: normalizeLevel(entry && entry.level),
      msg: clampText(entry && entry.msg),
    })),
  };
}

module.exports = {
  MAX_LOG_LINES,
  MAX_LOGS_PER_REPORT,
  MAX_LOG_MESSAGE,
  LogRing,
  buildReport,
  clampText,
};