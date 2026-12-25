#!/usr/bin/env node
/**
 * 把聊天客户端发布清单写进站点配置 `site.download`（下载页 + 客户端自动更新都读它）。
 *
 * 清单会累积历史版本：各平台取清单中最新的版本（不再取第一个命中的条目），
 * 这样发布新版本后重跑脚本不会把下载页回退到旧版本。
 *
 * 用法：
 *   node release/scripts/set-chat-download.mjs
 *   node release/scripts/set-chat-download.mjs --dry-run
 *   node release/scripts/set-chat-download.mjs --force-update
 *   node release/scripts/set-chat-download.mjs --db L:/QiNiao/data/ephemeral.db
 */
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const merge = args.includes('--merge');
const forceUpdate = args.includes('--force-update');
const dbArgIndex = args.indexOf('--db');
const dbPath = dbArgIndex >= 0 ? resolve(args[dbArgIndex + 1]) : resolve(process.cwd(), 'data/ephemeral.db');
const manifestPath = join(here, 'chat-release-manifest.json');

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
const byName = new Map(manifest.map((item) => [item.name, item]));

/** 平台产物命名规则；每个平台都取清单里语义化版本最大的条目 */
const PRODUCT_PATTERNS = {
  windows: /^qiniao-(\d+\.\d+\.\d+)-(?:setup|portable)\.exe$/,
  windowsClassic: /^qiniao-classic-(\d+\.\d+\.\d+)-(?:setup|portable)\.exe$/,
  linux: /^qiniao-(\d+\.\d+\.\d+)-linux-x64\.(?:deb|tar\.gz)$/,
  android: /^qiniao-(\d+\.\d+\.\d+)\.apk$/,
  androidEmbedded: /^qiniao-embedded-(\d+\.\d+\.\d+)\.apk$/,
};

function compareVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function latestVersion(product) {
  const pattern = PRODUCT_PATTERNS[product];
  let latest = '';
  for (const item of manifest) {
    const match = pattern.exec(item.name);
    if (!match) continue;
    if (!latest || compareVersion(match[1], latest) > 0) latest = match[1];
  }
  return latest;
}

const versionArgIndex = args.indexOf('--version');
const versionOverride = versionArgIndex >= 0 ? args[versionArgIndex + 1] : '';
const versions = {
  windows: versionOverride || latestVersion('windows'),
  windowsClassic: versionOverride || latestVersion('windowsClassic'),
  linux: versionOverride || latestVersion('linux'),
  android: versionOverride || latestVersion('android'),
  androidEmbedded: latestVersion('androidEmbedded'),
};

function pick(candidates) {
  for (const name of candidates) {
    const hit = byName.get(name);
    if (hit) return hit;
  }
  return null;
}

const windows = pick([`qiniao-${versions.windows}-setup.exe`, `qiniao-${versions.windows}-portable.exe`]);
const windowsClassic = pick([
  `qiniao-classic-${versions.windowsClassic}-setup.exe`,
  `qiniao-classic-${versions.windowsClassic}-portable.exe`,
]);
const linux = pick([`qiniao-${versions.linux}-linux-x64.deb`, `qiniao-${versions.linux}-linux-x64.tar.gz`]);
const android = pick([`qiniao-${versions.android}.apk`]);
const androidEmbedded = pick([`qiniao-embedded-${versions.androidEmbedded}.apk`]);

const links = [];
if (windows) {
  const kind = windows.name.endsWith('-portable.exe') ? '免安装版' : '安装版';
  links.push({
    platform: 'windows',
    label: 'Windows',
    url: windows.proxy,
    note: `v${versions.windows} · ${kind}`,
    version: versions.windows,
    ...(forceUpdate ? { forceUpdate: true } : {}),
    sha256: windows.sha256.toLowerCase(),
    size: windows.size,
  });
}
if (windowsClassic) {
  const kind = windowsClassic.name.endsWith('-portable.exe') ? '免安装版' : '安装版';
  links.push({
    platform: 'windows-classic',
    label: 'Windows 经典版（32位）',
    url: windowsClassic.proxy,
    note: `v${versions.windowsClassic} · 32位${kind} · 兼容 WinXP / Win7`,
    version: versions.windowsClassic,
    ...(forceUpdate ? { forceUpdate: true } : {}),
    sha256: windowsClassic.sha256.toLowerCase(),
    size: windowsClassic.size,
  });
}
if (linux) {
  links.push({
    platform: 'linux',
    label: 'Linux',
    url: linux.proxy,
    note: `v${versions.linux} · x64 ${linux.name.endsWith('.deb') ? 'deb' : 'tar.gz'}`,
    version: versions.linux,
    ...(forceUpdate ? { forceUpdate: true } : {}),
    sha256: linux.sha256.toLowerCase(),
    size: linux.size,
  });
}
if (android) {
  links.push({
    platform: 'android',
    label: 'Android 系统 WebView 版',
    url: android.proxy,
    note: `v${versions.android} · Android 7.0+`,
    version: versions.android,
    ...(forceUpdate ? { forceUpdate: true } : {}),
    sha256: android.sha256.toLowerCase(),
    size: android.size,
  });
}
if (androidEmbedded) {
  links.push({
    platform: 'android',
    label: 'Android 独立内嵌版',
    url: androidEmbedded.proxy,
    note: `v${versions.androidEmbedded} · 内置 GeckoView 内核；兼容旧设备，保留 CF 加速`,
    version: versions.androidEmbedded,
    ...(androidEmbedded.sha256 ? { sha256: androidEmbedded.sha256.toLowerCase() } : {}),
    ...(androidEmbedded.size ? { size: androidEmbedded.size } : {}),
  });
}

if (links.length === 0) {
  console.error('清单里没有可用的聊天客户端产物，先跑 publish-chat-release.mjs');
  process.exit(1);
}

if (dryRun) {
  console.log(JSON.stringify({ links }, null, 2));
  process.exit(0);
}

const db = new Database(dbPath);
try {
  db.pragma('busy_timeout = 5000');
  const existingRow = db.prepare('SELECT value FROM PlatformSetting WHERE key = ?').get('site.download');
  let linksToWrite = links;
  if (merge && existingRow) {
    let existingLinks = [];
    try {
      const parsed = JSON.parse(existingRow.value);
      if (Array.isArray(parsed?.links)) existingLinks = parsed.links;
    } catch {
      existingLinks = [];
    }
    const replacement = new Map(links.map((link) => [`${link.platform}:${link.label}`, link]));
    linksToWrite = [];
    for (const link of existingLinks) {
      const key = `${link.platform}:${link.label}`;
      if (replacement.has(key)) {
        linksToWrite.push(replacement.get(key));
        replacement.delete(key);
      } else {
        linksToWrite.push(link);
      }
    }
    for (const link of replacement.values()) linksToWrite.push(link);
  }
  const upsert = db.prepare(
    `INSERT INTO PlatformSetting (key, value, updated_at, updated_by)
     VALUES (@key, @value, @updated_at, @updated_by)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value,
                                    updated_at = excluded.updated_at,
                                    updated_by = excluded.updated_by`,
  );
  upsert.run({
    key: 'site.download',
    value: JSON.stringify({ links: linksToWrite }),
    updated_at: Date.now(),
    updated_by: 'release-script',
  });
  const row = db.prepare('SELECT value FROM PlatformSetting WHERE key = ?').get('site.download');
  console.log(`已写入 site.download（${dbPath}）：`);
  console.log(row.value);
} finally {
  db.close();
}
