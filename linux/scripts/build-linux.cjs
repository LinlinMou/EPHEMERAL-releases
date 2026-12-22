#!/usr/bin/env node
'use strict';

/**
 * Linux 打包：
 *   1. 用 electron-builder 的 dir target 在 Windows / Linux 上准备 linux-unpacked；
 *   2. 加一层 shell launcher（处理 Chromium setuid sandbox 不可用时的 --no-sandbox 回退）；
 *   3. 自己写 tar.gz，确保 Linux 可执行位不会在 Windows 交叉打包时丢失；
 *   4. 顺手生成标准 .deb（ar + control.tar.gz + data.tar.gz），方便 apt 安装。
 *
 * 不依赖 Linux 工具链；在 Windows 10/11 上也能构建。
 */

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = PKG.version;
const DIST = path.join(ROOT, 'dist');
const UNPACKED = path.join(DIST, 'linux-unpacked');
const PRODUCT_DIR = `qiniao-${VERSION}-linux-x64`;
const TAR_FILE = path.join(DIST, `${PRODUCT_DIR}.tar.gz`);
const DEB_FILE = path.join(DIST, `${PRODUCT_DIR}.deb`);
const CHECKSUMS = path.join(DIST, 'SHA256SUMS-linux.txt');

function log(...args) {
  console.log('[linux-build]', ...args);
}

function fail(message) {
  throw new Error(message);
}

function safeRm(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function ensureDir(target) {
  fs.mkdirSync(target, { recursive: true });
}

function writeExecutable(file, text) {
  fs.writeFileSync(file, text, { encoding: 'utf8', mode: 0o755 });
}

const LAUNCHER = `#!/bin/sh
# 栖鸟 Linux 启动器。
# tar.gz 解压版通常无法保留 root:root 4755 的 chrome-sandbox，
# 此时 Chromium 的 setuid sandbox 不可用，自动退回 --no-sandbox；
# 通过 .deb 安装时 chrome-sandbox 由 dpkg 设为 root:root 4755，仍使用沙箱。
set -eu

SELF="$0"
while [ -L "$SELF" ]; do
  LINK=$(readlink "$SELF")
  case "$LINK" in
    /*) SELF="$LINK" ;;
    *) SELF="$(dirname "$SELF")/$LINK" ;;
  esac
done
HERE=$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd)
BIN="$HERE/qiniao-bin"

if [ ! -x "$BIN" ]; then
  echo "栖鸟：找不到可执行文件 $BIN" >&2
  exit 1
fi

if [ "$(id -u)" = "0" ]; then
  exec "$BIN" --no-sandbox "$@"
fi

SANDBOX_UID=""
if [ -u "$HERE/chrome-sandbox" ]; then
  SANDBOX_UID=$(stat -c '%u' "$HERE/chrome-sandbox" 2>/dev/null || echo "")
fi
if [ "$SANDBOX_UID" = "0" ]; then
  exec "$BIN" "$@"
fi

exec "$BIN" --no-sandbox "$@"
`;

const INSTALL_DESKTOP = `#!/bin/sh
# 可选：为 tar.gz 解压版创建当前用户的桌面菜单入口。
set -eu
SELF="$0"
while [ -L "$SELF" ]; do
  LINK=$(readlink "$SELF")
  case "$LINK" in
    /*) SELF="$LINK" ;;
    *) SELF="$(dirname "$SELF")/$LINK" ;;
  esac
done
APP_DIR=$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd)
BIN="$APP_DIR/qiniao"
DATA_HOME="\${XDG_DATA_HOME:-$HOME/.local/share}"
DESKTOP_DIR="$DATA_HOME/applications"
ICON_DIR="$DATA_HOME/icons/hicolor/512x512/apps"

mkdir -p "$DESKTOP_DIR" "$ICON_DIR"
cp "$APP_DIR/resources/assets/logo.png" "$ICON_DIR/qiniao.png"
cat > "$DESKTOP_DIR/qiniao.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=栖鸟
Name[zh_CN]=栖鸟
Comment=栖鸟（Ephemeral）聊天客户端
Exec="$BIN" %U
Icon=$ICON_DIR/qiniao.png
Terminal=false
Categories=Network;Chat;InstantMessaging;
StartupWMClass=qiniao
EOF
chmod +x "$DESKTOP_DIR/qiniao.desktop"
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q "$DESKTOP_DIR" || true
fi
echo "已创建桌面入口：$DESKTOP_DIR/qiniao.desktop"
`;

function runBuilder() {
  const cli = path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js');
  if (!fs.existsSync(cli)) {
    fail(`找不到 electron-builder：${cli}\n请先在 release/linux 执行 npm.cmd install（或链接 ../windows/node_modules）。`);
  }
  safeRm(UNPACKED);
  log('electron-builder --linux dir --x64 ...');
  const result = spawnSync(
    process.execPath,
    [cli, '--linux', 'dir', '--x64', '-c.directories.output=dist'],
    { cwd: ROOT, stdio: 'inherit', env: process.env },
  );
  if (result.error) fail(result.error.message);
  if (result.status !== 0) fail(`electron-builder 退出码 ${result.status}`);
  if (!fs.existsSync(path.join(UNPACKED, 'qiniao-bin'))) {
    const names = fs.existsSync(UNPACKED) ? fs.readdirSync(UNPACKED).join(', ') : '(目录不存在)';
    fail(`未找到 qiniao-bin，linux-unpacked 内容：${names}`);
  }
}

function addLaunchers() {
  writeExecutable(path.join(UNPACKED, 'qiniao'), LAUNCHER);
  writeExecutable(path.join(UNPACKED, 'install-desktop.sh'), INSTALL_DESKTOP);
  for (const name of fs.readdirSync(UNPACKED)) {
    if (name.endsWith('.desktop')) safeRm(path.join(UNPACKED, name));
  }
}

function walk(dir, base = '') {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, name);
    const rel = base ? `${base}/${name}` : name;
    const stat = fs.lstatSync(abs);
    if (stat.isDirectory()) {
      out.push({ rel, abs, type: 'dir', size: 0 });
      out.push(...walk(abs, rel));
    } else if (stat.isFile()) {
      out.push({ rel, abs, type: 'file', size: stat.size });
    }
  }
  return out;
}

