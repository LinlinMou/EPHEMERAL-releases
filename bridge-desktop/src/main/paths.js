'use strict';

const path = require('node:path');
const { app } = require('electron');

const APP_ROOT = path.resolve(__dirname, '..', '..');
const pkg = require(path.join(APP_ROOT, 'package.json'));

const VERSION = pkg.version || '1.0.0';

/** 打包后资源在 process.resourcesPath/assets，开发时在项目 assets/。 */
function assetPath(name) {
  const base = app.isPackaged
    ? path.join(process.resourcesPath, 'assets')
    : path.join(APP_ROOT, 'assets');
  return path.join(base, name);
}

function rendererPath(...parts) {
  return path.join(__dirname, '..', 'renderer', ...parts);
}

function preloadPath(name) {
  return path.join(__dirname, '..', 'preload', name);
}

/** 自测截图/结果输出目录：默认工作区 run/（开发）或 userData/run（打包）。 */
function runDir() {
  if (process.env.QINIAO_BRIDGE_RUN) return path.resolve(process.env.QINIAO_BRIDGE_RUN);
  if (app.isPackaged) return path.join(app.getPath('userData'), 'run');
  return path.resolve(APP_ROOT, '..', '..', 'run');
}

module.exports = {
  APP_ROOT,
  VERSION,
  assetPath,
  rendererPath,
  preloadPath,
  runDir,
};