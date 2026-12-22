package com.qiniao.ephemeral.bridge.net;

import android.content.Context;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;

import com.qiniao.ephemeral.bridge.BuildConfig;
import com.qiniao.ephemeral.bridge.core.BridgeMode;
import com.qiniao.ephemeral.bridge.core.Counters;
import com.qiniao.ephemeral.bridge.core.ForwardSettings;
import com.qiniao.ephemeral.bridge.core.LinkStatus;
import com.qiniao.ephemeral.bridge.core.LogEntry;
import com.qiniao.ephemeral.bridge.core.ManualConfig;
import com.qiniao.ephemeral.bridge.core.PairCode;
import com.qiniao.ephemeral.bridge.core.ReportPayload;
import com.qiniao.ephemeral.bridge.core.WsUrl;
import com.qiniao.ephemeral.bridge.store.AgentStore;
import com.qiniao.ephemeral.bridge.util.DeviceInfo;

import java.net.URI;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;

/**
 * 桥客户端引擎（进程内单例）：方向（反向/正向）、两条腿的中继、计数器、日志、上报、配对态。
 *
 * 线程模型（v1.1 起明确三分）：
 *  - **主线程**：UI/通知相关的状态（running、日志环形缓冲、配对态、上报节流）；
 *  - **relay 线程**（单线程 HandlerThread）：所有入站帧的转发决策与发送。
 *    Java-WebSocket 客户端回调与正向腿的 onPeerText 都先 post 到这里，按到达顺序串行转发，
 *    绝不在主线程做过字节计算/背压判断，也绝不在 WS 的 IO 线程里做阻塞调用；
 *  - **WS IO 线程**：Java-WebSocket 自己的线程，只负责把字节交出来；OkHttp 仅负责 HTTP 请求。
 *
 * 计数器是唯一被 relay 线程写、主线程读的共享状态，内部同步（见 {@link Counters}）。
 */
public final class BridgeAgent {
    public static final String LEG_PLATFORM = "platform";
    public static final String LEG_PEER = "peer";

    public static final long REPORT_INTERVAL_MS = 5_000L;
    public static final int MAX_LOGS = 200;
    public static final int MAX_REPORT_LOGS = 40;
    public static final int MAX_LOG_CHARS = 200;
    private static final long LOG_THROTTLE_MS = 2_000L;
    private static final long REPORT_DEBOUNCE_MS = 800L;
    /** relay 线程上的上报节流：高频帧不会把主线程刷爆 */
    private static final long RELAY_REPORT_POST_MS = 500L;
    private static final long RELAY_LOG_POST_MS = 1_000L;

    private static volatile BridgeAgent instance;

    private static final UnpairListener EMPTY_UNPAIR_LISTENER = (serverDeleted, message) -> {
        // 无订阅者时什么也不做
    };

    public interface Listener {
        /** 链路状态 / 配对状态 / 计数器变化（UI 重绘 + 通知更新） */
        void onStateChanged();

        /** 新日志（UI 追加） */
        void onLog(LogEntry entry);

        /** 配对失效（4401 / 上报 401 / 用户撤销），UI 应回到配对界面 */
        void onPairingLost(String reason);

        /** 用户主动重新配对，UI 应清空日志区 */
        void onPairingCleared();
    }

    public interface PairCallback {
        void onSuccess();

        void onError(String message);
    }

    /** 撤销配对的结果回调（本地清理一定已执行；serverDeleted 只表示服务端记录是否确认删除）。 */
    public interface UnpairListener {
        void onUnpaired(boolean serverDeleted, String message);
    }

    private final Context appContext;
    private final AgentStore store;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final HandlerThread relayThread;
    private final Handler relay;
    private final List<Listener> listeners = new CopyOnWriteArrayList<>();
    private final ArrayDeque<LogEntry> logs = new ArrayDeque<>();
    private final List<LogEntry> pendingLogs = new ArrayList<>();
    private final Map<String, Long> logThrottle = new HashMap<>();
    private final Counters counters = new Counters();

    private final OkHttpClient httpClient;

    private String token = "";
    private String agentId = "";
    private String botId = "";
    private String base = "";
    private String gatewayUrl = "";
    private String deviceName = "";

    /** 方向与对端设置（主线程写；relay 线程只在 dispatch 里读 peerLink） */
    private String mode = BridgeMode.REVERSE;
    private String peerUrl = AgentStore.DEFAULT_PEER_URL;
    private String listenHost = ForwardSettings.HOST_LOOPBACK;
    private int listenPort = ForwardSettings.DEFAULT_PORT;
    private String peerToken = "";

    /** v1.4.0 直连模式（manual，契约 v89 §2）：enabled 时两条腿完全按手填配置工作 */
    private boolean manualEnabled;
    private String manualPlatformUrl = "";
    private String manualPlatformToken = "";
    private String manualPlatformSelfId = "";
    private String manualPeerUrl = "";
    private String manualPeerToken = "";
    private String manualPeerSelfId = "";
    /** manual 模式下上报被 401 拒绝：停止上报但绝不清配对/不动直连配置 */
    private boolean manualReportDisabled;

    private volatile boolean running;
    private long startedAt;
    private volatile PeerLeg platformLink;
    private volatile PeerLeg peerLink;

    /** 正向：当前连入对端的来源与自报 ID（主线程读写，UI/上报用） */
    private String peerRemote;
    private String peerSelfId;

