package com.qiniao.ephemeral;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.webkit.JavascriptInterface;

import org.json.JSONObject;
import org.json.JSONArray;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 暴露给页面的原生接口：window.QiNiaoNative。
 *
 * 只在注入脚本里调用；所有方法都切回主线程再处理，避免 WebView JavaBridge 线程
 * 直接操作通知/界面对象。方法名与 assets/inject/qiniao-bridge.js 的契约一一对应。
 */
public class NativeBridge {

    private static final String TAG = "QiNiaoNative";
    private static final long MAX_BLOB_BYTES = 200L * 1024 * 1024;

    private final MainActivity activity;
    /** blob 分块落盘：token -> 写入句柄。 */
    private final ConcurrentHashMap<String, BlobSink> blobSinks = new ConcurrentHashMap<>();
    private long sessionGeneration;

    NativeBridge(MainActivity activity) {
        this.activity = activity;
    }

    /** 收到一条新消息：json = {id, tag, title, body, path, group, count, silent} */
    @JavascriptInterface
    public void notifyMessage(String json) {
        final long generation;
        synchronized (SyncSessionGuard.LOCK) {
            generation = sessionGeneration;
        }
        activity.runOnUiThread(() -> {
            synchronized (SyncSessionGuard.LOCK) {
                if (activity.isFinishing() || activity.isDestroyed()
                        || generation != sessionGeneration
                        || SessionTokenVault.load(activity) == null) {
                    return;
                }
                activity.getNotifications().showMessage(json);
            }
        });
    }

    @JavascriptInterface
    public void markMessageSeen(String messageId) {
        synchronized (SyncSessionGuard.LOCK) {
            SessionTokenVault.Session session = SessionTokenVault.load(activity);
            if (session != null) {
                SyncStateStore.claimNotificationId(activity, session.sessionId, messageId);
            }
        }
    }

    @JavascriptInterface
    public void setContactMuted(String kind, String id, boolean muted) {
        synchronized (SyncSessionGuard.LOCK) {
            SessionTokenVault.Session session = SessionTokenVault.load(activity);
            if (session != null) {
                SyncStateStore.setContactMuted(activity, session.sessionId, kind, id, muted);
            }
        }
    }

    @JavascriptInterface
    public void setMutedContacts(String json) {
        synchronized (SyncSessionGuard.LOCK) {
            SessionTokenVault.Session session = SessionTokenVault.load(activity);
            if (session == null) return;
            try {
                SyncStateStore.replaceMutedContacts(activity, session.sessionId, new JSONArray(json));
            } catch (Exception ignored) {
                Log.w(TAG, "invalid muted contacts snapshot");
            }
        }
    }

    /** Securely retain the active WebView session for authenticated background pulls. */
    @JavascriptInterface
    public void setSession(String token, long expiresAt, String sessionId) {
        synchronized (SyncSessionGuard.LOCK) {
            SessionTokenVault.Session previous = SessionTokenVault.load(activity);
            SessionTokenVault.save(activity, token, expiresAt, sessionId);
            SessionTokenVault.Session current = SessionTokenVault.load(activity);
            boolean accountChanged = current == null || previous == null
                    || !previous.sessionId.equals(current.sessionId);
            if (accountChanged) {
                sessionGeneration++;
                NotificationCenter.cancelAllMessageNotifications(activity);
            }
            SyncCoordinator.cancelPending(activity);
        }
    }

    @JavascriptInterface
    public void clearSession() {
        synchronized (SyncSessionGuard.LOCK) {
            sessionGeneration++;
            SessionTokenVault.clear(activity);
            SyncCoordinator.cancelPending(activity);
            NotificationCenter.cancelAllMessageNotifications(activity);
        }
    }

    @JavascriptInterface
    public void showBackgroundDeliveryGuidance() {
        activity.runOnUiThread(activity::showBackgroundDeliveryGuidance);
    }

    /** 某个会话已读：撤掉该会话的通知。 */
    @JavascriptInterface
    public void cancelMessage(String tag) {
        activity.runOnUiThread(() -> activity.getNotifications().cancelMessage(tag));
    }

    /** 回到前台 / 点按通知：清空消息通知，但保留未读总数（切后台后重建角标载体）。 */
    @JavascriptInterface
    public void cancelAllMessages() {
        activity.runOnUiThread(() -> activity.getNotifications().cancelAllMessages());
    }

