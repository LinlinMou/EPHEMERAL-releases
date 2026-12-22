package com.qiniao.ephemeral;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * 本地 DNS 覆盖通道：只监听 127.0.0.1 的最小 HTTP CONNECT 代理。
 *
 * WebView 通过 ProxyController 只把目标站点的流量交给它；代理在 CONNECT 时把「域名」
 * 换成测速选出的最优 IP 再拨号，TLS 握手仍由 WebView 与源站端到端完成，因此证书校验、
 * SNI、HTTP/2、WebSocket 全都不受影响。其余域名一律走系统解析（等价于 Dns.SYSTEM）。
 */
final class LocalProxy {

    /** 提供当前最优 IP；返回 null 或空串表示不覆盖，直接走系统解析。 */
    interface NodeSource {
        String preferredIp();
    }

    /** 优选节点连续连不上时通知上层（上层会清掉内存里的节点并立刻复测）。 */
    interface NodeFailureListener {
        void onNodeUnusable(String ip);
    }

    /** 连续多少次连不上就认为这个节点已经不适用于当前网络。 */
    private static final int MAX_CONSECUTIVE_FAILURES = 2;

    private static final String CRLF = "\r\n";

    private final ServerSocket server;
    private final Set<String> tunnelHosts;
    private final NodeSource nodeSource;
    private final ExecutorService pool;
    private final Set<Socket> liveSockets = Collections.synchronizedSet(new HashSet<>());

    private final AtomicInteger connections = new AtomicInteger();
    private final AtomicInteger tunnelHits = new AtomicInteger();
    private final AtomicInteger fallbacks = new AtomicInteger();
    private final AtomicInteger failures = new AtomicInteger();
    private final AtomicInteger consecutiveFailures = new AtomicInteger();

    private volatile NodeFailureListener failureListener;
    private volatile boolean running;
    private volatile Thread acceptThread;
    private volatile String lastUsedIp;

    LocalProxy(String[] hosts, NodeSource nodeSource) throws IOException {
        this.nodeSource = nodeSource;
        Set<String> set = new HashSet<>();
        if (hosts != null) {
            for (String host : hosts) {
                if (host != null && !host.isEmpty()) {
                    String lower = host.toLowerCase(Locale.ROOT);
                    set.add(lower);
                    // 站点主域名顺带覆盖 www.，和 ProxyController 的 bypass 列表保持一致
                    if (!lower.startsWith("www.")) {
                        set.add("www." + lower);
                    }
                }
            }
        }
        this.tunnelHosts = Collections.unmodifiableSet(set);

        ServerSocket socket = new ServerSocket();
        socket.setReuseAddress(true);
        // 只绑回环地址：其它 App 连不上，也不会被外部扫描
        socket.bind(new InetSocketAddress(InetAddress.getByName(AccelConfig.LOCAL_PROXY_HOST), 0), 32);
        this.server = socket;

        this.pool = Executors.newCachedThreadPool(runnable -> {
            Thread thread = new Thread(runnable, "qiniao-proxy");
            thread.setDaemon(true);
            return thread;
        });
    }

    int port() {
        return server.getLocalPort();
    }

    void setFailureListener(NodeFailureListener listener) {
        this.failureListener = listener;
    }

    void start() {
        if (running) {
            return;
        }
        running = true;
        Thread thread = new Thread(this::acceptLoop, "qiniao-proxy-accept");
        thread.setDaemon(true);
        acceptThread = thread;
        thread.start();
    }

    void stop() {
        running = false;
        NodeProbe.closeQuietly(server);
        Thread thread = acceptThread;
        if (thread != null) {
            thread.interrupt();
        }
        synchronized (liveSockets) {
            for (Socket socket : liveSockets) {
                NodeProbe.closeQuietly(socket);
            }
            liveSockets.clear();
        }
        pool.shutdownNow();
    }

    int connections() {
        return connections.get();
    }

    int tunnelHits() {
        return tunnelHits.get();
    }

    int fallbacks() {
        return fallbacks.get();
    }

    int failures() {
        return failures.get();
    }

    String lastUsedIp() {
        return lastUsedIp;
    }

