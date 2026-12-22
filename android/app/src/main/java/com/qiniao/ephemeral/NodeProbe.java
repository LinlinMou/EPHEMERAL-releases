package com.qiniao.ephemeral;

import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.util.Collection;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import javax.net.ssl.SNIHostName;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSession;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * 单个节点的分层探测：TCP 握手 → TLS 握手 + 证书校验 → HTTPS HEAD 的首字节（TTFB）。
 *
 * 只依赖标准 JDK/Android 都提供的 java.net / javax.net.ssl，方便在 JVM 上做真实网络验证。
 * 全部方法都是阻塞式的，调用方负责放到并发池里跑。
 */
final class NodeProbe {

    /** 一次探测的完整结果。tcpMs/ttfbMs 为 -1 表示该阶段没跑或失败。 */
    static final class Result {
        final String ip;
        boolean tcpOk;
        int tcpMs = -1;
        boolean ok;
        int status;
        int ttfbMs = -1;
        int tlsMs = -1;
        String err;

        Result(String ip) {
            this.ip = ip;
        }

        @Override
        public String toString() {
            if (ok) {
                return ip + " tcp=" + tcpMs + "ms tls=" + tlsMs + "ms ttfb=" + ttfbMs
                        + "ms status=" + status;
            }
            return ip + " fail(" + (err == null ? "unknown" : err) + ")"
                    + (tcpOk ? " tcp=" + tcpMs + "ms" : "");
        }
    }

    private NodeProbe() {
    }

    /**
     * 对一个候选 IP 走完 TCP → TLS → HEAD 三层探测。
     *
     * @param ip            纯 IP 字面量（IPv4/IPv6）
     * @param host          目标域名，用于 SNI 与证书主体校验
     * @param port          端口，通常 443
     * @param path          请求路径
     * @param tcpTimeoutMs  TCP 连接超时
     * @param ttfbTimeoutMs TLS + 首字节的整体超时
     */
    static Result probe(String ip, String host, int port, String path,
                        int tcpTimeoutMs, int ttfbTimeoutMs) {
        Result result = new Result(ip);
        InetAddress address;
        try {
            address = InetAddress.getByName(ip);
        } catch (Exception e) {
            result.err = "bad-ip";
            return result;
        }

        Socket raw = new Socket();
        try {
            raw.setTcpNoDelay(true);
            long tcpStart = System.nanoTime();
            raw.connect(new InetSocketAddress(address, port), Math.max(1, tcpTimeoutMs));
            result.tcpOk = true;
            result.tcpMs = elapsedMs(tcpStart);

            int timeout = Math.max(300, ttfbTimeoutMs);
            raw.setSoTimeout(timeout);

            SSLSocketFactory factory = (SSLSocketFactory) SSLSocketFactory.getDefault();
            SSLSocket ssl = (SSLSocket) factory.createSocket(raw, host, port, true);
            ssl.setSoTimeout(timeout);
            applySni(ssl, host);

            long tlsStart = System.nanoTime();
            ssl.startHandshake();
            result.tlsMs = elapsedMs(tlsStart);

            SSLSession session = ssl.getSession();
            if (!verifyHost(session, host)) {
                result.err = "cert-host-mismatch";
                closeQuietly(ssl);
                closeQuietly(raw);
                return result;
            }

            long reqStart = System.nanoTime();
            OutputStream out = ssl.getOutputStream();
            out.write(("HEAD " + path + " HTTP/1.1\r\n"
                    + "Host: " + host + "\r\n"
                    + "User-Agent: " + AccelConfig.PROBE_UA + "\r\n"
                    + "Accept: */*\r\n"
                    + "Connection: close\r\n\r\n")
                    .getBytes(StandardCharsets.ISO_8859_1));
            out.flush();

            InputStream in = new BufferedInputStream(ssl.getInputStream());
            int first = in.read();
            if (first < 0) {
                result.err = "eof";
                closeQuietly(ssl);
                closeQuietly(raw);
                return result;
            }
            result.ttfbMs = elapsedMs(reqStart);
            result.status = readStatus(in, first);
            // 只有 2xx/3xx 才算“TCP 通且真的能服务这个站点”；
            // 4xx/5xx（含 Cloudflare 52x/530 源站不可用）一律丢弃。
            result.ok = result.status >= 200 && result.status < 400;
            if (!result.ok) {
                result.err = "status-" + result.status;
            }
            closeQuietly(ssl);
        } catch (SocketTimeoutException e) {
            result.err = result.tcpOk ? "ttfb-timeout" : "tcp-timeout";
        } catch (IOException e) {
            result.err = result.tcpOk ? "tls/io:" + shortMessage(e) : "tcp:" + shortMessage(e);
        } catch (Throwable t) {
            result.err = "error:" + shortMessage(t);
        } finally {
            closeQuietly(raw);
        }
        return result;
    }

