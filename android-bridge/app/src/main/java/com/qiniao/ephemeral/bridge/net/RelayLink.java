package com.qiniao.ephemeral.bridge.net;

import android.os.Handler;

import com.qiniao.ephemeral.bridge.core.Backoff;
import com.qiniao.ephemeral.bridge.core.LinkStatus;

import org.java_websocket.WebSocket;
import org.java_websocket.client.WebSocketClient;
import org.java_websocket.drafts.Draft_6455;
import org.java_websocket.enums.HandshakeState;
import org.java_websocket.exceptions.InvalidHandshakeException;
import org.java_websocket.handshake.ClientHandshake;
import org.java_websocket.handshake.ServerHandshake;

import java.net.URI;
import java.nio.ByteBuffer;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.Random;

/**
 * 一条 WS 腿（平台网关 / AstrBot 适配器），契约 §3。
 *
 * - 纯文本透传由上层做，这里只负责连接/重连/判活与背压；
 * - 入站文本消息限制为 144MiB，出站消息使用有界的小分片队列；
 * - 指数退避 1s→30s（±20%），open 后清零；
 * - 关闭码 4410（被替换）不重连、4401（token 失效）交给上层清 token。
 *
 * 所有状态变更都 post 到主线程，网络回调线程不会直接改 UI 状态。
 */
public final class RelayLink implements PeerLeg {
    public static final long MAX_FRAME_BYTES = WebSocketLimits.MAX_FRAME_BYTES;
    public static final long MAX_QUEUE_BYTES = WebSocketLimits.MAX_PENDING_BYTES;

    public static final int CODE_UNAUTHORIZED = 4401;
    public static final int CODE_REPLACED = 4410;

    private static final int CONNECT_TIMEOUT_MS = 10_000;

    public interface Listener {
        void onStateChanged();

        void onText(String text);

        void onBinaryFrame(int bytes);

        void onFailure(String code);

        /** 收到 4401/4410 这类终态关闭码时回调（上层据此决定清 token / 停止重连）。 */
        void onTerminalClose(int code, String reason);
    }

    private final Handler main;
    private final String leg;
    private final String url;
    private final Map<String, String> headers;
    private final Listener listener;
    private final Random random = new Random();
    private final LinkStatus status = new LinkStatus();

    private volatile RelaySocket socket;
    private volatile OutboundTextQueue outbound;
    private boolean running;
    private int attempt;
    private volatile int generation;
    private int droppedGeneration = -1;
    private Runnable pendingReconnect;

    public RelayLink(Handler main, String leg, String url, Map<String, String> headers,
                     Listener listener) {
        this.main = main;
        this.leg = leg;
        this.url = url;
        this.headers = new HashMap<>(headers);
        this.listener = listener;
        this.status.remote = hostOf(url);
    }

    public String leg() {
        return leg;
    }

    public String url() {
        return url;
    }

    @Override
    public LinkStatus status() {
        return status.copy();
    }

    @Override
    public String target() {
        return url;
    }

    @Override
    public boolean isOpen() {
        RelaySocket ws = socket;
        return status.state.equals(LinkStatus.OPEN) && ws != null && ws.isOpen();
    }

    public void start() {
        main.post(() -> {
            if (running) {
                return;
            }
            running = true;
            attempt = 0;
            status.state = LinkStatus.CONNECTING;
            status.retryInMs = null;
            status.lastError = null;
            notifyState();
            connect();
        });
    }

    /** 主动停止（不再重连）。 */
    public void stop(int code, String reason) {
        main.post(() -> {
            running = false;
            generation++;
            droppedGeneration = -1;
            cancelReconnect();
            cancelOutbound();
            RelaySocket ws = socket;
            socket = null;
            status.state = LinkStatus.CLOSED;
            status.retryInMs = null;
            notifyState();
            if (ws != null) {
                try {
                    ws.close(code, reason);
                } catch (Throwable ignored) {
                    // 已经断了
                }
                main.postDelayed(() -> {
                    try {
                        ws.closeConnection(code, reason);
                    } catch (Throwable ignored) {
                        // ignore
                    }
                }, 300);
            }
        });
    }

    /** 发一条原样文本消息；返回 false 表示被背压/未连接丢弃。 */
    @Override
    public boolean send(String text) {
        OutboundTextQueue sender = outbound;
        return sender != null && isOpen() && sender.send(text);
    }

    private void connect() {
        if (!running) {
            return;
        }
        final int gen = ++generation;
        droppedGeneration = -1;
        status.state = LinkStatus.CONNECTING;
        status.retryInMs = null;
        notifyState();

        RelayDraft draft = new RelayDraft();
        try {
            RelaySocket next = new RelaySocket(gen, URI.create(url), draft, headers);
            RelaySocket previous = socket;
            cancelOutbound();
            socket = next;
            if (previous != null) {
                try {
                    previous.closeConnection(1000, "reconnecting");
                } catch (Throwable ignored) {
                    // ignore
                }
            }
            next.connect();
        } catch (Throwable t) {
            String message = shortReason(reasonOf(t));
            listener.onFailure(message);
            onDropped(gen, message);
        }
    }

    private void onOpened(int gen, RelaySocket ws) {
        if (gen != generation || !running || socket != ws) {
            return;
        }
        attempt = 0;
        status.state = LinkStatus.OPEN;
        status.retryInMs = null;
        status.lastError = null;
        cancelOutbound();
        outbound = new OutboundTextQueue(main, ws);
        notifyState();
    }

