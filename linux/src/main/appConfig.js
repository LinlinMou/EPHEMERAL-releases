'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { assetPath } = require('./paths');

let cached = null;

function fail(message) {
  throw new Error(`配置文件无效：${message}`);
}

function positiveInt(value, name) {
  if (!Number.isInteger(value) || value <= 0) fail(`${name} 必须是正整数`);
  return value;
}

function positiveNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail(`${name} 必须是正数`);
  }
  return value;
}

function stringValue(value, name) {
  if (typeof value !== 'string' || !value.trim()) fail(`${name} 必须是非空字符串`);
  return value.trim();
}

function validate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('根节点必须是对象');

  const probe = raw.probe;
  const proxy = raw.proxy;
  const policy = raw.policy;
  const win = raw.window;
  const splash = raw.splash;
  if (!probe || typeof probe !== 'object') fail('缺少 probe');
  if (!proxy || typeof proxy !== 'object') fail('缺少 proxy');
  if (!policy || typeof policy !== 'object') fail('缺少 policy');
  if (!win || typeof win !== 'object') fail('缺少 window');
  if (!splash || typeof splash !== 'object') fail('缺少 splash');

  const tunnelHosts = Array.isArray(raw.tunnelHosts) ? raw.tunnelHosts : [];
  if (tunnelHosts.length === 0) fail('tunnelHosts 不能为空');

  const config = {
    baseUrl: stringValue(raw.baseUrl, 'baseUrl').replace(/\/+$/, ''),
    startPath: stringValue(raw.startPath, 'startPath'),
    host: stringValue(raw.host, 'host').toLowerCase(),
    tunnelHosts: tunnelHosts.map((host, index) => stringValue(host, `tunnelHosts[${index}]`).toLowerCase()),
    uaSuffix: typeof raw.uaSuffix === 'string' ? raw.uaSuffix : '',
    nodesFile: stringValue(raw.nodesFile, 'nodesFile'),
    probe: {
      port: positiveInt(probe.port, 'probe.port'),
      path: stringValue(probe.path, 'probe.path'),
      maxNodesPerScan: positiveInt(probe.maxNodesPerScan, 'probe.maxNodesPerScan'),
      concurrency: positiveInt(probe.concurrency, 'probe.concurrency'),
      tcpTimeoutMs: positiveInt(probe.tcpTimeoutMs, 'probe.tcpTimeoutMs'),
      ttfbTimeoutMs: positiveInt(probe.ttfbTimeoutMs, 'probe.ttfbTimeoutMs'),
      scanBudgetMs: positiveInt(probe.scanBudgetMs, 'probe.scanBudgetMs'),
      jitterTopN: positiveInt(probe.jitterTopN, 'probe.jitterTopN'),
      jitterSamples: positiveInt(probe.jitterSamples, 'probe.jitterSamples'),
      jitterWeight: positiveNumber(probe.jitterWeight, 'probe.jitterWeight'),
    },
    policy: {
      switchMinRatio: positiveNumber(policy.switchMinRatio, 'policy.switchMinRatio'),
      switchMinDeltaMs: positiveInt(policy.switchMinDeltaMs, 'policy.switchMinDeltaMs'),
      cacheTtlMs: positiveInt(policy.cacheTtlMs, 'policy.cacheTtlMs'),
    },
    proxy: {
      host: stringValue(proxy.host, 'proxy.host'),
      tunnelConnectTimeoutMs: positiveInt(proxy.tunnelConnectTimeoutMs, 'proxy.tunnelConnectTimeoutMs'),
      systemConnectTimeoutMs: positiveInt(proxy.systemConnectTimeoutMs, 'proxy.systemConnectTimeoutMs'),
      headTimeoutMs: positiveInt(proxy.headTimeoutMs, 'proxy.headTimeoutMs'),
      maxHeadBytes: positiveInt(proxy.maxHeadBytes, 'proxy.maxHeadBytes'),
      maxConsecutiveFailures: positiveInt(proxy.maxConsecutiveFailures, 'proxy.maxConsecutiveFailures'),
    },
    window: {
      width: positiveInt(win.width, 'window.width'),
      height: positiveInt(win.height, 'window.height'),
      minWidth: positiveInt(win.minWidth, 'window.minWidth'),
      minHeight: positiveInt(win.minHeight, 'window.minHeight'),
    },
    splash: {
      width: positiveInt(splash.width, 'splash.width'),
      height: positiveInt(splash.height, 'splash.height'),
    },
  };

  if (!config.startPath.startsWith('/')) fail('startPath 必须以 / 开头');
  if (!config.probe.path.startsWith('/')) fail('probe.path 必须以 / 开头');
  if (!config.baseUrl.startsWith('https://')) fail('baseUrl 必须是 https 地址');
  return config;
}

function configPath() {
  const override = process.env.QINIAO_CONFIG;
  if (override) return path.isAbsolute(override) ? override : path.resolve(process.cwd(), override);
  return assetPath('config.json');
}

function loadConfig() {
  if (cached) return cached;
  const file = configPath();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`无法读取配置文件 ${file}：${err.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`配置文件不是合法 JSON（${file}）：${err.message}`);
  }
  cached = validate(raw);
  return cached;
}

function nodeCatalogPath(config = loadConfig()) {
  return assetPath(config.nodesFile);
}

function siteUrl(config = loadConfig()) {
  return `${config.baseUrl}${config.startPath}`;
}

module.exports = {
  loadConfig,
  nodeCatalogPath,
  siteUrl,
  validate,
  configPath,
};