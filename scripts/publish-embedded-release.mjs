import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const args = process.argv.slice(2);

function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
}

const VERSION = arg('version', '1.0.1');
const TAG = `android-embedded-v${VERSION}`;
const REPO = 'LinlinMou/EPHEMERAL-releases';
const PROXY_PREFIX = 'https://v4.gh-proxy.org/https://github.com';
const embeddedApk = join(root, `release/android/qiniao-embedded-${VERSION}.apk`);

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
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: response.status, data, text };
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase();
}

async function publish() {
  if (!existsSync(embeddedApk)) {
    console.error(`缺少文件: ${embeddedApk}`);
    process.exit(1);
  }

  const token = getToken();
  const me = await api('GET', '/user', token);
  if (me.status !== 200) throw new Error(`GitHub 鉴权失败：HTTP ${me.status}`);
  console.log(`GitHub 用户: ${me.data.login}`);

  let release = null;
  const existing = await api('GET', `/repos/${REPO}/releases/tags/${TAG}`, token);
  if (existing.status === 200) {
    release = existing.data;
    console.log(`复用已有 Release: ${release.html_url}`);
  } else if (existing.status === 404) {
    const created = await api('POST', `/repos/${REPO}/releases`, token, {
      tag_name: TAG,
      target_commitish: 'main',
      name: `栖鸟 Android 独立内核版 ${VERSION}`,
      body: `栖鸟 Android 独立内核客户端 v${VERSION}。\n\n- 多端未读红点同步：任一端已读，其余端立即清零；通知与启动器角标使用同一服务端总数\n- 内置 100MB+ GeckoView 139 完整 C++ 浏览器引擎，脱离系统 WebView，兼容低版本老旧 Android 设备\n- 内置 Cloudflare 边缘节点加速，保留全部功能\n\nAPK: \`qiniao-embedded-${VERSION}.apk\``,
      draft: false,
      prerelease: false,
    });
    if (created.status !== 201) throw new Error(`创建 Release 失败: HTTP ${created.status} ${created.text}`);
    release = created.data;
    console.log(`已创建 Release: ${release.html_url}`);
  }

  console.log(`开始流式上传 ${basename(embeddedApk)} (${statSync(embeddedApk).size} B)...`);
  const result = spawnSync(
    process.execPath,
    [join(here, 'upload-asset.mjs'), '--tag', TAG, '--file', embeddedApk, '--repo', REPO],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) throw new Error(`上传附件失败`);

  const fileSha = sha256(embeddedApk);
  const fileSize = statSync(embeddedApk).size;
  const apkName = basename(embeddedApk);

  // 更新 chat-release-manifest.json
  const manifestPath = join(here, 'chat-release-manifest.json');
  let manifest = [];
  if (existsSync(manifestPath)) {
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { manifest = []; }
  }
  const entry = {
    tag: TAG,
    name: apkName,
    size: fileSize,
    sha256: fileSha,
    url: `https://github.com/${REPO}/releases/download/${TAG}/${apkName}`,
    proxy: `${PROXY_PREFIX}/${REPO}/releases/download/${TAG}/${apkName}`,
  };
  manifest = [...manifest.filter(i => i.tag !== TAG), entry];
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`发布清单已更新: ${manifestPath}`);
}

publish().catch((err) => {
  console.error(err);
  process.exit(1);
});
