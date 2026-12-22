package com.qiniao.ephemeral.bridge.core;

import java.util.List;
import java.util.Locale;

/**
 * v1.4.2 接入向导（契约 docs/handoff/v89-bridge-direct.md §8.3）的纯函数。
 *
 * 只做「方向 → tab」「当前快速配置 → 实时地址 / token 状态文案」这类字符串运算，
 * UI 与单测共用。**本类不接触 token 明文**：只根据「有没有设置」产出提示。
 */
public final class AccessWizard {
    public static final String TAB_ASTRBOT = "astrbot";
    public static final String TAB_MAIBOT = "maibot";

    /** 监听 0.0.0.0 且枚举不到本机 IPv4 时的占位（不可复制）。 */
    public static final String LOCAL_IP_PLACEHOLDER = "<本机 IPv4>";

    private AccessWizard() {
    }

    /**
     * 方向 → 向导默认 tab：本机拨对端（reverse）看 AstrBot；
     * 对端连本机（forward）看 MaiBot。
     */
    public static String tabForMode(String mode) {
        return BridgeMode.isForward(mode) ? TAB_MAIBOT : TAB_ASTRBOT;
    }

    public static boolean isTab(String raw) {
        if (raw == null) {
            return false;
        }
        String value = raw.trim();
        return TAB_ASTRBOT.equalsIgnoreCase(value) || TAB_MAIBOT.equalsIgnoreCase(value);
    }

    /** 非法/空 → astrbot（reverse 侧）。 */
    public static String normalizeTab(String raw) {
        return raw != null && TAB_MAIBOT.equalsIgnoreCase(raw.trim()) ? TAB_MAIBOT : TAB_ASTRBOT;
    }

    /**
     * 用户手动点过向导 tab（pinned）后就不再随方向自动切；
     * 没点过则每次跟随当前方向（契约 §8.3）。
     */
    public static String resolveTab(boolean pinned, String currentTab, String mode) {
        return pinned ? normalizeTab(currentTab) : tabForMode(mode);
    }

    /**
     * 反向实时地址：快速字段（scheme + host + port）填全就拼 `<scheme>://<host>:<port>/ws`；
     * 没填全时回退详细配置里的手写 URL（快速只是详细地址的可视化编辑器）。
     *
     * @return 合法地址或空串（调用方显示占位文案）
     */
    public static String reverseTarget(String scheme, String host, String portText, String detailUrl) {
        String hostValue = WsUrl.trim(host);
        String portValue = WsUrl.trim(portText);
        if (!hostValue.isEmpty() && !portValue.isEmpty()) {
            try {
                int port = ForwardSettings.parsePort(portValue);
                return QuickConfig.buildReverseUrl(scheme, hostValue, port);
            } catch (IllegalArgumentException ignored) {
                return "";
            }
        }
        return WsUrl.trim(detailUrl);
    }

    /**
     * 正向实时地址：具体 IP / loopback 直接拼；`0.0.0.0`（all）用本机 IPv4 清单的第一条，
     * 枚举不到就给 `<本机 IPv4>` 占位（此时不可复制）。
     *
     * @param localIpv4Urls 本机可连地址（`ws://<ipv4>:<port>`），由 UI 枚举网卡得到
     * @return 合法地址、占位或空串（端口/监听地址不合法时）
     */
    public static String listenTarget(String hostText, String portText, List<String> localIpv4Urls) {
        String host = ForwardSettings.normalizeListenHost(hostText);
        if (host.isEmpty()) {
            return "";
        }
        int port;
        try {
            port = ForwardSettings.parsePort(portText);
        } catch (IllegalArgumentException e) {
            return "";
        }
        if (ForwardSettings.HOST_ALL.equals(host)) {
            if (localIpv4Urls != null && !localIpv4Urls.isEmpty()) {
                return localIpv4Urls.get(0);
            }
            return "ws://" + LOCAL_IP_PLACEHOLDER + ":" + port;
        }
        return "ws://" + ForwardSettings.bindAddress(host) + ":" + port;
    }

    /** 地址里没有占位符时才能进剪贴板（token 永远不参与）。 */
    public static boolean isCopyable(String target) {
        return target != null && !target.isEmpty() && target.indexOf('<') < 0;
    }

    /** 详细地址把 token 写在查询参数里（`?access_token=` / `?token=`）时禁止复制，避免 token 进剪贴板。 */
    public static boolean hasQueryToken(String url) {
        String value = WsUrl.trim(url).toLowerCase(Locale.US);
        return value.contains("access_token=") || value.contains("?token=")
                || value.contains("&token=");
    }

    /** AstrBot 侧实时行：token 只报「已设置/未设置」。 */
    public static String reverseTokenHint(boolean tokenSet) {
        return tokenSet
                ? "token：已设置（本桥会自动带 Authorization 与 X-Self-ID）"
                : "token：未设置（AstrBot 没开 access token 就留空）";
    }

    /** MaiBot 侧实时行：token 状态 + 是否对局域网开放。 */
    public static String listenTokenHint(boolean tokenSet, boolean exposed) {
        String token = tokenSet
                ? "token：已设置（MaiBot 侧要带 Authorization: Bearer <token>）"
                : "token：未设置（本机 / 受信局域网可直接连）";
        if (!exposed) {
            return token + "；当前只监听本机。";
        }
        return token + (tokenSet
                ? "；当前对局域网开放，记得放行防火墙端口。"
                : "；当前对局域网开放，建议设置桥 Token 并放行防火墙端口。");
    }

    /** 握手头 X-Self-ID 的实时说明（没有可用 ID 时说明不会发送）。 */
    public static String selfIdHint(String selfId) {
        String value = WsUrl.trim(selfId);
        return value.isEmpty()
                ? "X-Self-ID：留空回退配对 Bot ID（都没有则不发送）"
                : "X-Self-ID：" + value + "（握手时自动带）";
    }
}
