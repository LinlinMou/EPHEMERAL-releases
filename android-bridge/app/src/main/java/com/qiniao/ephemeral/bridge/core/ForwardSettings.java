package com.qiniao.ephemeral.bridge.core;

import java.util.Locale;

/**
 * 正向监听参数（契约 §11.1 + v1.4.1 快速配置）：监听地址、端口、可选 peer_token。
 *
 * 监听地址三种形态（v1.4.1 起不再只认 loopback/all）：
 *  - `loopback`（默认）→ 绑 127.0.0.1；
 *  - `all` → 绑 0.0.0.0（UI 里 `0.0.0.0` / `all` / `any` 都归一化成它）；
 *  - 具体 IPv4（例如 `192.168.1.5`）→ 原样绑定该网卡地址。
 * 在存储与展示里 loopback/all 用别名，具体 IP 原样保存；{@link #bindAddress(String)} 给出真正的绑定地址。
 *
 * 全部是纯函数，便于单元测试；Agent 只负责把校验后的值落库/建监听。
 */
public final class ForwardSettings {
    public static final String HOST_LOOPBACK = "loopback";
    public static final String HOST_ALL = "all";
    public static final String ADDR_LOOPBACK = "127.0.0.1";
    public static final String ADDR_ALL = "0.0.0.0";
    /** v1.4.1：快速配置规定正向默认端口 8781（与桌面桥一致；旧版本是 8780）。 */
    public static final int DEFAULT_PORT = 8781;
    public static final int MAX_TOKEN_CHARS = 300;

    private ForwardSettings() {
    }

    /**
     * 监听地址归一化：空/回环名 → `loopback`；`0.0.0.0`/`all`/`any` → `all`；
     * 合法 IPv4 原样（小写、去空白）；无法识别 → 空串（调用方据此报 `listen_host_invalid`）。
     */
    public static String normalizeListenHost(String raw) {
        if (raw == null) {
            return HOST_LOOPBACK;
        }
        String value = raw.trim().toLowerCase(Locale.US);
        if (value.isEmpty() || "loopback".equals(value) || "localhost".equals(value)
                || ADDR_LOOPBACK.equals(value)) {
            return HOST_LOOPBACK;
        }
        if (HOST_ALL.equals(value) || ADDR_ALL.equals(value) || "any".equals(value)) {
            return HOST_ALL;
        }
        return isIpv4(value) ? value : "";
    }

    /** 是否是可接受的监听地址（空 = 用默认 loopback；非法 IPv4/域名/带端口 → false）。 */
    public static boolean isValidListenHost(String raw) {
        return !normalizeListenHost(raw).isEmpty();
    }

    /** 归一化监听地址；无法识别时回退 loopback（读取旧配置/防御性路径用，校验请用 {@link #isValidListenHost}）。 */
    public static String normalizeHost(String raw) {
        String value = normalizeListenHost(raw);
        return value.isEmpty() ? HOST_LOOPBACK : value;
    }

    /** 真正用于 bind 的地址：`all → 0.0.0.0`、`loopback → 127.0.0.1`、具体 IP 原样。 */
    public static String bindAddress(String host) {
        String value = normalizeHost(host);
        if (HOST_ALL.equals(value)) {
            return ADDR_ALL;
        }
        if (HOST_LOOPBACK.equals(value)) {
            return ADDR_LOOPBACK;
        }
        return value;
    }

    /** 是否绑定了具体网卡 IP（既不是回环也不是 0.0.0.0）。 */
    public static boolean isCustomHost(String host) {
        String value = normalizeHost(host);
        return !HOST_LOOPBACK.equals(value) && !HOST_ALL.equals(value);
    }

    /**
     * 端口 1–65535（0 不接受：手机上没有"系统分配后回显"的页面）。
     */
    public static int parsePort(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty()) {
            throw new IllegalArgumentException("端口不能为空");
        }
        int port;
        try {
            port = Integer.parseInt(value);
        } catch (NumberFormatException e) {
            throw new IllegalArgumentException("端口必须是 1–65535 的整数");
        }
        if (port < 1 || port > 65535) {
            throw new IllegalArgumentException("端口必须是 1–65535 的整数");
        }
        return port;
    }

    /** 对端 Token 归一化：去首尾空白；超长拒绝。 */
    public static String normalizeToken(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.length() > MAX_TOKEN_CHARS) {
            throw new IllegalArgumentException("对端 Token 过长（最多 " + MAX_TOKEN_CHARS + " 字符）");
        }
        return value;
    }

    /** 契约：选 all（0.0.0.0）**必须**设 peer_token，否则同网段任何人都能控制这个 Bot。 */
    public static boolean tokenRequired(String host) {
        return HOST_ALL.equals(normalizeHost(host));
    }

    /** 校验「地址 + Token」组合；返回归一化后的 Token。 */
    public static String validateTokenForHost(String host, String rawToken) {
        String token = normalizeToken(rawToken);
        if (tokenRequired(host) && token.isEmpty()) {
            throw new IllegalArgumentException("监听 0.0.0.0 时必须设置对端 Token");
        }
        return token;
    }

    /** 上报/展示用的目标串：`127.0.0.1:8781` / `0.0.0.0:8781` / `192.168.1.5:8781`。 */
    public static String describe(String host, int port) {
        return bindAddress(host) + ":" + port;
    }

    /** 严格 IPv4 字面量：四段十进制、每段 0–255、不接受前导零。 */
    static boolean isIpv4(String value) {
        if (value == null || value.isEmpty() || value.length() > 15) {
            return false;
        }
        String[] parts = value.split("\\.", -1);
        if (parts.length != 4) {
            return false;
        }
        for (String part : parts) {
            if (part.isEmpty() || part.length() > 3) {
                return false;
            }
            if (part.length() > 1 && part.charAt(0) == '0') {
                return false;
            }
            for (int i = 0; i < part.length(); i++) {
                char c = part.charAt(i);
                if (c < '0' || c > '9') {
                    return false;
                }
            }
            if (Integer.parseInt(part) > 255) {
                return false;
            }
        }
        return true;
    }
}
