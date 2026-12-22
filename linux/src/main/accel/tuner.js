'use strict';

const fs = require('node:fs');
const { nodeCatalogPath } = require('../appConfig');
const { parse, rotate, describe } = require('./cfNodes');
const { scan } = require('./nodeScanner');
const { decide } = require('./nodePolicy');
const { LocalProxy } = require('./localProxy');

/**
 * 测速选优调度器。
 *
 * 复用 Android NetworkTuner 的职责边界：
 *   - 决定“测哪些节点”（当前节点 + 轮转取样）；
 *   - 决定“选哪个节点”（NodePolicy）；
 *   - 产出只有一个字符串：当前最优 IP，交给 LocalProxy；
 *   - 测速层与代理层只通过 IP 字符串通信。
 */
class Tuner {
  constructor({
    config,
    store,
    session,
    logger = console,
    onNodeUnusable = null,
  }) {
    this.config = config;
    this.store = store;
    this.session = session;
    this.logger = logger;
    this.proxy = null;
    this.nodes = [];
    this.currentIp = null;
    this.lastOutcome = null;
    this.lastPick = null;
    this.lastError = null;
    this.scanning = false;
    this.applied = false;
    this.onNodeUnusable = onNodeUnusable;
  }

  loadNodes() {
    if (this.nodes.length > 0) return this.nodes;
    const file = nodeCatalogPath(this.config);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      throw new Error(`无法读取候选节点表 ${file}：${err.message}`);
    }
    const nodes = parse(text);
    if (nodes.length === 0) throw new Error(`候选节点表为空或格式错误：${file}`);
    this.nodes = nodes;
    this.logger.info?.(`[qiniao] 候选节点：${describe(nodes)}`);
    return nodes;
  }

  async startProxy() {
    if (this.proxy) return this.proxy.port;
    this.loadNodes();
    const proxy = new LocalProxy({
      hosts: this.config.tunnelHosts,
      nodeSource: { preferredIp: () => this.currentIp },
      config: this.config.proxy,
      logger: this.logger,
      onNodeUnusable: (ip) => {
        this.logger.warn?.(`[qiniao] 优选节点连续失败，回退系统解析：${ip}`);
        if (this.currentIp === ip) this.currentIp = null;
        if (this.onNodeUnusable) this.onNodeUnusable(ip);
      },
    });
    await proxy.start();
    this.proxy = proxy;
    this.storeNodesLoaded = true;
    return proxy.port;
  }

  buildBatch(all) {
    const limit = this.config.probe.maxNodesPerScan;
    const cached = this.currentIp || (this.store ? this.store.getBestNode().ip : null);
    const rotated = rotate(all, this.store ? this.store.getSweepOffset() : 0, Math.max(1, limit - (cached ? 1 : 0)));
    const batch = [];
    if (cached) batch.push(cached);
    for (const ip of rotated) {
      if (batch.length >= limit) break;
      if (!batch.includes(ip)) batch.push(ip);
    }
    return batch;
  }

  async scan({ reason = 'startup', onProgress = () => {} } = {}) {
    if (this.scanning) throw new Error('测速已在进行中');
    this.scanning = true;
    this.lastError = null;
    try {
      await this.startProxy();
      const all = this.loadNodes();
      const batch = this.buildBatch(all);
      this.logger.info?.(`[qiniao] 开始测速（${reason}）：${batch.length}/${all.length} 个节点`);
      const outcome = await scan(batch, {
        host: this.config.host,
        port: this.config.probe.port,
        path: this.config.probe.path,
        concurrency: this.config.probe.concurrency,
        tcpTimeoutMs: this.config.probe.tcpTimeoutMs,
        ttfbTimeoutMs: this.config.probe.ttfbTimeoutMs,
        scanBudgetMs: this.config.probe.scanBudgetMs,
        jitterTopN: this.config.probe.jitterTopN,
        jitterSamples: this.config.probe.jitterSamples,
        jitterWeight: this.config.probe.jitterWeight,
        userAgent: 'QiNiaoProbe/1.0',
      }, onProgress);

      const previous = this.currentIp;
      const pick = decide(reason === 'startup' ? null : previous, outcome, this.config.policy);
      if (outcome.best) {
        const chosen = pick.ip || outcome.best.ip;
        this.currentIp = chosen;
        this.store.saveBest(chosen, 'default', pick.newScore);
        if (previous && previous !== chosen) {
          this.logger.info?.(`[qiniao] 节点切换：${previous} → ${chosen}（${pick.reason}）`);
        }
      } else {
        this.lastError = outcome.reason || 'no-usable-node';
        this.logger.warn?.(`[qiniao] 本轮没有可用节点，保留缓存：${this.currentIp || 'none'}`);
      }
      const total = Math.max(1, all.length);
      this.store.setSweepOffset(((this.store.getSweepOffset() || 0) + Math.max(1, outcome.probed)) % total);
      this.lastOutcome = outcome;
      this.lastPick = pick;
      this.logger.info?.(
        `[qiniao] 测速完成：best=${outcome.best ? outcome.best.ip : 'none'}`
        + ` probed=${outcome.probed}/${outcome.requested}`
        + ` elapsed=${outcome.elapsedMs}ms`,
      );
      return { outcome, pick, currentIp: this.currentIp };
    } catch (err) {
      this.lastError = err && err.message ? err.message : String(err);
      this.logger.error?.('[qiniao] 测速失败：', this.lastError);
      throw err;
    } finally {
      this.scanning = false;
    }
  }

  async applyToSession() {
    if (!this.proxy || !this.proxy.port) throw new Error('本地代理尚未启动');
    const { host } = this.config.proxy;
    const port = this.proxy.port;
    await this.session.setProxy({
      mode: 'fixed_servers',
      proxyRules: `http=${host}:${port};https=${host}:${port}`,
      proxyBypassRules: '',
    });
    await this.session.closeAllConnections();
    await this.session.clearHostResolverCache();
    this.applied = true;
    this.logger.info?.(`[qiniao] Session 代理已应用：${host}:${port} → ${this.currentIp || 'system'}`);
  }

  stats() {
    return {
      currentIp: this.currentIp,
      proxyPort: this.proxy ? this.proxy.port : 0,
      proxy: this.proxy ? this.proxy.stats() : null,
      applied: this.applied,
      scanning: this.scanning,
      lastError: this.lastError,
      best: this.lastOutcome && this.lastOutcome.best ? this.lastOutcome.best : null,
      outcome: this.lastOutcome,
      pick: this.lastPick,
    };
  }

  stop() {
    if (this.proxy) {
      this.proxy.stop();
      this.proxy = null;
    }
    this.applied = false;
  }
}

module.exports = {
  Tuner,
};