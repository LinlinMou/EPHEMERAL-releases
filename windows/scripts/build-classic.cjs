#!/usr/bin/env node
'use strict';

/**
 * 构建 Windows 32 位经典版（WinXP SP3 / Win7 32 位）。
 *
 * 特点：
 *   - 运行时使用 Electron Legacy 44.13.1 win32-ia32（不下载/不修改官方 Electron 45）；
 *   - 独立配置 build/electron-builder.classic.cjs，输出到 dist-classic/；
 *   - 不执行任何 predist 钩子，也不会重新生成 site-assets（由 Lead 的发布流程负责）；
 *   - 产物固定为 qiniao-classic-<version>-portable.exe / -setup.exe。
 *
 * 用法：
 *   node scripts/build-classic.cjs                # portable + nsis
 *   node scripts/build-classic.cjs --target portable
 *   node scripts/build-classic.cjs --target nsis
 *
 * 运行时目录默认取仓库根 run/electron-legacy/44.13.1-ia32，
 * 可用环境变量 QINIAO_LEGACY_ELECTRON_DIST 指向其它解压目录。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PKG = require(path.join(ROOT, 'package.json'));
const CONFIG = path.join('build', 'electron-builder.classic.cjs');
const LEGACY_VERSION = '44.13.1';
const PE_MACHINE_I386 = 0x014c;
const PE_MACHINE_NAMES = {
  0x014c: 'x86 (32-bit)',
  0x8664: 'x64',
  0xaa64: 'arm64',
};
const RUNTIME_SHA256 = Object.freeze({
  'electron.exe': '797d5fde179bf4d8f3dc5d5358afc06c2a25b80b982aa54de9a65f1590829bc5',
  'winwrap.dll': 'cc59f286beeda9b5461df4cea9c1097421550ed8d11101ab702fa4d4f91efe75',
});
const UPSTREAM_ZIP_SHA256 = '2babc330c38f3745b066ebe30d4a2288071a70ebed95e612a45b1f567810e061';
const DEFAULT_RUNTIME = path.resolve(
  ROOT, '..', '..', 'run', 'electron-legacy', `${LEGACY_VERSION}-ia32`,
);

function fail(message) {
  console.error(`[classic] ${message}`);
  process.exit(1);
}

function log(...args) {
  console.log('[classic]', ...args);
}

function readFilePrefix(file, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/** 读取 PE 的 COFF machine 字段；文件非法返回 0。 */
function readPeMachine(file) {
  try {
    const dos = readFilePrefix(file, 64);
    if (dos.length < 64 || dos.toString('ascii', 0, 2) !== 'MZ') return 0;
    const peOffset = dos.readUInt32LE(0x3c);
    const header = Buffer.alloc(6);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, header, 0, 6, peOffset);
    } finally {
      fs.closeSync(fd);
    }
    if (header.toString('ascii', 0, 4) !== 'PE\0\0') return 0;
    return header.readUInt16LE(4);
  } catch (_) {
    return 0;
  }
}