    private long lastReportAt;
    private int inflightLogCount;
    private int reportFailures;
    private boolean reportLoopScheduled;

    /** relay 线程本地节流状态 */
    private long lastRelayReportPostAt;
    private long lastRelayLogPostAt;

    private final Runnable reportTick = new Runnable() {
        @Override
        public void run() {
            if (!running) {
                reportLoopScheduled = false;
                return;
            }
            reportNow("periodic");
            main.postDelayed(this, REPORT_INTERVAL_MS);
        }
    };

    private BridgeAgent(Context context) {
        this.appContext = context.getApplicationContext();
        this.store = AgentStore.create(this.appContext);
        this.relayThread = new HandlerThread("qn-bridge-relay");
        this.relayThread.start();
        this.relay = new Handler(relayThread.getLooper());
        this.httpClient = new OkHttpClient.Builder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .writeTimeout(20, TimeUnit.SECONDS)
                .build();
        reload();
    }

    public static BridgeAgent get(Context context) {
        BridgeAgent local = instance;
        if (local == null) {
            synchronized (BridgeAgent.class) {
                local = instance;
                if (local == null) {
                    local = new BridgeAgent(context);
                    instance = local;
                }
            }
        }
        return local;
    }

    // ------------------------------------------------------------- 订阅 --

    public void addListener(Listener listener) {
        if (listener != null && !listeners.contains(listener)) {
            listeners.add(listener);
        }
    }

    public void removeListener(Listener listener) {
        listeners.remove(listener);
    }

    // ------------------------------------------------------------- 配置 --

    public AgentStore store() {
        return store;
    }

    public boolean isPaired() {
        return store.isPaired();
    }

    /** 直连模式是否启用（契约 §2 规则 1：启用后完全按手填配置工作）。 */
    public boolean isManualEnabled() {
        return manualEnabled;
    }

    /**
     * 给 UI 的直连状态：**只有 tokenSet 布尔，绝不含明文 token**（契约 §2 规则 2）。
     */
    public ManualConfig.State manualState() {
        ManualConfig config = new ManualConfig();
        config.enabled = manualEnabled;
        config.mode = mode;
        config.platform.url = manualPlatformUrl;
        config.platform.token = manualPlatformToken;
        config.platform.selfId = manualPlatformSelfId;
        config.peer.url = manualPeerUrl;
        config.peer.token = manualPeerToken;
        config.peer.selfId = manualPeerSelfId;
        config.forward.host = listenHost;
        config.forward.port = listenPort;
        config.forward.peerToken = peerToken;
        return config.toState();
    }

    /** 平台腿实际拨号地址：manual 优先，否则用配对网关地址。 */
    public String platformUrl() {
        return manualEnabled && !manualPlatformUrl.isEmpty() ? manualPlatformUrl : gatewayUrl;
    }

    /** 平台腿是否已有地址可拨（manual 时配对信息可以为空，契约 §2）。 */
    public boolean hasPlatformConfig() {
        return manualEnabled ? !manualPlatformUrl.isEmpty() : isPaired();
    }

    /** 能否开始：manual 只看手填配置是否完整；关闭时与 v1.3.x 一致（必须已配对）。 */
    public boolean canStart() {
        if (!manualEnabled) {
            return isPaired();
        }
        if (manualPlatformUrl.isEmpty()) {
            return false;
        }
        return BridgeMode.isForward(mode) || !effectivePeerUrl().isEmpty();
    }

    public boolean isRunning() {
        return running;
    }

    public long startedAt() {
        return startedAt;
    }

    public String botId() {
        return botId;
    }

    public String deviceName() {
        return deviceName;
    }

    public String version() {
        return BuildConfig.VERSION_NAME;
    }

    /** 配对状态是否用了系统安全存储（false = 该校 ROM 上降级为普通私有存储） */
    public boolean isSecureStorage() {
        return store.isEncrypted();
    }

    /** reverse | forward */
    public String mode() {
        return mode;
    }

    public String modeLabel() {
        return BridgeMode.label(mode);
    }

    public String peerUrl() {
        return peerUrl;
    }

    public String listenHost() {
        return listenHost;
    }

    public int listenPort() {
        return listenPort;
    }

    public boolean peerTokenConfigured() {
        return !peerToken.isEmpty();
    }

    public String peerRemote() {
        return peerRemote;
    }

    public String peerSelfId() {
        return peerSelfId;
    }

    /** 上报/展示用的对端目标：反向=上游 URL（manual 优先）；正向=监听地址:端口 */
    public String peerTarget() {
        return BridgeMode.isForward(mode)
                ? ForwardSettings.describe(listenHost, listenPort)
                : effectivePeerUrl();
    }

    /** 对端腿实际拨号地址：manual 优先，否则用配对设置里保存的上游地址。 */
    public String effectivePeerUrl() {
        return manualEnabled && !manualPeerUrl.isEmpty() ? manualPeerUrl : peerUrl;
    }

    public String gatewayHost() {
        String value = platformUrl();
        String host = WsUrl.hostAndPort(value);
        return host.isEmpty() ? value : host;
    }

    public LinkStatus platformStatus() {
        PeerLeg leg = platformLink;
        return leg == null ? new LinkStatus() : leg.status();
    }

    /** 「对端腿」状态：反向=上游连接；正向=监听器/连入的对端 */
    public LinkStatus peerStatus() {
        PeerLeg leg = peerLink;
        return leg == null ? new LinkStatus() : leg.status();
    }

