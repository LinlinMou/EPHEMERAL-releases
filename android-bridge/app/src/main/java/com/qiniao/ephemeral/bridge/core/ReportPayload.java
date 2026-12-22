package com.qiniao.ephemeral.bridge.core;

import java.util.List;

/**
 * 上报体构造（契约 §4.1 + §11.3）。
 *
 * 纯 Java、不依赖 org.json：单元测试可以直接断言字段与转义，
 * 也避免 Android 单测里 org.json 被 stub 掉的问题。
 */
public final class ReportPayload {
    public static final int MAX_LOGS = 40;
    public static final int MAX_LOG_CHARS = 200;
    public static final int MAX_TARGET_CHARS = 200;
    public static final int MAX_PEER_CHARS = 64;
    public static final int MAX_ERROR_CHARS = 200;

    public static final class LinkInfo {
        public String state = "idle";
        public Long retryInMs;
        public String lastError;
        /** 平台腿：网关 host；正向：监听地址；反向：上游 host */
        public String remote;
        /** 对端腿的展示目标（反向=上游 URL；正向=监听地址:端口） */
        public String target;
    }

    public static final class Data {
        public String version = "";
        public String platform = "android";
        public String deviceName = "";
        public String mode = BridgeMode.REVERSE;
        public String target = "";
        public String peerRemote;
        public String peerSelfId;
        public long startedAt;

        public LinkInfo platformLink = new LinkInfo();
        public LinkInfo peerLink = new LinkInfo();

        public long fromPeerFrames;
        public long fromPeerBytes;
        public long toPeerFrames;
        public long toPeerBytes;
        public long dropped;
        public long errors;

        public List<LogEntry> logs;
    }

    private ReportPayload() {
    }

    public static String build(Data data) {
        StringBuilder sb = new StringBuilder(512);
        sb.append('{');
        field(sb, "version", data.version).append(',');
        field(sb, "platform", data.platform).append(',');
        field(sb, "device_name", data.deviceName).append(',');
        num(sb, "started_at", data.startedAt).append(',');
        field(sb, "mode", BridgeMode.normalize(data.mode)).append(',');
        field(sb, "target", truncate(data.target, MAX_TARGET_CHARS)).append(',');

        // peer：两个字段都空时发 null（服务端 normalizePeer 同样把全空归一化为 null）
        String remote = truncate(data.peerRemote, MAX_PEER_CHARS);
        String selfId = truncate(data.peerSelfId, MAX_PEER_CHARS);
        if (remote.isEmpty() && selfId.isEmpty()) {
            sb.append("\"peer\":null");
        } else {
            sb.append("\"peer\":{");
            boolean first = true;
            if (!remote.isEmpty()) {
                field(sb, "remote", remote);
                first = false;
            }
            if (!selfId.isEmpty()) {
                if (!first) {
                    sb.append(',');
                }
                field(sb, "self_id", selfId);
            }
            sb.append('}');
        }
        sb.append(',');

        sb.append("\"links\":{");
        sb.append("\"platform\":");
        link(sb, data.platformLink);
        sb.append(",\"astrbot\":");
        link(sb, data.peerLink);
        sb.append("},");

        sb.append("\"counters\":{");
        num(sb, "from_peer_frames", data.fromPeerFrames).append(',');
        num(sb, "from_peer_bytes", data.fromPeerBytes).append(',');
        num(sb, "to_peer_frames", data.toPeerFrames).append(',');
        num(sb, "to_peer_bytes", data.toPeerBytes).append(',');
        num(sb, "dropped", data.dropped).append(',');
        num(sb, "errors", data.errors);
        sb.append("},");

        sb.append("\"logs\":[");
        List<LogEntry> logs = data.logs;
        if (logs != null) {
            int from = Math.max(0, logs.size() - MAX_LOGS);
            for (int i = from; i < logs.size(); i++) {
                LogEntry entry = logs.get(i);
                if (entry == null) {
                    continue;
                }
                if (i > from) {
                    sb.append(',');
                }
                sb.append('{');
                num(sb, "t", entry.t).append(',');
                field(sb, "level", normalizeLevel(entry.level)).append(',');
                field(sb, "msg", truncate(entry.msg, MAX_LOG_CHARS));
                sb.append('}');
            }
        }
        sb.append(']');

        sb.append('}');
        return sb.toString();
    }

    private static void link(StringBuilder sb, LinkInfo info) {
        LinkInfo value = info == null ? new LinkInfo() : info;
        sb.append('{');
        field(sb, "state", value.state == null ? "idle" : value.state).append(',');
        if (value.retryInMs == null) {
            sb.append("\"retry_in_ms\":null");
        } else {
            num(sb, "retry_in_ms", value.retryInMs);
        }
        sb.append(',');
        if (value.lastError == null || value.lastError.isEmpty()) {
            sb.append("\"last_error\":null");
        } else {
            field(sb, "last_error", truncate(value.lastError, MAX_ERROR_CHARS));
        }
        sb.append(',');
        if (value.remote == null || value.remote.isEmpty()) {
            sb.append("\"remote\":null");
        } else {
            field(sb, "remote", truncate(value.remote, MAX_TARGET_CHARS));
        }
        sb.append(',');
        if (value.target == null || value.target.isEmpty()) {
            sb.append("\"target\":null");
        } else {
            field(sb, "target", truncate(value.target, MAX_TARGET_CHARS));
        }
        sb.append('}');
    }

    private static String normalizeLevel(String level) {
        if ("warn".equals(level) || "error".equals(level)) {
            return level;
        }
        return "info";
    }

    private static StringBuilder field(StringBuilder sb, String key, String value) {
        sb.append('"').append(key).append("\":\"");
        escape(sb, value == null ? "" : value);
        sb.append('"');
        return sb;
    }

    private static StringBuilder num(StringBuilder sb, String key, long value) {
        sb.append('"').append(key).append("\":").append(value);
        return sb;
    }

    /** RFC 8259 字符串转义（不含 U+2028/2029，JSON 不需要）。 */
    static void escape(StringBuilder sb, String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"':
                    sb.append("\\\"");
                    break;
                case '\\':
                    sb.append("\\\\");
                    break;
                case '\n':
                    sb.append("\\n");
                    break;
                case '\r':
                    sb.append("\\r");
                    break;
                case '\t':
                    sb.append("\\t");
                    break;
                case '\b':
                    sb.append("\\b");
                    break;
                case '\f':
                    sb.append("\\f");
                    break;
                default:
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
            }
        }
    }

    static String truncate(String value, int max) {
        if (value == null) {
            return "";
        }
        return value.length() <= max ? value : value.substring(0, max - 1) + "…";
    }
}