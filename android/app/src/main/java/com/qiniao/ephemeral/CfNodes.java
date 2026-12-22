package com.qiniao.ephemeral;

import java.net.InetAddress;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * 候选节点表的解析与规整（纯 Java，不碰 Android）。
 *
 * 支持的行格式：
 * <pre>
 *   # 注释
 *   104.16.0.1
 *   2606:4700::6810:1
 *   104.16.0.1, 172.64.0.1   # 同一行多个，逗号/分号/空白分隔
 * </pre>
 */
final class CfNodes {

    /** 资产文件名（也可以被远端配置覆盖，见 NodeCatalog）。 */
    static final String ASSET = "cf-nodes.txt";

    private CfNodes() {
    }

    static List<String> parse(String text) {
        if (text == null || text.isEmpty()) {
            return Collections.emptyList();
        }
        Set<String> seen = new LinkedHashSet<>();
        for (String rawLine : text.split("\\r?\\n")) {
            if (rawLine == null) {
                continue;
            }
            String line = rawLine;
            int hash = line.indexOf('#');
            if (hash >= 0) {
                line = line.substring(0, hash);
            }
            line = line.trim();
            if (line.isEmpty()) {
                continue;
            }
            for (String token : line.split("[,;\\s]+")) {
                String candidate = token.trim();
                if (candidate.isEmpty()) {
                    continue;
                }
                String normalized = normalize(candidate);
                if (normalized != null) {
                    seen.add(normalized);
                }
            }
        }
        return new ArrayList<>(seen);
    }

    /** 校验并规范化单个 IP；不是合法 IP 字面量返回 null。 */
    static String normalize(String value) {
        if (value == null) {
            return null;
        }
        String ip = value.trim();
        if (ip.isEmpty() || ip.length() > 64) {
            return null;
        }
        if (!looksLikeIpv4(ip) && !looksLikeIpv6(ip)) {
            return null;
        }
        try {
            // 字面量不会触发 DNS 查询；解析一次只为剔除非法写法
            InetAddress address = InetAddress.getByName(ip);
            String host = address.getHostAddress();
            int zone = host.indexOf('%');
            return zone >= 0 ? host.substring(0, zone) : host;
        } catch (Throwable t) {
            return null;
        }
    }

    static boolean looksLikeIpv4(String value) {
        String[] parts = value.split("\\.", -1);
        if (parts.length != 4) {
            return false;
        }
        for (String part : parts) {
            if (part.isEmpty() || part.length() > 3) {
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

    static boolean looksLikeIpv6(String value) {
        if (value.indexOf(':') < 0) {
            return false;
        }
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            boolean ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')
                    || (c >= 'A' && c <= 'F') || c == ':' || c == '.' || c == '%';
            if (!ok) {
                return false;
            }
        }
        return true;
    }

    /**
     * 从 offset 开始轮转取最多 limit 个节点：每轮换一批，多轮下来覆盖整张表，
     * 又不会让单轮测速把候选表铺得太长而吃满 3 秒预算。
     */
    static List<String> rotate(List<String> all, int offset, int limit) {
        if (all == null || all.isEmpty()) {
            return Collections.emptyList();
        }
        int size = all.size();
        int start = offset % size;
        if (start < 0) {
            start += size;
        }
        int count = Math.min(limit <= 0 ? size : limit, size);
        List<String> result = new ArrayList<>(count);
        for (int i = 0; i < count; i++) {
            result.add(all.get((start + i) % size));
        }
        return result;
    }

    static String describe(List<String> nodes) {
        int v4 = 0;
        int v6 = 0;
        for (String node : nodes) {
            if (node.indexOf(':') >= 0) {
                v6++;
            } else {
                v4++;
            }
        }
        return String.format(Locale.ROOT, "%d nodes (v4=%d, v6=%d)", nodes.size(), v4, v6);
    }
}