    public Counters counters() {
        return counters.copy();
    }

    public List<LogEntry> logs() {
        return new ArrayList<>(logs);
    }

    public void reload() {
        token = store.getToken();
        agentId = store.getAgentId();
        botId = store.getBotId();
        base = store.getBase();
        gatewayUrl = store.getGatewayUrl();
        deviceName = store.getDeviceName();
        peerUrl = store.getPeerUrl();
        listenHost = store.getListenHost();
        listenPort = store.getListenPort();
        peerToken = store.getPeerToken();

        ManualConfig manual = store.getManual();
        manualEnabled = Boolean.TRUE.equals(manual.enabled);
        manualPlatformUrl = nz(manual.platform.url);
        manualPlatformToken = nz(manual.platform.token);
        manualPlatformSelfId = nz(manual.platform.selfId);
        manualPeerUrl = nz(manual.peer.url);
        manualPeerToken = nz(manual.peer.token);
        manualPeerSelfId = nz(manual.peer.selfId);
        // 契约 §2 规则 1：manual 优先。方向同理——manual.mode 缺省等于现有方向。
        mode = manualEnabled ? BridgeMode.normalize(manual.mode) : store.getMode();
    }

    // ------------------------------------------------------------- 配对 --

    /** 配对码兑换（异步）。成功后由调用方决定是否立刻启动服务。 */
    public void pair(final String rawCode, final String rawBase, final PairCallback callback) {
        final String code = PairCode.clean(rawCode);
        if (!PairCode.isValid(code)) {
            callback.onError("配对码需要 12 位（XXXX-XXXX-XXXX）");
            return;
        }
        final String origin = normalizeBase(rawBase);
        if (origin == null) {
            callback.onError("平台地址需要以 http:// 或 https:// 开头");
            return;
        }
        if (origin.startsWith("http://") && !isLocalHost(origin)) {
            callback.onError("生产环境必须用 https://（明文 http 只在 127.0.0.1 调试时允许）");
            return;
        }
        if (running) {
            stop("重新配对");
        }
        addLog("info", "正在兑换配对码…");
        notifyChanged();
        PairClient.redeem(httpClient, origin, code, "android", BuildConfig.VERSION_NAME, DeviceInfo.name(),
                new PairClient.Callback2() {
                    @Override
                    public void onSuccess(PairClient.Result result) {
                        main.post(() -> {
                            String useBase = result.base == null || result.base.isEmpty() ? origin : result.base;
                            store.savePairing(result.token, result.agentId, result.botId, useBase, result.gatewayUrl);
                            reload();
                            try {
                                // 契约 §8.2：配对成功即把平台腿写进直连配置并启用，然后按 manual 优先重连。
                                applyManualFromPairing();
                            } catch (ManualConfig.InvalidConfig e) {
                                addLog("warn", "配对成功，但直连配置预填失败：" + e.getMessage());
                            }
                            reportFailures = 0;
                            callback.onSuccess();
                            notifyChanged();
                        });
                    }

                    @Override
                    public void onError(String message, int httpStatus) {
                        main.post(() -> {
                            addLog("error", "配对失败：" + message);
                            callback.onError(message);
                            notifyChanged();
                        });
                    }
                });
    }

    /**
     * 契约 §8.2：配对成功（拿到 agent token + bot id）后，把平台腿写进 manual 并**启用直连**：
     * `enabled=true`、`platform={url: gatewayUrl, token: agent token, selfId: botId}`，
     * `mode` 取配对方向，`manual.peer` 保持原值（没配过就空着等接入向导）。
     *
     * 落库后按 manual 优先重连：反向的对端腿在 manual.peer 为空时回退配对的上游地址
     * （{@link #effectivePeerUrl()}），所以链路参数与配对路径等价；关掉直连仍回退到配对配置，
     * 配对信息全部保留。
     *
     * @throws ManualConfig.InvalidConfig 平台腿不合法（正常情况下配对响应已保证 ws(s) 地址）
     */
    public void applyManualFromPairing() {
        if (running) {
            stop("配对成功，应用直连配置");
        }
        ManualConfig next = ManualConfig.pairingPrefill(gatewayUrl, token, botId, mode,
                store.getManual());
        next.validatePairPrefill();
        store.saveManual(next);
        reload();
        manualReportDisabled = false;

        String selfId = effectivePlatformSelfId();
        addLog("info", "配对成功：Bot " + botId + " · 设备 " + deviceName
                + " · 方向" + BridgeMode.label(mode) + "；平台腿已写入直连配置"
                + (selfId.isEmpty() ? "" : "（selfId " + selfId + "）"));
        // 契约 §8.2：重连（此时 manual 优先，链路参数与配对路径等价）
        start();
        notifyChanged();
    }

    /** 清除配对（用户点「重新配对」/ 4401 / 上报 401）。 */
    public void unpair(String reason) {
        stop("配对清除");
        finishLocalUnpair(reason);
    }

