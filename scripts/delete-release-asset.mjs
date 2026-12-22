#!/usr/bin/env node
/**
 * 删除公开 Release 上的单个附件（用于同版本号重打包后替换资产）。
 *
 * 用法：node release/scripts/delete-release-asset.mjs --tag android-v1.0.4 --name qiniao-1.0.4.apk
 */
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
}
const tag = arg('tag');
const name = arg('name');
const repo = arg('repo', 'LinlinMou/EPHEMERAL-releases');
if (!tag || !name) {
  console.error('缺少 --tag 或 --name');
  process.exit(1);
}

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

const token = getToken();
const headers = {
  Authorization: `token ${token}`,
  Accept: 'application/vnd.github+json',
  'User-Agent': 'QiNiao-Release',
  'X-GitHub-Api-Version': '2022-11-28',
};

const releaseResponse = await fetch(`https://api.github.com/repos/${repo}/releases/tags/${tag}`, { headers });
if (!releaseResponse.ok) throw new Error(`读取 Release 失败：HTTP ${releaseResponse.status}`);
const release = await releaseResponse.json();
const assets = Array.isArray(release.assets) ? release.assets : [];
const asset = assets.find((item) => item.name === name);
if (!asset) {
  console.log(`SKIP ${name}（Release 上不存在）`);
  process.exit(0);
}
const response = await fetch(`https://api.github.com/repos/${repo}/releases/assets/${asset.id}`, {
  method: 'DELETE',
  headers,
});
if (response.status !== 204) {
  throw new Error(`删除附件失败：HTTP ${response.status} ${await response.text()}`);
}
console.log(`已删除 ${tag} / ${name}（asset id ${asset.id}）`);