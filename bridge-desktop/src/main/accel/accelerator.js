'use strict';

const fs = require('node:fs');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { parse, rotate } = require('./cfNodes');
const { scan: defaultScan } = require('./nodeScanner');
const { decide } = require('./nodePolicy');

/**
 * Cloudflare 优选加速（契约 §11.5）。
 *
 * 只对 `wss://` 平台域名生效（`ws://` / 回环 / IP 直连直接跳过）：
 *   1. 用 cf-nodes.txt 里的 CF 边缘 IP 做 TCP + TLS + HTTPS HEAD 分层探测，选 TTFB 最优；
 *   2. 通过 ws 的 `lookup` 选项（以及上报用 https.Agent 的 lookup）把平台域名解析到该 IP；
 *   3. TLS / SNI / 证书校验仍由 Node 按原域名完成（不引入本地代理端口、不改 TLS 参数）；
 *   4. 无可用节点 / 连续失败 → 自动回退系统 DNS 并记一条日志。
 */

const DEFAULT_CONFIG = {
  nodesFile: 'cf-nodes.txt',
  probe: {
    port: 443,
    path: '/',
    maxNodesPerScan: 20,
    concurrency: 12,
    tcpTimeoutMs: 1500,
    ttfbTimeoutMs: 1500,
    scanBudgetMs: 15000,
    jitterTopN: 3,
    jitterSamples: 3,
    jitterWeight: 0.6,
  },
  policy: {
    switchMinRatio: 1.25,
    switchMinDeltaMs: 30,
    cacheTtlMs: 3600000,
  },
};

const MAX_CONSECUTIVE_FAILURES = 2;

function isLoopbackOrIpLiteral(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (net.isIP(host) !== 0) return true;
  return host === 'localhost' || host === '::1' || host.endsWith('.localhost');
}

class Accelerator extends EventEmitter {
  /**
   * @param {{configFile?:string, nodesFile?:string, logger?:Console, store?:object,
   *          scanImpl?:Function, now?:Function}} options
   */
  constructor(options = {}) {
    super();
    this.logger = options.logger || console;
    this.store = options.store || null;
    this.scanImpl = typeof options.scanImpl === 'function' ? options.scanImpl : defaultScan;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.configFile = options.configFile || null;
    this.nodesFile = options.nodesFile || null;

    this.config = { ...DEFAULT_CONFIG };
    this.nodes = [];
    this.enabled = options.enabled !== false;
    this.state = 'idle'; // idle | disabled | skipped | scanning | applied | fallback
    this.host = null;
    this.currentIp = null;
    this.ttfbMs = null;
    this.lastError = null;
    this.scannedAt = 0;
    this.scanning = false;
    this.failures = 0;
    this._agent = null;
    this._lookupFn = null;
    this._lastScanPromise = null;
  }