    /** 只做第一层 TCP 握手，用于连通性快速筛选（代理健康检查等场景）。 */
    static int tcpRtt(String ip, int port, int timeoutMs) {
        Socket socket = new Socket();
        try {
            InetAddress address = InetAddress.getByName(ip);
            long start = System.nanoTime();
            socket.connect(new InetSocketAddress(address, port), Math.max(1, timeoutMs));
            return elapsedMs(start);
        } catch (Throwable t) {
            return -1;
        } finally {
            closeQuietly(socket);
        }
    }

    // ------------------------------------------------------------------ 证书

    /**
     * 手工做主机名校验：握手阶段默认 TrustManager 已经完成证书链校验，
     * 这里补上「证书确实是签给 host 的」这一环（SAN 优先，回退 CN），
     * 避免被劫持到别的 Cloudflare 域名上。
     */
    static boolean verifyHost(SSLSession session, String host) {
        String wanted = host.toLowerCase(Locale.ROOT);
        try {
            Certificate[] chain = session.getPeerCertificates();
            if (chain == null || chain.length == 0 || !(chain[0] instanceof X509Certificate)) {
                return false;
            }
            X509Certificate leaf = (X509Certificate) chain[0];
            leaf.checkValidity();

            boolean hasDnsSan = false;
            Collection<List<?>> sans = leaf.getSubjectAlternativeNames();
            if (sans != null) {
                for (List<?> san : sans) {
                    if (san == null || san.size() < 2) {
                        continue;
                    }
                    Object type = san.get(0);
                    if (!(type instanceof Integer) || ((Integer) type) != 2) {
                        continue;
                    }
                    hasDnsSan = true;
                    Object value = san.get(1);
                    if (value instanceof String && matchHost(wanted, ((String) value).toLowerCase(Locale.ROOT))) {
                        return true;
                    }
                }
            }
            if (hasDnsSan) {
                // 有 SAN 但都不匹配：按 RFC 6125 不再回退 CN
                return false;
            }
            String cn = commonName(leaf);
            return cn != null && matchHost(wanted, cn.toLowerCase(Locale.ROOT));
        } catch (Throwable t) {
            return false;
        }
    }

    private static boolean matchHost(String host, String pattern) {
        if (pattern == null || pattern.isEmpty()) {
            return false;
        }
        if (pattern.equals(host)) {
            return true;
        }
        if (pattern.startsWith("*.")) {
            String suffix = pattern.substring(1);
            return host.endsWith(suffix) && host.length() > suffix.length()
                    && host.substring(0, host.length() - suffix.length()).indexOf('.') < 0;
        }
        return false;
    }

    private static String commonName(X509Certificate cert) {
        String dn = cert.getSubjectX500Principal().getName();
        for (String part : dn.split(",")) {
            String item = part.trim();
            if (item.regionMatches(true, 0, "CN=", 0, 3)) {
                return item.substring(3).trim();
            }
        }
        return null;
    }

    // ------------------------------------------------------------------ 工具

    private static void applySni(SSLSocket ssl, String host) {
        try {
            SSLParameters params = ssl.getSSLParameters();
            params.setServerNames(Collections.singletonList(new SNIHostName(host)));
            ssl.setSSLParameters(params);
        } catch (Throwable ignored) {
            // createSocket 已经把 host 作为 peerHost，多数实现会自动带 SNI
        }
    }

    private static int readStatus(InputStream in, int first) throws IOException {
        StringBuilder line = new StringBuilder(64);
        line.append((char) (first & 0xff));
        int guard = 0;
        while (guard++ < 512) {
            int b = in.read();
            if (b < 0) {
                break;
            }
            if (b == '\r' || b == '\n') {
                break;
            }
            line.append((char) (b & 0xff));
        }
        // "HTTP/1.1 200 OK"
        String[] parts = line.toString().trim().split("\\s+");
        if (parts.length < 2) {
            return -1;
        }
        try {
            return Integer.parseInt(parts[1]);
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    private static int elapsedMs(long startNanos) {
        return (int) Math.max(0, (System.nanoTime() - startNanos) / 1_000_000L);
    }

    private static String shortMessage(Throwable t) {
        String msg = t.getMessage();
        if (msg == null || msg.isEmpty()) {
            return t.getClass().getSimpleName();
        }
        return msg.length() > 80 ? msg.substring(0, 80) : msg;
    }

    static void closeQuietly(java.io.Closeable c) {
        if (c == null) {
            return;
        }
        try {
            c.close();
        } catch (Throwable ignored) {
            // ignore
        }
    }
}