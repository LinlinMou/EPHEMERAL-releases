package com.qiniao.ephemeral.bridge.net;

/** Limits shared by both WebSocket bridge legs. */
final class WebSocketLimits {
    static final int MAX_FRAME_BYTES = 144 * 1024 * 1024;
    static final long MAX_PENDING_BYTES = MAX_FRAME_BYTES + 1024L * 1024;

    static final int MAX_FRAGMENT_CHARS = 16 * 1024;
    static final long SOCKET_QUEUE_BYTES = 1024L * 1024;
    static final long CONTROL_RESERVE_BYTES = 64L * 1024;
    static final long DATA_QUEUE_BYTES = SOCKET_QUEUE_BYTES - CONTROL_RESERVE_BYTES;
    static final int FRAME_OVERHEAD_BYTES = 32;

    private WebSocketLimits() {
    }

    static long utf8Length(String text) {
        long len = 0;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c < 0x80) {
                len += 1;
            } else if (c < 0x800) {
                len += 2;
            } else if (Character.isHighSurrogate(c)
                    && i + 1 < text.length()
                    && Character.isLowSurrogate(text.charAt(i + 1))) {
                len += 4;
                i++;
            } else {
                len += 3;
            }
        }
        return len;
    }
}
