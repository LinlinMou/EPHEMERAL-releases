'use strict';

/**
 * 应用级常量。
 *
 * 站点地址、候选节点、并发、超时等可变参数一律来自 assets/config.json；
 * 这里只保留不随部署变化的身份与存储键。
 */
const APP_ID = 'com.qiniao.ephemeral.desktop';
const APP_NAME = '栖鸟';
const APP_VERSION = '1.0.11';
const PARTITION = 'persist:qiniao';
const PREFS_FILE = 'qiniao-desktop.json';
const NOTIFICATION_GROUP = 'qiniao.messages';
const MAX_NOTIFICATION_BODY = 240;
const MAX_NOTIFICATION_TITLE = 120;

module.exports = {
  APP_ID,
  APP_NAME,
  APP_VERSION,
  PARTITION,
  PREFS_FILE,
  NOTIFICATION_GROUP,
  MAX_NOTIFICATION_BODY,
  MAX_NOTIFICATION_TITLE,
};