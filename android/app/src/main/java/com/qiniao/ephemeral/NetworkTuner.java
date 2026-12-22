package com.qiniao.ephemeral;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.WebView;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 测速选优的总调度（应用级单例，随进程存活）。
 *
 * 职责边界：
 *   - 决定「什么时候测」：冷启动（缓存过期/首次/网络变化）、网络切换、每隔 1 小时；
 *   - 决定「换不换」：{@link NodePolicy}，差距不大就不动；
 *   - 产出只有一个字符串：当前最优 IP，交给 {@link LocalProxy} 的 NodeSource；
 *   - 代理/DNS 覆盖的安装与测速完全解耦，onResolveHostname 之类的回调里不会有任何网络请求。
 *
 * 线程约定：所有对外的 setter/scan 入口都在主线程调用，测速本身跑在专用 IO 线程。
 */
final class NetworkTuner {

    private static final String TAG = "QiNiaoAccel";

    /** 代理覆盖最多试两次：构造完 WebView 立刻装一次，首屏结束再兜底一次。 */
    private static final int MAX_OVERRIDE_ATTEMPTS = 2;

    interface Callback {
        void onScanFinished(NodePolicy.Pick pick, NodeScanner.Outcome outcome);
    }

    /**
     * 测速进度（v76）：给「进入前读条」实时显示最低延迟用。
     * 回调保证在**主线程**触发（runScan 在 IO 线程，转发时 post 到 main）。
     */
    interface ScanProgress {
        /**
         * @param completed  已拿到的探测结果数（含失败）
         * @param requested  本轮请求探测的节点总数
         * @param bestTtfbMs 目前最低 TTFB（毫秒）；<= 0 表示还没有成功样本
         */
        void onProgress(int completed, int requested, int bestTtfbMs);
    }

    /** 后台复测发现换了节点时通知 UI（可选）。 */
    interface SwitchListener {
        void onNodeSwitched(String from, String to);
    }

    private static volatile NetworkTuner instance;