    // -------------------------------------------------------------- 连接循环

    private void acceptLoop() {
        int errors = 0;
        while (running) {
            Socket client;
            try {
                client = server.accept();
                errors = 0;
            } catch (Throwable t) {
                if (!running) {
                    break;
                }
                // 偶发 EMFILE 之类不应直接把加速通道废掉：退避重试，连续失败才放弃
                if (++errors >= 20) {
                    running = false;
                    break;
                }
                sleepQuietly(200L);
                continue;
            }
            connections.incrementAndGet();
            liveSockets.add(client);
            try {
                pool.execute(() -> {
                    try {
                        handle(client);
                    } catch (Throwable ignored) {
                        // 单个请求失败绝不影响其它连接
                    } finally {
                        liveSockets.remove(client);
                        NodeProbe.closeQuietly(client);
                    }
                });
            } catch (Throwable t) {
                liveSockets.remove(client);
                NodeProbe.closeQuietly(client);
            }
        }
    }

    private void handle(Socket client) throws IOException {
        client.setTcpNoDelay(true);
        client.setSoTimeout(AccelConfig.PROXY_HEAD_TIMEOUT_MS);
        BufferedInputStream in = new BufferedInputStream(client.getInputStream(), 16 * 1024);
        OutputStream clientOut = client.getOutputStream();

        String head = readHead(in);
        if (head == null || head.isEmpty()) {
            return;
        }
        String[] lines = head.split(CRLF);
        String[] requestLine = lines[0].split(" ");
        if (requestLine.length < 2) {
            writeError(clientOut, "400 Bad Request");
            return;
        }
        String method = requestLine[0].toUpperCase(Locale.ROOT);
        String target = requestLine[1];

        if ("CONNECT".equals(method)) {
            handleConnect(client, clientOut, in, target);
            return;
        }
        handlePlain(client, clientOut, in, lines, method, target);
    }

    // -------------------------------------------------------------- CONNECT

    private void handleConnect(Socket client, OutputStream clientOut,
                               BufferedInputStream clientIn, String target) throws IOException {
        HostPort authority = parseAuthority(target);
        if (authority == null) {
            writeError(clientOut, "400 Bad Request");
            return;
        }
        Socket upstream = dial(authority.host, authority.port);
        if (upstream == null) {
            writeError(clientOut, "502 Bad Gateway");
            return;
        }
        liveSockets.add(upstream);
        try {
            clientOut.write(("HTTP/1.1 200 Connection Established" + CRLF
                    + "Proxy-Agent: QiNiao" + CRLF + CRLF)
                    .getBytes(StandardCharsets.ISO_8859_1));
            clientOut.flush();
            client.setSoTimeout(0);
            upstream.setSoTimeout(0);
            pipeBoth(client, clientIn, clientOut, upstream);
        } finally {
            liveSockets.remove(upstream);
            NodeProbe.closeQuietly(upstream);
        }
    }

    // -------------------------------------------------------------- 明文 HTTP

    private void handlePlain(Socket client, OutputStream clientOut, BufferedInputStream clientIn,
                             String[] lines, String method, String target) throws IOException {
        HostPort origin = parseAbsoluteUrl(target);
        if (origin == null) {
            writeError(clientOut, "400 Bad Request");
            return;
        }
        Socket upstream = dial(origin.host, origin.port);
        if (upstream == null) {
            writeError(clientOut, "502 Bad Gateway");
            return;
        }
        liveSockets.add(upstream);
        try {
            upstream.setSoTimeout(AccelConfig.PROXY_SYSTEM_CONNECT_TIMEOUT_MS * 4);
            StringBuilder request = new StringBuilder();
            request.append(method).append(' ').append(origin.path).append(" HTTP/1.1").append(CRLF);
            boolean hasHost = false;
            for (int i = 1; i < lines.length; i++) {
                String line = lines[i];
                if (line.isEmpty()) {
                    continue;
                }
                String lower = line.toLowerCase(Locale.ROOT);
                if (lower.startsWith("proxy-connection:") || lower.startsWith("connection:")) {
                    continue;
                }
                if (lower.startsWith("host:")) {
                    hasHost = true;
                }
                request.append(line).append(CRLF);
            }
            if (!hasHost) {
                request.append("Host: ").append(origin.host).append(CRLF);
            }
            // 明文请求统一短连接，避免代理端要维护上游 keep-alive 状态机
            request.append("Connection: close").append(CRLF).append(CRLF);
            OutputStream upOut = upstream.getOutputStream();
            upOut.write(request.toString().getBytes(StandardCharsets.ISO_8859_1));
            upOut.flush();

            Thread upload = new Thread(() -> copyStream(clientIn, upOut, upstream), "qiniao-proxy-up");
            upload.setDaemon(true);
            upload.start();
            copyStream(upstream.getInputStream(), clientOut, client);
        } catch (Throwable ignored) {
            // 连接结束就结束
        } finally {
            liveSockets.remove(upstream);
            NodeProbe.closeQuietly(upstream);
        }
    }

