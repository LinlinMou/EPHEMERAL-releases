'use strict';

const { EventEmitter } = require('node:events');
const { postJson } = require('./httpClient');

/**
 * 状态上报（契约 §4.1）：
 *   - 状态变化时立即上报（150ms 去抖，避免一阵抖动发多份）；
 *   - 无变化时每 5s 上报一次；
 *   - POST {base}/api/bridge/agent/report，Authorization: Bearer <agent token>；
 *   - 204 视为成功，成功后消费本次带走的日志与状态版本；
 *   - 401/403 → 回调 onUnauthorized（主进程清 token 回配对页）。
 */
class Reporter extends EventEmitter {
  constructor(options = {}) {
    super();
    this.getReport = typeof options.getReport === 'function' ? options.getReport : () => null;
    this.onUnauthorized = typeof options.onUnauthorized === 'function' ? options.onUnauthorized : () => {};
    this.logger = options.logger || console;
    this.addLog = typeof options.addLog === 'function' ? options.addLog : () => {};
    this.intervalMs = Number.isFinite(options.intervalMs) ? options.intervalMs : 5000;
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 6000;
    this.dirtyDebounceMs = Number.isFinite(options.dirtyDebounceMs) ? options.dirtyDebounceMs : 150;
    this.fetchImpl = options.fetchImpl || null;
    this.requestImpl = typeof options.requestImpl === 'function' ? options.requestImpl : postJson;
    this.timer = null;
    this.dirtyTimer = null;
    this.inFlight = false;
    this.pendingAgain = false;
    this.generation = 0;
    this.failures = 0;
    this.unauthorized = false;
    this.sentCount = 0;
    this.lastBody = null;
    this.stopped = true;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      this.flush('interval').catch(() => {});
    }, this.intervalMs);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.dirtyTimer) {
      clearTimeout(this.dirtyTimer);
      this.dirtyTimer = null;
    }
  }

  /** 状态变化时调用：立即（去抖）上报。 */
  markDirty() {
    if (this.stopped) return;
    if (this.dirtyTimer) return;
    this.dirtyTimer = setTimeout(() => {
      this.dirtyTimer = null;
      this.flush('dirty').catch(() => {});
    }, this.dirtyDebounceMs);
    if (this.dirtyTimer && typeof this.dirtyTimer.unref === 'function') this.dirtyTimer.unref();
  }

  resetUnauthorized() {
    this.generation += 1;
    this.unauthorized = false;
    if (this.inFlight) this.pendingAgain = true;
  }

  async flush(reason) {
    if (this.stopped) return;
    if (this.inFlight) {
      this.pendingAgain = true;
      return;
    }
    let report;
    try {
      report = this.getReport();
    } catch (err) {
      this.logger.warn?.('[bridge] 构造状态上报失败：', err && err.message);
      return;
    }
    if (!report || !report.base || !report.token || !report.body) return;

    const generation = this.generation;
    this.inFlight = true;
    try {
      const url = `${String(report.base).replace(/\/+$/, '')}/api/bridge/agent/report`;
      let status = 0;
      if (this.requestImpl) {
        const response = await this.requestImpl(url, {
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${report.token}`,
          },
          body: report.body,
          timeoutMs: this.timeoutMs,
          ...(report.agent ? { agent: report.agent } : {}),
          ...(report.lookup ? { lookup: report.lookup } : {}),
        });
        status = response && response.status ? response.status : 0;
      } else {
        const response = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${report.token}`,
          },
          body: JSON.stringify(report.body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        status = response.status;
      }

      if (generation !== this.generation) return;

      if (status === 204 || (status >= 200 && status < 300)) {
        this.sentCount += 1;
        this.failures = 0;
        this.lastBody = report.body;
        if (typeof report.consume === 'function') report.consume();
        this.emit('sent', { reason, body: report.body });
        return;
      }

      if (status === 401 || status === 403) {
        if (!this.unauthorized) {
          this.unauthorized = true;
          this.addLog('error', '状态上报鉴权失败（token 已撤销？），请重新配对');
          this.onUnauthorized({ status });
        }
        return;
      }

      this.failures += 1;
      if (this.failures === 1 || this.failures % 6 === 0) {
        this.addLog('warn', `状态上报失败（HTTP ${status}），稍后重试`);
      }
    } catch (err) {
      if (generation !== this.generation) return;
      this.failures += 1;
      if (this.failures === 1 || this.failures % 6 === 0) {
        const message = err && err.message ? err.message : String(err);
        this.addLog('warn', `状态上报失败：${message.slice(0, 120)}`);
      }
    } finally {
      this.inFlight = false;
      if (this.pendingAgain) {
        this.pendingAgain = false;
        this.markDirty();
      }
    }
  }
}

module.exports = {
  Reporter,
};