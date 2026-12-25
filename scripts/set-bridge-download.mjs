#!/usr/bin/env node
/**
 * 把发布清单写进库里的 `site.bridge`（桥页面下载区读它）。
 *
 * 用法：
 *   node release/scripts/set-bridge-download.mjs            # 读 release/scripts/bridge-release-manifest.json
 *   node release/scripts/set-bridge-download.mjs --dry-run  # 合并并预览，不写库
 *   node release/scripts/set-bridge-download.mjs --db L:/QiNiao/data/ephemeral.db
 *
 * 清单里的平台更新为新版本，未在清单中的平台保留现有配置。URL 使用 gh-proxy 前缀，
 * 与 /download 的管理端行为一致（管理员之后也能在管理页改）。
 */
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const dbArgIndex = args.indexOf('--db');
const dbPath = dbArgIndex >= 0 ? resolve(args[dbArgIndex + 1]) : resolve(process.cwd(), 'data/ephemeral.db');
const manifestPath = join(here, 'bridge-release-manifest.json');

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
const byName = new Map(manifest.map((m) => [m.name, m]));

function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 从清单里猜最新版本号（取各平台里最高的），也允许 --version 覆盖 */
function detectVersion() {
  let latest = '';
  for (const item of manifest) {
    const m = /^qiniao-bridge-(\d+\.\d+\.\d+)-(win|linux|android)/.exec(item.name);
    if (!m) continue;
    if (!latest || compareVersions(m[1], latest) > 0) latest = m[1];
  }
  return latest || '1.0.0';
}
const versionArgIndex = args.indexOf('--version');
const version = versionArgIndex >= 0 ? args[versionArgIndex + 1] : detectVersion();

/** 每个平台挑一个主下载：Windows 优先安装版，退回 portable */
function pick(candidates) {
  for (const name of candidates) {
    const hit = byName.get(name);
    if (hit) return hit;
  }
  return null;
}

const windows = pick([`qiniao-bridge-${version}-win-setup.exe`, `qiniao-bridge-${version}-win-portable.exe`]);
const linux = pick([`qiniao-bridge-${version}-linux-x64.tar.gz`]);
const android = pick([`qiniao-bridge-${version}-android.apk`]);

const links = [];
if (windows) {
  links.push({
    platform: 'windows',
    label: 'Windows',
    url: windows.proxy,
    note: `v${version} · 安装版（托盘常驻）`,
    version,
    sha256: windows.sha256.toLowerCase(),
    size: windows.size,
  });
}
if (linux) {
  links.push({
    platform: 'linux',
    label: 'Linux',
    url: linux.proxy,
    note: `v${version} · x64 tar.gz`,
    version,
    sha256: linux.sha256.toLowerCase(),
    size: linux.size,
  });
}
if (android) {
  links.push({
    platform: 'android',
    label: 'Android',
    url: android.proxy,
    note: `v${version} · Android 7.0+`,
    version,
    sha256: android.sha256.toLowerCase(),
    size: android.size,
  });
}

if (links.length === 0) {
  console.error('清单里没有可用产物，先跑 publish-bridge-release.ps1');
  process.exit(1);
}

const db = dryRun
  ? new Database(dbPath, { readonly: true, fileMustExist: true })
  : new Database(dbPath);
try {
  db.pragma('busy_timeout = 5000');
  const currentRow = db.prepare('SELECT value FROM PlatformSetting WHERE key = ?').get('site.bridge');
  let currentConfig = { links: [] };
  if (currentRow) {
    try {
      currentConfig = JSON.parse(currentRow.value);
    } catch (err) {
      throw new Error('现有 site.bridge 配置不是有效 JSON，已停止以保护下载配置');
    }
    if (!currentConfig || typeof currentConfig !== 'object' || Array.isArray(currentConfig) || !Array.isArray(currentConfig.links)) {
      throw new Error('现有 site.bridge 配置结构无效，已停止以保护下载配置');
    }
  }

  const updatedPlatforms = new Set(links.map((link) => link.platform));
  const retainedLinks = currentConfig.links.filter((link) => link && !updatedPlatforms.has(link.platform));
  const config = { ...currentConfig, links: [...links, ...retainedLinks] };
  const summary = config.links.map(({ platform, label, version: itemVersion, size, sha256 }) => ({
    platform,
    label,
    version: itemVersion,
    size,
    sha256,
  }));

  if (dryRun) {
    console.log(JSON.stringify({ links: summary }, null, 2));
  } else {
    const upsert = db.prepare(
      `INSERT INTO PlatformSetting (key, value, updated_at, updated_by)
       VALUES (@key, @value, @updated_at, @updated_by)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value,
                                      updated_at = excluded.updated_at,
                                      updated_by = excluded.updated_by`,
    );
    upsert.run({
      key: 'site.bridge',
      value: JSON.stringify(config),
      updated_at: Date.now(),
      updated_by: 'release-script',
    });
    console.log('已写入 site.bridge（' + dbPath + '）：');
    console.log(JSON.stringify({ links: summary }, null, 2));
  }
} finally {
  db.close();
}