    // -------------------------------------------------------------- 拨号

    private Socket dial(String host, int port) {
        if (!running) {
            return null;
        }
        if (isTunnelHost(host)) {
            String ip = nodeSource == null ? null : nodeSource.preferredIp();
            if (ip != null && !ip.isEmpty()) {
                Socket socket = connectLiteral(ip, port,
                        AccelConfig.PROXY_TUNNEL_CONNECT_TIMEOUT_MS);
                if (socket != null) {
                    consecutiveFailures.set(0);
                    lastUsedIp = ip;
                    tunnelHits.incrementAndGet();
                    return socket;
                }
                failures.incrementAndGet();
                // 连续失败说明这个 IP 在当前网络已经不通：通知上层立刻复测并先回退系统解析
                if (consecutiveFailures.incrementAndGet() >= MAX_CONSECUTIVE_FAILURES) {
                    consecutiveFailures.set(0);
                    NodeFailureListener listener = failureListener;
                    if (listener != null) {
                        listener.onNodeUnusable(ip);
                    }
                }
            }
            fallbacks.incrementAndGet();
        }
        try {
            InetAddress[] addresses = InetAddress.getAllByName(host);
            for (InetAddress address : addresses) {
                Socket socket = connectAddress(address, port,
                        AccelConfig.PROXY_SYSTEM_CONNECT_TIMEOUT_MS);
                if (socket != null) {
                    return socket;
                }
            }
        } catch (UnknownHostException | SecurityException e) {
            return null;
        }
        return null;
    }

    private static Socket connectLiteral(String ip, int port, int timeoutMs) {
        try {
            return connectAddress(InetAddress.getByName(ip), port, timeoutMs);
        } catch (Throwable t) {
            return null;
        }
    }

    private static Socket connectAddress(InetAddress address, int port, int timeoutMs) {
        Socket socket = new Socket();
        try {
            socket.setTcpNoDelay(true);
            // 长连接（WebSocket）靠 TCP keepalive 兜住对端静默消失的情况
            socket.setKeepAlive(true);
            socket.connect(new InetSocketAddress(address, port), timeoutMs);
            return socket;
        } catch (Throwable t) {
            NodeProbe.closeQuietly(socket);
            return null;
        }
    }

    private boolean isTunnelHost(String host) {
        return host != null && tunnelHosts.contains(host.toLowerCase(Locale.ROOT));
    }

    // -------------------------------------------------------------- 数据搬运

