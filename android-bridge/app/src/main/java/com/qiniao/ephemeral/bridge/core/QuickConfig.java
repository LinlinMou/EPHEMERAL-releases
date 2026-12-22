package com.qiniao.ephemeral.bridge.core;

import java.net.URI;

/**
 * v1.4.1「快速配置」：对端腿字段 ↔ ws(s) URL 的纯函数拼装 / 反解。
 *
 * 快速配置**不新增存储**：反向从 `manual.peer.url` 反解出 scheme / host / port，
 * 正向直接用 `manual.forward.host/port`。这里只做无副作用的字符串运算，UI 与单测共用。
 *
 * 约定：
 *  - 反向的快速形态固定是 `<scheme>://<host>:<port>/ws`（AstrBot 的反向 WS 服务端）；
 *  - 路径不是 `/ws` 或带查询参数时 {@link Reverse#customPath} 为 true —— 快速配置表达不了，
 *    调用方（UI）应提示用户继续用详细配置，并且**不要回写/丢弃原 URL**。
 */
public final class QuickConfig {
    public static final String SCHEME_WS = "ws";
    public static final String SCHEME_WSS = "wss";
    /** AstrBot 反向 WS 服务端的路径。 */
    public static final String DEFAULT_PATH = "/ws";
    /** 反向快速配置默认端口（沿用 Android 既有上游默认值）。 */
    public static final int DEFAULT_REVERSE_PORT = 8780;
    /** 正向快速配置默认端口（v1.4.1 起与桌面桥一致）。 */
    public static final int DEFAULT_FORWARD_PORT = ForwardSettings.DEFAULT_PORT;

    private QuickConfig() {
    }

    /** `wss`（不区分大小写）→ wss，其余 → ws。 */
    public static String normalizeScheme(String raw) {
        return SCHEME_WSS.equalsIgnoreCase(WsUrl.trim(raw)) ? SCHEME_WSS : SCHEME_WS;
    }

    /** 反向 quick 的 host 字段只能是主机名/IPv4（不能带 scheme、端口、路径）。 */
    public static boolean isValidReverseHost(String raw) {
        String host = WsUrl.trim(raw);
        if (host.isEmpty()) {
            return false;
        }
        if (host.contains("://") || host.indexOf('/') >= 0 || host.indexOf('@') >= 0
                || host.indexOf(':') >= 0) {
            return false;
        }
        for (int i = 0; i < host.length(); i++) {
            if (Character.isWhitespace(host.charAt(i))) {
                return false;
            }
        }
        return true;
    }

    /**
     * 拼反向地址：`<scheme>://<host>:<port>/ws`。
     *
     * @throws IllegalArgumentException 字段不合法（中文消息可直接展示）
     */
    public static String buildReverseUrl(String scheme, String host, int port) {
        if (!isValidReverseHost(host)) {
            throw new IllegalArgumentException("只填对端监听的 IP 或域名，不要带 ws:// 前缀、端口或路径");
        }
        if (port < 1 || port > 65535) {
            throw new IllegalArgumentException("端口必须是 1–65535 的整数");
        }
        return normalizeScheme(scheme) + "://" + WsUrl.trim(host) + ":" + port + DEFAULT_PATH;
    }

    /** 反解结果；失败时 {@link #error} 为中文提示，{@link #parsed}=false。 */
    public static final class Reverse {
        public boolean parsed;
        public String scheme = SCHEME_WS;
        public String host = "";
        public int port = DEFAULT_REVERSE_PORT;
        public String path = "";
        public String rawUrl = "";
        public String error = "";
        /** 地址合法，但路径/查询参数不是快速配置能表达的形态 */
        public boolean customPath;
        /** 只在 customPath=true 时有意义：给用户看的中文说明 */
        public String customReason = "";

        /** 能否原样用快速配置表达（可以安全地切回快速面板）。 */
        public boolean matchesQuickForm() {
            return parsed && !customPath;
        }
    }

    /** 反解 `<scheme>://<host>:<port>/ws`；空串/非法 URL 返回 parsed=false + 中文 error。 */
    public static Reverse parseReverse(String rawUrl) {
        Reverse out = new Reverse();
        String url = WsUrl.trim(rawUrl);
        out.rawUrl = url;
        if (url.isEmpty()) {
            out.error = "对端地址为空";
            return out;
        }
        URI uri;
        try {
            uri = URI.create(url);
        } catch (IllegalArgumentException e) {
            out.error = "对端地址格式不正确";
            return out;
        }
        String scheme = uri.getScheme();
        if (!SCHEME_WS.equalsIgnoreCase(scheme) && !SCHEME_WSS.equalsIgnoreCase(scheme)) {
            out.error = "对端地址必须是 ws:// 或 wss://";
            return out;
        }
        String host = uri.getHost();
        if (host == null || host.isEmpty()) {
            out.error = "对端地址缺少主机名";
            return out;
        }
        out.scheme = normalizeScheme(scheme);
        out.host = host;
        int port = uri.getPort();
        out.port = port > 0 ? port : (SCHEME_WSS.equals(out.scheme) ? 443 : 80);
        String path = uri.getRawPath();
        out.path = path == null ? "" : path;
        out.parsed = true;

        String query = uri.getRawQuery();
        if (!DEFAULT_PATH.equals(out.path)) {
            out.customPath = true;
            out.customReason = out.path.isEmpty()
                    ? "地址没有 /ws 路径，快速配置无法表达，请用详细配置"
                    : "路径已自定义，快速配置无法表达，请用详细配置";
        } else if (query != null && !query.isEmpty()) {
            out.customPath = true;
            out.customReason = "地址带查询参数（例如 ?access_token=），快速配置无法表达，请用详细配置";
        }
        return out;
    }
}