    /**
     * 用户主动撤销配对：**先 best-effort 通知服务端删除设备记录**（POST /api/bridge/agent/unpair，
     * Bearer agent token，5s 超时），无论成败都继续执行本地清理（停服务、清安全存储、回配对界面）。
     *
     * 4401 / 上报 401 这类「token 已经失效」的路径不调用本方法（再请求服务端没有意义）。
     */
    public void unpairWithServer(String reason, UnpairListener listener) {
        final String currentToken = token;
        final String currentBase = base;
        final UnpairListener callback = listener == null ? EMPTY_UNPAIR_LISTENER : listener;
        stop("配对清除");
        if (currentToken.isEmpty() || currentBase.isEmpty()) {
            finishLocalUnpair(reason);
            callback.onUnpaired(false, "本地没有配对凭据");
            return;
        }
        addLog("info", "正在通知服务端删除配对记录…");
        PairClient.unpair(httpClient, currentBase, currentToken, new PairClient.UnpairCallback() {
            @Override
            public void onSuccess() {
                main.post(() -> {
                    addLog("info", "已通知服务端删除配对记录");
                    finishLocalUnpair(reason);
                    callback.onUnpaired(true, null);
                });
            }

            @Override
            public void onFailure(String message, int httpStatus) {
                main.post(() -> {
                    addLog("warn", "通知服务端失败（本地仍会解除）：" + message);
                    finishLocalUnpair(reason);
                    callback.onUnpaired(false, message);
                });
            }
        });
    }

    /** 本地清理：清安全存储 → 重载配置 → 通知订阅者清 UI → 记日志。 */
    private void finishLocalUnpair(String reason) {
        store.clearPairing();
        reload();
        for (Listener listener : listeners) {
            try {
                listener.onPairingCleared();
            } catch (Throwable ignored) {
                // 订阅者异常不影响引擎
            }
        }
        addLog("warn", "配对已清除：" + reason);
        notifyChanged();
    }

    // ------------------------------------------------------------- 方向 --

    /**
     * 切换方向（契约 §11.1）。运行中切换只重建「对端腿」，平台腿保持不动。
     * 切到 forward + 监听 0.0.0.0 但没有 peer_token 时拒绝（契约硬要求）。
     */
    public void setMode(String rawMode) {
        String next = BridgeMode.normalize(rawMode);
        if (next.equals(mode)) {
            notifyChanged();
            return;
        }
        if (BridgeMode.isForward(next) && ForwardSettings.tokenRequired(listenHost) && peerToken.isEmpty()) {
            throw new IllegalArgumentException("监听 0.0.0.0 时必须先设置对端 Token");
        }
        store.saveMode(next);
        store.saveManualMode(next);
        mode = next;
        addLog("info", "方向已切换为" + BridgeMode.label(next) + "（对端 " + peerTarget() + "）");
        if (running) {
            restartPeerLeg("方向切换");
        }
        notifyChanged();
    }

    /** 反向：保存上游地址；运行中立即重连对端腿。 */
    public void setPeerUrl(String rawUrl) {
        String value = rawUrl == null ? "" : rawUrl.trim();
        validateWsUrl(value);
        store.savePeerUrl(value);
        peerUrl = value;
        addLog("info", "上游地址已更新：" + value);
        if (running && !BridgeMode.isForward(mode)) {
            restartPeerLeg("上游地址变更");
        }
        notifyChanged();
    }

    /** 正向：保存监听地址/端口/对端 Token；运行中立即重建监听。
     *  rawHost 支持 `127.0.0.1` / `localhost` / `0.0.0.0` / `all` / 具体 IPv4（v1.4.1）。
     *  rawToken 为 null 表示「保持已保存的 Token 不变」（UI 输入框留空时）。 */
    public void setForwardConfig(String rawHost, String rawPort, String rawToken) {
        if (!ForwardSettings.isValidListenHost(rawHost)) {
            throw new IllegalArgumentException(
                    "监听地址只支持 127.0.0.1、0.0.0.0/all 或本机具体 IPv4（例如 192.168.1.5）");
        }
        String host = ForwardSettings.normalizeHost(rawHost);
        int port = ForwardSettings.parsePort(rawPort);
        String candidate = rawToken == null ? peerToken : rawToken;
        String token = ForwardSettings.validateTokenForHost(host, candidate);
        store.saveForward(host, port, token);
        listenHost = host;
        listenPort = port;
        peerToken = token;
        addLog("info", "正向监听设置已更新：" + ForwardSettings.describe(host, port)
                + (token.isEmpty() ? "（无对端 Token）" : "（已设对端 Token）"));
        if (running && BridgeMode.isForward(mode)) {
            restartPeerLeg("监听设置变更");
        }
        notifyChanged();
    }

    // --------------------------------------------------------- 直连模式 --