    private void pipeBoth(Socket client, BufferedInputStream clientIn, OutputStream clientOut,
                          Socket upstream) {
        InputStream upIn;
        OutputStream upOut;
        try {
            upIn = upstream.getInputStream();
            upOut = upstream.getOutputStream();
        } catch (IOException e) {
            return;
        }
        // 上游 → 客户端：结束时半关闭客户端写口（响应发完）
        Thread downstream = new Thread(() -> copyStream(upIn, clientOut, client),
                "qiniao-proxy-down");
        downstream.setDaemon(true);
        downstream.start();

        // 客户端 → 上游：结束时半关闭上游写口（请求发完），不能关客户端，否则响应会被截断
        copyStream(clientIn, upOut, upstream);
        try {
            downstream.join(30_000L);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }

    /**
     * 把 from 里的字节搬到 to，任一方向 EOF/异常就结束。
     * 结束时只对 {@code toSocket}（写入目标）做半关闭，保证反方向还能继续传。
     */
    private static void copyStream(InputStream from, OutputStream to, Socket toSocket) {
        byte[] buffer = new byte[16 * 1024];
        try {
            int read;
            while ((read = from.read(buffer)) > 0) {
                to.write(buffer, 0, read);
                to.flush();
            }
        } catch (Throwable ignored) {
            // 对端关闭 / 超时都按正常结束处理
        } finally {
            shutdownOutput(toSocket);
        }
    }

    private static void shutdownOutput(Socket socket) {
        try {
            if (socket != null && !socket.isOutputShutdown()) {
                socket.shutdownOutput();
            }
        } catch (Throwable ignored) {
            // ignore
        }
    }

    private static void writeError(OutputStream out, String status) {
        try {
            out.write(("HTTP/1.1 " + status + CRLF
                    + "Content-Length: 0" + CRLF
                    + "Proxy-Agent: QiNiao" + CRLF
                    + "Connection: close" + CRLF + CRLF)
                    .getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
        } catch (IOException ignored) {
            // ignore
        }
    }

    private static void sleepQuietly(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    // -------------------------------------------------------------- 解析

    private static final class HostPort {
        final String host;
        final int port;
        final String path;
        final boolean explicitPort;

        HostPort(String host, int port, String path, boolean explicitPort) {
            this.host = host;
            this.port = port;
            this.path = path;
            this.explicitPort = explicitPort;
        }
    }

    private static HostPort parseAuthority(String authority) {
        if (authority == null || authority.isEmpty()) {
            return null;
        }
        String host;
        String portPart;
        if (authority.startsWith("[")) {
            int close = authority.indexOf(']');
            if (close < 0) {
                return null;
            }
            host = authority.substring(1, close);
            portPart = authority.substring(close + 1).replace(":", "");
        } else {
            int colon = authority.lastIndexOf(':');
            if (colon < 0) {
                host = authority;
                portPart = "";
            } else {
                host = authority.substring(0, colon);
                portPart = authority.substring(colon + 1);
            }
        }
        if (host.isEmpty()) {
            return null;
        }
        boolean explicit = !portPart.isEmpty();
        int port = 443;
        if (explicit) {
            try {
                port = Integer.parseInt(portPart);
            } catch (NumberFormatException e) {
                return null;
            }
        }
        return new HostPort(host, port, "/", explicit);
    }

    private static HostPort parseAbsoluteUrl(String url) {
        if (url == null) {
            return null;
        }
        int schemeEnd = url.indexOf("://");
        if (schemeEnd <= 0) {
            return null;
        }
        String scheme = url.substring(0, schemeEnd).toLowerCase(Locale.ROOT);
        String rest = url.substring(schemeEnd + 3);
        int slash = rest.indexOf('/');
        String authority = slash < 0 ? rest : rest.substring(0, slash);
        String path = slash < 0 ? "/" : rest.substring(slash);
        HostPort parsed = parseAuthority(authority);
        if (parsed == null) {
            return null;
        }
        int port = parsed.explicitPort ? parsed.port : ("https".equals(scheme) ? 443 : 80);
        return new HostPort(parsed.host, port, path, parsed.explicitPort);
    }

    /** 读到请求头结束（CRLFCRLF）为止，返回不含终止符的头部文本。 */
    private static String readHead(InputStream in) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream(1024);
        int tail = 0;
        while (true) {
            int b = in.read();
            if (b < 0) {
                return buffer.size() == 0 ? null : buffer.toString("ISO-8859-1");
            }
            buffer.write(b);
            if (buffer.size() > AccelConfig.PROXY_MAX_HEAD_BYTES) {
                throw new IOException("request head too large");
            }
            tail = (tail << 8) | (b & 0xff);
            if (tail == 0x0d0a0d0a) {
                break;
            }
        }
        String head = buffer.toString("ISO-8859-1");
        return head.substring(0, head.length() - 4);
    }
}