function resolveRuntime() {
  const configured = process.env.QINIAO_LEGACY_ELECTRON_DIST
    ? path.resolve(process.env.QINIAO_LEGACY_ELECTRON_DIST)
    : DEFAULT_RUNTIME;
  if (!fs.existsSync(configured)) {
    fail(`找不到 Electron Legacy 运行时：${configured}\n`
      + `请把 electron-v${LEGACY_VERSION}-win32-ia32.zip 解压到该目录，`
      + '或用 QINIAO_LEGACY_ELECTRON_DIST 指定解压目录。');
  }
  const stat = fs.statSync(configured);
  if (!stat.isDirectory()) {
    fail(`经典版运行时必须是解压后的目录（不是 zip）：${configured}`);
  }
  const exe = path.join(configured, 'electron.exe');
  if (!fs.existsSync(exe)) fail(`运行时目录缺少 electron.exe：${configured}`);
  const versionFile = path.join(configured, 'version');
  let version = '';
  try {
    version = fs.readFileSync(versionFile, 'utf8').trim();
  } catch (_) {
    fail(`运行时目录缺少 version 文件：${configured}`);
  }
  if (version !== LEGACY_VERSION) {
    fail(`运行时版本必须是 Electron Legacy ${LEGACY_VERSION}，实际 ${version || '(空)'}：${configured}`);
  }
  const machine = readPeMachine(exe);
  if (machine !== PE_MACHINE_I386) {
    fail(`electron.exe 必须是 32 位 x86 PE，实际 ${PE_MACHINE_NAMES[machine] || `0x${machine.toString(16)}`}：${exe}`);
  }
  for (const [name, expected] of Object.entries(RUNTIME_SHA256)) {
    const file = path.join(configured, name);
    if (!fs.existsSync(file)) fail(`运行时目录缺少 ${name}：${configured}`);
    let actual = '';
    try {
      actual = sha256File(file);
    } catch (err) {
      fail(`计算 ${name} SHA-256 失败：${err && err.message ? err.message : err}`);
    }
    if (actual !== expected) {
      fail(`${name} SHA-256 校验失败（Electron Legacy ${LEGACY_VERSION} 运行时被改动或来源不符）\n`
        + `  期望：${expected}\n  实际：${actual}\n  文件：${file}`);
    }
  }
  log('运行时完整性校验通过：electron.exe / winwrap.dll SHA-256 与 Electron Legacy 44.13.1 一致');
  const upstreamZip = path.join(
    path.dirname(configured), `electron-v${LEGACY_VERSION}-win32-ia32.zip`,
  );
  if (fs.existsSync(upstreamZip)) {
    const actualZip = sha256File(upstreamZip);
    if (actualZip !== UPSTREAM_ZIP_SHA256) {
      fail(`上游运行时 zip SHA-256 校验失败\n  期望：${UPSTREAM_ZIP_SHA256}\n  实际：${actualZip}\n  文件：${upstreamZip}`);
    }
    log('上游运行时 zip SHA-256 校验通过');
  } else {
    log(`未找到上游 zip（只校验解压目录）；zip SHA-256 见 licenses/Electron-Legacy-NOTICE.md：${upstreamZip}`);
  }
  return configured;
}

function parseTarget(argv) {
  const index = argv.indexOf('--target');
  const value = index >= 0 ? argv[index + 1] : 'all';
  if (!['all', 'portable', 'nsis'].includes(value)) {
    fail('--target 只能是 all / portable / nsis');
  }
  return value;
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytes = 0;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function describeArtifacts(target) {
  const distDir = path.join(ROOT, 'dist-classic');
  const expected = [];
  if (target === 'all' || target === 'portable') {
    expected.push(`qiniao-classic-${PKG.version}-portable.exe`);
  }
  if (target === 'all' || target === 'nsis') {
    expected.push(`qiniao-classic-${PKG.version}-setup.exe`);
  }
  let ok = true;
  for (const name of expected) {
    const file = path.join(distDir, name);
    if (!fs.existsSync(file)) {
      console.error(`[classic] 缺少预期产物：${file}`);
      ok = false;
      continue;
    }
    const stat = fs.statSync(file);
    log(`${name}  ${stat.size} B  sha256=${sha256File(file)}`);
  }
  return ok;
}

function main() {
  const target = parseTarget(process.argv.slice(2));
  const runtime = resolveRuntime();
  process.env.QINIAO_LEGACY_ELECTRON_DIST = runtime;
  log(`edition=classic version=${PKG.version} runtime=${runtime}`);
  log(`目标 platform=windows、edition=classic；输出目录 ${path.join(ROOT, 'dist-classic')}`);

  const cli = path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js');
  if (!fs.existsSync(cli)) {
    fail(`找不到 electron-builder：${cli}\n请先在 release/windows 执行 npm.cmd install。`);
  }

  const targets = target === 'all' ? ['portable', 'nsis'] : [target];
  for (const item of targets) {
    log(`开始构建：electron-builder --win ${item} --ia32`);
    const result = spawnSync(
      process.execPath,
      [cli, '--config', CONFIG, '--win', item, '--ia32', '--publish', 'never'],
      { cwd: ROOT, stdio: 'inherit', env: process.env },
    );
    if (result.error) fail(`启动 electron-builder 失败：${result.error.message}`);
    if (result.status !== 0) fail(`electron-builder (${item}) 退出码 ${result.status}`);
  }

  if (!describeArtifacts(target)) fail('产物不完整，请检查上面的构建日志。');
  log('完成。');
}

main();
