package com.qiniao.ephemeral;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;
import android.view.View;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.MimeTypeMap;
import android.webkit.PermissionRequest;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.ScriptHandler;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONArray;
import org.json.JSONObject;

import org.mozilla.geckoview.GeckoRuntime;
import org.mozilla.geckoview.GeckoSession;
import org.mozilla.geckoview.GeckoView;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * 栖鸟 Ephemeral 的 Android 套壳主界面。
 *
 * 设计要点：
 *   - 只加载 https://qiniao.us.ci，站内跳转留在 WebView，站外链接交给系统；
 *   - 注入 assets/inject/qiniao-bridge.js，把站点的 WebSocket 消息、未读数、主题色
 *     翻译成原生通知、角标与系统栏配色；
 *   - 文件选择、摄像头/麦克风、下载、视频全屏、返回键都按原生习惯适配；
 *   - 进入后台后按可配置宽限期关闭 WebSocket，推送唤醒拉取并由 WorkManager 低频补偿；
 */
public class MainActivity extends Activity {

    private static final String TAG = "QiNiaoMain";

    private static final int REQ_FILE = 4001;
    private static final int REQ_MEDIA_PERM = 4002;
    private static final int REQ_NOTIFY_PERM = 4003;
    private static final int REQ_STORAGE_PERM = 4004;
    private static final long BACK_INTERVAL_MS = 2000L;

    private WebView webView;
    private GeckoView geckoView;
    private GeckoRuntime geckoRuntime;
    private GeckoSession geckoSession;
    private ProgressBar progressBar;
    private View errorPanel;
    private TextView errorDesc;
    private FrameLayout fullscreenContainer;

    private NotificationCenter notifications;
    private SharedPreferences prefs;

    private boolean foreground = true;
    /** 本次导航是否已经失败：用来避免 onPageFinished 把原生错误页顶掉。 */
    private boolean pageLoadFailed;
    private long lastBackAt;
    private boolean backRequestPending;
    private long backRequestSequence;
    private String bridgeScript;

    /** 连接失败自动重试：1.5s 起步指数退避，前台才重试，8 次后交给用户手动刷新。 */
    private static final int MAX_AUTO_RETRIES = 8;
    private static final long RETRY_BASE_MS = 1500L;
    private static final long RETRY_MAX_MS = 20000L;
    private final Handler retryHandler = new Handler(Looper.getMainLooper());
    private final Handler backgroundHandler = new Handler(Looper.getMainLooper());
    private Runnable backgroundSocketExpiry;
    private long backgroundSocketStartedAt;
    private boolean backgroundSocketExpired;
    private Runnable retryRunnable;
    private int retryAttempt;
    private boolean autoRetryScheduled;
    private String errorBaseText;
    private ConnectivityManager.NetworkCallback networkCallback;

    private ValueCallback<Uri[]> pendingFileCallback;
    private PermissionRequest pendingWebPermission;

    private String pendingDownloadUrl;
    private String pendingDownloadUserAgent;
    private String pendingDownloadDisposition;
    private String pendingDownloadMime;

    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    private WebView popupWebView;
    private ScriptHandler documentStartScript;

    /** 节点优选：进入前读条 + 后台切换网络/每小时复测。 */
    private NetworkTuner tuner;
    /** filesDir/site-assets 持久缓存；WebView HTTP clearCache 不会触及它。 */
    private SiteAssetCache siteAssetCache;
    private View scanPanel;
    private ProgressBar scanProgress;
    /** 测速面板上的「最低延迟」（v76：只展示当前已探到的最低 TTFB，不参与选点） */
    private TextView scanBest;
    private final Handler scanHandler = new Handler(Looper.getMainLooper());
    private Runnable scanTicker;
    private long scanStartedAt;

    /* ------------------ 站点刷新 / 客户端更新（v76） ------------------ */

    /** 站点更新对话框：同一时间只允许一个（重复事件直接忽略）。 */
    private AlertDialog siteUpdateDialog;
    /** 客户端更新对话框。 */
    private AlertDialog updateDialog;
    private final ClientUpdateQueue<JSONObject> clientUpdates = new ClientUpdateQueue<>();
    /** 正在下载的 APK（DownloadManager id，-1 = 没有）。 */
    private long updateDownloadId = -1L;
    /** 下载目标文件（用于大小 / sha256 校验；DownloadManager 不直接给路径）。 */
    private File updateDownloadFile;
    /** 正在下载 / 待安装的版本号，用于提示文案。 */
    private String updateDownloadVersion;
    /** 需要「安装未知应用」授权后重试安装的下载 id（-1 = 没有待办）。 */
    private long pendingInstallDownloadId = -1L;
    /** 是否已经因为授权问题跳过一次系统设置（避免反复跳）。 */
    private boolean installPermissionRequested;
    /** 服务端声明的安装包大小 / sha256（有值才校验；进程重启后为空 = 跳过校验）。 */
    private long expectedApkSize;
    private String expectedApkSha256 = "";
    /** 动态注册的下载完成广播。 */
    private BroadcastReceiver downloadReceiver;
    private boolean downloadReceiverRegistered;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(Config.PREFS, MODE_PRIVATE);
        notifications = new NotificationCenter(this);
        SyncCoordinator.cancelFallback(this);
        siteAssetCache = SiteAssetCache.get(this);

