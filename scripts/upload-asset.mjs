#!/usr/bin/env node
/**
 * Stream one GitHub Release asset and verify duplicate assets by size + SHA-256.
 * Usage: node upload-asset.mjs --tag bridge-windows-v1.0.0 --file <path>
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import https from 'node:https';
import { basename, resolve } from 'node:path';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}
const tag = arg('tag');
const file = resolve(arg('file'));
const repo = arg('repo', 'LinlinMou/EPHEMERAL-releases');
const releaseId = arg('release-id');
if (!tag) {
  console.error('缺少 --tag');
  process.exit(1);
}

function getToken() {
  const output = execFileSync('git', ['credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\n\n',
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
  });
  const line = output.split('\n').find((entry) => entry.startsWith('password='));
  if (!line) throw new Error('无法从凭据管理器取得 GitHub token');
  return line.slice('password='.length).trim();
}

function request(method, url, token, headers = {}, body = null, timeoutMs = 60_000) {
  return new Promise((resolvePromise, reject) => {
    const req = https.request(url, {
      method,
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'QiNiao-Bridge-Release',
        'X-GitHub-Api-Version': '2022-11-28',
        ...headers,
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolvePromise({ status: res.statusCode || 0, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
    if (body) req.write(body);
    req.end();
  });
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function parseJson(response, label) {
  try {
    return JSON.parse(response.text);
  } catch {
    throw new Error(`${label} 返回了无法解析的响应（HTTP ${response.status}）`);
  }
}

async function getRelease(token) {
  if (releaseId) {
    const response = await request(
      'GET',
      `https://api.github.com/repos/${repo}/releases/${encodeURIComponent(releaseId)}`,
      token,
    );
    if (response.status !== 200) throw new Error(`读取 Release 失败（HTTP ${response.status}）`);
    const release = parseJson(response, 'GitHub API');
    if (release.tag_name !== tag) throw new Error('Release 标签不匹配');
    return release;
  }
  for (let page = 1; page <= 10; page += 1) {
    const response = await request(
      'GET',
      `https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`,
      token,
    );
    if (response.status !== 200) throw new Error(`读取 Release 列表失败（HTTP ${response.status}）`);
    const releases = parseJson(response, 'GitHub API');
    if (!Array.isArray(releases)) throw new Error('GitHub API 返回的 Release 列表格式错误');
    const matches = releases.filter((release) => release.tag_name === tag);
    if (matches.length > 1) throw new Error(`找到重复的 Release 标签：${tag}`);
    if (matches.length === 1) return matches[0];
    if (releases.length < 100) break;
  }
  throw new Error(`找不到 Release 标签：${tag}`);
}

function findAsset(release, name) {
  const matches = release.assets.filter((asset) => asset.name === name);
  if (matches.length > 1) throw new Error(`Release 中存在重复附件名：${name}`);
  return matches[0] || null;
}

function verifyAsset(remote, local) {
  if (remote.state !== 'uploaded') throw new Error(`附件尚未完成上传：${local.name}（${remote.state}）`);
  if (Number(remote.size) !== local.size) throw new Error(`已有附件大小不匹配，拒绝跳过：${local.name}`);
  const expected = `sha256:${local.sha256}`;
  if (typeof remote.digest !== 'string' || remote.digest.toLowerCase() !== expected) {
    throw new Error(`已有附件 SHA-256 不匹配或 API 未返回 digest，拒绝跳过：${local.name}`);
  }
  return remote;
}

async function uploadOnce(release, local, token) {
  return new Promise((resolvePromise, reject) => {
    const url = `https://uploads.github.com/repos/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(local.name)}`;
    const req = https.request(url, {
      method: 'POST',
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'QiNiao-Bridge-Release',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/octet-stream',
        'Content-Length': local.size,
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolvePromise({ status: res.statusCode || 0, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(60 * 60 * 1000, () => req.destroy(new Error('上传超时')));
    const stream = createReadStream(local.path);
    stream.on('error', (error) => {
      req.destroy(error);
      reject(error);
    });
    stream.pipe(req);
  });
}

const token = getToken();
const name = basename(file);
const size = statSync(file).size;
const local = { path: file, name, size, sha256: await hashFile(file) };
console.log(`本地附件：${name}（${size} B，SHA-256 ${local.sha256}）`);

let lastError = null;
for (let attempt = 1; attempt <= 4; attempt += 1) {
  try {
    const release = await getRelease(token);
    if (release.tag_name !== tag) throw new Error('Release 标签不匹配');
    const existing = findAsset(release, name);
    if (existing) {
      verifyAsset(existing, local);
      console.log(`SKIP ${name}（已存在且大小与 SHA-256 匹配）`);
      process.exit(0);
    }

    console.log(`上传 ${name}（${size} B）→ Release #${release.id}，尝试 ${attempt}/4`);
    const response = await uploadOnce(release, local, token);
    if (response.status !== 201 && response.status !== 200) {
      lastError = `HTTP ${response.status}: ${response.text.slice(0, 240)}`;
      console.warn(`上传未确认：${lastError}`);
    } else {
      const uploaded = parseJson(response, '附件上传');
      verifyAsset(uploaded, local);
      const refreshed = await getRelease(token);
      const remote = findAsset(refreshed, name);
      if (!remote) throw new Error('上传响应成功，但 Release 附件列表暂未出现该文件');
      verifyAsset(remote, local);
      console.log(`OK ${remote.browser_download_url}（state=uploaded，size 与 SHA-256 已校验）`);
      process.exit(0);
    }
  } catch (error) {
    lastError = error.message;
    console.warn(`第 ${attempt} 次尝试未完成：${lastError}`);
  }
  if (attempt < 4) await new Promise((resolvePromise) => setTimeout(resolvePromise, 5000 * attempt));
}
console.error(`FAIL ${lastError || '上传失败'}`);
process.exit(1);