    /**
     * 应用直连配置（契约 §2 / §3 / §4）：补丁里 `null` 字段 = 保持原值，空串 = 清除。
     * 深链 `direct` 也走这一条内部路径（校验、日志、重连行为完全一致）。
     *
     * @return 生效后的完整配置（含 token，仅引擎内部使用；UI 走 {@link #manualState()}）
     * @throws ManualConfig.InvalidConfig 校验失败（带契约错误码）
     */
    public ManualConfig applyManual(ManualConfig patch) {
        if (patch == null) {
            throw new ManualConfig.InvalidConfig(ManualConfig.ERR_MODE, "直连配置为空");
        }
        if (patch.mode != null && !BridgeMode.isKnown(patch.mode)) {
            throw new ManualConfig.InvalidConfig(ManualConfig.ERR_MODE, "方向只能是 reverse 或 forward");
        }
        ManualConfig next = store.getManual().merge(patch);
        boolean forwardChanged = patch.forward.changed();
        if (forwardChanged) {
            int port = next.forward.port == null ? listenPort : next.forward.port;
            if (port < 1 || port > 65535) {
                throw new ManualConfig.InvalidConfig(ManualConfig.ERR_PORT, "端口必须是 1–65535 的整数");
            }
            next.forward.port = port;
            if (!ForwardSettings.isValidListenHost(next.forward.host)) {
                throw new ManualConfig.InvalidConfig(ManualConfig.ERR_LISTEN_HOST,
                        "监听地址只支持 127.0.0.1、0.0.0.0/all 或本机具体 IPv4（例如 192.168.1.5）");
            }
            next.forward.host = ForwardSettings.normalizeHost(next.forward.host);
            next.forward.peerToken = ForwardSettings.normalizeToken(next.forward.peerToken);
        }
        next.validate();

        if (running) {
            stop("直连配置变更");
        }
        store.saveManual(next);
        if (forwardChanged) {
            store.saveForward(next.forward.host, next.forward.port, next.forward.peerToken);
        }
        reload();
        manualReportDisabled = false;

        if (manualEnabled) {
            String selfId = effectivePlatformSelfId();
            addLog("info", "直连配置已启用：平台 " + shownUrl(manualPlatformUrl)
                    + (selfId.isEmpty() ? "" : "（selfId " + selfId + "）")
                    + " / 对端 " + peerTarget()
                    + (manualPlatformToken.isEmpty() ? "" : " · 平台 Token 已设置")
                    + (manualPeerToken.isEmpty() ? "" : " · 对端 Token 已设置"));
            // 契约 §2 规则 5：应用 hand 填配置后立即重连
            start();
        } else {
            addLog("info", "直连模式已关闭，回到配对模式");
        }
        notifyChanged();
        return next;
    }

    /** 清除手填配置、enabled=false、断开并回到配对态（契约 §4 `bridge:clear-manual`）。 */
    public void clearManual() {
        if (running) {
            stop("清除直连配置");
        }
        store.clearManual();
        reload();
        manualReportDisabled = false;
        addLog("info", "直连配置已清除，回到配对模式");
        notifyChanged();
    }

    /**
     * 深链 `qiniao-bridge://direct` 入口：与 {@link #applyManual(ManualConfig)} 同一条内部路径，
     * 成功后补一行**不含 token** 的日志（契约 §3）。
     */
    public void applyManualFromDeepLink(ManualConfig patch) {
        applyManual(patch);
        String selfId = effectivePlatformSelfId();
        String peerLine = BridgeMode.isForward(mode)
                ? ForwardSettings.describe(listenHost, listenPort)
                : shownUrl(effectivePeerUrl());
        addLog("info", "已按深链应用直连配置：平台 " + shownUrl(manualPlatformUrl)
                + (selfId.isEmpty() ? "" : "（selfId " + selfId + "）") + " / 对端 " + peerLine);
        notifyChanged();
    }

    private static String shownUrl(String value) {
        return value == null || value.isEmpty() ? "（未填写）" : value;
    }

    // ------------------------------------------------------------- 中继 --

    public boolean start() {
        if (running) {
            return true;
        }
        reload();
        if (!canStart()) {
            if (manualEnabled) {
                addLog("warn", "直连配置不完整（需要平台地址"
                        + (BridgeMode.isForward(mode) ? "" : "与对端地址") + "），无法开始");
            } else {
                addLog("warn", "尚未配对，无法开始");
            }
            notifyChanged();
            return false;
        }
        running = true;
        startedAt = System.currentTimeMillis();
        reportFailures = 0;
        manualReportDisabled = false;
        counters.reset();
        reportLoopScheduled = false;
        peerRemote = null;
        peerSelfId = null;

        platformLink = new RelayLink(main, LEG_PLATFORM, platformUrl(), platformHeaders(),
                new LegListener(LEG_PLATFORM));
        peerLink = createPeerLeg();

        addLog("info", "开始中继" + (manualEnabled ? "（直连模式）" : "") + " · 方向"
                + BridgeMode.label(mode) + " · 对端 " + peerTarget());
        platformLink.start();
        PeerLeg peer = peerLink;
        if (peer != null) {
            peer.start();
        }
        scheduleReportLoop();
        reportNow("start");
        notifyChanged();
        return true;
    }

    /**
     * 平台腿握手头（契约 §2.2）：`Authorization: Bearer <token>` 与 `X-Self-ID` 都只在有值时才发。
     *
     * manual 关闭时与 v1.3.x 逐字一致（配对后 token/botId 必有值）。
     */
    private Map<String, String> platformHeaders() {
        Map<String, String> headers = new HashMap<>();
        String bearer = manualEnabled ? manualPlatformToken : token;
        String selfId = manualEnabled ? effectivePlatformSelfId() : botId;
        if (!bearer.isEmpty()) {
            headers.put("Authorization", "Bearer " + bearer);
        }
        if (!selfId.isEmpty()) {
            headers.put("X-Self-ID", selfId);
        }
        headers.put("X-Client-Role", "Universal");
        return headers;
    }

    /** 平台腿 X-Self-ID：manual.platform.selfId → 配对 botId → 空（不发该头）。 */
    private String effectivePlatformSelfId() {
        return manualPlatformSelfId.isEmpty() ? botId : manualPlatformSelfId;
    }

