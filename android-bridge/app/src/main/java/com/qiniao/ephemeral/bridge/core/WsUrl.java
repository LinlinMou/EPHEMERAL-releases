package com.qiniao.ephemeral.bridge.core;

import java.net.URI;

/**
 * ws / wss 地址工具（契约 §2.4：只允许 ws: / wss:，http(s) 一律拒绝）。
 *
 * 纯函数，便于单元测试；直连模式的地址校验、展示与上报 base 推导都走这里。
 */
public final class WsUrl {
    private WsUrl() {
    }

    public static String trim(String value) {
        return value == null ? "" : value.trim();
    }

    public static boolean isValid(String value) {
        String url = trim(value);
        if (!url.startsWith("ws://") && !url.startsWith("wss://")) {
            return false;
        }
        try {
            return URI.create(url).getHost() != null;
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    /** 展示用 host[:port]；地址不合法时返回空串。 */
    public static String hostAndPort(String value) {
        try {
            URI uri = URI.create(trim(value));
            String host = uri.getHost();
            if (host == null) {
                return "";
            }
            int port = uri.getPort();
            return port > 0 ? host + ":" + port : host;
        } catch (IllegalArgumentException e) {
            return "";
        }
    }

    /**
     * 上报 base 推导（契约 §2.3）：`wss → https`；`ws → http` 且**仅回环**；
     * 其它情况无法推导，返回空串（调用方据此放弃上报，不报错）。
     */
    public static String reportBase(String value) {
        try {
            URI uri = URI.create(trim(value));
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme == null || host == null) {
                return "";
            }
            boolean secure;
            if ("wss".equalsIgnoreCase(scheme)) {
                secure = true;
            } else if ("ws".equalsIgnoreCase(scheme) && isLoopbackHost(host)) {
                secure = false;
            } else {
                return "";
            }
            int port = uri.getPort();
            StringBuilder sb = new StringBuilder(secure ? "https://" : "http://").append(host);
            if (port > 0 && port != (secure ? 443 : 80)) {
                sb.append(':').append(port);
            }
            return sb.toString();
        } catch (IllegalArgumentException e) {
            return "";
        }
    }

    /** 回环地址（含 IPv6 字面量 `[::1]`）。明文 http 上报只允许这些主机。 */
    public static boolean isLoopbackHost(String host) {
        if (host == null) {
            return false;
        }
        String value = host.trim().toLowerCase(java.util.Locale.US);
        return "127.0.0.1".equals(value) || "localhost".equals(value)
                || "::1".equals(value) || "[::1]".equals(value);
    }
}
