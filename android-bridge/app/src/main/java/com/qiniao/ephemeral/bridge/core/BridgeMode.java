package com.qiniao.ephemeral.bridge.core;

/**
 * 桥客户端方向（契约 §11.1）：
 *  - reverse（反向，默认）：本机作为客户端，连对端（如 AstrBot）的反向 WS 服务端；
 *  - forward（正向）：本机监听端口，等对端（如 MaiBot）作为 WS 客户端连进来。
 *
 * 方向只是本机行为，与服务端上报字段一致；服务器对未知值一律归一化为 reverse。
 */
public final class BridgeMode {
    public static final String REVERSE = "reverse";
    public static final String FORWARD = "forward";

    private BridgeMode() {
    }

    /** 缺省 / 无法识别 → reverse（与服务端 normalizeMode 同语义）。 */
    public static String normalize(String raw) {
        if (raw == null) {
            return REVERSE;
        }
        return FORWARD.equalsIgnoreCase(raw.trim()) ? FORWARD : REVERSE;
    }

    public static boolean isForward(String mode) {
        return FORWARD.equals(normalize(mode));
    }

    /** 显式给了值且能被识别（用于区分「没填」与「填了非法值」，契约 §4 mode_invalid）。 */
    public static boolean isKnown(String raw) {
        if (raw == null) {
            return false;
        }
        String value = raw.trim();
        return REVERSE.equalsIgnoreCase(value) || FORWARD.equalsIgnoreCase(value);
    }

    /** 中文标签（UI / 日志 / 通知） */
    public static String label(String mode) {
        return isForward(mode) ? "正向" : "反向";
    }
}