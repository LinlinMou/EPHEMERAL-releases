'use strict';

/**
 * Windows 经典版（32 位 / WinXP SP3 / Win7 32 位）独立构建配置。
 *
 * 与 x64 标准版共用同一份源码，但通过独立配置保持身份完全解耦：
 *   - appId / productName / asar 内 package name / edition 元数据独立；
 *   - NSIS 安装目录（qiniao-desktop-classic）、快捷方式、卸载入口与 x64 不冲突；
 *   - 使用 Electron Legacy 44.13.1 win32-ia32 运行时（不再下载官方 x64 Electron）；
 *   - 输出到 dist-classic/。
 *
 * 源 package.json 的 build 配置保持 x64 标准版不变；本文件复用它通用的
 * files / extraResources / 图标设置，只覆盖身份、运行时与输出。
 */

const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(PROJECT_ROOT, 'package.json'));

const CLASSIC_APP_ID = 'com.qiniao.ephemeral.desktop.classic';
const CLASSIC_PRODUCT_NAME = '栖鸟 经典版';
const CLASSIC_PACKAGE_NAME = 'qiniao-desktop-classic';
const CLASSIC_VERSION = '44.13.1';

const legacyElectronDist = process.env.QINIAO_LEGACY_ELECTRON_DIST
  ? path.resolve(process.env.QINIAO_LEGACY_ELECTRON_DIST)
  : path.resolve(PROJECT_ROOT, '..', '..', 'run', 'electron-legacy', '44.13.1-ia32');

module.exports = {
  appId: CLASSIC_APP_ID,
  productName: CLASSIC_PRODUCT_NAME,
  copyright: pkg.build.copyright,
  asar: pkg.build.asar,
  compression: pkg.build.compression,
  npmRebuild: pkg.build.npmRebuild,
  electronVersion: CLASSIC_VERSION,
  // electron-builder 26 支持把解压后的自定义 Electron 目录作为 electronDist；
  // 运行时不进 git，默认从仓库根的 run/electron-legacy/ 读取，可用环境变量覆盖。
  electronDist: legacyElectronDist,
  extraMetadata: {
    // 供运行时 edition.js 读取的权威元数据（开发环境用 QINIAO_EDITION=classic）。
    edition: 'classic',
    // electron-builder 默认用 package name 作为 NSIS 安装目录名（产品名含中文时）；
    // 改成 qiniao-desktop-classic，避免经典版与 x64 的 qiniao-desktop 安装目录互相覆盖。
    name: CLASSIC_PACKAGE_NAME,
  },
  directories: {
    output: 'dist-classic',
  },
  // 自定义 Electron 目录不会被 electron-builder 当作完整默认分发包清理：
  // 移除默认应用和 version 标记，使外观与标准 x64 打包一致（app.asar 是唯一应用入口）。
  afterPack: async (context) => {
    const outDir = context && context.appOutDir ? context.appOutDir : '';
    if (!outDir) return;
    try { fs.rmSync(path.join(outDir, 'resources', 'default_app.asar'), { force: true }); } catch (_) { /* ignore */ }
    try { fs.rmSync(path.join(outDir, 'version'), { force: true }); } catch (_) { /* ignore */ }
  },
  files: pkg.build.files,
  extraResources: [
    ...pkg.build.extraResources,
    // 同时放到 resources/licenses/，便于安装包内统一查找第三方许可证。
    {
      from: 'licenses',
      to: 'licenses',
    },
  ],
  // 第三方运行时 Electron Legacy 的 BSD-3-Clause 许可证与来源声明，
  // 也放到安装目录 licenses/ 下，与运行时自带的 LICENSE / LICENSES.chromium.html 并列。
  extraFiles: [
    {
      from: 'licenses',
      to: 'licenses',
    },
  ],
  win: {
    // 目标由 scripts/build-classic.cjs 在命令行显式指定（portable / nsis + --ia32），
    // 不复用标准版的 win.target，保证 x64 原配置不变。
    icon: pkg.build.win.icon,
    signExecutable: pkg.build.win.signExecutable,
    artifactName: 'qiniao-classic-${version}-portable.${ext}',
  },
  portable: {
    artifactName: 'qiniao-classic-${version}-portable.${ext}',
  },
  nsis: {
    ...pkg.build.nsis,
    shortcutName: CLASSIC_PRODUCT_NAME,
    uninstallDisplayName: `${CLASSIC_PRODUCT_NAME} \${version}`,
    artifactName: 'qiniao-classic-${version}-setup.${ext}',
  },
};