        setContentView(R.layout.activity_main);
        bindViews();
        setUpAcceleration();
        setUpWebView();
        setUpGeckoViewIfEmbedded();
        installDocumentStartBridge();
        setUpError();
        // Large asset downloads run off the startup path; an existing cache remains immediately usable.
        siteAssetCache.refreshAsync(Config.BASE_URL, null);
        registerNetworkRetry();
        requestNotificationPermissionIfNeeded();
        registerDownloadReceiver();
        // 上次进程里下好了 APK、但用户去授权「安装未知应用」时进程被杀：这里补一次
        restoreUpdateDownload();

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            startEntry();
        }

        // 冷启动由通知拉起时，先把对应会话的通知撤掉
        Intent intent = getIntent();
        String tag = intent == null ? null : intent.getStringExtra(Config.EXTRA_TAG);
        if (tag != null) {
            notifications.cancelMessage(tag);
        }
    }

    private void bindViews() {
        webView = findViewById(R.id.webview);
        geckoView = findViewById(R.id.geckoview);
        progressBar = findViewById(R.id.progress);
        errorPanel = findViewById(R.id.error_panel);
        errorDesc = findViewById(R.id.error_desc);
        fullscreenContainer = findViewById(R.id.fullscreen_container);
        scanPanel = findViewById(R.id.scan_panel);
        scanProgress = findViewById(R.id.scan_progress);
        scanBest = findViewById(R.id.scan_best);
    }

    // ------------------------------------------------------- 节点优选（加速）

    /**
     * 挂上本地代理覆盖：只把 qiniao.us.ci 的流量交给本地 CONNECT 代理，
     * 由代理把域名换成测速选出的最优 IP，其余域名仍走系统解析。
     */
    private void setUpAcceleration() {
        tuner = NetworkTuner.get(this);
        tuner.setSwitchListener(this, this::onNodeSwitched);
        tuner.attachWebView(webView);
    }

    /** 进入页面：缓存有效就直接进；过期/无缓存/换网时先读条测速（硬上限 3 秒）。 */
    private void startEntry() {
        if (tuner != null && tuner.needsScan()) {
            showScanPanel();
            tuner.scan(true, false, (pick, outcome) -> {
                hideScanPanel();
                if (webView != null) {
                    loadInitialPage();
                }
            }, new NetworkTuner.ScanProgress() {
                @Override
                public void onProgress(int completed, int requested, int bestTtfbMs) {
                    // 只显示数字 + ms；还没探到成功样本时保持 showScanPanel 里的「测量中…」
                    if (bestTtfbMs <= 0 || scanBest == null || isFinishing() || isDestroyed()) {
                        return;
                    }
                    scanBest.setText(getString(R.string.accel_best_ms, bestTtfbMs));
                }
            });
            return;
        }
        loadInitialPage();
    }

    private void loadInitialPage() {
        Intent intent = getIntent();
        String path = intent == null ? null : intent.getStringExtra(Config.EXTRA_PATH);
        if (path == null || path.isEmpty()) {
            path = Config.START_PATH;
        }
        webView.loadUrl(Config.urlForPath(path));
    }

    private void showScanPanel() {
        if (scanPanel == null) {
            return;
        }
        scanStartedAt = System.currentTimeMillis();
        scanPanel.setVisibility(View.VISIBLE);
        if (scanProgress != null) {
            scanProgress.setProgress(0);
        }
        // 每次重新进读条都先复位：上一轮的最低延迟不能留到这一轮
        if (scanBest != null) {
            scanBest.setText(R.string.accel_best_pending);
        }
        scanHandler.removeCallbacks(scanTicker());
        scanHandler.post(scanTicker());
    }

    private void hideScanPanel() {
        scanHandler.removeCallbacks(scanTicker());
        if (scanPanel == null) {
            return;
        }
        if (scanProgress != null) {
            scanProgress.setProgress(100);
        }
        scanPanel.postDelayed(() -> {
            if (scanPanel != null) {
                scanPanel.setVisibility(View.GONE);
            }
        }, 140L);
    }

    /** 进度条只是「等待感的读条」，真实进度由 3 秒预算决定，测速结束立刻拉满。 */
    private Runnable scanTicker() {
        if (scanTicker == null) {
            scanTicker = new Runnable() {
                @Override
                public void run() {
                    if (scanProgress == null) {
                        return;
                    }
                    long elapsed = System.currentTimeMillis() - scanStartedAt;
                    int percent = (int) Math.min(92,
                            elapsed * 92 / Math.max(1L, AccelConfig.SCAN_BUDGET_MS));
                    scanProgress.setProgress(percent);
                    if (percent < 92) {
                        scanHandler.postDelayed(this, 120L);
                    }
                }
            };
        }
        return scanTicker;
    }

    private void onNodeSwitched(String from, String to) {
        toast(getString(R.string.accel_switched, to));
    }

    private void setUpWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        settings.setSupportMultipleWindows(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setUserAgentString(settings.getUserAgentString() + Config.UA_SUFFIX);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            settings.setSafeBrowsingEnabled(true);
        }

        webView.setBackgroundColor(ContextCompat.getColor(this, R.color.brand_bg));
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        webView.addJavascriptInterface(new NativeBridge(this), "QiNiaoNative");
        webView.setWebViewClient(new ShellWebViewClient(this));
        webView.setWebChromeClient(new ShellChromeClient(this));
        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                        String mimetype, long contentLength) {
                handleDownload(url, userAgent, contentDisposition, mimetype);
            }
        });

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, true);

        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
    }

    private boolean isEmbeddedChannel() {
        return "embedded".equals(BuildConfig.DISTRIBUTION_CHANNEL);
    }

    private void setUpGeckoViewIfEmbedded() {
        if (!isEmbeddedChannel() || geckoView == null) return;
        try {
            geckoRuntime = GeckoRuntime.getDefault(this);
            geckoSession = new GeckoSession();
            geckoSession.open(geckoRuntime);
            geckoView.setSession(geckoSession);
            geckoView.setVisibility(View.VISIBLE);
            if (webView != null) webView.setVisibility(View.GONE);
            geckoSession.setProgressDelegate(new GeckoSession.ProgressDelegate() {
                @Override public void onPageStart(GeckoSession session, String url) { onPageStarted(url); }
                @Override public void onPageStop(GeckoSession session, boolean success) {
                    if (success) onPageFinished(currentPageUrl()); else onMainFrameError(-1);
                }
                @Override public void onProgressChange(GeckoSession session, int progress) { updateProgress(progress); }
            });
        } catch (Throwable t) {
            Log.e(TAG, "GeckoView initialization failed; using WebView", t);
            if (geckoView != null) geckoView.setVisibility(View.GONE);
            if (webView != null) webView.setVisibility(View.VISIBLE);
        }
    }

    private void setUpError() {
        View retry = findViewById(R.id.error_retry);
        retry.setOnClickListener(v -> retryNow(true));
    }

    // ------------------------------------------------------- 连接失败自动重试

    /** 网络恢复时如果还停在错误页，立刻重试一次。 */
    private void registerNetworkRetry() {
        try {
            ConnectivityManager manager =
                    (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (manager == null) {
                return;
            }
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    runOnUiThread(() -> {
                        if (pageLoadFailed && foreground && webView != null) {
                            retryAttempt = 0;
                            retryNow(false);
                        }
                    });
                }
            };
            manager.registerDefaultNetworkCallback(networkCallback);
        } catch (Throwable t) {
            Log.w(TAG, "register network callback failed", t);
        }
    }

    private void unregisterNetworkRetry() {
        if (networkCallback == null) {
            return;
        }
        try {
            ConnectivityManager manager =
                    (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (manager != null) {
                manager.unregisterNetworkCallback(networkCallback);
            }
        } catch (Throwable ignored) {
            // ignore
        }
        networkCallback = null;
    }

    private void scheduleAutoRetry() {
        cancelAutoRetry();
        if (!foreground || webView == null || !pageLoadFailed) {
            updateErrorHint();
            return;
        }
        if (retryAttempt >= MAX_AUTO_RETRIES) {
            updateErrorHint();
            return;
        }
        retryAttempt += 1;
        long delay = Math.min(RETRY_MAX_MS,
                RETRY_BASE_MS * (1L << Math.min(retryAttempt - 1, 4)));
        autoRetryScheduled = true;
        updateErrorHint();
        retryRunnable = () -> {
            retryRunnable = null;
            autoRetryScheduled = false;
            if (webView != null && foreground && pageLoadFailed) {
                // 保留错误页，加载成功后再由 onPageFinished 收起，避免白屏闪烁
                webView.reload();
            }
        };
        retryHandler.postDelayed(retryRunnable, delay);
    }

    private void cancelAutoRetry() {
        if (retryRunnable != null) {
            retryHandler.removeCallbacks(retryRunnable);
            retryRunnable = null;
        }
        autoRetryScheduled = false;
    }

    private void resetAutoRetry() {
        cancelAutoRetry();
        retryAttempt = 0;
    }

    /** manual=true：用户点按钮，清空退避并立刻加载；manual=false：自动重试，保留错误页。 */
    private void retryNow(boolean manual) {
        cancelAutoRetry();
        if (manual) {
            retryAttempt = 0;
        }
        if (webView == null) {
            return;
        }
        if (manual) {
            hideError();
        }
        webView.reload();
    }

    private void updateErrorHint() {
        if (errorDesc == null) {
            return;
        }
        String base = errorBaseText == null ? getString(R.string.error_desc) : errorBaseText;
        if (retryAttempt >= MAX_AUTO_RETRIES) {
            errorDesc.setText(base + "\n\n" + getString(R.string.error_auto_retry_exhausted));
        } else if (autoRetryScheduled) {
            errorDesc.setText(base + "\n\n" + getString(R.string.error_auto_retry, retryAttempt));
        } else {
            errorDesc.setText(base);
        }
    }

    // ---------------------------------------------------------------- 生命周期

    private void scheduleBackgroundSocketExpiry() {
        cancelBackgroundSocketExpiry();
        long graceMs = MessageSyncPolicy.clampSocketGrace(BuildConfig.BACKGROUND_SOCKET_GRACE_MS);
        backgroundSocketStartedAt = SystemClock.uptimeMillis();
        backgroundSocketExpired = false;
        emitToPage("backgroundConnection", "{\"graceMs\":" + graceMs + "}");
        backgroundSocketExpiry = () -> {
            backgroundSocketExpiry = null;
            if (AppVisibility.isForeground() || foreground) return;
            backgroundSocketExpired = true;
            emitToPage("backgroundSocketExpired", "true");
        };
        backgroundHandler.postDelayed(backgroundSocketExpiry, graceMs);
    }

    private void cancelBackgroundSocketExpiry() {
        if (backgroundSocketExpiry != null) {
            backgroundHandler.removeCallbacks(backgroundSocketExpiry);
            backgroundSocketExpiry = null;
        }
        backgroundSocketStartedAt = 0L;
        backgroundSocketExpired = false;
    }

    @Override
    protected void onStart() {
        super.onStart();
        foreground = true;
        AppVisibility.setForeground(true);
        cancelBackgroundSocketExpiry();
        SyncCoordinator.cancelFallback(this);
        emitToPage("foreground", "true");
    }

    @Override
    protected void onResume() {
        super.onResume();
        foreground = true;
        AppVisibility.setForeground(true);
        cancelBackgroundSocketExpiry();
        SyncCoordinator.cancelFallback(this);
        emitToPage("foreground", "true");
        // 回到前台：缓存过期（>1h）或换过网就静默复测一次，不打扰用户
        if (tuner != null) {
            tuner.onForeground();
        }
        // 回到前台说明用户在看消息，清掉通知
        notifications.cancelAllMessages();
        // 后台期间可能网络已恢复：回到前台若还停在错误页，立刻重新加载
        if (pageLoadFailed) {
            retryAttempt = 0;
            scheduleAutoRetry();
        }
        // 用户去「安装未知应用」设置页授权回来：授权了就把刚才那份 APK 装上
        retryPendingInstall();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (tuner != null) {
            tuner.setBackground();
        }
        // A paused activity can still be visible in multi-window; wait for onStop before background policy.
        cancelAutoRetry();
    }

    @Override
    protected void onStop() {
        super.onStop();
        foreground = false;
        AppVisibility.setForeground(false);
        emitToPage("foreground", "false");
        scheduleBackgroundSocketExpiry();
        SyncCoordinator.scheduleFallback(this);
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) {
            webView.saveState(outState);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent == null) {
            return;
        }
        String tag = intent.getStringExtra(Config.EXTRA_TAG);
        if (tag != null) {
            notifications.cancelMessage(tag);
        }
        String path = intent.getStringExtra(Config.EXTRA_PATH);
        if (path != null) {
            openPath(path);
        }
    }

    @Override
    protected void onDestroy() {
        cancelBackgroundSocketExpiry();
        cancelAutoRetry();
        unregisterNetworkRetry();
        unregisterDownloadReceiver();
        if (siteUpdateDialog != null) {
            try {
                siteUpdateDialog.dismiss();
            } catch (Throwable ignored) {
                // ignore
            }
            siteUpdateDialog = null;
        }
        if (updateDialog != null) {
            try {
                updateDialog.setOnDismissListener(null);
                updateDialog.dismiss();
            } catch (Throwable ignored) {
                // ignore
            }
            updateDialog = null;
        }
        if (scanHandler != null) {
            scanHandler.removeCallbacksAndMessages(null);
        }
        if (tuner != null) {
            tuner.clearSwitchListener(this);
            // 测速进度回调持有 UI：Activity 销毁后不再往旧 View 上写
            tuner.clearScanProgress();
        }
        destroyPopup();
        if (documentStartScript != null) {
            try {
                documentStartScript.remove();
            } catch (Throwable ignored) {
                // ignore
            }
            documentStartScript = null;
        }
        if (webView != null) {
            webView.stopLoading();
            webView.setWebChromeClient(null);
            webView.setWebViewClient(null);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (fullscreenView != null) {
            hideFullscreen();
            return;
        }
        if (webView == null) {
            handleRootBack();
            return;
        }
        if (backRequestPending) return;
        backRequestPending = true;
        final long request = ++backRequestSequence;
        final String script = "(function(){try{var d={known:false,handled:false};"
                + "var e=new CustomEvent(\"qiniao:back-request\",{cancelable:true,detail:d});"
                + "window.dispatchEvent(e);return d.known?(d.handled?\"handled\":\"root\"):\"unhandled\";"
                + "}catch(x){return \"unhandled\";}})()";
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            if (backRequestPending && backRequestSequence == request) {
                backRequestPending = false;
                handleFallbackBack();
            }
        }, 800L);
        try {
            webView.evaluateJavascript(script, value -> {
                if (!backRequestPending || backRequestSequence != request) return;
                backRequestPending = false;
                if (isFinishing()) return;
                if ("\"handled\"".equals(value)) {
                    lastBackAt = 0L;
                    return;
                }
                if ("\"root\"".equals(value)) {
                    handleRootBack();
                    return;
                }
                handleFallbackBack();
            });
        } catch (Throwable error) {
            if (backRequestPending && backRequestSequence == request) {
                backRequestPending = false;
                handleFallbackBack();
            }
        }
    }

    private void handleFallbackBack() {
        if (webView != null && webView.canGoBack()) {
            lastBackAt = 0L;
            webView.goBack();
            return;
        }
        handleRootBack();
    }

    private void handleRootBack() {
        long now = System.currentTimeMillis();
        if (now - lastBackAt > BACK_INTERVAL_MS) {
            lastBackAt = now;
            toast(R.string.toast_back_again);
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE) {
            ValueCallback<Uri[]> callback = pendingFileCallback;
            pendingFileCallback = null;
            if (callback == null) {
                return;
            }
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                ClipData clip = data.getClipData();
                if (clip != null && clip.getItemCount() > 0) {
                    results = new Uri[clip.getItemCount()];
                    for (int i = 0; i < clip.getItemCount(); i++) {
                        results[i] = clip.getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            callback.onReceiveValue(results);
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_NOTIFY_PERM) {
            boolean granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
                    || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED;
            if (!granted) {
                toast(R.string.toast_notify_denied);
            }
            return;
        }
        if (requestCode == REQ_MEDIA_PERM) {
            PermissionRequest request = pendingWebPermission;
            pendingWebPermission = null;
            if (request == null) {
                return;
            }
            boolean granted = true;
            for (String resource : request.getResources()) {
                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)
                        && checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                        != PackageManager.PERMISSION_GRANTED) {
                    granted = false;
                }
                if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)
                        && checkSelfPermission(Manifest.permission.CAMERA)
                        != PackageManager.PERMISSION_GRANTED) {
                    granted = false;
                }
            }
            try {
                if (granted) {
                    request.grant(request.getResources());
                } else {
                    request.deny();
                    toast(R.string.toast_permission_denied);
                }
            } catch (Throwable ignored) {
                // 请求可能已随页面销毁失效
            }
            return;
        }
        if (requestCode == REQ_STORAGE_PERM) {
            boolean granted = checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                    == PackageManager.PERMISSION_GRANTED;
            if (granted && pendingDownloadUrl != null) {
                startDownload(pendingDownloadUrl, pendingDownloadUserAgent,
                        pendingDownloadDisposition, pendingDownloadMime);
            } else {
                toast(R.string.toast_download_need_storage);
            }
            pendingDownloadUrl = null;
            pendingDownloadUserAgent = null;
            pendingDownloadDisposition = null;
            pendingDownloadMime = null;
        }
    }

    // ------------------------------------------------------------ WebView 回调

    WebResourceResponse interceptSiteAsset(String method, String requestUrl, String pageUrl) {
        SiteAssetCache cache = siteAssetCache;
        return cache == null ? null : cache.intercept(method, requestUrl, pageUrl);
    }

    /** 仅操作当前页面自身受信源；非法地址由缓存层拒绝。 */
    private String currentPageUrl() {
        String current = webView == null ? null : webView.getUrl();
        return current == null || current.isEmpty() ? Config.BASE_URL : current;
    }

    void onPageStarted(String url) {
        // 新导航开始：旧的自动重试定时器作废，但退避次数保留，直到真正加载成功
        cancelAutoRetry();
        pageLoadFailed = false;
        if (progressBar != null) {
            progressBar.setVisibility(View.VISIBLE);
            progressBar.setProgress(5);
        }
        injectBridge();
    }

    void onPageFinished(String url) {
        if (progressBar != null) {
            progressBar.setVisibility(View.GONE);
        }
        // 加载失败时 Chromium 仍会回调 onPageFinished，这里不能把错误页顶掉，
        // 否则用户会看到错误页闪一下又回到白屏
        if (!pageLoadFailed) {
            hideError();
            resetAutoRetry();
        }
        injectBridge();
        if (tuner != null) {
            tuner.onPageFinished(webView);
        }
    }

    void updateProgress(int newProgress) {
        if (progressBar == null) {
            return;
        }
        if (newProgress >= 100) {
            progressBar.setVisibility(View.GONE);
        } else {
            progressBar.setVisibility(View.VISIBLE);
            progressBar.setProgress(newProgress);
        }
    }

    void onMainFrameError(int errorCode) {
        pageLoadFailed = true;
        if (progressBar != null) {
            progressBar.setVisibility(View.GONE);
        }
        showError(getString(R.string.error_desc));
        scheduleAutoRetry();
    }

    void onSslError() {
        pageLoadFailed = true;
        showError(getString(R.string.error_desc));
        scheduleAutoRetry();
    }

    void onRendererGone() {
        toast(R.string.toast_webview_crashed);
        Handler handler = new Handler(Looper.getMainLooper());
        handler.postDelayed(() -> {
            try {
                Intent intent = new Intent(this, MainActivity.class);
                intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
                finish();
            } catch (Throwable ignored) {
                finish();
            }
        }, 300);
    }

    /** 站内链接返回 false（WebView 自己加载），其余返回 true（已交给系统）。 */
    boolean handleUri(Uri uri) {
        if (uri == null) {
            return false;
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if ("blob".equals(scheme) || "data".equals(scheme) || "about".equals(scheme)
                || "javascript".equals(scheme)) {
            return false;
        }
        if ("http".equals(scheme) || "https".equals(scheme)) {
            if (isInAppHost(uri)) {
                return false;
            }
            openExternalUrl(uri.toString());
            return true;
        }
        openExternalUrl(uri.toString());
        return true;
    }

    private boolean isInAppHost(Uri uri) {
        String host = uri.getHost();
        if (host == null) {
            return false;
        }
        host = host.toLowerCase(Locale.ROOT);
        return host.equals(Config.HOST) || host.equals("www." + Config.HOST);
    }

    // ------------------------------------------------------------ 注入与事件

    /**
     * document-start 注入：
     * 站点在页面加载早期就会 new WebSocket()，只有赶在文档开始注入，桥接的 WS 钩子
     * 才能稳定抢在站点前建连。WebView 88+ 支持该能力；更老的 WebView 回退到
     * onPageStarted / onPageFinished 注入（桥接脚本幂等，重复注入安全）。
     */
    private void installDocumentStartBridge() {
        String script = readCombinedBridgeScript();
        if (script == null || script.isEmpty()) {
            Log.w(TAG, "bridge asset missing");
            return;
        }
        bridgeScript = script;
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            Log.i(TAG, "document-start script unsupported, fallback to page injection");
            return;
        }
        try {
            // 只对本站原点注入；跨域 iframe 不注入，缩小暴露面
            Set<String> origins = new HashSet<>();
            origins.add("https://" + Config.HOST);
            origins.add("https://www." + Config.HOST);
            documentStartScript = WebViewCompat.addDocumentStartJavaScript(webView, script, origins);
        } catch (Throwable t) {
            Log.w(TAG, "addDocumentStartJavaScript failed, fallback to page injection", t);
        }
    }

    private String readCombinedBridgeScript() {
        String bridge = readAsset("inject/qiniao-bridge.js");
        String navigation = readAsset("inject/qiniao-client-navigation.js");
        if (bridge == null || bridge.isEmpty()) return bridge;
        return navigation == null || navigation.isEmpty() ? bridge : bridge + "\n;\n" + navigation;
    }

    private void injectBridge() {
        if (webView == null) {
            return;
        }
        try {
            if (bridgeScript == null) {
                bridgeScript = readCombinedBridgeScript();
            }
            if (bridgeScript != null && !bridgeScript.isEmpty()) {
                webView.evaluateJavascript(bridgeScript, null);
            }
            emitToPage("foreground", foreground ? "true" : "false");
            if (!foreground && backgroundSocketStartedAt > 0L) {
                long graceMs = MessageSyncPolicy.clampSocketGrace(BuildConfig.BACKGROUND_SOCKET_GRACE_MS);
                long elapsed = Math.max(0L, SystemClock.uptimeMillis() - backgroundSocketStartedAt);
                if (backgroundSocketExpired || elapsed >= graceMs) {
                    backgroundSocketExpired = true;
                    emitToPage("backgroundSocketExpired", "true");
                } else {
                    emitToPage("backgroundConnection", "{\"graceMs\":" + (graceMs - elapsed) + "}");
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "inject bridge failed", t);
        }
    }

    private void emitToPage(String event, String jsonLiteral) {
        if (webView == null) {
            return;
        }
        String script = "(function(){try{var h=window.QiNiaoHost;"
                + "if(h&&typeof h.emit==='function'){h.emit(" + JSONObject.quote(event) + ","
                + jsonLiteral + ");}}catch(e){}})()";
        webView.evaluateJavascript(script, null);
    }

    /** 通知点按后跳回对应会话；优先软跳转，桥接未就绪时整页加载。 */
    void openPath(String path) {
        if (webView == null) {
            return;
        }
        final String target = (path == null || path.isEmpty())
                ? "/chat"
                : (path.startsWith("/") ? path : "/" + path);
        String script = "(function(){try{var h=window.QiNiaoHost;"
                + "if(h&&typeof h.emit==='function'){h.emit('openPath',"
                + JSONObject.quote(target) + ");return true;}}catch(e){}return false;})()";
        webView.evaluateJavascript(script, value -> {
            if (!"true".equals(value) && webView != null) {
                webView.loadUrl(Config.urlForPath(target));
            }
        });
    }

    private String readAsset(String name) {
        try (InputStream in = getAssets().open(name);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) > 0) {
                out.write(buffer, 0, read);
            }
            return out.toString("UTF-8");
        } catch (IOException e) {
            Log.w(TAG, "read asset failed: " + name, e);
            return null;
        }
    }

    // ------------------------------------------------------------ 系统集成

    void applyThemeColor(String color) {
        if (color == null) {
            return;
        }
        int parsed;
        try {
            parsed = Color.parseColor(color);
        } catch (IllegalArgumentException e) {
            return;
        }
        Window window = getWindow();
        window.setStatusBarColor(parsed);
        window.setNavigationBarColor(parsed);
        boolean light = isLightColor(parsed);
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(window, window.getDecorView());
        controller.setAppearanceLightStatusBars(light);
        controller.setAppearanceLightNavigationBars(light);
    }

    private static boolean isLightColor(int color) {
        double r = Color.red(color) / 255.0;
        double g = Color.green(color) / 255.0;
        double b = Color.blue(color) / 255.0;
        double luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        return luminance > 0.62;
    }

    void openExternalUrl(String url) {
        if (url == null || url.isEmpty()) {
            return;
        }
        Uri uri;
        try {
            uri = Uri.parse(url);
        } catch (Exception e) {
            return;
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if (!"http".equals(scheme) && !"https".equals(scheme)
                && !"mailto".equals(scheme) && !"tel".equals(scheme)) {
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            startActivity(intent);
        } catch (ActivityNotFoundException e) {
            toast(R.string.toast_external_unavailable);
        } catch (Throwable t) {
            toast(R.string.toast_external_unavailable);
        }
    }

    // ------------------------------------------------------------ 文件与权限

    boolean launchFileChooser(ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params) {
        if (pendingFileCallback != null) {
            pendingFileCallback.onReceiveValue(null);
            pendingFileCallback = null;
        }
        pendingFileCallback = callback;
        try {
            Intent content = new Intent(Intent.ACTION_GET_CONTENT);
            content.addCategory(Intent.CATEGORY_OPENABLE);
            content.setType(resolveMimeType(params));
            if (params != null
                    && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                content.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            }
            Intent chooser = Intent.createChooser(content, getString(R.string.file_chooser_title));
            startActivityForResult(chooser, REQ_FILE);
            return true;
        } catch (ActivityNotFoundException e) {
            pendingFileCallback = null;
            callback.onReceiveValue(null);
            return false;
        }
    }

    private String resolveMimeType(WebChromeClient.FileChooserParams params) {
        String[] types = params == null ? null : params.getAcceptTypes();
        if (types == null || types.length == 0) {
            return "*/*";
        }
        // 站点两类 accept 差异很大：
        //   聊天附件 ACCEPT_ANY = image/*,audio/*,video/*,application/pdf,... + .mid/.sf2 扩展名
        //   历史导入 = .eimhistory,.enc,application/octet-stream
        // 以前只取第一个 MIME（image/* / application/octet-stream）会把其它文件灰掉；
        // 这里按「同类才收窄，混合/自定义一律 */*」处理，具体文件合法性交给站点校验。
        Set<String> mimes = new HashSet<>();
        boolean hasUnknown = false;
        for (String raw : types) {
            if (raw == null) {
                continue;
            }
            for (String tokenRaw : raw.split(",")) {
                String token = tokenRaw.trim().toLowerCase(Locale.ROOT);
                if (token.isEmpty()) {
                    continue;
                }
                if (token.contains("/")) {
                    mimes.add(token);
                    continue;
                }
                if (token.startsWith(".")) {
                    String mapped = MimeTypeMap.getSingleton()
                            .getMimeTypeFromExtension(token.substring(1));
                    if (mapped != null) {
                        mimes.add(mapped.toLowerCase(Locale.ROOT));
                    } else {
                        hasUnknown = true;
                    }
                } else {
                    hasUnknown = true;
                }
            }
        }
        if (mimes.isEmpty()) {
            return "*/*";
        }
        boolean allImage = true;
        boolean allAudio = true;
        boolean allVideo = true;
        for (String mime : mimes) {
            if (!mime.startsWith("image/")) {
                allImage = false;
            }
            if (!mime.startsWith("audio/")) {
                allAudio = false;
            }
            if (!mime.startsWith("video/")) {
                allVideo = false;
            }
        }
        if (allImage) {
            return "image/*";
        }
        if (allAudio) {
            return "audio/*";
        }
        if (allVideo) {
            return "video/*";
        }
        if (hasUnknown || mimes.size() > 1) {
            return "*/*";
        }
        return mimes.iterator().next();
    }

    void handleWebPermissionRequest(PermissionRequest request) {
        if (request == null) {
            return;
        }
        List<String> missing = new ArrayList<>();
        boolean needsAudio = false;
        boolean needsVideo = false;
        for (String resource : request.getResources()) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) {
                needsAudio = true;
            }
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) {
                needsVideo = true;
            }
        }
        if (needsAudio && checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            missing.add(Manifest.permission.RECORD_AUDIO);
        }
        if (needsVideo && checkSelfPermission(Manifest.permission.CAMERA)
                != PackageManager.PERMISSION_GRANTED) {
            missing.add(Manifest.permission.CAMERA);
        }
        if (!missing.isEmpty()) {
            if (pendingWebPermission != null) {
                try {
                    pendingWebPermission.deny();
                } catch (Throwable ignored) {
                    // ignore
                }
            }
            pendingWebPermission = request;
            requestPermissions(missing.toArray(new String[0]), REQ_MEDIA_PERM);
            return;
        }
        try {
            request.grant(request.getResources());
        } catch (Throwable ignored) {
            // ignore
        }
    }

    // ------------------------------------------------------------ 全屏与弹窗

    void showFullscreen(View view, WebChromeClient.CustomViewCallback callback) {
        if (view == null) {
            return;
        }
        if (fullscreenView != null) {
            hideFullscreen();
        }
        fullscreenView = view;
        fullscreenCallback = callback;
        fullscreenContainer.addView(view, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        fullscreenContainer.setVisibility(View.VISIBLE);
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(
                getWindow(), getWindow().getDecorView());
        controller.setSystemBarsBehavior(
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        controller.hide(WindowInsetsCompat.Type.systemBars());
    }

    void hideFullscreen() {
        if (fullscreenView != null) {
            fullscreenContainer.removeView(fullscreenView);
            fullscreenView = null;
        }
        if (fullscreenContainer != null) {
            fullscreenContainer.setVisibility(View.GONE);
        }
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(
                getWindow(), getWindow().getDecorView());
        controller.show(WindowInsetsCompat.Type.systemBars());
        WebChromeClient.CustomViewCallback callback = fullscreenCallback;
        fullscreenCallback = null;
        if (callback != null) {
            try {
                callback.onCustomViewHidden();
            } catch (Throwable ignored) {
                // ignore
            }
        }
    }

    boolean handlePopupWindow(Message resultMsg) {
        try {
            if (resultMsg == null || !(resultMsg.obj instanceof WebView.WebViewTransport)) {
                return false;
            }
            WebView popup = new WebView(this);
            popup.getSettings().setJavaScriptEnabled(false);
            popup.setVisibility(View.GONE);
            popup.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, android.webkit.WebResourceRequest request) {
                    if (request == null || request.getUrl() == null) {
                        return true;
                    }
                    Uri uri = request.getUrl();
                    String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
                    if (("http".equals(scheme) || "https".equals(scheme)) && isInAppHost(uri)) {
                        if (webView != null) {
                            webView.loadUrl(uri.toString());
                        }
                    } else {
                        openExternalUrl(uri.toString());
                    }
                    destroyPopup();
                    return true;
                }
            });
            popupWebView = popup;
            ((WebView.WebViewTransport) resultMsg.obj).setWebView(popup);
            resultMsg.sendToTarget();
            return true;
        } catch (Throwable t) {
            destroyPopup();
            return false;
        }
    }

    private void destroyPopup() {
        if (popupWebView != null) {
            try {
                popupWebView.stopLoading();
                popupWebView.destroy();
            } catch (Throwable ignored) {
                // ignore
            }
            popupWebView = null;
        }
    }

    // ------------------------------------------------------------ 下载

    private void handleDownload(String url, String userAgent, String contentDisposition, String mimeType) {
        if (url == null || url.isEmpty()) {
            return;
        }
        if (url.startsWith("data:") || url.startsWith("blob:")) {
            toast(R.string.toast_download_failed);
            return;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
                && checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                != PackageManager.PERMISSION_GRANTED) {
            pendingDownloadUrl = url;
            pendingDownloadUserAgent = userAgent;
            pendingDownloadDisposition = contentDisposition;
            pendingDownloadMime = mimeType;
            requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, REQ_STORAGE_PERM);
            return;
        }
        startDownload(url, userAgent, contentDisposition, mimeType);
    }

    private void startDownload(String url, String userAgent, String contentDisposition, String mimeType) {
        try {
            String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null && !cookie.isEmpty()) {
                request.addRequestHeader("Cookie", cookie);
            }
            if (userAgent != null && !userAgent.isEmpty()) {
                request.addRequestHeader("User-Agent", userAgent);
            }
            if (mimeType != null && !mimeType.isEmpty()) {
                request.setMimeType(mimeType);
            }
            request.setNotificationVisibility(
                    DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
            request.allowScanningByMediaScanner();

            DownloadManager manager = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (manager == null) {
                toast(R.string.toast_download_failed);
                return;
            }
            manager.enqueue(request);
            toast(getString(R.string.toast_download_start, fileName));
        } catch (Throwable t) {
            Log.w(TAG, "download failed", t);
            toast(R.string.toast_download_failed);
        }
    }

    // ------------------------------------------------ 站点刷新与客户端更新（v76）

    /**
     * 站点检测到 build 变化（注入脚本 preventDefault 后回调）。
     * 事件立即启动资源更新；只有点击「立即刷新」才在资源刷新完成后重载页面。
     * 勾选「不再提醒」并选择任一按钮时，持久化自动刷新模式。
     */
    void onSiteUpdate(String json) {
        if (isFinishing() || isDestroyed()) {
            return;
        }
        String build = "";
        try {
            JSONObject payload = new JSONObject(json == null || json.isEmpty() ? "{}" : json);
            build = payload.optString("build", "").trim();
        } catch (Throwable t) {
            Log.w(TAG, "bad site-update payload", t);
        }
        if (!build.isEmpty()
                && build.equals(prefs.getString(Config.PREF_LAST_SITE_BUILD, ""))) {
            return;
        }
        siteAssetCache.refreshAsync(currentPageUrl(), null);
        if (!build.isEmpty()) {
            prefs.edit().putString(Config.PREF_LAST_SITE_BUILD, build).apply();
        }

        String mode = prefs.getString(Config.PREF_SITE_UPDATE_MODE, Config.SITE_UPDATE_MODE_ASK);
        if (Config.SITE_UPDATE_MODE_AUTO.equals(mode)) {
            toast(R.string.site_update_auto);
            refreshSiteAssetsThenReload();
            return;
        }
        if (siteUpdateDialog != null && siteUpdateDialog.isShowing()) {
            return;
        }

        int padding = (int) (20 * getResources().getDisplayMetrics().density + 0.5f);
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        TextView message = new TextView(this);
        message.setText(R.string.site_update_message);
        message.setPadding(padding, padding, padding, padding / 2);
        CheckBox noReminder = new CheckBox(this);
        noReminder.setText("不再提醒");
        noReminder.setPadding(padding, 0, padding, padding / 2);
        content.addView(message);
        content.addView(noReminder);

        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle(R.string.site_update_title)
                .setView(content)
                .setCancelable(true)
                .setPositiveButton("立即刷新", null)
                .setNegativeButton("稍后", null)
                .create();
        siteUpdateDialog = dialog;
        dialog.setOnDismissListener(ignored -> {
            siteUpdateDialog = null;
            // 告诉注入脚本「这一轮处理完了」，它才会允许下一个 build 再弹
            emitToPage("siteUpdateDone", "true");
        });
        dialog.setOnShowListener(ignored -> {
            Button refresh = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
            Button later = dialog.getButton(AlertDialog.BUTTON_NEGATIVE);
            refresh.setOnClickListener(view -> finishSiteUpdateChoice(noReminder.isChecked(),
                    SiteUpdatePolicy.Choice.REFRESH, dialog));
            later.setOnClickListener(view -> finishSiteUpdateChoice(noReminder.isChecked(),
                    SiteUpdatePolicy.Choice.LATER, dialog));
        });
        dialog.show();
    }

    private void finishSiteUpdateChoice(boolean noReminderChecked,
                                        SiteUpdatePolicy.Choice choice,
                                        AlertDialog dialog) {
        SiteUpdatePolicy.Decision decision = SiteUpdatePolicy.decide(noReminderChecked, choice);
        if (decision.modeToPersist != null) {
            prefs.edit().putString(Config.PREF_SITE_UPDATE_MODE, decision.modeToPersist).apply();
        }
        dialog.dismiss();
        if (decision.reload) {
            refreshSiteAssetsThenReload();
        }
    }

    private void refreshSiteAssetsThenReload() {
        siteAssetCache.refreshAsync(currentPageUrl(), this::reloadIgnoringCache);
    }

    /** Clear only WebView's HTTP cache; site-assets under filesDir is independent and durable. */
    private void reloadIgnoringCache() {
        if (webView == null) {
            return;
        }
        try {
            webView.clearCache(true);
        } catch (Throwable t) {
            Log.w(TAG, "clearCache failed", t);
        }
        webView.reload();
    }

    /**
     * 注入脚本把 GET /api/site/download 的 JSON 原样交过来（约页面加载后 4 秒）。
     * 这里按本机 versionName 判断：有 android 链接、版本更高、没被跳过，才提示。
     */
    void onClientUpdate(String json) {
        if (isFinishing() || isDestroyed()) {
            return;
        }
        JSONObject link = pickAndroidLink(json);
        if (link == null) {
            return;
        }
        String remote = UpdateVersion.normalize(link.optString("version", ""));
        if (remote.isEmpty()) {
            // 管理员没填 version：不提示更新（契约要求）
            return;
        }
        if (!UpdateVersion.isNewer(remote, versionName())) {
            return;
        }
        Object forceValue = link.opt("forceUpdate");
        boolean forceUpdate = forceValue instanceof Boolean && (Boolean) forceValue;
        if (clientUpdates.offer(link, remote, forceUpdate)) {
            if (updateDialog != null && updateDialog.isShowing()) {
                updateDialog.dismiss();
            } else {
                showPendingClientUpdate();
            }
        }
    }

    private void showPendingClientUpdate() {
        if (isFinishing() || isDestroyed()) return;
        ClientUpdateQueue.Update<JSONObject> update = clientUpdates.poll();
        if (update != null) {
            showUpdateDialog(update.payload, update.version, update.force);
        }
    }

    /** 同平台允许多个镜像；自动更新挑选高于本机版本的 Android 安装包。 */
    private JSONObject pickAndroidLink(String json) {
        try {
            JSONObject root = new JSONObject(json == null || json.isEmpty() ? "{}" : json);
            JSONArray links = root.optJSONArray("links");
            if (links == null) return null;
            JSONObject best = null;
            String bestVersion = "";
            boolean bestForce = false;
            JSONObject fallback = null;
            String current = versionName();
            for (int i = 0; i < links.length(); i++) {
                JSONObject link = links.optJSONObject(i);
                if (link == null || !"android".equalsIgnoreCase(link.optString("platform", "").trim())) continue;
                if (!isHttpUrl(link.optString("url", "").trim())) continue;
                String remote = UpdateVersion.normalize(link.optString("version", ""));
                if (remote.isEmpty()) {
                    if (fallback == null) fallback = link;
                    continue;
                }
                if (!UpdateVersion.isNewer(remote, current)) continue;
                boolean force = link.opt("forceUpdate") instanceof Boolean && link.optBoolean("forceUpdate", false);
                if (best == null || UpdateVersion.compare(remote, bestVersion) > 0
                        || (UpdateVersion.compare(remote, bestVersion) == 0 && force && !bestForce)) {
                    best = link;
                    bestVersion = remote;
                    bestForce = force;
                }
            }
            // 全部版本均 <= 当前版本时返回无版本候选，后续逻辑会静默不提示。
            return best != null ? best : fallback;
        } catch (Throwable t) {
            Log.w(TAG, "bad client-update payload", t);
            return null;
        }
    }

    private void showUpdateDialog(JSONObject link, String remote, boolean forceUpdate) {
        String current = versionName();
        long size = link.optLong("size", 0L);
        String note = link.optString("note", "").trim();
        StringBuilder message = new StringBuilder(getString(R.string.update_message_versions, current, remote));
        if (size > 0) {
            message.append('\n').append(getString(R.string.update_message_size, formatBytes(size)));
        }
        if (!note.isEmpty()) {
            message.append('\n').append(note);
        }
        AlertDialog.Builder builder = new AlertDialog.Builder(this)
                .setTitle(R.string.update_title)
                .setMessage(message.toString())
                .setCancelable(!forceUpdate)
                .setPositiveButton(R.string.update_now, null);
        if (forceUpdate) {
            builder.setNegativeButton("退出应用", (dialog, which) -> finishAffinity());
        } else {
            builder.setNegativeButton(R.string.update_cancel, null);
            builder.setNeutralButton(R.string.update_skip, null);
        }
        AlertDialog prompt = builder.create();
        prompt.setCanceledOnTouchOutside(!forceUpdate);
        prompt.setOnDismissListener(dialog -> {
            updateDialog = null;
            clientUpdates.dismissed();
            showPendingClientUpdate();
        });
        prompt.setOnShowListener(dialog -> prompt.getButton(AlertDialog.BUTTON_POSITIVE)
                .setOnClickListener(view -> {
                    openUpdateDownloadPage(link);
                    if (!forceUpdate) prompt.dismiss();
                }));
        updateDialog = prompt;
        prompt.show();
    }

    private void openUpdateDownloadPage(JSONObject link) {
        String url = link.optString("url", "").trim();
        if (!isHttpUrl(url)) {
            toast(R.string.update_download_failed);
            return;
        }
        try {
            Intent browser = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            browser.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(browser);
        } catch (ActivityNotFoundException e) {
            toast(R.string.toast_external_unavailable);
        } catch (Throwable t) {
            toast(R.string.toast_external_unavailable);
        }
    }

    /** 用系统 DownloadManager 下载 APK：私有下载目录 + 可见通知 */
    private void startApkDownload(JSONObject link, String remote) {
        String url = link.optString("url", "").trim();
        if (!isHttpUrl(url)) {
            toast(R.string.update_download_failed);
            return;
        }
        DownloadManager manager = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
        if (manager == null) {
            toast(R.string.update_download_failed);
            return;
        }
        try {
            String fileName = apkFileName(remote);
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            request.setMimeType(Config.APK_MIME);
            request.setTitle(getString(R.string.update_download_title, remote));
            request.setDescription(getString(R.string.update_download_desc));
            request.setNotificationVisibility(
                    DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, fileName);

            updateDownloadId = manager.enqueue(request);
            updateDownloadFile = new File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), fileName);
            updateDownloadVersion = remote;
            expectedApkSize = link.optLong("size", 0L);
            expectedApkSha256 = link.optString("sha256", "").trim().toLowerCase(Locale.ROOT);
            pendingInstallDownloadId = -1L;
            installPermissionRequested = false;
            prefs.edit()
                    .putLong(Config.PREF_PENDING_DOWNLOAD_ID, updateDownloadId)
                    .putString(Config.PREF_PENDING_DOWNLOAD_VERSION, remote)
                    .apply();
            toast(getString(R.string.update_download_started, remote));
        } catch (Throwable t) {
            Log.w(TAG, "start apk download failed", t);
            toast(R.string.update_download_failed);
        }
    }

    /** 安装包文件名（规则在 UpdateVersion，JVM 可测） */
    private static String apkFileName(String version) {
        return UpdateVersion.apkFileName(version);
    }

    /** 下载完成（动态注册的 ACTION_DOWNLOAD_COMPLETE）：校验后拉起安装 */
    private void handleUpdateDownloadComplete(long downloadId) {
        DownloadManager manager = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
        boolean successful = false;
        if (manager != null) {
            try (android.database.Cursor cursor = manager.query(
                    new DownloadManager.Query().setFilterById(downloadId))) {
                if (cursor != null && cursor.moveToFirst()) {
                    int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                    successful = status == DownloadManager.STATUS_SUCCESSFUL;
                }
            } catch (Throwable t) {
                Log.w(TAG, "query download status failed", t);
            }
        }
        if (!successful) {
            prefs.edit().remove(Config.PREF_PENDING_DOWNLOAD_ID).apply();
            toast(R.string.update_download_failed);
            return;
        }
        if (!verifyDownloadedApk()) {
            prefs.edit().remove(Config.PREF_PENDING_DOWNLOAD_ID).apply();
            toast(R.string.update_verify_failed);
            return;
        }
        installApk(downloadId);
    }

    /**
     * 可选校验（契约：sha256 存在时必须校验，size 存在时必须校验字节数）。
     * 进程重启后拿不到这两个值 —— 那种情况下跳过（不阻断安装）。
     */
    private boolean verifyDownloadedApk() {
        File file = updateDownloadFile;
        if (file == null || !file.exists() || file.length() == 0) {
            return true;
        }
        if (expectedApkSize > 0 && file.length() != expectedApkSize) {
            Log.w(TAG, "apk size mismatch: " + file.length() + " != " + expectedApkSize);
            return false;
        }
        if (expectedApkSha256.isEmpty()) {
            return true;
        }
        String digest = sha256Of(file);
        if (digest.isEmpty() || !digest.equalsIgnoreCase(expectedApkSha256)) {
            Log.w(TAG, "apk sha256 mismatch");
            return false;
        }
        return true;
    }

    private static String sha256Of(File file) {
        try (InputStream in = new FileInputStream(file)) {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = in.read(buffer)) > 0) {
                digest.update(buffer, 0, read);
            }
            StringBuilder out = new StringBuilder();
            for (byte b : digest.digest()) {
                out.append(String.format(Locale.ROOT, "%02x", b));
            }
            return out.toString();
        } catch (Throwable t) {
            Log.w(TAG, "sha256 failed", t);
            return "";
        }
    }

    /** 拉起系统安装器；Android 8+ 需要「安装未知应用」授权，未授权先跳设置页 */
    private void installApk(long downloadId) {
        if (isFinishing() || isDestroyed()) {
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !getPackageManager().canRequestPackageInstalls()) {
            pendingInstallDownloadId = downloadId;
            if (!installPermissionRequested) {
                installPermissionRequested = true;
                toast(R.string.update_install_permission);
                openUnknownSourcesSettings();
            }
            return;
        }
        DownloadManager manager = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
        if (manager == null) {
            toast(R.string.update_install_failed);
            return;
        }
        Uri uri = null;
        try {
            uri = manager.getUriForDownloadedFile(downloadId);
        } catch (Throwable t) {
            Log.w(TAG, "getUriForDownloadedFile failed", t);
        }
        if (uri == null) {
            toast(R.string.update_install_failed);
            return;
        }
        try {
            Intent install = new Intent(Intent.ACTION_VIEW);
            install.setDataAndType(uri, Config.APK_MIME);
            install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(install);
            pendingInstallDownloadId = -1L;
            updateDownloadId = -1L;
            updateDownloadFile = null;
            prefs.edit().remove(Config.PREF_PENDING_DOWNLOAD_ID).apply();
        } catch (ActivityNotFoundException e) {
            toast(R.string.update_install_failed);
        } catch (Throwable t) {
            Log.w(TAG, "start install failed", t);
            toast(R.string.update_install_failed);
        }
    }

    private void openUnknownSourcesSettings() {
        try {
            Intent intent;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName()));
            } else {
                intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + getPackageName()));
            }
            startActivity(intent);
        } catch (Throwable t) {
            Log.w(TAG, "open unknown sources settings failed", t);
            toast(R.string.update_install_permission_denied);
        }
    }

    /**
     * 从「安装未知应用」设置页回来：授权了就立刻把刚才那份 APK 装上（只重试一次）；
     * 用户明确拒绝则提示「可稍后在系统设置中开启」，不再反复跳转。
     */
    private void retryPendingInstall() {
        long downloadId = pendingInstallDownloadId > 0
                ? pendingInstallDownloadId
                : prefs.getLong(Config.PREF_PENDING_DOWNLOAD_ID, -1L);
        if (downloadId <= 0) {
            return;
        }
        pendingInstallDownloadId = downloadId;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !getPackageManager().canRequestPackageInstalls()) {
            if (installPermissionRequested) {
                installPermissionRequested = false;
                pendingInstallDownloadId = -1L;
                toast(R.string.update_install_permission_denied);
            }
            return;
        }
        installPermissionRequested = false;
        installApk(downloadId);
    }

    /** 进程被系统回收后回到应用：把「正在下载/待安装」的状态接回来 */
    private void restoreUpdateDownload() {
        long downloadId = prefs.getLong(Config.PREF_PENDING_DOWNLOAD_ID, -1L);
        if (downloadId <= 0) {
            return;
        }
        updateDownloadId = downloadId;
        String version = prefs.getString(Config.PREF_PENDING_DOWNLOAD_VERSION, "");
        updateDownloadVersion = version;
        File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (dir != null && version != null && !version.isEmpty()) {
            updateDownloadFile = new File(dir, apkFileName(version));
        }
    }

    /**
     * 动态注册下载完成广播。
     *
     * 注意必须是 **RECEIVER_EXPORTED**：`DownloadManager.ACTION_DOWNLOAD_COMPLETE`
     * 是**系统**（DownloadProvider）发过来的广播，而 Android 13+ 动态注册时
     * `RECEIVER_NOT_EXPORTED` 只允许「同应用内」的发送方 —— 用它会导致
     * 下载永远收不到完成回调（表现为：下完了却一直不装）。
     * 本接收器只认「本地记录的 downloadId」（见 onReceive 比对），因此对外暴露也安全。
     */
    private void registerDownloadReceiver() {
        if (downloadReceiverRegistered) {
            return;
        }
        try {
            downloadReceiver = new BroadcastReceiver() {
                @Override
                public void onReceive(Context context, Intent intent) {
                    if (intent == null
                            || !DownloadManager.ACTION_DOWNLOAD_COMPLETE.equals(intent.getAction())) {
                        return;
                    }
                    long downloadId = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L);
                    if (downloadId <= 0) {
                        return;
                    }
                    // 只处理「我们自己发起的那次下载」：其它应用/其它下载完成一律忽略
                    long expected = updateDownloadId > 0
                            ? updateDownloadId
                            : prefs.getLong(Config.PREF_PENDING_DOWNLOAD_ID, -1L);
                    if (downloadId != expected) {
                        return;
                    }
                    handleUpdateDownloadComplete(downloadId);
                }
            };
            IntentFilter filter = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
            ContextCompat.registerReceiver(this, downloadReceiver, filter,
                    ContextCompat.RECEIVER_EXPORTED);
            downloadReceiverRegistered = true;
        } catch (Throwable t) {
            Log.w(TAG, "register download receiver failed", t);
        }
    }

    private void unregisterDownloadReceiver() {
        if (!downloadReceiverRegistered || downloadReceiver == null) {
            return;
        }
        try {
            unregisterReceiver(downloadReceiver);
        } catch (Throwable ignored) {
            // ignore
        }
        downloadReceiverRegistered = false;
        downloadReceiver = null;
    }

    /** URL 白名单：真正的规则在 UpdateVersion（JVM 可测） */
    private static boolean isHttpUrl(String url) {
        return UpdateVersion.isHttpUrl(url);
    }

    static String formatBytes(long bytes) {
        return UpdateVersion.formatBytes(bytes);
    }

    // ------------------------------------------------------------ 通知权限

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return;
        }
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED) {
            return;
        }
        if (!prefs.getBoolean(Config.PREF_NOTIFY_ASKED, false)) {
            new AlertDialog.Builder(this)
                    .setTitle(R.string.notify_dialog_title)
                    .setMessage(R.string.notify_dialog_message)
                    .setPositiveButton(R.string.notify_dialog_ok, (dialog, which) -> {
                        prefs.edit().putBoolean(Config.PREF_NOTIFY_ASKED, true).apply();
                        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS},
                                REQ_NOTIFY_PERM);
                    })
                    .setNegativeButton(R.string.notify_dialog_later, (dialog, which) ->
                            prefs.edit().putBoolean(Config.PREF_NOTIFY_ASKED, true).apply())
                    .show();
            return;
        }
        // 已经问过一次但权限仍未开：给一次「去系统设置」的入口，避免彻底没有补救路径
        if (!prefs.getBoolean(Config.PREF_NOTIFY_SETTINGS_SHOWN, false)) {
            prefs.edit().putBoolean(Config.PREF_NOTIFY_SETTINGS_SHOWN, true).apply();
            showNotificationSettingsDialog();
        }
    }

    private void showNotificationSettingsDialog() {
        new AlertDialog.Builder(this)
                .setTitle(R.string.notify_settings_title)
                .setMessage(R.string.notify_settings_message)
                .setPositiveButton(R.string.notify_settings_open,
                        (dialog, which) -> openNotificationSettings())
                .setNegativeButton(R.string.notify_settings_later, null)
                .show();
    }

    void showBackgroundDeliveryGuidance() {
        if (isFinishing() || isDestroyed()) return;
        new AlertDialog.Builder(this)
                .setTitle(R.string.background_delivery_title)
                .setMessage(R.string.background_delivery_message)
                .setPositiveButton(R.string.background_delivery_open_settings,
                        (dialog, which) -> openBatteryOptimizationSettings())
                .setNegativeButton(R.string.background_delivery_later, null)
                .show();
    }

    private void openBatteryOptimizationSettings() {
        try {
            startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
        } catch (Throwable ignored) {
            try {
                Intent fallback = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                fallback.setData(Uri.parse("package:" + getPackageName()));
                startActivity(fallback);
            } catch (Throwable ignoredAgain) {
                // The general instructions remain visible in the settings dialog.
            }
        }
    }

    /** 打开系统的「栖鸟」通知设置页。 */
    void openNotificationSettings() {
        try {
            Intent intent;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                intent.putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
            } else {
                intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                intent.setData(Uri.parse("package:" + getPackageName()));
            }
            startActivity(intent);
        } catch (Throwable t) {
            try {
                Intent fallback = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                fallback.setData(Uri.parse("package:" + getPackageName()));
                startActivity(fallback);
            } catch (Throwable ignored) {
                // 个别 ROM 没有设置页，静默失败
            }
        }
    }

    // ------------------------------------------------------------ 页面可读状态

    NotificationCenter getNotifications() {
        return notifications;
    }

    boolean isForeground() {
        return foreground;
    }

    String versionName() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Exception e) {
            return BuildConfig.VERSION_NAME;
        }
    }

    // ------------------------------------------------------------ 原生错误页

    private void showError(String description) {
        if (errorPanel == null) {
            return;
        }
        errorBaseText = description == null ? getString(R.string.error_desc) : description;
        updateErrorHint();
        errorPanel.setVisibility(View.VISIBLE);
    }

    private void hideError() {
        if (errorPanel != null) {
            errorPanel.setVisibility(View.GONE);
        }
    }

    void toast(int resId) {
        runOnUiThread(() -> Toast.makeText(this, resId, Toast.LENGTH_SHORT).show());
    }

    void toast(String message) {
        runOnUiThread(() -> Toast.makeText(this, message, Toast.LENGTH_SHORT).show());
    }
}
