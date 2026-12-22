'use strict';

const { probe } = require('./nodeProbe');

/**
 * 一轮节点测速。
 *
 * 复用 Android NodeScanner.java 的分层思路：
 *   1. 并发探测全部候选（失败节点也计入“已测”）；
 *   2. 按 TTFB 选头部候选补做抖动采样；
 *   3. score = 平均 TTFB + jitterWeight × 标准差，按 score 升序；
 *   4. 所有探测都有 TCP/TTFB 超时，因此一轮必然收敛，不会卡住启动。
 *
 * 与 Android 的差异：这里由主进程直接持有 Promise 池，不额外引入 worker 依赖；
 * 参数全部来自 config.json。
 */

function mean(values) {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function stdDev(values, avg) {
  if (values.length === 0) return 0;
  const variance = values.reduce((sum, value) => sum + (value - avg) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

async function sampleNode(node, options, deadline) {
  const values = [];
  for (let i = 0; i < options.jitterSamples; i += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 120) break;
    const share = Math.max(150, Math.min(700, Math.floor(remaining / Math.max(1, options.jitterSamples - i))));
    const timeout = Math.max(120, Math.min(share, remaining));
    const result = await probe({
      ip: node.ip,
      host: options.host,
      port: options.port,
      path: options.path,
      tcpTimeoutMs: timeout,
      ttfbTimeoutMs: timeout,
      userAgent: options.userAgent,
    });
    if (result.ok) values.push(result.ttfbMs);
  }
  return { ip: node.ip, values };
}

async function scan(nodes, options, onProgress = () => {}) {
  const started = Date.now();
  const deadline = started + Math.max(1000, options.scanBudgetMs);
  const total = Array.isArray(nodes) ? nodes.length : 0;
  const results = [];
  const queue = Array.isArray(nodes) ? nodes.slice() : [];
  let completed = 0;
  let timedOut = false;
  let best = null;

  const report = (result) => {
    completed += 1;
    if (result.ok && (!best || result.ttfbMs < best.ttfbMs)) best = result;
    onProgress({
      completed,
      total,
      result,
      best,
    });
  };

  const workerCount = Math.max(1, Math.min(options.concurrency, Math.max(1, total)));
  const workers = [];
  for (let i = 0; i < workerCount; i += 1) {
    workers.push((async () => {
      for (;;) {
        if (Date.now() >= deadline) {
          timedOut = true;
          break;
        }
        const ip = queue.shift();
        if (!ip) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          queue.unshift(ip);
          timedOut = true;
          break;
        }
        const tcpTimeoutMs = Math.min(options.tcpTimeoutMs, Math.max(120, remaining));
        const ttfbTimeoutMs = Math.min(options.ttfbTimeoutMs, Math.max(200, remaining));
        let result;
        try {
          result = await probe({
            ip,
            host: options.host,
            port: options.port,
            path: options.path,
            tcpTimeoutMs,
            ttfbTimeoutMs,
            userAgent: options.userAgent,
          });
        } catch (err) {
          result = {
            ip,
            tcpOk: false,
            tcpMs: -1,
            ok: false,
            status: -1,
            ttfbMs: -1,
            tlsMs: -1,
            err: `probe:${err && err.message ? err.message : 'unknown'}`,
          };
        }
        results.push(result);
        report(result);
      }
    })());
  }
  await Promise.all(workers);

  if (timedOut && queue.length > 0) {
    // 极端情况下预算耗尽：没探测的节点不计入排名，也不能假装测过。
    for (const ip of queue.splice(0)) {
      results.push({
        ip,
        tcpOk: false,
        tcpMs: -1,
        ok: false,
        status: -1,
        ttfbMs: -1,
        tlsMs: -1,
        err: 'budget-exhausted',
      });
    }
  }

  const usable = results
    .filter((result) => result.ok)
    .sort((a, b) => a.ttfbMs - b.ttfbMs);

  const jitter = new Map();
  if (usable.length > 0 && options.jitterTopN > 0 && options.jitterSamples > 0 && Date.now() < deadline) {
    onProgress({ phase: 'jitter', completed, total, best });
    const top = usable.slice(0, Math.min(options.jitterTopN, usable.length));
    const samples = await Promise.all(top.map((node) => sampleNode(node, options, deadline)));
    for (const sample of samples) {
      if (sample.values.length > 0) jitter.set(sample.ip, sample.values);
    }
  }

  const ranked = usable.map((result) => {
    const values = jitter.get(result.ip);
    if (values && values.length >= 2) {
      const avg = mean(values);
      const sd = stdDev(values, avg);
      return {
        ip: result.ip,
        tcpMs: result.tcpMs,
        ttfbMs: result.ttfbMs,
        tlsMs: result.tlsMs,
        jitterMs: Math.round(sd),
        score: avg + options.jitterWeight * sd,
        samples: values.length,
      };
    }
    return {
      ip: result.ip,
      tcpMs: result.tcpMs,
      ttfbMs: result.ttfbMs,
      tlsMs: result.tlsMs,
      jitterMs: -1,
      score: result.ttfbMs,
      samples: 1,
    };
  });
  ranked.sort((a, b) => {
    const scoreDiff = a.score - b.score;
    if (scoreDiff !== 0) return scoreDiff;
    return a.tcpMs - b.tcpMs;
  });

  const failedIps = results.filter((result) => !result.ok).map((result) => result.ip);
  return {
    ranked,
    best: ranked.length > 0 ? ranked[0] : null,
    timedOut,
    earlyCutoff: false,
    elapsedMs: Date.now() - started,
    requested: total,
    probed: results.length,
    reachable: ranked.length,
    failedIps,
    unmeasured: total - results.length,
    reason: ranked.length === 0 ? (timedOut ? 'budget-exhausted' : 'all-nodes-failed') : null,
  };
}

module.exports = {
  scan,
  mean,
  stdDev,
};