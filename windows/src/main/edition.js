'use strict';

/**
 * 客户端形态（edition）识别。
 *
 * - 打包后的客户端以 app.asar 内 package.json 的 `edition` 为准：
 *   x64 标准版没有该字段（默认 standard），经典版由经典版构建配置写入
 *   `extraMetadata.edition = "classic"`。
 * - 开发环境（直接 `electron .`）读取的是源码 package.json，通常没有 edition，
 *   可用环境变量 `QINIAO_EDITION=classic` 覆盖，便于开发 32 位经典版。
 * - 标准版与经典版共用站点 `windows` 平台（updatePlatform 都是 'windows'）；
 *   自动更新在 windows 链接里按 EDITION 对应的链接 edition（standard / classic）选择。
 *
 * 这里不依赖 Electron，Node 单测可以直接验证解析规则。
 */

const EDITIONS = Object.freeze({
  standard: Object.freeze({
    key: 'standard',
    appId: 'com.qiniao.ephemeral.desktop',
    appName: '栖鸟',
    productName: '栖鸟',
    updatePlatform: 'windows',
  }),
  classic: Object.freeze({
    key: 'classic',
    appId: 'com.qiniao.ephemeral.desktop.classic',
    appName: '栖鸟 经典版',
    productName: '栖鸟 经典版',
    updatePlatform: 'windows',
  }),
});

const EDITION_ALIASES = Object.freeze({
  standard: 'standard',
  x64: 'standard',
  windows: 'standard',
  classic: 'classic',
  'windows-classic': 'classic',
});

function normalizeEdition(value) {
  if (typeof value !== 'string') return '';
  return EDITION_ALIASES[value.trim().toLowerCase()] || '';
}

function readPackageMetadata() {
  try {
    // edition.js 位于 src/main/，向上两级才是项目/asar 根的 package.json；
    // 只向上一级会落在 src/package.json（不存在），静默回退成 standard。
    return require('../../package.json');
  } catch (_) {
    return {};
  }
}

/**
 * 解析当前客户端形态：package.json 的 edition 元数据优先，
 * 没有元数据时使用 QINIAO_EDITION（仅用于开发）。
 */
function resolveEdition({ metadata = readPackageMetadata(), env = process.env } = {}) {
  const fromMetadata = normalizeEdition(metadata && metadata.edition);
  if (fromMetadata) return fromMetadata;
  const fromEnv = normalizeEdition(env && env.QINIAO_EDITION);
  return fromEnv || 'standard';
}

function getEditionConfig(edition = resolveEdition()) {
  return EDITIONS[normalizeEdition(edition) || 'standard'];
}

module.exports = {
  EDITIONS,
  normalizeEdition,
  readPackageMetadata,
  resolveEdition,
  getEditionConfig,
};