    public void stop(String reason) {
        if (!running) {
            notifyChanged();
            return;
        }
        running = false;
        reportLoopScheduled = false;
        main.removeCallbacks(reportTick);
        PeerLeg platform = platformLink;
        PeerLeg peer = peerLink;
        platformLink = null;
        peerLink = null;
        peerRemote = null;
        peerSelfId = null;
        if (platform != null) {
            platform.stop(1000, "client stop");
        }
        if (peer != null) {
            peer.stop(1000, "client stop");
        }
        reportNow("stop");
        addLog("info", "已停止中继（" + reason + "）");
        notifyChanged();
    }

    private PeerLeg createPeerLeg() {
        if (BridgeMode.isForward(mode)) {
            // 正向：监听语义不变（manual 的 forward 段与这套监听参数同源）
            return new ForwardPeer(main, listenHost, listenPort, peerToken, new ForwardCallbacks());
        }
        Map<String, String> headers = new HashMap<>();
        String selfId = manualEnabled ? effectivePeerSelfId() : botId;
        if (!selfId.isEmpty()) {
            headers.put("X-Self-ID", selfId);
        }
        if (manualEnabled && !manualPeerToken.isEmpty()) {
            headers.put("Authorization", "Bearer " + manualPeerToken);
        }
        headers.put("X-Client-Role", "Universal");
        return new RelayLink(main, LEG_PEER, effectivePeerUrl(), headers, new LegListener(LEG_PEER));
    }

    /** 对端腿 X-Self-ID：manual.peer.selfId → manual.platform.selfId → 配对 botId → 空（不发该头）。 */
    private String effectivePeerSelfId() {
        if (!manualPeerSelfId.isEmpty()) {
            return manualPeerSelfId;
        }
        if (!manualPlatformSelfId.isEmpty()) {
            return manualPlatformSelfId;
        }
        return botId;
    }

    /** 只重建对端腿（方向切换 / 地址或监听参数变更）；平台腿不受影响。 */
    private void restartPeerLeg(String reason) {
        PeerLeg old = peerLink;
        peerLink = null;
        peerRemote = null;
        peerSelfId = null;
        if (old != null) {
            old.stop(1000, reason);
        }
        if (!running) {
            return;
        }
        PeerLeg next = createPeerLeg();
        peerLink = next;
        if (next != null) {
            next.start();
        }
        addLog("info", "对端腿已按新设置重建：" + peerTarget());
        notifyChanged();
    }

    // ------------------------------------------------------------- 转发 --

    /** 只在 relay 线程执行：入站帧 → 目标腿。 */
    private void dispatch(String from, String text) {
        if (text == null) {
            return;
        }
        long bytes = utf8Length(text);
        if (bytes > RelayLink.MAX_FRAME_BYTES) {
            counters.addDropped();
            logThrottledAsync("oversize", "warn", "单帧超过 144MiB，已丢弃");
            return;
        }
        PeerLeg platform = platformLink;
        PeerLeg peer = peerLink;

        if (LEG_PLATFORM.equals(from)) {
            // 平台 → 对端
            if (peer == null || !peer.isOpen()) {
                counters.addDropped();
                logThrottledAsync("no-peer", "warn", "对端未连接，帧被丢弃");
                return;
            }
            if (peer.send(text)) {
                counters.addToPeer(bytes);
                requestReportPost();
            } else {
                counters.addDropped();
                logThrottledAsync("backpressure-peer", "warn", "对端发送积压过多，帧被丢弃");
            }
            return;
        }

        // 对端 → 平台
        if (platform == null || !platform.isOpen()) {
            counters.addDropped();
            logThrottledAsync("no-platform", "warn", "平台腿未连接，帧被丢弃");
            return;
        }
        if (platform.send(text)) {
            counters.addFromPeer(bytes);
            requestReportPost();
        } else {
            counters.addDropped();
            logThrottledAsync("backpressure-platform", "warn", "平台腿发送积压过多，帧被丢弃");
        }
    }

    /** relay 线程 → 主线程：高频帧不要每次都触发上报，500ms 一次足够。 */
    private void requestReportPost() {
        long now = System.currentTimeMillis();
        if (now - lastRelayReportPostAt < RELAY_REPORT_POST_MS) {
            return;
        }
        lastRelayReportPostAt = now;
        main.post(this::scheduleImmediateReport);
    }

    // ------------------------------------------------------------- 上报 --

    private void scheduleReportLoop() {
        if (reportLoopScheduled) {
            return;
        }
        reportLoopScheduled = true;
        main.removeCallbacks(reportTick);
        main.postDelayed(reportTick, REPORT_INTERVAL_MS);
    }

    private void scheduleImmediateReport() {
        if (!running) {
            return;
        }
        if (System.currentTimeMillis() - lastReportAt < REPORT_DEBOUNCE_MS) {
            return;
        }
        reportNow("change");
    }

