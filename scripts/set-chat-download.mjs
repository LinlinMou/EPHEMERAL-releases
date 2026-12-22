#!/usr/bin/env node
/**
 * 把聊天客户端发布清单写进站点配置 `site.download`（下载页 + 客户端自动更新都读它）。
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

function detectVersion() {
  for (const item of manifest) {
    const match = /^qiniao-(\d+\.\d+\.\d+)-(win|linux|android)/.exec(item.name);
    if (match) return match[1];
  }
  return '1.0.0';
}
const versionArgIndex = args.indexOf('--version');
const version = versionArgIndex >= 0 ? args[versionArgIndex + 1] : detectVersion();

function pick(candidates) {
  for (const name of candidates) {
    const hit = byName.get(name);
    if (hit) return hit;
  }
  return null;
}

const windows = pick([`qiniao-${version}-setup.exe`, `qiniao-${version}-portable.exe`]);
const linux = pick([`qiniao-${version}-linux-x64.deb`, `qiniao-${version}-linux-x64.tar.gz`]);
const android = pick([`qiniao-${version}.apk`]);
const androidEmbedded = pick(['qiniao-embedded-1.0.0.apk']);

const links = [];
if (windows) {
  links.push({
    platform: 'windows',
    label: 'Windows',
    url: windows.proxy,
    note: `v${version} · 安装版 ${(windows.size / 1024 / 1024).toFixed(1)}MB`,
    version,
    ...(forceUpdate ? { forceUpdate: true } : {}),
    sha256: windows.sha256.toLowerCase(),
    size: windows.size,
  });
}
if (linux) {
  links.push({
    platform: 'linux',
    label: 'Linux',
    url: linux.proxy,
    note: `v${version} · x64 ${linux.name.endsWith('.deb') ? 'deb' : 'tar.gz'}`,
    version,
    ...(forceUpdate ? { forceUpdate: true } : {}),
    sha256: linux.sha256.toLowerCase(),
    size: linux.size,
  });
}
if (android) {
  links.push({
    platform: 'android',
    label: 'Android',
    url: android.proxy,
    note: `v${version} · Android 7.0+ · 系统 WebView 版`,
    version,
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
    note: 'v1.0.0 · 旧设备兼容内嵌版；保留 CF 隧道加速等功能',
    version: '1.0.0',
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