    private final Context app;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "qiniao-accel");
        thread.setDaemon(true);
        return thread;
    });

    private volatile NodeStore store;
    private volatile NodeCatalog catalog;
    private volatile LocalProxy proxy;
    private volatile NetworkWatcher watcher;

    private volatile String nodeIp;
    private volatile boolean started;
    private volatile boolean scanning;
    private volatile boolean scanStartup;
    private volatile int overrideAttempts;
    private volatile boolean overrideRequested;
    private volatile boolean overrideInstalled;
    private volatile boolean reloadAfterOverride;
    private volatile boolean foreground;

    private volatile long lastScanAt;
    private volatile long lastAttemptAt;
    private volatile int lastElapsedMs = -1;
    private volatile int lastProbed;
    private volatile int lastReachable;
    private volatile boolean lastTimedOut;
    private volatile String lastPickReason = "";
    private volatile String lastError;

    private final List<Callback> pendingCallbacks = new ArrayList<>();
    /** 本轮测速的进度监听（仅 UI 用；扫描跳过/结束都会清空，避免泄露 Activity）。 */
    private volatile ScanProgress scanProgress;
    private SwitchListener switchListener;
    private Object switchListenerOwner;

    /**
     * 复查节奏：每 10 分钟看一次缓存是否过期（真正过期条件是 1 小时）。
     * 定时器周期必须明显小于 TTL —— 否则「定时器按 begin() 起算、bestAt 晚几秒写入」
     * 会让第一次复查恰好差几秒不满足，进而退化成 2 小时才测一次。
     */
    private final Runnable periodicCheck = new Runnable() {
        @Override
        public void run() {
            if (foreground && !scanning && needsScan()) {
                Log.i(TAG, "periodic re-check: cache expired or network changed");
                scan(false, true, null);
            }
            main.removeCallbacks(this);
            main.postDelayed(this, Math.max(60_000L, AccelConfig.PERIODIC_CHECK_MS / 6));
        }
    };

    static NetworkTuner get(Context context) {
        NetworkTuner local = instance;
        if (local == null) {
            synchronized (NetworkTuner.class) {
                local = instance;
                if (local == null) {
                    local = new NetworkTuner(context.getApplicationContext());
                    instance = local;
                }
            }
        }
        return local;
    }

    private NetworkTuner(Context app) {
        this.app = app;
    }

    // ------------------------------------------------------------ 生命周期

    /** 应用启动时调用（幂等）：拉起本地代理、恢复缓存、开始监听网络。 */
    void begin() {
        runOnMain(() -> {
            if (started) {
                return;
            }
            started = true;
            store = new NodeStore(app);
            catalog = new NodeCatalog(app);
            if (!store.enabled()) {
                lastError = "disabled";
                Log.i(TAG, "accel disabled by preference");
                return;
            }
            try {
                LocalProxy local = new LocalProxy(Config.TUNNEL_HOSTS, () -> nodeIp);
                local.setFailureListener(this::onNodeUnusable);
                local.start();
                proxy = local;
            } catch (Throwable t) {
                proxy = null;
                lastError = "proxy-start-failed";
                Log.w(TAG, "start local proxy failed", t);
                return;
            }
            nodeIp = store.bestIp();
            lastScanAt = store.bestAt();
            watcher = new NetworkWatcher(app, type -> {
                Log.i(TAG, "network changed → " + type);
                // 后台换网时不测（省电），回前台时由 onForeground() 补一次
                if (foreground) {
                    scan(false, true, null);
                }
            });
            watcher.start();
            main.removeCallbacks(periodicCheck);
            main.postDelayed(periodicCheck, AccelConfig.PERIODIC_CHECK_MS);
            Log.i(TAG, "tuner ready, proxyPort=" + proxy.port()
                    + ", cachedNode=" + (nodeIp == null ? "none" : nodeIp));
        });
    }

    /** 冷启动是否需要先在进入页面前测速（读条）。 */
    boolean needsScan() {
        if (store == null || proxy == null) {
            return false;
        }
        long now = System.currentTimeMillis();
        if (lastAttemptAt > 0 && now - lastAttemptAt < AccelConfig.MIN_SCAN_INTERVAL_MS) {
            return false;
        }
        String best = store.bestIp();
        if (best == null) {
            return true;
        }
        if (now - store.bestAt() > AccelConfig.CACHE_TTL_MS) {
            return true;
        }
        return !NetworkWatcher.currentType(app).equals(store.bestNet());
    }

    /**
     * 触发一轮测速。
     *
     * @param startup true 表示这是「进入页面之前」的那一次（换节点时不提示）
     * @param force   忽略最小间隔限制（网络切换/手动）
     */
    void scan(final boolean startup, final boolean force, final Callback callback) {
        scan(startup, force, callback, null);
    }

    /**
     * 触发一轮测速，并接收实时进度（v76：测速面板上的「最低延迟」）。
     *
     * `progress` 只在**本轮真的开始扫描**时才被记住：
     * 跳过（功能未启用 / 缓存还新 / 已有扫描在跑）或扫描结束时都会清空，
     * 因此不会一直持有着 UI 对象。
     */
    void scan(final boolean startup, final boolean force, final Callback callback,
            final ScanProgress progress) {
        runOnMain(() -> {
            if (callback != null) {
                pendingCallbacks.add(callback);
            }
            if (proxy == null) {
                Log.i(TAG, "scan skipped: accel not active");
                scanProgress = null;
                flushCallbacks(null, null);
                return;
            }
            if (scanning) {
                Log.i(TAG, "scan already running, queue callback");
                // 已有的那一轮有自己的监听：晚到的 progress 不覆盖（避免中途换 UI 回调）
                return;
            }
            if (!force && !needsScan()) {
                Log.i(TAG, "scan skipped: cache still fresh");
                scanProgress = null;
                flushCallbacks(null, null);
                return;
            }
            scanning = true;
            scanStartup = startup;
            scanProgress = progress;
            lastAttemptAt = System.currentTimeMillis();
            io.execute(this::runScan);
        });
    }

    /** Activity 销毁时兜底：不再往已经销毁的 View 上写进度 */
    void clearScanProgress() {
        scanProgress = null;
    }

    void attachWebView(WebView webView) {
        runOnMain(() -> {
            if (proxy == null || overrideInstalled || overrideRequested) {
                return;
            }
            installOverride();
        });
    }

    /** 首屏加载完成后兜底：万一早先安装失败（WebView 还没初始化），这里补一次并重载首屏。 */
    void onPageFinished(WebView webView) {
        runOnMain(() -> {
            if (proxy == null || overrideInstalled || overrideRequested
                    || overrideAttempts >= MAX_OVERRIDE_ATTEMPTS) {
                return;
            }
            installOverride();
            if (overrideRequested && !reloadAfterOverride && webView != null) {
                reloadAfterOverride = true;
                // 覆盖装上得晚，首屏是走系统解析加载的：重载一次让首屏也用上优选节点
                main.postDelayed(() -> {
                    if (webView != null) {
                        webView.reload();
                    }
                }, 300L);
            }
        });
    }

    void onForeground() {
        foreground = true;
        runOnMain(() -> {
            if (proxy == null || scanning) {
                return;
            }
            if (needsScan()) {
                scan(false, true, null);
            }
        });
    }

    void setBackground() {
        foreground = false;
    }

    void setSwitchListener(Object owner, SwitchListener listener) {
        switchListenerOwner = owner;
        switchListener = listener;
    }

    /** 只清掉自己注册的监听：Activity 重建时旧实例的 onDestroy 不能把新实例的监听清掉。 */
    void clearSwitchListener(Object owner) {
        if (switchListenerOwner == owner) {
            switchListenerOwner = null;
            switchListener = null;
        }
    }

    /**
     * 优选节点在当前网络连续连不上：内存里先撤掉它（回退系统解析），
     * 缓存与上次结果不动，并立刻复测一轮。
     */
    private void onNodeUnusable(String ip) {
        Log.w(TAG, "node unusable, fallback to system dns and rescan: " + ip);
        runOnMain(() -> {
            if (ip != null && ip.equals(nodeIp)) {
                nodeIp = null;
            }
            scan(true, true, null);
        });
    }

    // ------------------------------------------------------------ 测速

    private void runScan() {
        List<String> all;
        try {
            all = catalog.load();
        } catch (Throwable t) {
            all = Collections.emptyList();
        }
        String current = nodeIp;
        List<String> batch = buildBatch(all, current);
        // v76：把扫描线程上的进度转成主线程回调；监听被清掉后就不再往 UI 发
        final ScanProgress progress = scanProgress;
        final NodeScanner.ProgressListener listener = progress == null ? null
                : (completed, requested, best) -> {
                    if (scanProgress != progress) {
                        return;
                    }
                    final int bestTtfbMs = best == null ? 0 : best.ttfbMs;
                    main.post(() -> {
                        if (scanProgress != progress) {
                            return;
                        }
                        try {
                            progress.onProgress(completed, requested, bestTtfbMs);
                        } catch (Throwable t) {
                            Log.w(TAG, "scan progress callback failed", t);
                        }
                    });
                };
        NodeScanner.Outcome outcome = null;
        NodePolicy.Pick pick = null;
        try {
            if (!batch.isEmpty()) {
                outcome = NodeScanner.scan(batch, Config.HOST, AccelConfig.PROBE_PORT,
                        AccelConfig.PROBE_PATH, AccelConfig.SCAN_BUDGET_MS, listener);
            }
        } catch (Throwable t) {
            Log.w(TAG, "scan crashed", t);
        }
        if (outcome == null) {
            outcome = NodeScanner.Outcome.empty("empty-catalog");
        }
        try {
            pick = NodePolicy.decide(current, outcome);
        } catch (Throwable t) {
            Log.w(TAG, "decide crashed", t);
        }
        if (pick == null) {
            pick = new NodePolicy.Pick(current, false, "decide-failed", -1);
        }
        Log.i(TAG, "scan done: " + outcome.summary() + " → " + pick);
        final NodeScanner.Outcome finalOutcome = outcome;
        final NodePolicy.Pick finalPick = pick;
        main.post(() -> {
            // 扫描结束：先摘掉进度监听，再应用结果 / 放回调
            scanProgress = null;
            try {
                applyScanResult(finalOutcome, finalPick);
            } catch (Throwable t) {
                Log.w(TAG, "apply scan result crashed", t);
                // 无论怎样都要把 scanning 复位并放出回调，否则读条会永远停在那
                scanning = false;
                flushCallbacks(finalPick, finalOutcome);
            }
        });
    }

    /** 本轮窗口 = 当前节点（必须参与，才能判断要不要换）+ 轮转取样。 */
    private List<String> buildBatch(List<String> all, String current) {
        int limit = AccelConfig.MAX_NODES_PER_SCAN;
        List<String> rotated = CfNodes.rotate(all, store.sweepOffset(), Math.max(1, limit - 1));
        List<String> batch = new ArrayList<>(limit);
        if (current != null && !current.isEmpty()) {
            batch.add(current);
        }
        for (String ip : rotated) {
            if (batch.size() >= limit) {
                break;
            }
            if (!ip.equals(current)) {
                batch.add(ip);
            }
        }
        return batch;
    }

    private void applyScanResult(NodeScanner.Outcome outcome, NodePolicy.Pick pick) {
        lastElapsedMs = (int) outcome.elapsedMs;
        lastTimedOut = outcome.timedOut;
        lastProbed = outcome.probed;
        lastReachable = outcome.reachable;
        lastPickReason = pick.toString();

        String previous = nodeIp;
        if (outcome.best != null) {
            String net = NetworkWatcher.currentType(app);
            String chosen = pick.ip == null ? previous : pick.ip;
            nodeIp = chosen;
            store.saveBest(chosen, net, pick.newScore);
            lastScanAt = System.currentTimeMillis();
            Log.i(TAG, "active node → " + chosen + " (" + pick.reason + ")");
            if (previous != null && !previous.equals(chosen) && switchListener != null
                    && !scanStartup) {
                switchListener.onNodeSwitched(previous, chosen);
            }
        } else {
            // 测速失败/全部不可用：保留缓存，绝不回退成系统解析
            lastError = outcome.reason;
            Log.w(TAG, "scan produced no usable node, keep cached "
                    + (nodeIp == null ? "none" : nodeIp));
        }
        // 只按「真正探测过的节点数」前进，预算截断时不会把没测的节点轮空
        int total = Math.max(1, allNodesCount());
        store.setSweepOffset((store.sweepOffset() + Math.max(1, outcome.probed)) % total);
        scanning = false;
        flushCallbacks(pick, outcome);
    }

    private int allNodesCount() {
        int cached = catalog == null ? 0 : catalog.cachedSize();
        return cached > 0 ? cached : 1;
    }

    private void flushCallbacks(NodePolicy.Pick pick, NodeScanner.Outcome outcome) {
        if (pendingCallbacks.isEmpty()) {
            return;
        }
        List<Callback> copy = new ArrayList<>(pendingCallbacks);
        pendingCallbacks.clear();
        for (Callback callback : copy) {
            try {
                callback.onScanFinished(pick, outcome);
            } catch (Throwable t) {
                Log.w(TAG, "scan callback failed", t);
            }
        }
    }

    private void installOverride() {
        if (proxy == null || overrideRequested
                || overrideAttempts >= MAX_OVERRIDE_ATTEMPTS) {
            return;
        }
        overrideAttempts++;
        boolean requested = ProxyOverrideInstaller.apply(app, proxy.port(), () -> {
            // WebView 是异步应用的：只有回调触发才算真的生效
            overrideInstalled = true;
            store.setProxyApplyFailed(false);
            Log.i(TAG, "WebView DNS 覆盖已生效：仅 " + Config.HOST + " 走本地代理");
        }, Config.TUNNEL_HOSTS);
        overrideRequested = requested;
        if (!requested) {
            store.setProxyApplyFailed(true);
            lastError = "proxy-override-unsupported";
            Log.i(TAG, "fallback to system DNS (proxy override unavailable), attempt="
                    + overrideAttempts);
        }
    }

    // ------------------------------------------------------------ 对外状态

    String nodeIp() {
        return nodeIp;
    }

    int port() {
        return proxy == null ? 0 : proxy.port();
    }

    boolean isScanning() {
        return scanning;
    }

    long lastScanAt() {
        return lastScanAt;
    }

    String statusJson() {
        JSONObject json = new JSONObject();
        try {
            boolean active = proxy != null;
            String mode;
            if (!active) {
                mode = "off";
            } else if (overrideInstalled) {
                mode = "proxy";
            } else if (overrideRequested) {
                mode = "pending";
            } else if (overrideAttempts >= MAX_OVERRIDE_ATTEMPTS) {
                mode = "system";
            } else {
                mode = "pending";
            }
            json.put("mode", mode);
            json.put("ip", nodeIp == null ? "" : nodeIp);
            json.put("port", active ? proxy.port() : 0);
            json.put("net", NetworkWatcher.currentType(app));
            json.put("cacheAgeMs", store == null || store.bestAt() == 0
                    ? -1 : System.currentTimeMillis() - store.bestAt());
            json.put("scanning", scanning);
            json.put("foreground", foreground);
            json.put("lastMs", lastElapsedMs);
            json.put("budgetMs", AccelConfig.SCAN_BUDGET_MS);
            json.put("probed", lastProbed);
            json.put("reachable", lastReachable);
            json.put("timedOut", lastTimedOut);
            json.put("pick", lastPickReason);
            json.put("nodes", catalog == null ? 0 : catalog.cachedSize());
            if (lastError != null) {
                json.put("error", lastError);
            }
            if (active) {
                json.put("tunnelHits", proxy.tunnelHits());
                json.put("fallbacks", proxy.fallbacks());
            }
        } catch (Throwable ignored) {
            // JSONObject 不会失败，兜底即可
        }
        return json.toString();
    }

    private void runOnMain(Runnable runnable) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            runnable.run();
        } else {
            main.post(runnable);
        }
    }
}