    /** 标题角标未读总数：刷新活跃通知 / 聚合通知，并维护启动器角标载体。 */
    @JavascriptInterface
    public void setUnread(int count) {
        activity.runOnUiThread(() -> activity.getNotifications().setUnread(count));
    }

    /** 站点主题色变化：同步状态栏 / 导航栏颜色。 */
    @JavascriptInterface
    public void setThemeColor(String color) {
        activity.runOnUiThread(() -> activity.applyThemeColor(color));
    }

    /** 页面里需要跳出 WebView 的链接（非本站）。 */
    @JavascriptInterface
    public void openExternal(String url) {
        activity.runOnUiThread(() -> activity.openExternalUrl(url));
    }

    @JavascriptInterface
    public void log(String message) {
        Log.d(TAG, String.valueOf(message));
    }

    /* ------------------------- blob 下载分块落盘 -------------------------
     * 站点用 URL.createObjectURL(blob) + <a download> 导出备份、下载图片/文件；
     * WebView 自身不会下载 blob:，所以由注入脚本读出字节、分块传过来，
     * 这里落到缓存文件，finish 时再发布到系统「下载」目录。
     */

    @JavascriptInterface
    public String beginBlobSave(String fileName, String mimeType) {
        try {
            File dir = new File(activity.getCacheDir(), "blob-save");
            if (!dir.exists() && !dir.mkdirs()) {
                return "";
            }
            String token = UUID.randomUUID().toString();
            File temp = new File(dir, token + ".part");
            BlobSink sink = new BlobSink(temp, sanitizeFileName(fileName),
                    mimeType == null || mimeType.trim().isEmpty()
                            ? "application/octet-stream" : mimeType.trim());
            sink.out = new FileOutputStream(temp);
            blobSinks.put(token, sink);
            return token;
        } catch (Throwable t) {
            Log.w(TAG, "beginBlobSave failed", t);
            return "";
        }
    }

