'use strict';

const net = require('node:net');
const tls = require('node:tls');

/**
 * 单个节点的分层探测：TCP 握手 → TLS（证书/主机名校验）→ HTTPS HEAD 首字节。
 *
 * 复用 Android NodeProbe.java 的探测顺序与判定：
 *   - TCP 超时/失败计入失败；
 *   - TLS 证书必须真的签给站点（SAN/CN 由 Node 的 checkServerIdentity 校验）；
 *   - 只有 2xx/3xx 才算可用，4xx/5xx（含 Cloudflare 52x/530）丢弃；
 *   - TTFB 从请求写出到收到第一个响应字节。
 */

function shortError(err) {
  const message = err && err.message ? err.message : String(err || 'unknown');
  return message.length > 100 ? message.slice(0, 100) : message;
}

function statusFromChunk(text) {
  const line = text.split('\r\n', 1)[0] || '';
  const match = /^HTTP\/\d\.\d\s+(\d{3})\b/.exec(line.trim());
  return match ? Number(match[1]) : -1;
}

function probe({
  ip,
  host,
  port,
  path,
  tcpTimeoutMs,
  ttfbTimeoutMs,
  userAgent = 'QiNiaoProbe/1.0',
}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const result = {
      ip,
      tcpOk: false,
      tcpMs: -1,
      ok: false,
      status: -1,
      ttfbMs: -1,
      tlsMs: -1,
      err: null,
    };

    let settled = false;
    let raw = null;
    let secure = null;
    let overallTimer = null;

    const cleanup = () => {
      if (overallTimer) {
        clearTimeout(overallTimer);
        overallTimer = null;
      }
      if (secure) {
        try { secure.destroy(); } catch (_) { /* ignore */ }
        secure = null;
      }
      if (raw) {
        try { raw.destroy(); } catch (_) { /* ignore */ }
        raw = null;
      }
    };

    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err) result.err = err;
      cleanup();
      resolve(result);
    };

    const timeoutTotal = Math.max(1, tcpTimeoutMs) + Math.max(1, ttfbTimeoutMs) + 250;
    overallTimer = setTimeout(() => {
      finish(result.tcpOk ? 'ttfb-timeout' : 'tcp-timeout');
    }, timeoutTotal);

    raw = net.connect({
      host: ip,
      port,
      timeout: Math.max(1, tcpTimeoutMs),
    });
    raw.setNoDelay(true);

    raw.once('connect', () => {
      result.tcpOk = true;
      result.tcpMs = Date.now() - started;
      raw.setTimeout(0);

      const tlsStarted = Date.now();
      try {
        secure = tls.connect({
          socket: raw,
          servername: host,
          rejectUnauthorized: true,
          ALPNProtocols: ['http/1.1'],
        });
      } catch (err) {
        finish(`tls:${shortError(err)}`);
        return;
      }

      secure.once('secureConnect', () => {
        result.tlsMs = Date.now() - tlsStarted;
        try {
          if (!secure.authorized) {
            finish(`cert:${secure.authorizationError || 'unauthorized'}`);
            return;
          }
          const cert = secure.getPeerCertificate(true);
          const identityError = tls.checkServerIdentity(host, cert);
          if (identityError) {
            finish('cert-host-mismatch');
            return;
          }
        } catch (err) {
          finish(`cert:${shortError(err)}`);
          return;
        }

        const requestStarted = Date.now();
        let responseText = '';
        secure.on('data', (chunk) => {
          if (result.ttfbMs < 0) result.ttfbMs = Date.now() - requestStarted;
          responseText += chunk.toString('latin1');
          if (!responseText.includes('\r\n')) return;
          result.status = statusFromChunk(responseText);
          result.ok = result.status >= 200 && result.status < 400;
          if (!result.ok) result.err = `status-${result.status}`;
          finish();
        });
        secure.once('end', () => {
          if (!settled) {
            if (result.ttfbMs < 0) result.err = 'eof';
            finish(result.ok && result.ttfbMs >= 0 ? null : (result.err || 'eof'));
          }
        });
        secure.write(
          `HEAD ${path} HTTP/1.1\r\n`
          + `Host: ${host}\r\n`
          + `User-Agent: ${userAgent}\r\n`
          + 'Accept: */*\r\n'
          + 'Connection: close\r\n\r\n',
          'latin1',
        );
      });

      secure.once('error', (err) => {
        finish(result.tcpOk ? `tls/io:${shortError(err)}` : `tcp:${shortError(err)}`);
      });
    });

    raw.once('timeout', () => finish('tcp-timeout'));
    raw.once('error', (err) => finish(`tcp:${shortError(err)}`));
  });
}

module.exports = {
  probe,
  statusFromChunk,
};