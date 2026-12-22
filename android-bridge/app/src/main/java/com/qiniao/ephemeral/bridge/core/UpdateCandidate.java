package com.qiniao.ephemeral.bridge.core;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 站点更新信息（v1.3.0）。
 *
 * 数据源是公开接口 `GET /api/site/bridge`（见 docs/handoff/v76-client-update.md §1）：
 * <pre>
 * { "configured": true,
 *   "links": [ { "platform": "android", "url": "https://…/qiniao-bridge-1.3.0-android.apk",
 *                "version": "1.3.0", "note": "…", "sha256": "…", "size": 123 } ] }
 * </pre>
 *
 * 这个类刻意**不依赖 Android / org.json / OkHttp**：JSON 解析、版本比较、链接选择都是纯函数，
 * 可以直接在 JVM 单元测试里覆盖（见 UpdateCandidateTest）。网络部分在 net/UpdateClient。
 *
 * 安全约定（契约 §1）：
 *   - 只接受 http(s) 绝对地址，`javascript:` / `file:` / 本地路径一律丢弃该链接；
 *   - `version` 缺失（空串）不算可更新，由调用方用 {@link #isNewer} 判断；
 *   - `sha256` 只有正好 64 位十六进制才算数，格式非法时视为未提供（不阻断更新）；
 *   - `size` 只有正数才算数。
 */
public final class UpdateCandidate {
    public static final String PLATFORM_ANDROID = "android";

    /** 站点下发的一条平台链接。字段不可变，方便跨线程传递。 */
    public static final class Link {
        public final String platform;
        public final String label;
        public final String url;
        public final String version;
        public final String note;
        /** 已规范化的小写 64 位十六进制；未提供或格式非法时为空串。 */
        public final String sha256;
        public final long size;

        public Link(String platform, String label, String url, String version, String note,
                    String sha256, long size) {
            this.platform = platform == null ? "" : platform;
            this.label = label == null ? "" : label;
            this.url = url == null ? "" : url;
            this.version = version == null ? "" : version;
            this.note = note == null ? "" : note;
            this.sha256 = sha256 == null ? "" : sha256;
            this.size = Math.max(0L, size);
        }

        public boolean hasChecksum() {
            return !sha256.isEmpty();
        }

        public boolean hasSize() {
            return size > 0L;
        }

        @Override
        public String toString() {
            return "Link{" + platform + " " + version + " " + url + " size=" + size + "}";
        }
    }

    private UpdateCandidate() {
    }

    /**
     * 解析 `links` 数组（坏链接会被跳过）。
     * JSON 非法、没有 links、links 不是数组时返回空列表 —— 调用方据此静默结束。
     */
    public static List<Link> parseLinks(String json) {
        Object root = tryParse(json);
        if (!(root instanceof Map)) {
            return Collections.emptyList();
        }
        Object raw = ((Map<?, ?>) root).get("links");
        if (!(raw instanceof List)) {
            return Collections.emptyList();
        }
        List<Link> out = new ArrayList<>();
        for (Object item : (List<?>) raw) {
            Link link = toLink(item);
            if (link != null) {
                out.add(link);
            }
        }
        return out;
    }

    /** 取 android 平台的链接；没有则 null。 */
    public static Link selectForAndroid(String json) {
        return pickLinkForPlatform(parseLinks(json), PLATFORM_ANDROID);
    }

    /** 按平台挑第一条**可用**（http/https 且平台匹配）的链接；平台比较忽略大小写。 */
    public static Link pickLinkForPlatform(List<Link> links, String platform) {
        if (links == null || platform == null) {
            return null;
        }
        String wanted = platform.trim();
        if (wanted.isEmpty()) {
            return null;
        }
        for (Link link : links) {
            if (link == null) {
                continue;
            }
            if (!wanted.equalsIgnoreCase(link.platform.trim())) {
                continue;
            }
            if (!isHttpUrl(link.url)) {
                continue;
            }
            return link;
        }
        return null;
    }

    /**
     * 远端版本是否比本机新（只比较数字段）。
     *
     * 支持 `1.3.0` / `1.3` / `v1.3.0`；段数不同时缺的段按 0 处理。
     * 任一侧为空、非数字（例如 `1.3.0-beta`）或段数异常时返回 false —— 契约要求
     * 「没有 version 不提示更新」，宁可不动也不能把用户推去装错东西。
     */
    public static boolean isNewer(String remoteVersion, String currentVersion) {
        int[] remote = versionParts(remoteVersion);
        int[] current = versionParts(currentVersion);
        if (remote == null || current == null) {
            return false;
        }
        int length = Math.max(remote.length, current.length);
        for (int i = 0; i < length; i += 1) {
            int left = i < remote.length ? remote[i] : 0;
            int right = i < current.length ? current[i] : 0;
            if (left != right) {
                return left > right;
            }
        }
        return false;
    }

    /** 安装包大小的可读文案（下载弹窗/正文用）；未知大小返回空串。 */
    public static String formatSize(long bytes) {
        if (bytes <= 0L) {
            return "";
        }
        double value = bytes;
        if (bytes >= 1024L * 1024L) {
            return String.format(Locale.US, "%.2f MiB", value / (1024.0 * 1024.0));
        }
        if (bytes >= 1024L) {
            return String.format(Locale.US, "%.1f KiB", value / 1024.0);
        }
        return bytes + " B";
    }

    /** 仅接受绝对 http(s) URL；用于拦掉 javascript: / file: / 本地路径。 */
    public static boolean isHttpUrl(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty()) {
            return false;
        }
        for (int i = 0; i < value.length(); i += 1) {
            if (Character.isWhitespace(value.charAt(i))) {
                return false;
            }
        }
        try {
            URI uri = new URI(value);
            String scheme = uri.getScheme();
            if (scheme == null) {
                return false;
            }
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                return false;
            }
            return uri.getHost() != null && !uri.getHost().isEmpty();
        } catch (URISyntaxException e) {
            return false;
        }
    }

    // ------------------------------------------------------------ 详情 --

    /** @return 版本段数组；不可解析时 null */
    private static int[] versionParts(String raw) {
        if (raw == null) {
            return null;
        }
        String value = raw.trim();
        if (value.isEmpty()) {
            return null;
        }
        char first = value.charAt(0);
        if (first == 'v' || first == 'V') {
            value = value.substring(1).trim();
        }
        if (value.isEmpty()) {
            return null;
        }
        String[] segments = value.split("\\.", -1);
        int[] parts = new int[segments.length];
        for (int i = 0; i < segments.length; i += 1) {
            String segment = segments[i].trim();
            if (segment.isEmpty()) {
                return null;
            }
            long parsed = 0L;
            for (int j = 0; j < segment.length(); j += 1) {
                char c = segment.charAt(j);
                if (c < '0' || c > '9') {
                    return null;
                }
                parsed = parsed * 10L + (c - '0');
                if (parsed > Integer.MAX_VALUE) {
                    return null;
                }
            }
            parts[i] = (int) parsed;
        }
        return parts;
    }

    private static Link toLink(Object item) {
        if (!(item instanceof Map)) {
            return null;
        }
        Map<?, ?> map = (Map<?, ?>) item;
        String platform = stringOf(map.get("platform")).trim();
        String url = stringOf(map.get("url")).trim();
        // 平台为空或地址不是 http(s) 的链接直接丢弃（不提示、不下载）
        if (platform.isEmpty() || !isHttpUrl(url)) {
            return null;
        }
        String sha256 = normalizeSha256(stringOf(map.get("sha256")));
        long size = numberOf(map.get("size"));
        return new Link(
                platform,
                stringOf(map.get("label")).trim(),
                url,
                stringOf(map.get("version")).trim(),
                stringOf(map.get("note")).trim(),
                sha256,
                size);
    }

    private static String normalizeSha256(String raw) {
        String value = raw == null ? "" : raw.trim().toLowerCase(Locale.US);
        if (value.length() != 64) {
            return "";
        }
        for (int i = 0; i < value.length(); i += 1) {
            char c = value.charAt(i);
            boolean hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
            if (!hex) {
                return "";
            }
        }
        return value;
    }

    private static String stringOf(Object value) {
        return value instanceof String ? (String) value : "";
    }

    private static long numberOf(Object value) {
        if (value instanceof Number) {
            long parsed = ((Number) value).longValue();
            return Math.max(0L, parsed);
        }
        return 0L;
    }

    // -------------------------------------------------------- JSON 解析 --

    private static Object tryParse(String json) {
        if (json == null || json.isEmpty()) {
            return null;
        }
        try {
            return new JsonParser(json).parseDocument();
        } catch (RuntimeException e) {
            // 站点返回半截 JSON / 被中间层塞了 HTML：按「没有更新信息」处理
            return null;
        }
    }

    /**
     * 只为这个固定响应写的最小 JSON 解析器（对象/数组/字符串/数字/布尔/null）。
     * 比引入 org.json 好在：单元测试不受 Android 桩影响，行为完全可控。
     */
    private static final class JsonParser {
        private final String src;
        private int pos;

        JsonParser(String src) {
            this.src = src;
        }

        Object parseDocument() {
            skipWhitespace();
            Object value = parseValue();
            skipWhitespace();
            return value;
        }

        private Object parseValue() {
            char c = peek();
            switch (c) {
                case '{':
                    return parseObject();
                case '[':
                    return parseArray();
                case '"':
                    return parseString();
                case 't':
                    expect("true");
                    return Boolean.TRUE;
                case 'f':
                    expect("false");
                    return Boolean.FALSE;
                case 'n':
                    expect("null");
                    return null;
                default:
                    if (c == '-' || (c >= '0' && c <= '9')) {
                        return parseNumber();
                    }
                    throw new IllegalArgumentException("unexpected character at " + pos);
            }
        }

        private Map<String, Object> parseObject() {
            expectChar('{');
            Map<String, Object> out = new LinkedHashMap<>();
            skipWhitespace();
            if (peek() == '}') {
                pos += 1;
                return out;
            }
            while (true) {
                skipWhitespace();
                String key = parseString();
                skipWhitespace();
                expectChar(':');
                skipWhitespace();
                out.put(key, parseValue());
                skipWhitespace();
                char c = next();
                if (c == '}') {
                    return out;
                }
                if (c != ',') {
                    throw new IllegalArgumentException("expected , or } at " + pos);
                }
            }
        }

        private List<Object> parseArray() {
            expectChar('[');
            List<Object> out = new ArrayList<>();
            skipWhitespace();
            if (peek() == ']') {
                pos += 1;
                return out;
            }
            while (true) {
                skipWhitespace();
                out.add(parseValue());
                skipWhitespace();
                char c = next();
                if (c == ']') {
                    return out;
                }
                if (c != ',') {
                    throw new IllegalArgumentException("expected , or ] at " + pos);
                }
            }
        }

        private String parseString() {
            expectChar('"');
            StringBuilder sb = new StringBuilder();
            while (true) {
                char c = next();
                if (c == '"') {
                    return sb.toString();
                }
                if (c != '\\') {
                    sb.append(c);
                    continue;
                }
                char escape = next();
                switch (escape) {
                    case '"':
                    case '\\':
                    case '/':
                        sb.append(escape);
                        break;
                    case 'b':
                        sb.append('\b');
                        break;
                    case 'f':
                        sb.append('\f');
                        break;
                    case 'n':
                        sb.append('\n');
                        break;
                    case 'r':
                        sb.append('\r');
                        break;
                    case 't':
                        sb.append('\t');
                        break;
                    case 'u':
                        sb.append(parseUnicode());
                        break;
                    default:
                        throw new IllegalArgumentException("bad escape at " + pos);
                }
            }
        }

        private char parseUnicode() {
            if (pos + 4 > src.length()) {
                throw new IllegalArgumentException("short unicode escape");
            }
            int value = 0;
            for (int i = 0; i < 4; i += 1) {
                int digit = Character.digit(src.charAt(pos + i), 16);
                if (digit < 0) {
                    throw new IllegalArgumentException("bad unicode escape");
                }
                value = (value << 4) | digit;
            }
            pos += 4;
            return (char) value;
        }

        private Object parseNumber() {
            int start = pos;
            if (peek() == '-') {
                pos += 1;
            }
            boolean decimal = false;
            while (pos < src.length()) {
                char c = src.charAt(pos);
                if (c >= '0' && c <= '9') {
                    pos += 1;
                    continue;
                }
                if (c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') {
                    decimal = true;
                    pos += 1;
                    continue;
                }
                break;
            }
            String raw = src.substring(start, pos);
            if (raw.isEmpty() || "-".equals(raw)) {
                throw new IllegalArgumentException("bad number at " + start);
            }
            try {
                if (!decimal) {
                    return Long.parseLong(raw);
                }
                return Double.parseDouble(raw);
            } catch (NumberFormatException e) {
                throw new IllegalArgumentException("bad number at " + start, e);
            }
        }

        private void skipWhitespace() {
            while (pos < src.length()) {
                char c = src.charAt(pos);
                if (c == ' ' || c == '\n' || c == '\r' || c == '\t') {
                    pos += 1;
                    continue;
                }
                break;
            }
        }

        private char peek() {
            if (pos >= src.length()) {
                throw new IllegalArgumentException("unexpected end of json");
            }
            return src.charAt(pos);
        }

        private char next() {
            char c = peek();
            pos += 1;
            return c;
        }

        private void expect(String literal) {
            if (!src.startsWith(literal, pos)) {
                throw new IllegalArgumentException("expected " + literal + " at " + pos);
            }
            pos += literal.length();
        }

        private void expectChar(char expected) {
            if (next() != expected) {
                throw new IllegalArgumentException("expected " + expected + " at " + (pos - 1));
            }
        }
    }
}
