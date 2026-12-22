package com.qiniao.ephemeral.bridge.core;

import java.io.UnsupportedEncodingException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLDecoder;
import java.util.HashMap;
import java.util.Map;

/**
 * 深链解析（契约 §3）：
 *
 * <pre>
 * qiniao-bridge://pair?code=&lt;CODE&gt;&base=&lt;ORIGIN&gt;&bot=&lt;BOT_ID&gt;&mode=reverse|forward&v=1
 * qiniao-bridge://direct?platform=&lt;ws(s) url&gt;&platform_token=&lt;token&gt;&platform_self_id=&lt;id&gt;
 *                        &peer=&lt;ws(s) url&gt;&peer_token=&lt;token&gt;&peer_self_id=&lt;id&gt;
 *                        &mode=reverse|forward&v=1
 * qiniao-bridge://config[?tab=astrbot|maibot]   （v1.4.2：只打开配置页，幂等）
 * </pre>
 *
 * 契约 §2.1 / §11.2 / v89 §3：
 *  - `v` 不认识的版本提示升级（缺省按 v1）；
 *  - `mode` 可省略（默认 reverse），direct 里非法值归一化为 reverse（与 pair 一致）；
 *  - direct 的地址必须合法 ws(s)，否则整条链拒绝（不做半套配置）；
 *  - `pair` 行为与 v1.3.x 完全一致。
 *
 * 这里不用 android.net.Uri（保持纯 JVM 可测）。
 */
public final class DeepLink {
    public static final String SCHEME = "qiniao-bridge";
    public static final String HOST_PAIR = "pair";
    public static final String HOST_DIRECT = "direct";
    /** v1.4.2：只打开配置页（契约 §8.2），不改任何配置，可反复点。 */
    public static final String HOST_CONFIG = "config";
    /** 兼容旧代码：配对深链的 host */
    public static final String HOST = HOST_PAIR;
    public static final int SUPPORTED_VERSION = 1;

    public static final class Params {
        public String code = "";
        public String base = "";
        public String botId = "";
        /** reverse | forward（§11.2，缺省 reverse） */
        public String mode = BridgeMode.REVERSE;
        public int version = -1;
        /** 非空表示解析/校验失败，UI 直接展示 */
        public String error;
    }

    /** `qiniao-bridge://direct` 解析结果（契约 §3）。 */
    public static final class DirectParams {
        /** null = 链接里没给（保持不变）；"" = 显式给空（清除） */
        public String platform;
        public String platformToken;
        public String platformSelfId;
        public String peer;
        public String peerToken;
        public String peerSelfId;
        public String mode = BridgeMode.REVERSE;
        public int version = SUPPORTED_VERSION;
        public String error;

        /** 转成 `enabled=true` 的补丁；没给的键保持 null（= 不改，契约 §4）。 */
        public ManualConfig toManualConfig() {
            ManualConfig patch = new ManualConfig();
            patch.enabled = true;
            patch.mode = BridgeMode.normalize(mode);
            patch.platform.url = platform;
            patch.platform.token = platformToken;
            patch.platform.selfId = platformSelfId;
            patch.peer.url = peer;
            patch.peer.token = peerToken;
            patch.peer.selfId = peerSelfId;
            return patch;
        }
    }

    private DeepLink() {
    }

    public static boolean matches(URI uri) {
        return matchesHost(uri, HOST_PAIR);
    }

    /** 是否 `qiniao-bridge://direct`（不抛异常，供 Intent 分发用）。 */
    public static boolean isDirectLink(String raw) {
        return matchesHost(parseUri(raw), HOST_DIRECT);
    }

    public static boolean matchesDirect(URI uri) {
        return matchesHost(uri, HOST_DIRECT);
    }

    /** 是否 `qiniao-bridge://config[?tab=astrbot|maibot]`（契约 §8.2，幂等）。 */
    public static boolean isConfigLink(String raw) {
        return matchesHost(parseUri(raw), HOST_CONFIG);
    }

    /**
     * 解析 config 深链的 `tab`：只接受 astrbot / maibot，其它值（含缺省）返回空串
     * = 由界面按当前方向自动选（契约 §8.3）。
     */
    public static String parseConfigTab(String raw) {
        URI uri = parseUri(raw);
        if (!matchesHost(uri, HOST_CONFIG)) {
            return "";
        }
        String tab = parseQuery(uri.getRawQuery()).get("tab");
        return AccessWizard.isTab(tab) ? AccessWizard.normalizeTab(tab) : "";
    }

