'use strict';

const http = require('node:http');
const https = require('node:https');

/**
 * 极简 JSON POST（不依赖 fetch），以便把自定义 DNS `lookup` / `https.Agent`
 * 传给平台域名 —— CF 优选加速只替换解析结果，TLS/SNI/证书校验仍由 Node 正常完成。
 */
function postJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(String(url));
    } catch (err) {
      reject(err);
      return;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(new Error('只支持 http / https'));
      return;
    }
    const isHttps = target.protocol === 'https:';
    const transport = isHttps ? https : http;
    const body = Buffer.from(JSON.stringify(options.body === undefined ? null : options.body), 'utf8');
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 6000;

    const requestOptions = {
      method: options.method || 'POST',
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.byteLength),
        ...(options.headers || {}),
      },
    };
    if (isHttps && options.agent) requestOptions.agent = options.agent;
    else if (isHttps && typeof options.lookup === 'function') requestOptions.lookup = options.lookup;

    let req;
    let deadline;
    let settled = false;
    const finish = (err, response) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (err) reject(err);
      else resolve(response);
    };
    const incompleteResponse = () => {
      const err = new Error('响应提前中断');
      err.code = 'ECONNRESET';
      finish(err);
    };

    // 独立总时限：socket 空闲超时不覆盖 DNS / Agent 排队，也会被持续响应数据延后。
    deadline = setTimeout(() => {
      const err = new Error('请求超时');
      err.code = 'ETIMEDOUT';
      finish(err);
      if (req) req.destroy(err);
    }, timeoutMs);

    try {
      req = transport.request(requestOptions, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          if (!res.complete) {
            incompleteResponse();
            return;
          }
          finish(null, {
            status: res.statusCode || 0,
            headers: res.headers || {},
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('aborted', incompleteResponse);
        res.on('error', (err) => finish(err));
        res.on('close', () => {
          if (!res.complete) incompleteResponse();
        });
      });
      // 保留 error 监听器，以接收 deadline destroy 后可能晚到的 socket 错误。
      req.on('error', (err) => finish(err));
      req.end(body);
    } catch (err) {
      finish(err);
      if (req) req.destroy();
    }
  });
}

module.exports = {
  postJson,
};