function appMode(rel) {
  if (rel === 'qiniao' || rel === 'install-desktop.sh') return 0o755;
  if (rel === 'qiniao-bin' || rel === 'chrome_crashpad_handler') return 0o755;
  if (rel === 'chrome-sandbox') return 0o4755;
  return 0o644;
}

function tarHeader({ name, mode = 0o644, size = 0, type = '0', linkname = '', mtime = 0 }) {
  const header = Buffer.alloc(512, 0);
  let namePart = name;
  let prefix = '';
  if (Buffer.byteLength(name, 'utf8') > 100) {
    const bytes = Buffer.from(name, 'utf8');
    let split = -1;
    for (let i = 0; i < bytes.length; i += 1) {
      if (bytes[i] === 0x2f) split = i;
    }
    if (split < 0) fail(`tar 路径过长：${name}`);
    prefix = bytes.subarray(0, split).toString('utf8');
    namePart = bytes.subarray(split + 1).toString('utf8');
    if (Buffer.byteLength(prefix, 'utf8') > 155 || Buffer.byteLength(namePart, 'utf8') > 100) {
      fail(`tar 路径无法放入 ustar 头：${name}`);
    }
  }

  const put = (value, offset, length) => {
    const buf = Buffer.from(String(value), 'utf8');
    buf.copy(header, offset, 0, Math.min(buf.length, length));
  };
  const octal = (value, offset, length) => {
    const text = Math.max(0, Math.trunc(value)).toString(8).padStart(length - 1, '0');
    header.write(text, offset, length - 1, 'ascii');
    header[offset + length - 1] = 0;
  };

  put(namePart, 0, 100);
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(mtime, 136, 12);
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1, 'ascii');
  put(linkname, 157, 100);
  header.write('ustar\u0000', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  put('root', 265, 32);
  put('root', 297, 32);
  octal(0, 329, 8);
  octal(0, 337, 8);
  put(prefix, 345, 155);

  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

class TarWriter {
  constructor(stream) {
    this.stream = stream;
    this.position = 0;
  }

  async write(buffer) {
    this.position += buffer.length;
    if (!this.stream.write(buffer)) await once(this.stream, 'drain');
  }

  async addDir(name) {
    await this.write(tarHeader({ name: name.endsWith('/') ? name : `${name}/`, mode: 0o755, type: '5' }));
  }

  async addFile(name, abs, mode = 0o644, size = null) {
    const fileSize = size == null ? fs.statSync(abs).size : size;
    await this.write(tarHeader({ name, mode, size: fileSize, type: '0' }));
    for await (const chunk of fs.createReadStream(abs)) await this.write(chunk);
    const pad = (512 - (fileSize % 512)) % 512;
    if (pad) await this.write(Buffer.alloc(pad, 0));
  }

  async addBuffer(name, buffer, mode = 0o644) {
    await this.write(tarHeader({ name, mode, size: buffer.length, type: '0' }));
    await this.write(buffer);
    const pad = (512 - (buffer.length % 512)) % 512;
    if (pad) await this.write(Buffer.alloc(pad, 0));
  }

  async addSymlink(name, target) {
    await this.write(tarHeader({ name, mode: 0o777, size: 0, type: '2', linkname: target }));
  }

  async finish() {
    await this.write(Buffer.alloc(1024, 0));
  }
}

async function createTarGz(file, populate) {
  const output = fs.createWriteStream(file);
  const gzip = zlib.createGzip({ level: 6 });
  gzip.pipe(output);
  const writer = new TarWriter(gzip);
  try {
    await populate(writer);
    await writer.finish();
    gzip.end();
    await once(output, 'close');
  } catch (err) {
    gzip.destroy();
    output.destroy();
    safeRm(file);
    throw err;
  }
}

function md5File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    fs.createReadStream(file)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function buildTarGz() {
  safeRm(TAR_FILE);
  const entries = walk(UNPACKED);
  await createTarGz(TAR_FILE, async (writer) => {
    await writer.addDir(PRODUCT_DIR);
    for (const entry of entries) {
      const name = `${PRODUCT_DIR}/${entry.rel}`;
      if (entry.type === 'dir') await writer.addDir(name);
      else await writer.addFile(name, entry.abs, appMode(entry.rel), entry.size);
    }
  });
  log('tar.gz 写入完成：', path.relative(ROOT, TAR_FILE));
}

const DESKTOP_FILE = `[Desktop Entry]
Type=Application
Name=栖鸟
Name[zh_CN]=栖鸟
Comment=栖鸟（Ephemeral）聊天客户端
Exec=/opt/qiniao/qiniao %U
Icon=qiniao
Terminal=false
Categories=Network;Chat;InstantMessaging;
StartupWMClass=qiniao
`;

const POSTINST = `#!/bin/sh
set -e
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi
exit 0
`;

const COPYRIGHT = `Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: qiniao-desktop
Source: https://github.com/LinlinMou/EPHEMERAL-releases

Files: *
Copyright: 2026 QiNiao
License: UNLICENSED
 本软件为栖鸟（Ephemeral）桌面客户端，未授权条款见发行说明。
`;

async function buildDeb() {
  safeRm(DEB_FILE);
  const entries = walk(UNPACKED);
  const appSize = entries.filter((entry) => entry.type === 'file').reduce((sum, entry) => sum + entry.size, 0);
  const installedSize = Math.ceil((appSize + 4096) / 1024);

  const control = [
    'Package: qiniao-desktop',
    `Version: ${VERSION}`,
    'Architecture: amd64',
    'Maintainer: QiNiao <qiniao@local>',
    `Installed-Size: ${installedSize}`,
    'Depends: libgtk-3-0 | libgtk-3-0t64, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0 | libatspi2.0-0t64, libuuid1, libsecret-1-0, libasound2 | libasound2t64, libgbm1, libdrm2, libxkbcommon0, libcups2 | libcups2t64, libxcomposite1, libxdamage1, libxrandr2, libpango-1.0-0, libcairo2',
    'Recommends: libappindicator3-1',
    'Section: net',
    'Priority: optional',
    'Homepage: https://github.com/LinlinMou/EPHEMERAL-releases',
    `Description: 栖鸟（Ephemeral）Linux 桌面客户端`,
    ' 把 https://qiniao.us.ci/chat 装进 Linux 桌面壳：启动时先在独立窗口测速并选择',
    ' 最优 Cloudflare 边缘节点，再仅对本应用 Session 应用本地 CONNECT 代理，最后加载',
    ' 聊天页。支持托盘、独立桥窗口、系统通知与单实例唤醒。',
    '',
  ].join('\n');

  const md5Lines = [];
  const addMd5 = async (debPath, abs) => {
    md5Lines.push(`${await md5File(abs)}  ${debPath}`);
  };
  for (const entry of entries) {
    if (entry.type === 'file') await addMd5(`opt/qiniao/${entry.rel}`, entry.abs);
  }
  const md5 = Buffer.from(`${md5Lines.join('\n')}\n`, 'utf8');

  const controlTar = path.join(DIST, '.control.tar.gz');
  const dataTar = path.join(DIST, '.data.tar.gz');
  safeRm(controlTar);
  safeRm(dataTar);

  await createTarGz(controlTar, async (writer) => {
    await writer.addBuffer('./control', Buffer.from(control, 'utf8'), 0o644);
    await writer.addBuffer('./md5sums', md5, 0o644);
    await writer.addBuffer('./postinst', Buffer.from(POSTINST, 'utf8'), 0o755);
    await writer.addBuffer('./postrm', Buffer.from(POSTINST, 'utf8'), 0o755);
  });

  await createTarGz(dataTar, async (writer) => {
    await writer.addDir('./');
    for (const dir of ['opt', 'opt/qiniao', 'usr', 'usr/bin', 'usr/share', 'usr/share/applications',
      'usr/share/icons', 'usr/share/icons/hicolor', 'usr/share/icons/hicolor/512x512',
      'usr/share/icons/hicolor/512x512/apps', 'usr/share/doc', 'usr/share/doc/qiniao-desktop']) {
      await writer.addDir(`./${dir}`);
    }
    for (const entry of entries) {
      const name = `./opt/qiniao/${entry.rel}`;
      if (entry.type === 'dir') await writer.addDir(name);
      else await writer.addFile(name, entry.abs, appMode(entry.rel), entry.size);
    }
    await writer.addSymlink('./usr/bin/qiniao', '/opt/qiniao/qiniao');
    await writer.addBuffer('./usr/share/applications/qiniao.desktop', Buffer.from(DESKTOP_FILE, 'utf8'), 0o644);
    await writer.addFile(
      './usr/share/icons/hicolor/512x512/apps/qiniao.png',
      path.join(ROOT, 'assets', 'icon.png'),
      0o644,
    );
    await writer.addBuffer('./usr/share/doc/qiniao-desktop/copyright', Buffer.from(COPYRIGHT, 'utf8'), 0o644);
  });

  const controlData = fs.readFileSync(controlTar);
  const dataData = fs.readFileSync(dataTar);
  const arHeader = (name, size) => {
    const header = Buffer.alloc(60, 0x20);
    const put = (value, offset, length) => {
      const text = String(value);
      header.write(text, offset, Math.min(text.length, length), 'ascii');
    };
    put(`${name}/`, 0, 16);
    put(Math.floor(Date.now() / 1000), 16, 12);
    put('0', 28, 6);
    put('0', 34, 6);
    put('100644', 40, 8);
    put(size, 48, 10);
    header.write('`\n', 58, 2, 'ascii');
    return header;
  };
  const members = [
    ['debian-binary', Buffer.from('2.0\n', 'ascii')],
    ['control.tar.gz', controlData],
    ['data.tar.gz', dataData],
  ];
  const parts = [Buffer.from('!<arch>\n', 'ascii')];
  for (const [name, data] of members) {
    parts.push(arHeader(name, data.length), data);
    if (data.length % 2) parts.push(Buffer.from('\n'));
  }
  fs.writeFileSync(DEB_FILE, Buffer.concat(parts));
  safeRm(controlTar);
  safeRm(dataTar);
  log('deb 写入完成：', path.relative(ROOT, DEB_FILE));
}

async function writeChecksums() {
  const tarHash = await sha256File(TAR_FILE);
  const debHash = await sha256File(DEB_FILE);
  const lines = [
    `${tarHash}  ${path.basename(TAR_FILE)}`,
    `${debHash}  ${path.basename(DEB_FILE)}`,
    '',
  ];
  fs.writeFileSync(CHECKSUMS, lines.join('\n'), 'utf8');
  log('SHA-256：');
  log(`  ${path.basename(TAR_FILE)}  ${tarHash}  ${fs.statSync(TAR_FILE).size} B`);
  log(`  ${path.basename(DEB_FILE)}  ${debHash}  ${fs.statSync(DEB_FILE).size} B`);
}

async function main() {
  ensureDir(DIST);
  if (process.env.QINIAO_SKIP_BUILD === '1' && fs.existsSync(path.join(UNPACKED, 'qiniao-bin'))) {
    log('QINIAO_SKIP_BUILD=1，复用 dist/linux-unpacked');
  } else {
    runBuilder();
  }
  addLaunchers();
  await buildTarGz();
  await buildDeb();
  await writeChecksums();
  log('完成。产物目录：', DIST);
}

main().catch((err) => {
  console.error('[linux-build] 失败：', err && err.stack ? err.stack : err);
  process.exit(1);
});