    private void reportNow(String trigger) {
        String currentToken;
        String currentBase;
        if (manualEnabled) {
            // 契约 §2 规则 3：能推导 base + 有 platform.token + 有 platform.selfId 才上报，
            // 任一缺失就静默跳过（不报错、不影响连接）。
            if (manualReportDisabled || manualPlatformToken.isEmpty() || manualPlatformSelfId.isEmpty()) {
                return;
            }
            currentBase = WsUrl.reportBase(manualPlatformUrl);
            currentToken = manualPlatformToken;
            if (currentBase.isEmpty()) {
                return;
            }
        } else {
            currentBase = base;
            currentToken = token;
            if (currentToken.isEmpty() || currentBase.isEmpty()) {
                return;
            }
        }
        long now = System.currentTimeMillis();
        if (now - lastReportAt < REPORT_DEBOUNCE_MS) {
            return;
        }
        lastReportAt = now;
        String json = ReportPayload.build(buildReportData());
        ReportClient.report(httpClient, currentBase, currentToken, json, new ReportClient.Callback2() {
            @Override
            public void onSuccess() {
                main.post(() -> {
                    reportFailures = 0;
                    int drop = Math.min(inflightLogCount, pendingLogs.size());
                    if (drop > 0) {
                        pendingLogs.subList(0, drop).clear();
                    }
                    inflightLogCount = 0;
                });
            }

            @Override
            public void onUnauthorized() {
                main.post(() -> {
                    if (manualEnabled) {
                        // 直连模式的 token 是用户手填的：只停上报，绝不清配对/不动配置
                        manualReportDisabled = true;
                        logThrottled("report-401", "warn", "状态上报被拒绝（401），已停止上报（不影响中继）");
                        return;
                    }
                    unpair("配对已失效（token 已被撤销）");
                });
            }

            @Override
            public void onError(String message) {
                main.post(() -> {
                    inflightLogCount = 0;
                    reportFailures++;
                    if (reportFailures == 1 || reportFailures % 12 == 0) {
                        logThrottled("report-error", "warn", "状态上报失败：" + message);
                    }
                });
            }
        });
    }

    private ReportPayload.Data buildReportData() {
        ReportPayload.Data data = new ReportPayload.Data();
        data.version = BuildConfig.VERSION_NAME;
        data.platform = "android";
        data.deviceName = deviceName;
        data.mode = mode;
        data.target = peerTarget();
        data.peerRemote = peerRemote;
        data.peerSelfId = peerSelfId;
        data.startedAt = startedAt;

        Counters snapshot = counters.copy();
        data.fromPeerFrames = snapshot.fromPeerFrames();
        data.fromPeerBytes = snapshot.fromPeerBytes();
        data.toPeerFrames = snapshot.toPeerFrames();
        data.toPeerBytes = snapshot.toPeerBytes();
        data.dropped = snapshot.dropped();
        data.errors = snapshot.errors();

        data.platformLink = platformLinkInfo();
        data.peerLink = peerLinkInfo();

        int count = Math.min(MAX_REPORT_LOGS, pendingLogs.size());
        data.logs = new ArrayList<>(pendingLogs.subList(0, count));
        inflightLogCount = count;
        return data;
    }

    private ReportPayload.LinkInfo platformLinkInfo() {
        ReportPayload.LinkInfo info = new ReportPayload.LinkInfo();
        PeerLeg leg = platformLink;
        LinkStatus status = leg == null ? new LinkStatus() : leg.status();
        info.state = status.state;
        info.retryInMs = status.retryInMs;
        info.lastError = status.lastError;
        info.remote = gatewayHost();
        info.target = null;
        return info;
    }

    private ReportPayload.LinkInfo peerLinkInfo() {
        ReportPayload.LinkInfo info = new ReportPayload.LinkInfo();
        PeerLeg leg = peerLink;
        LinkStatus status = leg == null ? new LinkStatus() : leg.status();
        info.state = status.state;
        info.retryInMs = status.retryInMs;
        info.lastError = status.lastError;
        // 反向：对端是拨出去的 AstrBot（没有 remote 语义）；正向：连入者的 remoteAddress
        info.remote = BridgeMode.isForward(mode) ? status.remote : null;
        info.target = peerTarget();
        return info;
    }

    // ------------------------------------------------------------- 日志 --

    public void addLog(String level, String message) {
        LogEntry entry = new LogEntry(System.currentTimeMillis(), level, truncate(message, MAX_LOG_CHARS));
        logs.addLast(entry);
        while (logs.size() > MAX_LOGS) {
            logs.removeFirst();
        }
        pendingLogs.add(entry);
        if (pendingLogs.size() > MAX_REPORT_LOGS * 4) {
            pendingLogs.subList(0, pendingLogs.size() - MAX_REPORT_LOGS * 4).clear();
        }
        for (Listener listener : listeners) {
            try {
                listener.onLog(entry);
            } catch (Throwable ignored) {
                // ignore
            }
        }
    }

    /** 主线程调用（带节流）。 */
    private void logThrottled(String key, String level, String message) {
        long now = System.currentTimeMillis();
        Long last = logThrottle.get(key);
        if (last != null && now - last < LOG_THROTTLE_MS) {
            return;
        }
        logThrottle.put(key, now);
        addLog(level, message);
    }

    /** relay 线程调用：先做线程内节流，再投递到主线程（日志环只由主线程写）。 */
    private void logThrottledAsync(String key, String level, String message) {
        long now = System.currentTimeMillis();
        if (now - lastRelayLogPostAt < RELAY_LOG_POST_MS) {
            return;
        }
        lastRelayLogPostAt = now;
        main.post(() -> logThrottled(key, level, message));
    }

    private void notifyChanged() {
        for (Listener listener : listeners) {
            try {
                listener.onStateChanged();
            } catch (Throwable ignored) {
                // ignore
            }
        }
    }

    // ------------------------------------------------------------- 腿事件 --

    /** 反向/平台腿（Java-WebSocket RelayLink）的回调（已在主线程）。 */
    private final class LegListener implements RelayLink.Listener {
        private final String leg;

        LegListener(String leg) {
            this.leg = leg;
        }

