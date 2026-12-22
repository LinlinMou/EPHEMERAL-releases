package com.qiniao.ephemeral.bridge.net;

import android.os.Handler;

import org.java_websocket.WebSocket;
import org.java_websocket.WebSocketImpl;
import org.java_websocket.client.WebSocketClient;
import org.java_websocket.enums.Opcode;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;

/** Bounded, ordered text-message sender backed by small WebSocket fragments. */
final class OutboundTextQueue {
    private static final long POLL_DELAY_MS = 5L;

    private final Object lock = new Object();
    private final Handler handler;
    private final WebSocket socket;
    private final ArrayDeque<PendingText> pending = new ArrayDeque<>();
    private final Runnable pumpTask = this::pump;

    private long pendingBytes;
    private PendingText active;
    private int offset;
    private boolean firstFragment;
    private boolean pumpScheduled;
    private boolean cancelled;

    OutboundTextQueue(Handler handler, WebSocket socket) {
        this.handler = handler;
        this.socket = socket;
    }

    boolean isFor(WebSocket candidate) {
        return socket == candidate;
    }

    /** Queues an unchanged text message if the complete pending total fits the bound. */
    boolean send(String text) {
        if (text == null) {
            return false;
        }
        long bytes = WebSocketLimits.utf8Length(text);
        long accountedBytes = bytes + WebSocketLimits.FRAME_OVERHEAD_BYTES;
        if (bytes > WebSocketLimits.MAX_FRAME_BYTES) {
            return false;
        }
        synchronized (lock) {
            if (cancelled || !socket.isOpen()
                    || accountedBytes > WebSocketLimits.MAX_PENDING_BYTES - pendingBytes) {
                return false;
            }
            pendingBytes += accountedBytes;
            pending.addLast(new PendingText(text, accountedBytes));
            schedulePumpLocked(0L);
            return true;
        }
    }

    void cancel() {
        synchronized (lock) {
            cancelled = true;
            pending.clear();
            active = null;
            pendingBytes = 0;
            if (pumpScheduled) {
                handler.removeCallbacks(pumpTask);
                pumpScheduled = false;
            }
        }
    }

    private void pump() {
        PendingText current;
        int start;
        boolean first;
        synchronized (lock) {
            pumpScheduled = false;
            if (cancelled) {
                return;
            }
            if (!socket.isOpen()) {
                clearLocked();
                return;
            }
            if (active == null) {
                active = pending.pollFirst();
                offset = 0;
                firstFragment = true;
            }
            current = active;
            start = offset;
            first = firstFragment;
            if (current == null) {
                return;
            }
        }

        int end = nextChunkEnd(current.text, start);
        byte[] chunk = current.text.substring(start, end).getBytes(StandardCharsets.UTF_8);
        long queuedBytes = queuedWireBytes();
        long fragmentWireBytes = chunk.length + WebSocketLimits.FRAME_OVERHEAD_BYTES;
        if (queuedBytes > WebSocketLimits.DATA_QUEUE_BYTES - fragmentWireBytes) {
            synchronized (lock) {
                if (!cancelled) {
                    schedulePumpLocked(POLL_DELAY_MS);
                }
            }
            return;
        }

        boolean finalFragment = end == current.text.length();
        if (current.text.isEmpty()) {
            finalFragment = true;
        }
        try {
            synchronized (lock) {
                if (cancelled || active != current || !socket.isOpen()) {
                    return;
                }
            }
            socket.sendFragmentedFrame(
                    first ? Opcode.TEXT : Opcode.CONTINUOUS,
                    ByteBuffer.wrap(chunk), finalFragment);
        } catch (Throwable ignored) {
            synchronized (lock) {
                clearLocked();
            }
            try {
                socket.closeConnection(1011, "send failed");
            } catch (Throwable ignoredClose) {
                // The close callback handles the failed connection.
            }
            return;
        }

        synchronized (lock) {
            if (cancelled || active != current) {
                return;
            }
            if (finalFragment) {
                pendingBytes -= current.accountedBytes;
                active = null;
                offset = 0;
                firstFragment = true;
            } else {
                offset = end;
                firstFragment = false;
            }
            schedulePumpLocked(0L);
        }
    }

    private void schedulePumpLocked(long delayMs) {
        if (!pumpScheduled && !cancelled) {
            pumpScheduled = true;
            if (delayMs == 0L) {
                handler.post(pumpTask);
            } else {
                handler.postDelayed(pumpTask, delayMs);
            }
        }
    }

    private void clearLocked() {
        cancelled = true;
        pending.clear();
        active = null;
        pendingBytes = 0;
        if (pumpScheduled) {
            handler.removeCallbacks(pumpTask);
            pumpScheduled = false;
        }
    }

    private long queuedWireBytes() {
        WebSocket connection = socket;
        if (connection instanceof WebSocketClient) {
            connection = ((WebSocketClient) connection).getConnection();
        }
        if (!(connection instanceof WebSocketImpl)) {
            return Long.MAX_VALUE;
        }
        long total = 0L;
        for (ByteBuffer buffer : ((WebSocketImpl) connection).outQueue) {
            total += buffer.remaining();
        }
        return total;
    }

    private static int nextChunkEnd(String text, int start) {
        if (text.isEmpty()) {
            return 0;
        }
        int end = Math.min(text.length(), start + WebSocketLimits.MAX_FRAGMENT_CHARS);
        if (end < text.length()
                && Character.isHighSurrogate(text.charAt(end - 1))
                && Character.isLowSurrogate(text.charAt(end))) {
            end--;
        }
        return end;
    }

    private static final class PendingText {
        final String text;
        final long accountedBytes;

        PendingText(String text, long accountedBytes) {
            this.text = text;
            this.accountedBytes = accountedBytes;
        }
    }
}