    private void onClosed(int gen, RelaySocket ws, int code, String reason) {
        if (gen != generation || !running) {
            return;
        }
        if (code == CODE_REPLACED || code == CODE_UNAUTHORIZED) {
            running = false;
            cancelReconnect();
            if (socket == ws) {
                socket = null;
                cancelOutbound();
            }
            status.state = LinkStatus.CLOSED;
            status.retryInMs = null;
            status.lastError = code == CODE_REPLACED
                    ? "同一 Bot 已有其它接入"
                    : "配对已失效";
            listener.onTerminalClose(code, reason == null ? "" : reason);
            notifyState();
            return;
        }
        onDropped(gen, "连接已断开（" + code + "）");
    }

    private void onSocketError(int gen, RelaySocket ws, RelayDraft draft, Exception error) {
        if (gen != generation || !running) {
            return;
        }
        if (draft.httpStatus == 401) {
            onUnauthorized(gen, ws);
            return;
        }
        String message = shortReason(reasonOf(error));
        listener.onFailure(message);
        onDropped(gen, message);
    }

    private void onUnauthorized(int gen, RelaySocket ws) {
        if (gen != generation || !running) {
            return;
        }
        running = false;
        cancelReconnect();
        if (socket == ws) {
            socket = null;
            cancelOutbound();
        }
        status.state = LinkStatus.CLOSED;
        status.retryInMs = null;
        status.lastError = "配对已失效";
        try {
            ws.closeConnection(1000, "unauthorized");
        } catch (Throwable ignored) {
            // ignore
        }
        listener.onTerminalClose(CODE_UNAUTHORIZED, "HTTP 401");
        notifyState();
    }

    private void onDropped(int gen, String lastError) {
        if (gen != generation || !running || droppedGeneration == gen) {
            return;
        }
        droppedGeneration = gen;
        RelaySocket ws = socket;
        socket = null;
        cancelOutbound();
        if (ws != null) {
            try {
                ws.closeConnection(1001, "connection dropped");
            } catch (Throwable ignored) {
                // ignore
            }
        }
        if (lastError != null) {
            status.lastError = lastError;
        }
        scheduleReconnect();
    }

    private void scheduleReconnect() {
        if (!running) {
            return;
        }
        long delay = Backoff.delayFor(attempt, random);
        attempt = Math.min(attempt + 1, 10);
        status.state = LinkStatus.RETRYING;
        status.retryInMs = delay;
        notifyState();
        cancelReconnect();
        pendingReconnect = () -> {
            pendingReconnect = null;
            if (!running) {
                return;
            }
            status.retryInMs = null;
            connect();
        };
        main.postDelayed(pendingReconnect, delay);
    }

    private void cancelReconnect() {
        if (pendingReconnect != null) {
            main.removeCallbacks(pendingReconnect);
            pendingReconnect = null;
        }
    }

    private void cancelOutbound() {
        OutboundTextQueue sender = outbound;
        outbound = null;
        if (sender != null) {
            sender.cancel();
        }
    }

    private void notifyState() {
        listener.onStateChanged();
    }

    private static String hostOf(String value) {
        try {
            URI uri = URI.create(value);
            String host = uri.getHost();
            int port = uri.getPort();
            if (host == null) {
                return value;
            }
            return port > 0 ? host + ":" + port : host;
        } catch (Throwable t) {
            return value;
        }
    }

    private final class RelaySocket extends WebSocketClient {
        private final int gen;
        private final RelayDraft draft;

        RelaySocket(int gen, URI uri, RelayDraft draft, Map<String, String> requestHeaders) {
            super(uri, draft, requestHeaders, CONNECT_TIMEOUT_MS);
            this.gen = gen;
            this.draft = draft;
            setConnectionLostTimeout(30);
        }

        @Override
        public void onOpen(ServerHandshake handshake) {
            main.post(() -> onOpened(gen, this));
        }

        @Override
        public void onMessage(String text) {
            if (gen != generation) {
                return;
            }
            long bytes = WebSocketLimits.utf8Length(text);
            if (bytes > MAX_FRAME_BYTES) {
                main.post(() -> {
                    if (gen == generation) {
                        listener.onBinaryFrame((int) Math.min(bytes, Integer.MAX_VALUE));
                    }
                });
                return;
            }
            main.post(() -> {
                if (gen == generation && running && socket == this) {
                    listener.onText(text);
                }
            });
        }

        @Override
        public void onMessage(ByteBuffer bytes) {
            if (gen != generation) {
                return;
            }
            int size = bytes.remaining();
            main.post(() -> {
                if (gen == generation && running && socket == this) {
                    listener.onBinaryFrame(size);
                }
            });
        }

        @Override
        public void onClose(int code, String reason, boolean remote) {
            main.post(() -> onClosed(gen, this, code, reason));
        }

        @Override
        public void onError(Exception error) {
            main.post(() -> onSocketError(gen, this, draft, error));
        }
    }

    /** Captures failed HTTP handshake status while preserving Draft_6455's normal validation. */
    private static final class RelayDraft extends Draft_6455 {
        volatile short httpStatus;

        RelayDraft() {
            super(Collections.emptyList(), WebSocketLimits.MAX_FRAME_BYTES);
        }

        @Override
        public HandshakeState acceptHandshakeAsClient(
                ClientHandshake request, ServerHandshake response) throws InvalidHandshakeException {
            httpStatus = response.getHttpStatus();
            return super.acceptHandshakeAsClient(request, response);
        }
    }

    private static String reasonOf(Throwable error) {
        if (error == null) {
            return "连接失败";
        }
        String message = error.getMessage();
        return message == null || message.isEmpty()
                ? error.getClass().getSimpleName()
                : message;
    }

    /** 日志里只留短原因，且不含 URL/token。 */
    private static String shortReason(String message) {
        if (message == null) {
            return "未知错误";
        }
        String value = message.trim();
        if (value.length() > 80) {
            value = value.substring(0, 80);
        }
        return value;
    }
}
