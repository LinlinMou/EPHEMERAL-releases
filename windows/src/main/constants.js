'use strict';

/**
 * 应用级常量。
 *
 * 站点地址、候选节点、并发、超时等可变参数一律来自 assets/config.json；
 * 这里只保留不随部署变化的身份与存储键。
 */
const { getEditionConfig } = require('./edition');

const EDITION_CONFIG = getEditionConfig();
const APP_ID = EDITION_CONFIG.appId;
const APP_NAME = EDITION_CONFIG.appName;
const APP_VERSION = '1.0.12';
const EDITION = EDITION_CONFIG.key;
const IS_CLASSIC = EDITION === 'classic';
const UPDATE_PLATFORM = EDITION_CONFIG.updatePlatform;
const PARTITION = 'persist:qiniao';
const PREFS_FILE = 'qiniao-desktop.json';
const NOTIFICATION_GROUP = 'qiniao.messages';
const MAX_NOTIFICATION_BODY = 240;
const MAX_NOTIFICATION_TITLE = 120;

module.exports = {
  APP_ID,
  APP_NAME,
  APP_VERSION,
  EDITION,
  IS_CLASSIC,
  UPDATE_PLATFORM,
  PARTITION,
  PREFS_FILE,
  NOTIFICATION_GROUP,
  MAX_NOTIFICATION_BODY,
  MAX_NOTIFICATION_TITLE,
};