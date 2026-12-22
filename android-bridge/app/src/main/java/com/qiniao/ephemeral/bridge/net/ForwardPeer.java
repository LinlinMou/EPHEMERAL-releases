package com.qiniao.ephemeral.bridge.net;

import android.os.Handler;

import com.qiniao.ephemeral.bridge.core.ForwardSettings;
import com.qiniao.ephemeral.bridge.core.LinkStatus;

import org.java_websocket.WebSocket;
import org.java_websocket.drafts.Draft;
import org.java_websocket.drafts.Draft_6455;
import org.java_websocket.exceptions.InvalidDataException;
import org.java_websocket.handshake.ClientHandshake;
import org.java_websocket.handshake.ServerHandshakeBuilder;
import org.java_websocket.server.WebSocketServer;

import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Collections;
import java.util.Iterator;
import java.util.Map;

/**
 * 正向腿：本机监听端口，等对端（MaiBot 这类正向 WS 客户端）连进来（契约 §11.1）。
 *
 * 行为：
 *  - 监听 127.0.0.1（默认）、0.0.0.0（all）或具体网卡 IPv4（v1.4.1）；端口可配；
 *  - 可选 peer_token：握手阶段校验 `Authorization: Bearer` / `Token` / `X-Access-Token` / `?access_token=`，
 *    不匹配直接回 401（不升级）；
 *  - 同一时刻只保留 1 条：新连接把旧连接以 4410 顶掉（与平台网关语义一致）；
 *  - 对端断开后继续监听；
 *  - 纯文本透传由上层做，这里负责连接管理、144MiB 消息上限与有界发送队列。
 *
 * 线程模型：
 *  - Java-WebSocket 的回调运行在它自己的 IO 线程；**只有 onPeerText / onBinaryFrame 在 IO 线程回调**，
 *    实现方必须自己把它投递到单线程转发队列（见 BridgeAgent），绝不能在这里做阻塞 IO；
 *  - 其它事件（监听成功/失败、连入/断开、鉴权拒绝）都由本类 **post 到主线程** 再回调，方便 UI 直接用。
 */
public final class ForwardPeer implements PeerLeg {
    public interface Callback {
        void onListening(int port);

        void onBindFailed(String message);

        void onPeerConnected(String remote, String selfId);

        void onPeerClosed(int code, String reason);

        /** IO 线程回调：实现方必须立刻投递到转发队列，不得阻塞 */
        void onPeerText(String text);

        /** IO 线程回调 */
        void onBinaryFrame(int bytes);

        void onAuthRejected(String remote);

        void onError(String message);
    }

    private static final int CODE_REPLACED = 4410;

    private final Handler main;
    private final String host;
    private final int port;
    private final String peerToken;
    private final Callback callback;
    private final LinkStatus status = new LinkStatus();

    private volatile WebSocket current;
    private volatile OutboundTextQueue outbound;
    private volatile WebSocketServer server;
    private volatile boolean starting;
    /** 端口是否已成功 bind（onStart 之后的 onError 就不再是「绑定失败」） */
    private volatile boolean bound;
    private String selfId;

    public ForwardPeer(Handler main, String host, int port, String peerToken, Callback callback) {
        this.main = main;
        // all → 0.0.0.0、loopback → 127.0.0.1、具体 IPv4 原样（见 ForwardSettings.bindAddress）
        this.host = ForwardSettings.normalizeHost(host);
        this.port = port;
        this.peerToken = peerToken == null ? "" : peerToken;
        this.callback = callback;
        this.status.state = LinkStatus.IDLE;
    }

    @Override
    public String target() {
        return ForwardSettings.describe(host, port);
    }

    @Override
    public LinkStatus status() {
        return status.copy();
    }

    @Override
    public boolean isOpen() {
        WebSocket conn = current;
        return conn != null && conn.isOpen();
    }

    @Override
    public void start() {
        if (starting || server != null) {
            return;
        }
        starting = true;
        status.state = LinkStatus.CONNECTING;
        status.retryInMs = null;
        status.lastError = null;
        // 绑定/启动可能阻塞（DNS/端口），放到后台线程，绝不在主线程做
        Thread binder = new Thread(this::bindAndStart, "qn-forward-bind");
        binder.setDaemon(true);
        binder.start();
    }

