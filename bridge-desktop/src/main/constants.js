'use strict';

const { DEFAULT_BASE, DEFAULT_ASTRBOT_URL, DEFAULT_MODE } = require('../shared/protocol');

const DEFAULT_FORWARD_PORT = 8781;

module.exports = {
  APP_NAME: '栖鸟桥',
  APP_ID: 'com.qiniao.ephemeral.bridge',
  PROTOCOL: 'qiniao-bridge',
  DEFAULT_BASE,
  DEFAULT_ASTRBOT_URL,
  DEFAULT_MODE,
  DEFAULT_FORWARD_PORT,
  REPORT_INTERVAL_MS: 5000,
  UI_TICK_MS: 500,
  WINDOW: {
    width: 720,
    height: 560,
    minWidth: 560,
    minHeight: 480,
  },
};