    @JavascriptInterface
    public boolean appendBlobChunk(String token, String base64) {
        BlobSink sink = token == null ? null : blobSinks.get(token);
        if (sink == null || base64 == null) {
            return false;
        }
        try {
            byte[] chunk = Base64.decode(base64, Base64.DEFAULT);
            if (sink.written + chunk.length > MAX_BLOB_BYTES) {
                cancelBlobSave(token);
                activity.toast(R.string.toast_save_too_large);
                return false;
            }
            sink.out.write(chunk);
            sink.written += chunk.length;
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "appendBlobChunk failed", t);
            cancelBlobSave(token);
            return false;
        }
    }

    @JavascriptInterface
    public boolean finishBlobSave(String token) {
        BlobSink sink = token == null ? null : blobSinks.remove(token);
        if (sink == null) {
            return false;
        }
        try {
            sink.out.flush();
            sink.out.close();
        } catch (Throwable ignored) {
            // 关闭失败也可能已经写全，继续尝试发布
        }
        boolean ok;
        try {
            ok = publishBlob(sink);
        } catch (Throwable t) {
            Log.w(TAG, "publish blob failed", t);
            ok = false;
        }
        try {
            sink.file.delete();
        } catch (Throwable ignored) {
            // ignore
        }
        activity.toast(ok
                ? activity.getString(R.string.toast_save_ok, sink.name)
                : activity.getString(R.string.toast_save_failed));
        return ok;
    }

    @JavascriptInterface
    public void cancelBlobSave(String token) {
        BlobSink sink = token == null ? null : blobSinks.remove(token);
        if (sink == null) {
            return;
        }
        try {
            if (sink.out != null) {
                sink.out.close();
            }
        } catch (Throwable ignored) {
            // ignore
        }
        try {
            sink.file.delete();
        } catch (Throwable ignored) {
            // ignore
        }
    }

    private boolean publishBlob(BlobSink sink) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return publishToMediaStore(sink);
        }
        File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
        try {
            if (!dir.exists() && !dir.mkdirs()) {
                throw new IOException("mkdirs failed");
            }
            File target = uniqueTarget(dir, sink.name);
            copy(sink.file, target);
            MediaScannerConnection.scanFile(activity,
                    new String[]{target.getAbsolutePath()}, null, null);
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "publish to public downloads failed, fallback", t);
            File fallbackDir = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (fallbackDir == null) {
                return false;
            }
            try {
                if (!fallbackDir.exists() && !fallbackDir.mkdirs()) {
                    return false;
                }
                copy(sink.file, uniqueTarget(fallbackDir, sink.name));
                return true;
            } catch (Throwable t2) {
                Log.w(TAG, "publish fallback failed", t2);
                return false;
            }
        }
    }

    private boolean publishToMediaStore(BlobSink sink) {
        ContentResolver resolver = activity.getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, sink.name);
        values.put(MediaStore.MediaColumns.MIME_TYPE, sink.mime);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri uri = null;
        try {
            uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) {
                return false;
            }
            try (InputStream in = new FileInputStream(sink.file);
                 OutputStream out = resolver.openOutputStream(uri)) {
                if (out == null) {
                    return false;
                }
                copy(in, out);
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "publish to MediaStore failed", t);
            if (uri != null) {
                try {
                    resolver.delete(uri, null, null);
                } catch (Throwable ignored) {
                    // ignore
                }
            }
            return false;
        }
    }

    private static void copy(File source, File target) throws IOException {
        try (InputStream in = new FileInputStream(source);
             OutputStream out = new FileOutputStream(target)) {
            copy(in, out);
        }
    }

    private static void copy(InputStream in, OutputStream out) throws IOException {
        byte[] buffer = new byte[64 * 1024];
        int read;
        while ((read = in.read(buffer)) > 0) {
            out.write(buffer, 0, read);
        }
        out.flush();
    }

    private static File uniqueTarget(File dir, String name) {
        File target = new File(dir, name);
        if (!target.exists()) {
            return target;
        }
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        for (int i = 1; i < 500; i++) {
            File candidate = new File(dir, base + " (" + i + ")" + ext);
            if (!candidate.exists()) {
                return candidate;
            }
        }
        return new File(dir, System.currentTimeMillis() + "-" + name);
    }

    private static String sanitizeFileName(String raw) {
        String name = raw == null ? "" : raw.trim();
        name = name.replaceAll("[\\\\/:*?\"<>|\\r\\n\\t]", "_");
        if (name.isEmpty()) {
            name = "download";
        }
        if (name.length() > 120) {
            name = name.substring(0, 120);
        }
        return name;
    }

    private static final class BlobSink {
        final File file;
        final String name;
        final String mime;
        OutputStream out;
        long written;

        BlobSink(File file, String name, String mime) {
            this.file = file;
            this.name = name;
            this.mime = mime;
        }
    }

    /* ------------------------- 站点刷新与客户端更新（v76） -------------------------
     * 站点检测到 /healthz 的 build 变化时派发可取消的 `qiniao:site-update`；
     * 注入脚本 preventDefault 之后调用 siteUpdate()，由 MainActivity 弹原生对话框。
     * 客户端更新同理：注入脚本延迟几秒请求 GET /api/site/download，把返回的
     * JSON 原样交给 clientUpdate()，原生再按本机 versionName 比较后提示。
     */

    /**
     * 站点更新：json = {"build":"...","previous":"..."}。
     * 页面已经 preventDefault，这里只负责弹窗 / 自动刷新。
     */
    @JavascriptInterface
    public void siteUpdate(String json) {
        activity.runOnUiThread(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) {
                return;
            }
            activity.onSiteUpdate(json);
        });
    }

    /** 客户端更新：json 是 GET /api/site/download 的原始响应体（可能很大，原生再解析）。 */
    @JavascriptInterface
    public void clientUpdate(String json) {
        activity.runOnUiThread(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) {
                return;
            }
            activity.onClientUpdate(json);
        });
    }

    /** 页面可读取的客户端信息，便于站点做兼容分支。 */
    @JavascriptInterface
    public String getInfo() {
        JSONObject info = new JSONObject();
        try {
            info.put("versionName", activity.versionName());
            info.put("foreground", activity.isForeground());
            info.put("baseUrl", Config.BASE_URL);
            info.put("platform", "android");
            // 加速状态（优选节点、代理端口、最近一次测速耗时），便于排查
            info.put("accel", new JSONObject(NetworkTuner.get(activity).statusJson()));
        } catch (Exception ignored) {
            // JSONObject 不会在这里失败，兜底即可
        }
        return info.toString();
    }
}