    private void bindAndStart() {
        try {
            Listener serverImpl = new Listener(new InetSocketAddress(
                    ForwardSettings.bindAddress(host), port));
            serverImpl.setReuseAddr(true);
            // 30s 无 pong 判死链（与平台腿同口径）
            serverImpl.setConnectionLostTimeout(30);
            server = serverImpl;
            serverImpl.start();
        } catch (Throwable t) {
            starting = false;
            bound = false;
            status.state = LinkStatus.CLOSED;
            status.lastError = "监听失败";
            main.post(() -> callback.onBindFailed(shortReason(t)));
        }
    }

    @Override
    public void stop(int code, String reason) {
        WebSocket conn = current;
        current = null;
        cancelOutbound();
        selfId = null;
        if (conn != null) {
            try {
                conn.close(code, reason);
            } catch (Throwable ignored) {
                // 已经断了
            }
        }
        WebSocketServer running = server;
        server = null;
        starting = false;
        bound = false;
        status.state = LinkStatus.CLOSED;
        status.retryInMs = null;
        status.remote = null;
        if (running != null) {
            // stop(timeout) 会阻塞到 selector 退出，放到后台线程
            Thread stopper = new Thread(() -> {
                try {
                    running.stop(1000);
                } catch (Throwable ignored) {
                    // 已经停了
                }
            }, "qn-forward-stop");
            stopper.setDaemon(true);
            stopper.start();
        }
    }

    @Override
    public boolean send(String text) {
        WebSocket conn = current;
        OutboundTextQueue sender = outbound;
        return conn != null && conn.isOpen() && sender != null
                && sender.isFor(conn) && sender.send(text);
    }

    private void cancelOutbound() {
        OutboundTextQueue sender = outbound;
        outbound = null;
        if (sender != null) {
            sender.cancel();
        }
    }

    // ------------------------------------------------------------ 监听器 --

    private final class Listener extends WebSocketServer {
        Listener(InetSocketAddress address) {
            super(address, Collections.<Draft>singletonList(new Draft_6455(
                    Collections.emptyList(), WebSocketLimits.MAX_FRAME_BYTES)));
        }

        @Override
        public void onStart() {
            starting = false;
            bound = true;
            status.state = LinkStatus.LISTENING;
            status.lastError = null;
            main.post(() -> callback.onListening(port));
        }

        @Override
        public void onOpen(WebSocket conn, ClientHandshake handshake) {
            WebSocket previous = current;
            cancelOutbound();
            outbound = new OutboundTextQueue(main, conn);
            current = conn;
            selfId = header(handshake, "x-self-id");
            status.state = LinkStatus.OPEN;
            status.remote = remoteOf(conn);
            if (previous != null && previous != conn && previous.isOpen()) {
                try {
                    previous.close(CODE_REPLACED, "replaced by newer peer");
                } catch (Throwable ignored) {
                    // ignore
                }
            }
            final String remote = status.remote;
            final String sid = selfId;
            main.post(() -> callback.onPeerConnected(remote, sid));
        }

        @Override
        public void onClose(WebSocket conn, int code, String reason, boolean remote) {
            if (current == conn) {
                current = null;
                selfId = null;
                cancelOutbound();
                if (server != null) {
                    status.state = LinkStatus.LISTENING;
                    status.remote = null;
                } else {
                    status.state = LinkStatus.CLOSED;
                }
            }
            main.post(() -> callback.onPeerClosed(code, reason == null ? "" : reason));
        }

        @Override
        public void onMessage(WebSocket conn, String message) {
            // IO 线程：直接交给上层投递到转发队列（不在这里做任何阻塞操作）
            callback.onPeerText(message);
        }

        @Override
        public void onMessage(WebSocket conn, ByteBuffer message) {
            callback.onBinaryFrame(message.remaining());
        }