        @Override
        public void onStateChanged() {
            notifyChanged();
            scheduleImmediateReport();
        }

        @Override
        public void onText(String text) {
            // Java-WebSocket 回调 → 单线程转发队列（不在主线程做字节计算/发送）
            relay.post(() -> dispatch(leg, text));
        }

        @Override
        public void onBinaryFrame(int bytes) {
            counters.addDropped();
            logThrottled("binary:" + leg, "warn", "收到二进制帧，已丢弃（本桥接只透传文本帧）");
        }

        @Override
        public void onFailure(String code) {
            counters.addError();
            logThrottled("failure:" + leg, "warn", legLabel(leg) + "连接失败：" + code);
        }

        @Override
        public void onTerminalClose(int code, String reason) {
            if (code == RelayLink.CODE_REPLACED) {
                addLog("warn", "同一 Bot 已有其它接入（桥页面或另一个客户端），已停止中继");
                stop("连接被替换");
            } else if (code == RelayLink.CODE_UNAUTHORIZED) {
                if (manualEnabled) {
                    // 直连模式的 token 是手填的：不清配对、不动配置，只停中继并给出明确提示
                    addLog("error", legLabel(leg) + "拒绝了直连 Token（401），已停止中继");
                    stop(legLabel(leg) + "鉴权失败");
                    return;
                }
                addLog("warn", "配对已失效，请重新配对");
                unpair("配对已失效，请重新配对");
            }
        }
    }

    /** 正向腿（Java-WebSocket 服务端）的回调：除 onPeerText/onBinaryFrame 外都在主线程。 */
    private final class ForwardCallbacks implements ForwardPeer.Callback {
        @Override
        public void onListening(int port) {
            addLog("info", "正向监听已启动：" + ForwardSettings.describe(listenHost, port) + "，等待对端连入");
            notifyChanged();
            scheduleImmediateReport();
        }

        @Override
        public void onBindFailed(String message) {
            counters.addError();
            addLog("error", "监听 " + ForwardSettings.describe(listenHost, listenPort) + " 失败：" + message);
            notifyChanged();
            stop("监听失败");
        }

        @Override
        public void onPeerConnected(String remote, String selfId) {
            peerRemote = remote;
            peerSelfId = selfId;
            addLog("info", "对端已连入（" + remote
                    + (selfId == null || selfId.isEmpty() ? "" : " · X-Self-ID=" + selfId) + "）");
            notifyChanged();
            scheduleImmediateReport();
        }

        @Override
        public void onPeerClosed(int code, String reason) {
            peerRemote = null;
            peerSelfId = null;
            addLog("warn", "对端断开（" + code + "），继续监听");
            notifyChanged();
            scheduleImmediateReport();
        }

        @Override
        public void onPeerText(String text) {
            // Java-WebSocket IO 线程 → 单线程转发队列
            relay.post(() -> dispatch(LEG_PEER, text));
        }

        @Override
        public void onBinaryFrame(int bytes) {
            counters.addDropped();
            logThrottledAsync("binary:peer", "warn", "收到二进制帧，已丢弃（本桥接只透传文本帧）");
        }

        @Override
        public void onAuthRejected(String remote) {
            counters.addError();
            logThrottled("peer-auth", "warn", "对端握手被拒：Token 不匹配（" + remote + "）");
        }

        @Override
        public void onError(String message) {
            counters.addError();
            logThrottled("peer-error", "warn", "监听器错误：" + message);
        }
    }

    private static String legLabel(String leg) {
        return LEG_PLATFORM.equals(leg) ? "平台腿" : "对端腿";
    }

    // ------------------------------------------------------------- 工具 --

    private static String nz(String value) {
        return value == null ? "" : value;
    }

    private static void validateWsUrl(String value) {
        if (!value.startsWith("ws://") && !value.startsWith("wss://")) {
            throw new IllegalArgumentException("地址需要以 ws:// 或 wss:// 开头");
        }
        try {
            URI uri = URI.create(value);
            if (uri.getHost() == null) {
                throw new IllegalArgumentException("地址缺少主机名");
            }
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("地址格式不正确");
        }
    }

    private static String normalizeBase(String raw) {
        String value = raw == null ? "" : raw.trim();
        while (value.endsWith("/")) {
            value = value.substring(0, value.length() - 1);
        }
        if (!value.startsWith("http://") && !value.startsWith("https://")) {
            return null;
        }
        try {
            URI uri = URI.create(value);
            if (uri.getHost() == null) {
                return null;
            }
        } catch (IllegalArgumentException e) {
            return null;
        }
        return value;
    }

    private static boolean isLocalHost(String origin) {
        try {
            String host = URI.create(origin).getHost();
            if (host == null) {
                return false;
            }
            return host.equals("127.0.0.1") || host.equals("localhost") || host.equals("::1")
                    || host.startsWith("10.") || host.startsWith("192.168.")
                    || host.startsWith("169.254.");
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    private static String truncate(String value, int max) {
        if (value == null) {
            return "";
        }
        return value.length() <= max ? value : value.substring(0, max - 1) + "…";
    }

    private static long utf8Length(String text) {
        long len = 0;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c < 0x80) {
                len += 1;
            } else if (c < 0x800) {
                len += 2;
            } else if (Character.isHighSurrogate(c)) {
                len += 4;
                i++;
            } else {
                len += 3;
            }
        }
        return len;
    }
}