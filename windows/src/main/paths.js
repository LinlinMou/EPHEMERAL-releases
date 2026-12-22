'use strict';

const path = require('node:path');

// 在普通 Node（单元测试/脚本）里 require('electron') 返回二进制路径，
// 并没有 app 对象；这里做兼容，保证测速模块可以脱离 Electron 单独验证。
let electronApp = null;
try {
  const electron = require('electron');
  electronApp = electron && electron.app ? electron.app : null;
} catch (_) {
  electronApp = null;
}

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

function appRoot() {
  return electronApp && electronApp.isPackaged ? electronApp.getAppPath() : PROJECT_ROOT;
}

/**
 * assets 在打包时通过 extraResources 放到 resources/assets，
 * 这样 nativeImage / Tray / 图标读取都不依赖 asar 内的原生路径支持。
 */
function assetsRoot() {
  return electronApp && electronApp.isPackaged
    ? path.join(process.resourcesPath, 'assets')
    : path.join(PROJECT_ROOT, 'assets');
}

function assetPath(...parts) {
  return path.join(assetsRoot(), ...parts);
}

function rendererPath(...parts) {
  return path.join(appRoot(), 'src', 'renderer', ...parts);
}

function preloadPath(name) {
  return path.join(appRoot(), 'src', 'preload', name);
}

function userDataPath(name) {
  return path.join(app.getPath('userData'), name);
}

module.exports = {
  PROJECT_ROOT,
  appRoot,
  assetsRoot,
  assetPath,
  rendererPath,
  preloadPath,
  userDataPath,
};