        @Override
        public void onError(WebSocket conn, Exception ex) {
            String message = shortReason(ex);
            if (conn == null && !bound) {
                // 端口没起来（被占用 / 无权限 / 地址非法）：这是「监听失败」，不是普通连接错误。
                // Java-WebSocket 在 bind 失败后会自行结束 selector 线程，这里只需把状态收干净。
                starting = false;
                bound = false;
                server = null;
                status.state = LinkStatus.CLOSED;
                status.lastError = message;
                main.post(() -> callback.onBindFailed(message));
                return;
            }
            main.post(() -> callback.onError(message));
        }

        @Override
        public ServerHandshakeBuilder onWebsocketHandshakeReceivedAsServer(
                WebSocket conn, Draft draft, ClientHandshake request) throws InvalidDataException {
            if (!peerToken.isEmpty()) {
                String provided = extractToken(request);
                if (provided == null || !sameSecret(peerToken, provided)) {
                    final String remote = remoteOf(conn);
                    main.post(() -> callback.onAuthRejected(remote));
                    // 不升级连接：Java-WebSocket 会把这条 HTTP 状态回给对端
                    throw new InvalidDataException(401, "Unauthorized");
                }
            }
            return super.onWebsocketHandshakeReceivedAsServer(conn, draft, request);
        }
    }

    // ------------------------------------------------------------ 工具 --

    private static String remoteOf(WebSocket conn) {
        try {
            if (conn.getRemoteSocketAddress() == null) {
                return "unknown";
            }
            return conn.getRemoteSocketAddress().toString();
        } catch (Throwable t) {
            return "unknown";
        }
    }

    private static boolean sameSecret(String expected, String actual) {
        if (actual == null) {
            return false;
        }
        return MessageDigest.isEqual(
                expected.getBytes(StandardCharsets.UTF_8),
                actual.getBytes(StandardCharsets.UTF_8));
    }

    private static String header(ClientHandshake request, String name) {
        try {
            // 1.5.7：iterateHttpFields() 返回的是 header **名字**（TreeMap keys），
            // getFieldValue() 大小写敏感，所以自己按名字不区分大小写地匹配。
            Iterator<String> keys = request.iterateHttpFields();
            while (keys.hasNext()) {
                String key = keys.next();
                if (key != null && key.equalsIgnoreCase(name)) {
                    return request.getFieldValue(key);
                }
            }
        } catch (Throwable ignored) {
            // ignore
        }
        return null;
    }

    /** 握手取 Token：Authorization: Bearer/Token → X-Access-Token → ?access_token= / ?token= */
    static String extractToken(ClientHandshake request) {
        String authorization = header(request, "authorization");
        if (authorization != null) {
            String value = authorization.trim();
            if (value.regionMatches(true, 0, "Bearer ", 0, 7)) {
                return value.substring(7).trim();
            }
            if (value.regionMatches(true, 0, "Token ", 0, 6)) {
                return value.substring(6).trim();
            }
            if (!value.isEmpty() && value.indexOf(' ') < 0) {
                return value; // 裸 token（兼容部分框架）
            }
        }
        String xAccessToken = header(request, "x-access-token");
        if (xAccessToken != null && !xAccessToken.trim().isEmpty()) {
            return xAccessToken.trim();
        }
        String resource = request.getResourceDescriptor();
        int queryAt = resource == null ? -1 : resource.indexOf('?');
        if (queryAt >= 0) {
            String query = resource.substring(queryAt + 1);
            for (String pair : query.split("&")) {
                if (pair.isEmpty()) {
                    continue;
                }
                int eq = pair.indexOf('=');
                String key = decode(eq < 0 ? pair : pair.substring(0, eq));
                if ("access_token".equals(key) || "token".equals(key)) {
                    return eq < 0 ? "" : decode(pair.substring(eq + 1));
                }
            }
        }
        return null;
    }

    private static String decode(String value) {
        try {
            return URLDecoder.decode(value, "UTF-8");
        } catch (Throwable t) {
            return value;
        }
    }

    private static String shortReason(Throwable t) {
        if (t == null) {
            return "未知错误";
        }
        String message = t.getMessage();
        if (message == null || message.isEmpty()) {
            message = t.getClass().getSimpleName();
        }
        return message.length() > 120 ? message.substring(0, 120) : message;
    }
}