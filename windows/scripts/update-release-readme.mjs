import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const REPO = 'LinlinMou/EPHEMERAL-releases';
const VERSION = process.env.QINIAO_VERSION || '1.0.3';
const TAG = process.env.QINIAO_TAG || `windows-v${VERSION}`;
const NOTES = process.env.QINIAO_NOTES
  || '修复关闭主窗口后托盘消失但进程仍在运行：app.quit 改为下一轮事件循环执行，托盘延后到 will-quit 销毁；保留 1.0.2 的高对比托盘图标、单实例唤醒、独立桥窗口与安装向导。';
const RELEASE_BASE = `https://github.com/${REPO}/releases/download/${TAG}`;
const PORTABLE = path.resolve('dist', `qiniao-${VERSION}-portable.exe`);
const SETUP = path.resolve('dist', `qiniao-${VERSION}-setup.exe`);

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase();
}

function getToken() {
  const raw = execFileSync('git', ['credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\n\n',
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'Never',
    },
  });
  const line = raw.split(/\r?\n/).find((item) => item.startsWith('password='));
  if (!line) throw new Error('无法从 Windows Credential Manager 取得 GitHub 凭据');
  return line.slice('password='.length);
}

const portableHash = sha256(PORTABLE);
const setupHash = sha256(SETUP);
const token = getToken();
const headers = {
  Authorization: `token ${token}`,
  Accept: 'application/vnd.github+json',
  'User-Agent': 'QiNiao-Release',
  'X-GitHub-Api-Version': '2022-11-28',
};

const api = `https://api.github.com/repos/${REPO}/contents/README.md`;
const read = await fetch(api, { headers });
if (!read.ok) throw new Error(`读取 README 失败：HTTP ${read.status} ${await read.text()}`);
const current = await read.json();
const text = Buffer.from(current.content, 'base64').toString('utf8');

let next = text;
if (!next.includes(`qiniao-${VERSION}-portable.exe`)) {
  const newRow = `| Windows | **${VERSION}（最新）** | [qiniao-${VERSION}-portable.exe](${RELEASE_BASE}/qiniao-${VERSION}-portable.exe)（免安装） · [qiniao-${VERSION}-setup.exe](${RELEASE_BASE}/qiniao-${VERSION}-setup.exe)（安装版） |`;
  next = next.replace(
    /\| Windows \| \*\*([^*]+)（最新）\*\* \| ([^\n]*)\n/,
    (_match, previousVersion, previousLinks) => {
      const cleanLinks = previousLinks.replace(/\s*\|\s*$/, '');
      return `${newRow}\n| Windows | ${previousVersion} | ${cleanLinks} |\n`;
    },
  );

  const newSha = `- Windows ${VERSION} SHA-256：portable \`${portableHash}\`；setup \`${setupHash}\``;
  next = next.replace(/(^- Windows [^\n]*SHA-256：[^\n]*\n)/m, (oldSha) => `${newSha}\n${oldSha}`);

  next = next.replace(
    /^Windows：下载 portable.*$/m,
    'Windows：下载 portable 双击直接运行（每次启动需自解压，较慢）；或运行 setup 安装向导（许可协议 → 安装路径 → 完成页可选桌面快捷方式，含卸载器，推荐日常使用）。',
  );

  next = next.replace(
    /## 更新说明\n\n/,
    `## 更新说明\n\n- **Windows ${VERSION}**：${NOTES}\n`,
  );
}

const shaLine = `- Windows ${VERSION} SHA-256：portable \`${portableHash}\`；setup \`${setupHash}\``;
next = next.replace(
  new RegExp(`^- Windows ${VERSION.replace(/\./g, '\\.')} SHA-256：[^\\n]*$`, 'm'),
  shaLine,
);

// 兜底：修正历史行可能出现的多余结尾单元格（| |）。
next = next.replace(/\| Windows \| ([0-9.]+) \| ([^\n]*?) \| \|\n/g, '| Windows | $1 | $2 |\n');

if (next === text) {
  console.log('README 已包含 Windows 发布信息，无需修改');
  process.exit(0);
}

const update = await fetch(api, {
  method: 'PUT',
  headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
  body: JSON.stringify({
    message: `docs: 增加 Windows ${VERSION} 发布直链与 SHA-256`,
    content: Buffer.from(next, 'utf8').toString('base64'),
    sha: current.sha,
  }),
});
if (!update.ok) throw new Error(`更新 README 失败：HTTP ${update.status} ${await update.text()}`);
const result = await update.json();
console.log(`README 已更新：${result.commit.html_url}`);
console.log(`Release：https://github.com/${REPO}/releases/tag/${TAG}`);