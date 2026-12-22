package com.qiniao.ephemeral;

import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 客户端更新里的纯逻辑（v76）：版本号规范化 / 比较、URL 白名单、安装包文件名、字节格式化。
 *
 * 单独成类的理由：这些规则直接决定「会不会弹更新」「下载哪个地址」「文件叫什么」，
 * 而 MainActivity 依赖 Android 框架、在 JVM 上跑不起来。抽出来之后
 * `tools/jvm-harness/.../UpdateHarness` 可以逐条断言，不必上真机。
 *
 * 规则（与 docs/handoff/v76-client-update.md 一致）：
 *   - 版本只比较**数字段**：`1.0.10 > 1.0.9`，`1.0` 与 `1.0.0` 相等；
 *   - 非数字尾巴忽略：`1.0.4-beta` 按 `1.0.4` 比较；
 *   - URL 只接受 `http://` / `https://`（`javascript:` / `file:` / 本地路径一律拒绝）；
 *   - 没有 version 视为「不提示更新」，由调用方判断。
 */
final class UpdateVersion {

    /** 从任意字符串里提取第一段 `x.y.z` 形态的版本号 */
    private static final Pattern VERSION_RE = Pattern.compile("\\d+(?:\\.\\d+)*");

    private UpdateVersion() {
    }

    /** 规范化：`"v1.0.4-beta"` → `"1.0.4"`；没有数字段 → `""` */
    static String normalize(String raw) {
        if (raw == null) {
            return "";
        }
        Matcher matcher = VERSION_RE.matcher(raw.trim());
        return matcher.find() ? matcher.group() : "";
    }

    /**
     * 比较两个版本号：左 > 右返回 1，相等 0，左 < 右 -1。
     * 短的一侧按 0 补齐（`1.0` == `1.0.0`）。
     */
    static int compare(String left, String right) {
        String[] a = normalize(left).split("\\.");
        String[] b = normalize(right).split("\\.");
        int length = Math.max(a.length, b.length);
        for (int i = 0; i < length; i++) {
            int ai = i < a.length ? parseIntSafe(a[i]) : 0;
            int bi = i < b.length ? parseIntSafe(b[i]) : 0;
            if (ai != bi) {
                return ai < bi ? -1 : 1;
            }
        }
        return 0;
    }

    /** remote 是否比 current 新（相同或更旧都返回 false） */
    static boolean isNewer(String remote, String current) {
        return compare(remote, current) > 0;
    }

    /** 只接受 http(s)：契约要求拒绝 javascript: / file: / 本地路径 */
    static boolean isHttpUrl(String url) {
        if (url == null) {
            return false;
        }
        String trimmed = url.trim();
        if (trimmed.isEmpty()) {
            return false;
        }
        String lower = trimmed.toLowerCase(Locale.ROOT);
        return lower.startsWith("http://") || lower.startsWith("https://");
    }

    /** 安装包文件名：`qiniao-1.0.4.apk`；版本里的怪字符去掉，空版本用 latest */
    static String apkFileName(String version) {
        String safe = version == null ? "" : version.replaceAll("[^0-9A-Za-z._-]", "");
        if (safe.isEmpty()) {
            safe = "latest";
        }
        return "qiniao-" + safe + ".apk";
    }

    /** 0 → ""（不显示「0 B」），便于拼进「安装包大小：%1$s」这样的文案 */
    static String formatBytes(long bytes) {
        if (bytes <= 0) {
            return "";
        }
        if (bytes < 1024) {
            return bytes + " B";
        }
        double kb = bytes / 1024.0;
        if (kb < 1024) {
            return String.format(Locale.ROOT, "%.0f KB", kb);
        }
        double mb = kb / 1024.0;
        if (mb < 1024) {
            return String.format(Locale.ROOT, "%.1f MB", mb);
        }
        return String.format(Locale.ROOT, "%.2f GB", mb / 1024.0);
    }

    private static int parseIntSafe(String value) {
        try {
            return Integer.parseInt(value);
        } catch (Throwable t) {
            return 0;
        }
    }
}