  loadConfig() {
    if (!this.configFile) return this.config;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        this.config = {
          ...DEFAULT_CONFIG,
          ...parsed,
          probe: { ...DEFAULT_CONFIG.probe, ...(parsed.probe || {}) },
          policy: { ...DEFAULT_CONFIG.policy, ...(parsed.policy || {}) },
        };
      }
    } catch (err) {
      this.logger.warn?.('[bridge] 读取加速配置失败，使用默认值：', err.message);
    }
    return this.config;
  }

  loadNodes() {
    if (this.nodes.length > 0) return this.nodes;
    if (!this.nodesFile) throw new Error('未配置候选节点表');
    const text = fs.readFileSync(this.nodesFile, 'utf8');
    const nodes = parse(text);
    if (nodes.length === 0) throw new Error('候选节点表为空或格式错误');
    this.nodes = nodes;
    return nodes;
  }

  /** 加速是否适用于这个地址；不适用时给出原因（用于 UI/日志）。 */
  checkTarget(url) {
    let parsed;
    try {
      parsed = new URL(String(url || ''));
    } catch (_) {
      return { ok: false, host: null, reason: '地址无效' };
    }
    if (parsed.protocol !== 'wss:') {
      return { ok: false, host: null, reason: parsed.protocol === 'ws:' ? 'ws:// 不走加速' : '仅 wss:// 走加速' };
    }
    if (isLoopbackOrIpLiteral(parsed.hostname)) {
      return { ok: false, host: null, reason: '本机/直连地址不走加速' };
    }
    return { ok: true, host: parsed.hostname.toLowerCase(), port: this.config.probe.port || 443 };
  }

  setEnabled(enabled) {
    const value = enabled === true;
    if (value === this.enabled) return this.status();
    this.enabled = value;
    if (!value) {
      this._deactivate('已关闭 CF 加速');
    }
    this.emit('status', this.status());
    return this.status();
  }

  /** 绑定当前平台地址并按需启动一轮测速（多次调用会复用进行中的扫描）。 */
  startFor(url, options = {}) {
    const target = this.checkTarget(url);
    const previousHost = this.host;
    this.host = target.ok ? target.host : null;
    if (!this.enabled) {
      this.state = 'disabled';
      this.lastError = '已关闭 CF 加速';
      this.emit('status', this.status());
      return Promise.resolve(this.status());
    }
    if (!target.ok) {
      this.state = 'skipped';
      this.currentIp = null;
      this.ttfbMs = null;
      this.lastError = target.reason;
      if (options.silent !== true) {
        this.logger.log?.(`[bridge] CF 加速跳过：${target.reason}`);
      }
      this.emit('status', this.status());
      return Promise.resolve(this.status());
    }
    if (this.scanning && this._lastScanPromise) return this._lastScanPromise;
    if (previousHost && previousHost !== this.host) this.currentIp = null;
    // 同域名且缓存未过期：复用结果，避免每次重连都重新测速（手动开关/重新配对会强制刷新）
    const config = this.loadConfig();
    const cacheTtl = Number(config.policy && config.policy.cacheTtlMs) || 0;
    if (
      options.force !== true
      && previousHost === this.host
      && this.state === 'applied'
      && this.currentIp
      && this.scannedAt > 0
      && this.now() - this.scannedAt < cacheTtl
    ) {
      this.emit('status', this.status());
      return Promise.resolve(this.status());
    }
    return this.scan(target, options.reason || 'startup');
  }

  async scan(target, reason) {
    if (this.scanning) return this._lastScanPromise || this.status();
    this.scanning = true;
    this.state = 'scanning';
    this.lastError = null;
    this.emit('status', this.status());
    const promise = (async () => {
      try {
        const config = this.loadConfig();
        const all = this.loadNodes();
        const batch = this.buildBatch(all);
        this.logger.log?.(`[bridge] CF 测速（${reason}）：${batch.length}/${all.length} 个节点 → ${target.host}`);
        const outcome = await this.scanImpl(batch, {
          host: target.host,
          port: config.probe.port,
          path: config.probe.path,
          concurrency: config.probe.concurrency,
          tcpTimeoutMs: config.probe.tcpTimeoutMs,
          ttfbTimeoutMs: config.probe.ttfbTimeoutMs,
          scanBudgetMs: config.probe.scanBudgetMs,
          jitterTopN: config.probe.jitterTopN,
          jitterSamples: config.probe.jitterSamples,
          jitterWeight: config.probe.jitterWeight,
          userAgent: 'QiNiaoBridgeProbe/1.1',
        }, () => {});
        const cached = this.currentIp || (this.store ? this.store.getBestNode().ip : null);
        const pick = decide(reason === 'startup' ? null : cached, outcome, config.policy);
        if (outcome && outcome.best) {
          this.currentIp = pick.ip || outcome.best.ip;
          this.ttfbMs = pick.newScore > 0 ? Math.round(pick.newScore) : Math.round(outcome.best.ttfbMs);
          this.scannedAt = this.now();
          this.failures = 0;
          this.state = 'applied';
          this.lastError = null;
          if (this.store) this.store.saveBest(this.currentIp, 'cf', this.ttfbMs);
          this.logger.log?.(`[bridge] CF 加速已启用：${this.currentIp} · ${this.ttfbMs}ms`);
        } else {
          this.currentIp = null;
          this.ttfbMs = null;
          this.failures = 0;
          this.state = 'fallback';
          this.lastError = (outcome && outcome.reason) || 'no-usable-node';
          this.logger.warn?.(`[bridge] CF 测速无可用节点（${this.lastError}），回退系统 DNS`);
          if (this.store) this.store.saveBest(null, '', -1);
        }
        if (this.store) {
          const total = Math.max(1, all.length);
          const probed = Math.max(1, (outcome && outcome.probed) || 1);
          this.store.setSweepOffset(((this.store.getSweepOffset() || 0) + probed) % total);
        }
      } catch (err) {
        this.currentIp = null;
        this.ttfbMs = null;
        this.state = 'fallback';
        this.lastError = err && err.message ? err.message : String(err);
        this.logger.warn?.(`[bridge] CF 测速失败（${this.lastError}），回退系统 DNS`);
      } finally {
        this.scanning = false;
        this.emit('status', this.status());
      }
      return this.status();
    })();
    this._lastScanPromise = promise;
    return promise;
  }

  buildBatch(all) {
    const limit = Math.max(1, this.config.probe.maxNodesPerScan || 20);
    const cached = this.currentIp || (this.store ? this.store.getBestNode().ip : null);
    const rotated = rotate(all, this.store ? this.store.getSweepOffset() : 0, Math.max(1, limit - (cached ? 1 : 0)));
    const batch = [];
    if (cached && all.includes(cached)) batch.push(cached);
    for (const ip of rotated) {
      if (batch.length >= limit) break;
      if (!batch.includes(ip)) batch.push(ip);
    }
    return batch;
  }

  /** dns.lookup 兼容的自定义解析：命中当前优选 IP 时直接返回，否则回退系统解析。 */
  lookup(hostname, options, callback) {
    const opts = typeof options === 'function' ? {} : (options || {});
    const done = typeof options === 'function' ? options : callback;
    const host = String(hostname || '').toLowerCase();
    const useIp = this.enabled
      && this.state === 'applied'
      && this.currentIp
      && this.host
      && host === this.host
      && !this._fallbackOnly;
    if (!useIp) {
      dns.lookup(hostname, options, callback);
      return;
    }
    const family = net.isIP(this.currentIp) || 4;
    if (opts.all === true) {
      process.nextTick(() => done(null, [{ address: this.currentIp, family }]));
      return;
    }
    process.nextTick(() => done(null, this.currentIp, family));
  }

  getLookup() {
    if (!this._lookupFn) this._lookupFn = this.lookup.bind(this);
    return this._lookupFn;
  }

  /** 上报等 https 请求复用同一个 Agent（lookup 走加速，TLS/SNI 由 Node 正常完成）。 */
  getAgent() {
    if (!this._agent) {
      this._agent = new https.Agent({ keepAlive: true, lookup: this.getLookup() });
    }
    return this._agent;
  }

  /** 平台连接失败时调用；连续失败达阈值就回退系统 DNS。 */
  markPlatformFailure() {
    if (this.state !== 'applied' || !this.currentIp) return false;
    this.failures += 1;
    if (this.failures < MAX_CONSECUTIVE_FAILURES) return false;
    this.currentIp = null;
    this.ttfbMs = null;
    this.state = 'fallback';
    this.lastError = `加速节点连续失败 ${this.failures} 次，回退系统 DNS`;
    this.logger.warn?.(`[bridge] ${this.lastError}`);
    this.emit('status', this.status());
    return true;
  }

  markPlatformSuccess() {
    this.failures = 0;
  }

  _deactivate(reason) {
    this.currentIp = null;
    this.ttfbMs = null;
    this.state = this.enabled ? 'idle' : 'disabled';
    this.lastError = reason || null;
    this._agent = null;
  }

  status() {
    return {
      enabled: this.enabled,
      state: this.state,
      host: this.host,
      ip: this.currentIp,
      ttfbMs: this.ttfbMs,
      lastError: this.lastError,
      scannedAt: this.scannedAt,
      nodes: this.nodes.length,
    };
  }
}

module.exports = {
  Accelerator,
  DEFAULT_CONFIG,
  isLoopbackOrIpLiteral,
};