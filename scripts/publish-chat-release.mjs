#!/usr/bin/env node
/**
 * 发布四个聊天客户端（Windows / Windows 经典版 / Linux / Android）到公开 Release 仓库，并生成清单。
 *
 * 用法：
 *   node release/scripts/publish-chat-release.mjs
 *   node release/scripts/publish-chat-release.mjs --version 1.0.4
 *   node release/scripts/publish-chat-release.mjs --platform windows-classic
 *   node release/scripts/publish-chat-release.mjs --dry-run
 *
 * 只做三件事：
 *   1) 按 tag 创建/复用 Release；
 *   2) 用 upload-asset.mjs 流式上传缺失附件（自动重试）；
 *   3) 写 release/scripts/chat-release-manifest.json，供 set-chat-download.mjs 使用。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');

function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
}

const VERSION = arg('version', '1.0.12');
const PLATFORM = arg('platform', 'all');
const REPO = arg('repo', 'LinlinMou/EPHEMERAL-releases');
const PROXY_PREFIX = 'https://v4.gh-proxy.org/https://github.com';

function getToken() {
  const out = execFileSync('git', ['credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\n\n',
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
  });
  const line = out.split(/\r?\n/).find((item) => item.startsWith('password='));
  if (!line) throw new Error('无法从 Windows Credential Manager 取得 GitHub 凭据');
  return line.slice('password='.length).trim();
}

async function api(method, path, token, body) {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `token ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'QiNiao-Chat-Release',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: response.status, data, text };
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase();
}

function fileInfo(file) {
  return { path: file, name: basename(file), size: statSync(file).size, sha256: sha256(file) };
}

const windowsSetup = join(root, 'release/windows/dist', `qiniao-${VERSION}-setup.exe`);
const windowsPortable = join(root, 'release/windows/dist', `qiniao-${VERSION}-portable.exe`);
const windowsClassicSetup = join(root, 'release/windows/dist-classic', `qiniao-classic-${VERSION}-setup.exe`);
const windowsClassicPortable = join(root, 'release/windows/dist-classic', `qiniao-classic-${VERSION}-portable.exe`);
const linuxTar = join(root, 'release/linux/dist', `qiniao-${VERSION}-linux-x64.tar.gz`);
const linuxDeb = join(root, 'release/linux/dist', `qiniao-${VERSION}-linux-x64.deb`);
const linuxChecksums = join(root, 'release/linux/dist', 'SHA256SUMS-linux.txt');
const androidApk = join(root, 'release/android', `qiniao-${VERSION}.apk`);

const targets = [
  {
    platform: 'windows',
    tag: `windows-v${VERSION}`,
    name: `栖鸟 Windows ${VERSION}`,
    body: [
      `栖鸟 Windows 聊天客户端 ${VERSION}。`,
      '',
      '- 修复任务栏仍显示 Electron 默认图标、右键名称仍为“Electron”：为所有窗口显式写入任务栏身份（名称/图标/重启命令），并自动隔离旧开发测试残留的冲突 Electron 快捷方式',
      '- 修复开发模式 Toast 快捷方式写入失败的问题；开发测试与安装版快捷方式互不覆盖',
      '- 适配 Windows 下载模型：标准版只选择 windows 平台中不带 edition / edition=standard 的安装包，不会误用经典版',
      '- 多端未读红点同步：任一端已读，其余端实时清零；标题、托盘与任务栏 overlay 显示同一服务端总数',
      '- 旧版本地未读按设备一次性合并到账号；已读后不会被旧设备的高值重新点亮',
      '- 内嵌站点资源作为兜底；服务端最新资源经 SHA-256 校验后长期缓存，收到站点更新提示时自动拉取',
      '- 站点更新后可立即刷新或稍后处理；勾选「不再提醒」后后续自动刷新',
      '- 页面返回按应用层级回退；多入口页面记住打开来源',
      '- 启动后读取服务端版本配置并与本机版本比较；更新会在浏览器打开 Windows 下载链接',
      '- 普通更新可取消或忽略本次；强制更新只允许更新或退出应用',
      '',
      `安装版：\`qiniao-${VERSION}-setup.exe\`；免安装版：\`qiniao-${VERSION}-portable.exe\`。`,
    ].join('\n'),
    files: [windowsSetup, windowsPortable],
  },
  {
    platform: 'windows-classic',
    tag: `windows-classic-v${VERSION}`,
    name: `栖鸟 Windows 经典版 ${VERSION}`,
    body: [
      `栖鸟 Windows 经典版 ${VERSION}（32 位，面向 Windows XP SP3 / Windows 7 32 位等旧系统）。`,
      '',
      '- 修复 Windows 7+ 上任务栏仍显示 Electron 默认图标/名称的问题；Windows XP 不支持 AUMID 与窗口任务栏 AppDetails，保持系统托盘入口',
      '- 经典版下载链接改为 platform=windows + edition=classic，自动更新只选择经典版安装包；旧版经典版（1.0.11 及更早）不会自动发现本更新，请手动下载并安装 1.0.12',
      '- 独立安装目录、用户数据、应用 ID、协议/通知身份；自动更新与标准版共用 windows 平台并按 edition 隔离',
      '- 使用 Electron Legacy 44.13.1（Chromium 152 / Node 24.24）win32-ia32 运行时，兼容旧版 Windows',
      '- 多端未读红点同步：任一端已读，其余端实时清零；会话列表、标题与托盘角标使用同一服务端总数',
      '- 旧版本地未读按设备一次性合并到账号；已读后不会被旧设备的高值重新点亮',
      '- 内嵌站点资源作为兜底；服务端最新资源经 SHA-256 校验后长期缓存，收到站点更新提示时自动拉取',
      '- 站点更新后可立即刷新或稍后处理；勾选「不再提醒」后后续自动刷新',
      '- 页面返回按应用层级回退；多入口页面记住打开来源',
      '- 启动后读取服务端版本配置并与本机版本比较；更新由内置更新器下载并校验安装包',
      '- 普通更新可取消或忽略本次；强制更新只允许更新或退出应用',
      '- Windows XP 不支持任务栏 overlay 角标，红点通过托盘提供；部分系统通知能力受操作系统限制',
      '',
      `安装版：\`qiniao-classic-${VERSION}-setup.exe\`；免安装版：\`qiniao-classic-${VERSION}-portable.exe\`。`,
    ].join('\n'),
    files: [windowsClassicSetup, windowsClassicPortable],
  },
  {
    platform: 'linux',
    tag: `linux-v${VERSION}`,
    name: `栖鸟 Linux ${VERSION}`,
    body: [
      `栖鸟 Linux x64 聊天客户端 ${VERSION}。`,
      '',
      '- 多端未读红点同步：任一端已读，其余端实时清零；标题、托盘红点与 Launcher 数字角标（桌面环境支持时）使用同一服务端总数',
      '- 旧版本地未读按设备一次性合并到账号；已读后不会被旧设备的高值重新点亮',
      '- 内嵌站点资源作为兜底；服务端最新资源经 SHA-256 校验后长期缓存，收到站点更新提示时自动拉取',
      '- 站点更新后可立即刷新或稍后处理；勾选「不再提醒」后后续自动刷新',
      '- 页面返回按应用层级回退；多入口页面记住打开来源',
      '- 启动后读取服务端版本配置并与本机版本比较；更新会在浏览器打开 Linux 下载链接',
      '- 普通更新可取消或忽略本次；强制更新只允许更新或退出应用',
      '- 提供 tar.gz 解压即用版与 Debian/Ubuntu deb 安装包',
      '',
      `tar.gz：\`qiniao-${VERSION}-linux-x64.tar.gz\`；deb：\`qiniao-${VERSION}-linux-x64.deb\`。`,
      '校验清单：`SHA256SUMS-linux.txt`（tar.gz 与 deb 的 SHA-256）。',
    ].join('\n'),
    files: [linuxTar, linuxDeb, linuxChecksums],
  },
  {
    platform: 'android',
    tag: `android-v${VERSION}`,
    name: `栖鸟 Android ${VERSION}`,
    body: [
      `栖鸟 Android 聊天客户端 ${VERSION}。`,
      '',
      '- 多端未读红点同步：任一端已读，其余端实时清零；会话列表、标题与通知/启动器角标使用同一服务端总数',
      '- 旧版本地未读按设备一次性合并到账号；已读后不会被旧设备的高值重新点亮',
      '- 修复 source flavor 构建误引用 GeckoView 的问题；源端包保持系统 WebView-only',
      '- 内嵌站点资源作为兜底；服务端最新资源经 SHA-256 校验后长期缓存，收到站点更新提示时自动拉取',
      '- 站点更新后可立即刷新或稍后处理；勾选「不再提醒」后后续自动刷新',
      '- 页面返回按应用层级回退；多入口页面记住打开来源',
      '- 启动后读取服务端版本配置并与本机版本比较；更新会在浏览器打开 Android 下载链接',
      '- 普通更新可取消或忽略本次；强制更新只允许更新或退出应用',
      '',
      `APK：\`qiniao-${VERSION}.apk\`。`,
    ].join('\n'),
    files: [androidApk],
  },
];

const selected = targets.filter((target) => PLATFORM === 'all' || target.platform === PLATFORM);
if (selected.length === 0) {
  console.error(`未知平台：${PLATFORM}（可选 windows / windows-classic / linux / android / all）`);
  process.exit(1);
}

const missing = [];
for (const target of selected) {
  for (const file of target.files) {
    if (!existsSync(file)) missing.push(file);
  }
}
if (missing.length > 0) {
  console.error('缺少构建产物：');
  for (const file of missing) console.error(' -', file);
  process.exit(1);
}

const token = dryRun ? '' : getToken();
if (!dryRun) {
  const me = await api('GET', '/user', token);
  if (me.status !== 200) throw new Error(`GitHub 鉴权失败：HTTP ${me.status} ${me.text.slice(0, 200)}`);
  console.log(`GitHub 用户：${me.data.login}`);
}

const manifest = [];
for (const target of selected) {
  const files = target.files.map(fileInfo);
  if (dryRun) {
    console.log(`[dry-run] ${target.tag}`);
    for (const file of files) console.log(`  ${file.name} ${file.size} B ${file.sha256}`);
    manifest.push(...files.map((file) => ({
      tag: target.tag,
      name: file.name,
      size: file.size,
      sha256: file.sha256,
      url: `https://github.com/${REPO}/releases/download/${target.tag}/${file.name}`,
      proxy: `${PROXY_PREFIX}/${REPO}/releases/download/${target.tag}/${file.name}`,
    })));
    continue;
  }

  let release = null;
  const existing = await api('GET', `/repos/${REPO}/releases/tags/${target.tag}`, token);
  if (existing.status === 200) {
    release = existing.data;
    console.log(`复用已有 Release：${release.html_url}`);
  } else if (existing.status === 404) {
    const created = await api('POST', `/repos/${REPO}/releases`, token, {
      tag_name: target.tag,
      target_commitish: 'main',
      name: target.name,
      body: target.body,
      draft: false,
      prerelease: false,
    });
    if (created.status !== 201) {
      throw new Error(`创建 Release 失败：HTTP ${created.status} ${created.text.slice(0, 300)}`);
    }
    release = created.data;
    console.log(`已创建 Release：${release.html_url}`);
  } else {
    throw new Error(`读取 Release 失败：HTTP ${existing.status} ${existing.text.slice(0, 300)}`);
  }

  const remoteNames = new Set((release.assets || []).map((asset) => asset.name));
  for (const file of files) {
    if (remoteNames.has(file.name)) {
      console.log(`跳过已存在附件：${file.name}`);
    } else {
      console.log(`上传 ${file.name}（${file.size} B）…`);
      const result = spawnSync(
        process.execPath,
        [join(here, 'upload-asset.mjs'), '--tag', target.tag, '--file', file.path, '--repo', REPO],
        { stdio: 'inherit' },
      );
      if (result.status !== 0) throw new Error(`上传失败：${file.name}`);
    }
    manifest.push({
      tag: target.tag,
      name: file.name,
      size: file.size,
      sha256: file.sha256,
      url: `https://github.com/${REPO}/releases/download/${target.tag}/${file.name}`,
      proxy: `${PROXY_PREFIX}/${REPO}/releases/download/${target.tag}/${file.name}`,
    });
  }
}

const out = join(here, 'chat-release-manifest.json');
let previous = [];
if (existsSync(out)) {
  try {
    previous = JSON.parse(readFileSync(out, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    previous = [];
  }
}
const publishedTags = new Set(selected.map((target) => target.tag));
const merged = [
  ...previous.filter((item) => item && !publishedTags.has(item.tag)),
  ...manifest,
];
if (!dryRun) {
  writeFileSync(out, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  console.log(`清单：${out}`);
} else {
  console.log(`[dry-run] 不写入清单：${out}`);
}
for (const item of merged) {
  console.log(` - ${item.tag} / ${item.name} · ${item.size} B · ${item.sha256.slice(0, 12)}…`);
}
