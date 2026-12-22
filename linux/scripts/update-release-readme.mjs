#!/usr/bin/env node
/**
 * 把 Linux 1.0.3 的下载行补进公开发布仓库的 README。
 * 幂等：README 已含 linux-v1.0.3 时直接退出。
 */
import { execFileSync } from 'node:child_process';

const repo = 'LinlinMou/EPHEMERAL-releases';
const tag = 'linux-v1.0.3';
const version = '1.0.3';
const base = `https://github.com/${repo}/releases/download/${tag}`;
const tarName = `qiniao-${version}-linux-x64.tar.gz`;
const debName = `qiniao-${version}-linux-x64.deb`;
const tarHash = 'd73b37a5cb97e7312484bdc1af2f3e5e47a8b9b8551ce87319551c9bfdd2cac6';
const debHash = 'e8520494f9fe738332fde93c5806eb59e3683b2ceb8a3a234bccb2c49b329153';

function getToken() {
  const out = execFileSync('git', ['credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\n\n',
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
  });
  const line = out.split('\n').find((l) => l.startsWith('password='));
  if (!line) throw new Error('无法从凭据管理器取得 GitHub token');
  return line.slice('password='.length).trim();
}

async function github(url, token, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `token ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'QiNiao-Release',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : null;
}

const token = getToken();
const file = await github(`https://api.github.com/repos/${repo}/contents/README.md?ref=main`, token);
const current = Buffer.from(file.content, 'base64').toString('utf8');
if (current.includes(tag)) {
  console.log('README 已包含 Linux 1.0.3，跳过');
  process.exit(0);
}

const row = `| Linux | **${version}（最新）** | [${tarName}](${base}/${tarName})（解压版） · [${debName}](${base}/${debName})（Debian/Ubuntu） |`;
const bulletA = '- Linux：x64 glibc 桌面发行版（X11 / Wayland）；tar.gz 解压即用，deb 适用于 Debian / Ubuntu';
const bulletB = `- Linux 1.0.3 SHA-256：tar.gz \`${tarHash}\`；deb \`${debHash}\``;
const install = 'Linux：tar.gz 解压后运行 `./qiniao`（可选 `./install-desktop.sh` 创建菜单入口）；Debian/Ubuntu 用 `sudo apt install ./qiniao-1.0.3-linux-x64.deb`。';
const note = '- **Linux 1.0.3**：首个 Linux x64 套壳。与 Windows 1.0.3 同源，保留启动测速、应用内 Session 代理、托盘、独立桥窗口、系统通知与单实例；提供 tar.gz 与 deb，启动器自动处理 Chromium 沙箱。';

const lines = current.split('\n');
let lastWindowsRow = -1;
let lastWindowsHash = -1;
for (let i = 0; i < lines.length; i += 1) {
  if (lines[i].startsWith('| Windows |')) lastWindowsRow = i;
  if (lines[i].startsWith('- Windows 1.0.0 SHA-256')) lastWindowsHash = i;
}
if (lastWindowsRow < 0 || lastWindowsHash < 0) throw new Error('README 结构不符合预期，未找到 Windows 表格/说明');
lines.splice(lastWindowsRow + 1, 0, row);
lines.splice(lastWindowsHash + 1, 0, bulletA, bulletB);

const installIndex = lines.findIndex((line) => line.startsWith('Windows：下载 portable'));
if (installIndex < 0) throw new Error('README 未找到安装说明');
lines.splice(installIndex + 1, 0, install);

const updateIndex = lines.findIndex((line) => line.startsWith('- **Windows 1.0.3**'));
if (updateIndex < 0) throw new Error('README 未找到更新说明');
lines.splice(updateIndex, 0, note);

const next = lines.join('\n');
await github(`https://api.github.com/repos/${repo}/contents/README.md`, token, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
  body: JSON.stringify({
    message: 'docs: add Linux 1.0.3 downloads',
    content: Buffer.from(next, 'utf8').toString('base64'),
    sha: file.sha,
    branch: 'main',
  }),
});
console.log('README 已更新');