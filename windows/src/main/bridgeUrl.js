'use strict';

/**
 * 桥接页 URL 识别。
 *
 * 站点里 `/bridge` 本身会 302 到 `/bots`，真正可操作的桥接页是
 * `/bridge/{botId}`（独立 HTML，不是 SPA 路由）。这里只做纯 URL 判断，
 * 不依赖 Electron，方便单独跑单元测试。
 */
const BOT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BRIDGE_PAGE_RE = /^\/bridge\/([^/]+)\/?$/;

function bridgeBotId(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;

  const match = BRIDGE_PAGE_RE.exec(parsed.pathname);
  if (!match) return null;

  let botId;
  try {
    botId = decodeURIComponent(match[1]);
  } catch (_) {
    return null;
  }
  return BOT_ID_RE.test(botId) ? botId : null;
}

function isBridgePageUrl(url) {
  return Boolean(bridgeBotId(url));
}

module.exports = {
  BOT_ID_RE,
  bridgeBotId,
  isBridgePageUrl,
};