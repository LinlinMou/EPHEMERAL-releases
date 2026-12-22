package com.qiniao.ephemeral.bridge.ui;

import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.Log;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;

import com.google.android.material.dialog.MaterialAlertDialogBuilder;
import com.qiniao.ephemeral.bridge.BuildConfig;
import com.qiniao.ephemeral.bridge.R;
import com.qiniao.ephemeral.bridge.core.UpdateCandidate;
import com.qiniao.ephemeral.bridge.net.BridgeAgent;
import com.qiniao.ephemeral.bridge.net.UpdateClient;
import com.qiniao.ephemeral.bridge.store.AgentStore;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Collections;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * 客户端自动更新（v1.3.0，契约 docs/handoff/v76-client-update.md §3）。
 *
 * 流程：
 *   启动 4 秒后 GET {base}/api/site/bridge → 取 android 链接 → 与 BuildConfig.VERSION_NAME 比较；
 *   remote 更新才弹「发现新版本」（更新 / 取消 / 跳过本次更新）。
 *   更新 → DownloadManager 下载 APK 到 getExternalFilesDir(DIRECTORY_DOWNLOADS)（系统通知可见），
 *   完成后流式校验 size / sha256（站点给了才校验）→ ACTION_VIEW 拉起安装；
 *   Android 8+ 未授权「安装未知应用」时跳 Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES，
 *   onResume 检测到已授权后**重试一次**安装；拒绝则 Toast 说明稍后可在系统设置开启。
 *
 * 失败一律给可读中文提示（并可「重试」），不静默失败；检查接口本身失败才静默（只写日志）。
 * 生命周期由 MainActivity 调 {@link #startAutoCheck()} / {@link #onResume()} / {@link #destroy()}。
 */
public final class UpdateController {
    private static final String TAG = "UpdateCheck";
    /** 契约 §3：启动后延迟约 4 秒自动检查一次 */
    private static final long CHECK_DELAY_MS = 4_000L;
    /** 安装包 mime：DownloadManager 下载与 ACTION_VIEW 安装共用 */
    private static final String APK_MIME = "application/vnd.android.package-archive";

    /** 本进程内点过「取消」的版本（不持久化）；另外也兜住「跳过」的版本，避免重复弹。 */
    private static final Set<String> SESSION_DISMISSED = Collections.synchronizedSet(new HashSet<>());
    /** 本进程内已经弹过提示的版本：Activity 重建 / 重复回调时不弹第二次。 */
    private static final Set<String> SESSION_PROMPTED = Collections.synchronizedSet(new HashSet<>());

    private final AppCompatActivity activity;
    private final AgentStore store;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final UpdateClient client = new UpdateClient();
    private final DownloadManager downloads;

    private UpdateCandidate.Link activeLink;
    private boolean checking;
    private boolean downloadStarted;
    /** 正在校验/安装：避免「广播 + onResume」同时到达时重复拉起安装器 */
    private boolean installing;
    private boolean awaitingInstallPermission;
    private Uri pendingInstallUri;
    private boolean receiverRegistered;
    private boolean destroyed;

    private long downloadId;
    private String downloadVersion = "";
    private String downloadSha256 = "";
    private long downloadSize;

    private BroadcastReceiver receiver;

    public UpdateController(AppCompatActivity activity) {
        this.activity = activity;
        this.store = BridgeAgent.get(activity).store();
        this.downloads = (DownloadManager) activity.getSystemService(Context.DOWNLOAD_SERVICE);
    }

    /** 启动延迟检查（每个 Activity 实例一次；被跳过/取消的版本不会重复弹）。 */
    public void startAutoCheck() {
        if (destroyed) {
            return;
        }
        main.postDelayed(this::checkNow, CHECK_DELAY_MS);
    }

    /** Activity.onResume：处理「从安装权限设置页返回」与「进程重建后续上未完成的下载」。 */
    public void onResume() {
        if (destroyed) {
            return;
        }
        if (awaitingInstallPermission) {
            awaitingInstallPermission = false;
            Uri uri = pendingInstallUri;
            pendingInstallUri = null;
            if (uri == null) {
                return;
            }
            if (canInstallPackages()) {
                // 授权成功：只重试一次安装（契约 §3.2）
                launchInstall(uri);
            } else {
                clearPendingDownloadState();
                toast(activity.getString(R.string.update_permission_denied));
            }
            return;
        }
        resumePendingDownload();
    }

    /** Activity.onDestroy：注销动态接收器并清掉主线程回调。 */
    public void destroy() {
        destroyed = true;
        main.removeCallbacksAndMessages(null);
        if (receiverRegistered && receiver != null) {
            try {
                activity.unregisterReceiver(receiver);
            } catch (IllegalArgumentException e) {
                // 已经被系统注销（极端时序）——忽略
                Log.w(TAG, "unregister update receiver failed", e);
            }
        }
        receiverRegistered = false;
        receiver = null;
    }

    // ------------------------------------------------------------ 检查 --

    private void checkNow() {
        if (destroyed || checking) {
            return;
        }
        if (activity.isFinishing() || activity.isDestroyed()) {
            return;
        }
        checking = true;
        // 契约：base 取配对时保存的平台地址；空则官方站点（UpdateClient 内部归一化）
        client.check(store.getBase(), link -> main.post(() -> {
            checking = false;
            if (destroyed) {
                return;
            }
            onCheckResult(link);
        }));
    }

    private void onCheckResult(UpdateCandidate.Link link) {
        if (link == null) {
            // 检查失败 / 没有 android 链接：静默（UpdateClient 已写日志）
            return;
        }
        String current = BuildConfig.VERSION_NAME;
        if (!UpdateCandidate.isNewer(link.version, current)) {
            return;
        }
        String skipped = store.getSkipUpdateVersion();
        if (!skipped.isEmpty() && skipped.trim().equalsIgnoreCase(link.version)) {
            return;
        }
        if (SESSION_DISMISSED.contains(link.version) || SESSION_PROMPTED.contains(link.version)) {
            return;
        }
        if (activity.isFinishing() || activity.isDestroyed()) {
            return;
        }
        activeLink = link;
        promptUpdate(link, current);
    }

    private void promptUpdate(final UpdateCandidate.Link link, String currentVersion) {
        SESSION_PROMPTED.add(link.version);
        StringBuilder body = new StringBuilder();
        body.append(activity.getString(R.string.update_body_versions, currentVersion, link.version));
        if (link.hasSize()) {
            body.append('\n').append(activity.getString(
                    R.string.update_body_size, UpdateCandidate.formatSize(link.size)));
        }
        if (!link.note.isEmpty()) {
            body.append('\n').append(activity.getString(R.string.update_body_note, link.note));
        }
        final boolean[] acted = {false};
        MaterialAlertDialogBuilder builder = new MaterialAlertDialogBuilder(activity)
                .setTitle(R.string.update_title)
                .setMessage(body.toString())
                .setPositiveButton(R.string.update_go, (dialog, which) -> {
                    acted[0] = true;
                    startDownload(link);
                })
                .setNegativeButton(R.string.cancel, (dialog, which) -> {
                    acted[0] = true;
                    SESSION_DISMISSED.add(link.version);
                })
                .setNeutralButton(R.string.update_skip, (dialog, which) -> {
                    acted[0] = true;
                    SESSION_DISMISSED.add(link.version);
                    store.setSkipUpdateVersion(link.version);
                });
        // 返回键 / 点遮罩关闭 = 取消本次（不持久化）
        builder.setOnDismissListener(dialog -> {
            if (!acted[0]) {
                SESSION_DISMISSED.add(link.version);
            }
        });
        showSafely(builder);
    }

    // ------------------------------------------------------------ 下载 --

    private void startDownload(UpdateCandidate.Link link) {
        if (destroyed || activity.isFinishing()) {
            return;
        }
        if (downloadStarted) {
            toast(activity.getString(R.string.update_downloading));
            return;
        }
        if (downloads == null) {
            showFailure(activity.getString(R.string.update_download_failed), true);
            return;
        }
        File dir = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (dir == null) {
            showFailure(activity.getString(R.string.update_download_failed), true);
            return;
        }
        String fileName = "qiniao-bridge-" + safeVersion(link.version) + ".apk";
        File stale = new File(dir, fileName);
        if (stale.exists() && !stale.delete()) {
            Log.w(TAG, "stale apk delete failed: " + stale.getAbsolutePath());
        }
        final DownloadManager.Request request;
        try {
            request = new DownloadManager.Request(Uri.parse(link.url));
        } catch (RuntimeException e) {
            Log.w(TAG, "update url invalid: " + link.url, e);
            showFailure(activity.getString(R.string.update_download_failed), true);
            return;
        }
        request.setTitle(activity.getString(R.string.update_download_title));
        request.setDescription(activity.getString(R.string.update_download_desc, link.version));
        request.setMimeType(APK_MIME);
        request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        request.setAllowedOverMetered(true);
        request.setAllowedOverRoaming(true);
        request.setDestinationInExternalFilesDir(activity, Environment.DIRECTORY_DOWNLOADS, fileName);
        final long id;
        try {
            id = downloads.enqueue(request);
        } catch (RuntimeException e) {
            Log.w(TAG, "enqueue update download failed", e);
            showFailure(activity.getString(R.string.update_download_failed), true);
            return;
        }
        downloadId = id;
        downloadVersion = link.version;
        downloadSha256 = link.sha256;
        downloadSize = link.size;
        downloadStarted = true;
        store.savePendingDownload(downloadId, downloadVersion, downloadSha256, downloadSize);
        registerDownloadReceiver();
        toast(activity.getString(R.string.update_downloading));
    }

    /**
     * 动态注册 ACTION_DOWNLOAD_COMPLETE（不写 Manifest）。
     *
     * 注意这里用 **RECEIVER_EXPORTED**：Android 14（targetSdk 34）要求显式声明导出性，
     * 而这个广播由系统「下载」服务（另一个 app）发出，NOT_EXPORTED 会收不到。
     * 安全性由 handleDownloadComplete 兜底：只认当前 pending downloadId，并回查下载状态。
     */
    private void registerDownloadReceiver() {
        if (receiverRegistered) {
            return;
        }
        receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (intent == null
                        || !DownloadManager.ACTION_DOWNLOAD_COMPLETE.equals(intent.getAction())) {
                    return;
                }
                long finishedId = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L);
                if (finishedId <= 0L) {
                    return;
                }
                if (downloadId == 0L) {
                    loadPendingDownload();
                }
                if (finishedId != downloadId) {
                    return;
                }
                handleDownloadComplete(finishedId);
            }
        };
        IntentFilter filter = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
        try {
            ContextCompat.registerReceiver(
                    activity, receiver, filter, ContextCompat.RECEIVER_EXPORTED);
            receiverRegistered = true;
        } catch (RuntimeException e) {
            Log.w(TAG, "register download receiver failed", e);
        }
    }

    /** 查询系统下载状态；成功则校验后安装，失败给可读提示并允许重试。 */
    private void handleDownloadComplete(long id) {
        if (downloads == null || installing) {
            return;
        }
        Cursor cursor = null;
        try {
            cursor = downloads.query(new DownloadManager.Query().setFilterById(id));
            if (cursor == null || !cursor.moveToFirst()) {
                failDownload();
                return;
            }
            int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
            if (status == DownloadManager.STATUS_FAILED) {
                int reason = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON));
                Log.w(TAG, "update download failed, reason=" + reason);
                failDownload();
                return;
            }
            if (status != DownloadManager.STATUS_SUCCESSFUL) {
                // 还在排队 / 下载中：等下一次广播或 onResume
                return;
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "query update download failed", e);
            failDownload();
            return;
        } finally {
            if (cursor != null) {
                cursor.close();
            }
        }
        Uri uri;
        try {
            uri = downloads.getUriForDownloadedFile(id);
        } catch (RuntimeException e) {
            Log.w(TAG, "download uri unavailable", e);
            uri = null;
        }
        if (uri == null) {
            Log.w(TAG, "download uri missing, id=" + id);
            failDownload();
            return;
        }
        verifyThenInstall(id, uri);
    }

    /** 流式校验 size / sha256（在后台线程读文件，不阻塞主线程）。 */
    private void verifyThenInstall(final long id, final Uri uri) {
        if (installing) {
            return;
        }
        installing = true;
        final String expectedSha = downloadSha256;
        final long expectedSize = downloadSize;
        new Thread(() -> {
            final String error = verifyDownloadedFile(uri, expectedSha, expectedSize);
            main.post(() -> {
                if (destroyed) {
                    return;
                }
                if (error != null) {
                    Log.w(TAG, "update verify failed: " + error);
                    try {
                        if (downloads != null) {
                            downloads.remove(id);
                        }
                    } catch (RuntimeException ignored) {
                        // best-effort 清理
                    }
                    clearPendingDownloadState();
                    showFailure(activity.getString(R.string.update_verify_failed), true);
                    return;
                }
                install(uri);
            });
        }, "qn-update-verify").start();
    }

    /** @return null = 校验通过；否则是给日志用的原因（用户看到的是统一中文文案） */
    private String verifyDownloadedFile(Uri uri, String expectedSha, long expectedSize) {
        MessageDigest digest = null;
        if (!TextUtils.isEmpty(expectedSha)) {
            try {
                digest = MessageDigest.getInstance("SHA-256");
            } catch (NoSuchAlgorithmException e) {
                return "sha256 unavailable";
            }
        }
        long total = 0L;
        InputStream input = null;
        try {
            input = activity.getContentResolver().openInputStream(uri);
            if (input == null) {
                return "open downloaded file failed";
            }
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = input.read(buffer)) > 0) {
                total += read;
                if (digest != null) {
                    digest.update(buffer, 0, read);
                }
            }
        } catch (IOException | RuntimeException e) {
            return "read downloaded file failed: " + e.getMessage();
        } finally {
            if (input != null) {
                try {
                    input.close();
                } catch (IOException ignored) {
                    // 读失败已经返回了，关闭失败不再覆盖
                }
            }
        }
        if (expectedSize > 0L && total != expectedSize) {
            return "size mismatch: " + total + " != " + expectedSize;
        }
        if (digest != null) {
            byte[] hash = digest.digest();
            StringBuilder sb = new StringBuilder(hash.length * 2);
            for (byte b : hash) {
                sb.append(String.format(Locale.US, "%02x", b));
            }
            if (!sb.toString().equalsIgnoreCase(expectedSha)) {
                return "sha256 mismatch";
            }
        }
        return null;
    }

    // ------------------------------------------------------------ 安装 --

    private void install(Uri uri) {
        if (destroyed || activity.isFinishing()) {
            return;
        }
        if (!canInstallPackages()) {
            pendingInstallUri = uri;
            awaitingInstallPermission = true;
            try {
                Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + activity.getPackageName()));
                activity.startActivity(intent);
                toast(activity.getString(R.string.update_permission_need));
            } catch (RuntimeException e) {
                Log.w(TAG, "open unknown-app-sources settings failed", e);
                awaitingInstallPermission = false;
                pendingInstallUri = null;
                clearPendingDownloadState();
                toast(activity.getString(R.string.update_permission_denied));
            }
            return;
        }
        launchInstall(uri);
    }

    private void launchInstall(Uri uri) {
        if (destroyed || activity.isFinishing()) {
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, APK_MIME);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            activity.startActivity(intent);
            // 已经交给系统安装器：清掉 pending 记录，避免下次启动重复处理
            clearPendingDownloadState();
        } catch (RuntimeException e) {
            Log.w(TAG, "launch install intent failed", e);
            toast(activity.getString(R.string.update_install_failed));
        }
    }

    private boolean canInstallPackages() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                || activity.getPackageManager().canRequestPackageInstalls();
    }

    // ------------------------------------------------------ 持久化恢复 --

    private void loadPendingDownload() {
        downloadId = store.getPendingDownloadId();
        downloadVersion = store.getPendingDownloadVersion();
        downloadSha256 = store.getPendingDownloadSha256();
        downloadSize = store.getPendingDownloadSize();
    }

    private void clearPendingDownloadState() {
        downloadStarted = false;
        installing = false;
        pendingInstallUri = null;
        downloadId = 0L;
        downloadVersion = "";
        downloadSha256 = "";
        downloadSize = 0L;
        store.clearPendingDownload();
    }

    /**
     * 进程被杀 / Activity 重建后续上未完成的下载：
     * 已完成但没装上的会重新走校验 + 安装，失败/找不到记录的清掉。
     */
    private void resumePendingDownload() {
        if (downloadStarted) {
            return;
        }
        if (downloadId == 0L) {
            loadPendingDownload();
        }
        if (downloadId == 0L || downloads == null) {
            return;
        }
        if (!registerReady()) {
            return;
        }
        Cursor cursor = null;
        try {
            cursor = downloads.query(new DownloadManager.Query().setFilterById(downloadId));
            if (cursor == null || !cursor.moveToFirst()) {
                clearPendingDownloadState();
                return;
            }
            int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
            if (status == DownloadManager.STATUS_FAILED) {
                clearPendingDownloadState();
                return;
            }
            if (status == DownloadManager.STATUS_SUCCESSFUL) {
                downloadStarted = true;
                handleDownloadComplete(downloadId);
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "resume pending download failed", e);
            clearPendingDownloadState();
        } finally {
            if (cursor != null) {
                cursor.close();
            }
        }
    }

    private boolean registerReady() {
        registerDownloadReceiver();
        return receiverRegistered;
    }

    // ------------------------------------------------------------ 杂项 --

    private void failDownload() {
        clearPendingDownloadState();
        showFailure(activity.getString(R.string.update_download_failed), true);
    }

    private void showFailure(String message, boolean retryable) {
        if (destroyed || activity.isFinishing() || activity.isDestroyed()) {
            return;
        }
        MaterialAlertDialogBuilder builder = new MaterialAlertDialogBuilder(activity)
                .setTitle(R.string.update_failed_title)
                .setMessage(message)
                .setNegativeButton(R.string.cancel, null);
        if (retryable && activeLink != null) {
            builder.setPositiveButton(R.string.update_retry,
                    (dialog, which) -> startDownload(activeLink));
        }
        showSafely(builder);
    }

    /**
     * 弹窗兜底：下载完成广播可能在 Activity 已进入后台/正在销毁的瞬间到达，
     * 直接 show() 有极小概率抛 BadTokenException；这里不让它把进程带崩。
     */
    private void showSafely(MaterialAlertDialogBuilder builder) {
        try {
            builder.show();
        } catch (RuntimeException e) {
            Log.w(TAG, "show update dialog failed", e);
        }
    }

    private void toast(String message) {
        if (message == null || message.isEmpty()) {
            return;
        }
        Toast.makeText(activity, message, Toast.LENGTH_SHORT).show();
    }

    private static String safeVersion(String version) {
        String raw = version == null ? "" : version.trim();
        StringBuilder sb = new StringBuilder(raw.length());
        for (int i = 0; i < raw.length(); i += 1) {
            char c = raw.charAt(i);
            if (Character.isLetterOrDigit(c) || c == '.' || c == '-' || c == '_') {
                sb.append(c);
            }
        }
        return sb.length() == 0 ? "update" : sb.toString();
    }
}