    private static boolean matchesHost(URI uri, String expectedHost) {
        if (uri == null) {
            return false;
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        return SCHEME.equalsIgnoreCase(scheme) && expectedHost.equalsIgnoreCase(host);
    }

    private static URI parseUri(String raw) {
        if (raw == null || raw.trim().isEmpty()) {
            return null;
        }
        try {
            return new URI(raw.trim());
        } catch (URISyntaxException e) {
            return null;
        }
    }

    public static Params parse(String raw) {
        Params params = new Params();
        if (raw == null || raw.trim().isEmpty()) {
            params.error = "深链为空";
            return params;
        }
        URI uri;
        try {
            uri = new URI(raw.trim());
        } catch (URISyntaxException e) {
            params.error = "深链格式不正确";
            return params;
        }
        if (!matches(uri)) {
            params.error = "不是栖鸟桥的配对链接";
            return params;
        }
        Map<String, String> query = parseQuery(uri.getRawQuery());
        params.code = PairCode.clean(query.get("code"));
        params.base = trimTrailingSlash(query.get("base"));
        params.botId = valueOrEmpty(query.get("bot"));
        params.mode = BridgeMode.normalize(query.get("mode"));
        String v = query.get("v");
        if (v != null && !v.isEmpty()) {
            try {
                params.version = Integer.parseInt(v.trim());
            } catch (NumberFormatException e) {
                params.version = -1;
            }
        } else {
            params.version = SUPPORTED_VERSION; // 缺省按 v1
        }
        if (params.version > SUPPORTED_VERSION) {
            params.error = "链接来自更新版本的栖鸟桥，请升级客户端";
            return params;
        }
        if (!PairCode.isValid(params.code)) {
            params.error = "配对码不完整（需要 12 位）";
            return params;
        }
        return params;
    }

    /**
     * 解析 `qiniao-bridge://direct`（契约 §3）。失败时 {@link DirectParams#error} 带中文提示，
     * 成功时地址已剔除首尾空白并通过 ws(s) 校验。
     */
    public static DirectParams parseDirect(String raw) {
        DirectParams params = new DirectParams();
        if (raw == null || raw.trim().isEmpty()) {
            params.error = "深链为空";
            return params;
        }
        URI uri;
        try {
            uri = new URI(raw.trim());
        } catch (URISyntaxException e) {
            params.error = "深链格式不正确";
            return params;
        }
        if (!matchesDirect(uri)) {
            params.error = "不是栖鸟桥的直连链接";
            return params;
        }
        Map<String, String> query = parseQuery(uri.getRawQuery());

        String v = query.get("v");
        if (v != null && !v.trim().isEmpty()) {
            try {
                params.version = Integer.parseInt(v.trim());
            } catch (NumberFormatException e) {
                params.version = -1;
            }
            if (params.version > SUPPORTED_VERSION) {
                params.error = "链接来自更新版本的栖鸟桥，请升级客户端";
                return params;
            }
            if (params.version != SUPPORTED_VERSION) {
                params.error = "直连链接版本不受支持（需要 v=1）";
                return params;
            }
        }
        params.mode = BridgeMode.normalize(query.get("mode"));

        // 没给的键保持 null（= 不改）；显式给空串表示清除该值。
        params.platform = optionalValue(query, "platform", true);
        params.platformToken = optionalValue(query, "platform_token", false);
        params.platformSelfId = optionalValue(query, "platform_self_id", true);
        params.peer = optionalValue(query, "peer", true);
        params.peerToken = optionalValue(query, "peer_token", false);
        params.peerSelfId = optionalValue(query, "peer_self_id", true);

        if (params.platform == null || params.platform.isEmpty()) {
            params.error = "直连链接缺少平台地址（platform）";
            return params;
        }
        try {
            params.toManualConfig().validate();
        } catch (ManualConfig.InvalidConfig e) {
            params.error = e.getMessage();
        }
        return params;
    }

    /** key 不存在 → null；存在 → 解码后的值（trimUrl 表示是否去首尾空白）。 */
    private static String optionalValue(Map<String, String> query, String key, boolean trim) {
        if (!query.containsKey(key)) {
            return null;
        }
        String value = query.get(key);
        if (value == null) {
            return "";
        }
        return trim ? value.trim() : value;
    }

    private static Map<String, String> parseQuery(String rawQuery) {
        Map<String, String> out = new HashMap<>();
        if (rawQuery == null || rawQuery.isEmpty()) {
            return out;
        }
        for (String pair : rawQuery.split("&")) {
            if (pair.isEmpty()) {
                continue;
            }
            int idx = pair.indexOf('=');
            String key = idx < 0 ? pair : pair.substring(0, idx);
            String value = idx < 0 ? "" : pair.substring(idx + 1);
            out.put(decode(key), decode(value));
        }
        return out;
    }

    private static String decode(String value) {
        try {
            return URLDecoder.decode(value, "UTF-8");
        } catch (UnsupportedEncodingException | IllegalArgumentException e) {
            return value;
        }
    }

    private static String valueOrEmpty(String value) {
        return value == null ? "" : value.trim();
    }

    private static String trimTrailingSlash(String base) {
        String value = valueOrEmpty(base);
        while (value.endsWith("/")) {
            value = value.substring(0, value.length() - 1);
        }
        return value;
    }
}
