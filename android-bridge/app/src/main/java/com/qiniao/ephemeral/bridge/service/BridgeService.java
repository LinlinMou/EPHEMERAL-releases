package com.qiniao.ephemeral.bridge.service;

import android.app.Notification;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

import com.qiniao.ephemeral.bridge.BridgeApp;
import com.qiniao.ephemeral.bridge.R;
import com.qiniao.ephemeral.bridge.core.Counters;
import com.qiniao.ephemeral.bridge.core.LinkStatus;
import com.qiniao.ephemeral.bridge.core.LogEntry;
import com.qiniao.ephemeral.bridge.net.BridgeAgent;
import com.qiniao.ephemeral.bridge.ui.MainActivity;

/**
 * 前台服务（dataSync）：让两条 WS 腿在息屏/切后台后继续跑。
 *
 * - 通知常驻、LOW 渠道、动作「停止」「打开」；
 * - 通知内容 = 两条腿状态（契约 §7.2）；
 * - START_STICKY：被系统回收后自行重启（配对凭据在安全存储里，重启即可继续中继）。
 */
public final class BridgeService extends Service {
    public static final String ACTION_START = "com.qiniao.ephemeral.bridge.action.START";
    public static final String ACTION_STOP = "com.qiniao.ephemeral.bridge.action.STOP";
    public static final String ACTION_OPEN = "com.qiniao.ephemeral.bridge.action.OPEN";

    private static final int NOTIFY_ID = 1001;
    private static final long NOTIFY_THROTTLE_MS = 900L;

    private BridgeAgent agent;
    private Handler main;
    private boolean foreground;
    private long lastNotifyAt;

    public static void start(Context context) {
        Intent intent = new Intent(context, BridgeService.class).setAction(ACTION_START);
        ContextCompat.startForegroundService(context, intent);
    }

    public static void stop(Context context) {
        Intent intent = new Intent(context, BridgeService.class).setAction(ACTION_STOP);
        try {
            context.startService(intent);
        } catch (Throwable ignored) {
            // 服务没起来也没关系
        }
    }

    private final BridgeAgent.Listener agentListener = new BridgeAgent.Listener() {
        @Override
        public void onStateChanged() {
            requestNotifyUpdate();
        }

        @Override
        public void onLog(LogEntry entry) {
            // 通知只显示链路状态，不显示日志内容（避免把帧内容带上通知栏）
        }

        @Override
        public void onPairingLost(String reason) {
            requestNotifyUpdate();
        }

        @Override
        public void onPairingCleared() {
            requestNotifyUpdate();
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        main = new Handler(Looper.getMainLooper());
        agent = BridgeAgent.get(this);
        agent.addListener(agentListener);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (ACTION_OPEN.equals(action)) {
            openApp();
            if (agent.isRunning()) {
                return START_STICKY;
            }
            stopSelfSafely();
            return START_NOT_STICKY;
        }
        if (ACTION_STOP.equals(action)) {
            agent.stop("通知栏停止");
            stopSelfSafely();
            return START_NOT_STICKY;
        }

        startForegroundSafely();
        if (!agent.isRunning() && !agent.start()) {
            // 未配对（或配对凭据不完整）：不留下一个空转的前台服务
            stopSelfSafely();
            return START_NOT_STICKY;
        }
        updateNotification();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        agent.removeListener(agentListener);
        if (agent.isRunning()) {
            agent.stop("服务结束");
        }
        foreground = false;
        main.removeCallbacksAndMessages(null);
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // ------------------------------------------------------------ 通知 --

    private void startForegroundSafely() {
        if (foreground) {
            return;
        }
        Notification notification = buildNotification();
        int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                ? ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                : 0;
        try {
            ServiceCompat.startForeground(this, NOTIFY_ID, notification, type);
            foreground = true;
        } catch (Throwable t) {
            // 某些 ROM 在缺通知权限时会抛，退化为普通前台服务调用
            try {
                startForeground(NOTIFY_ID, notification);
                foreground = true;
            } catch (Throwable ignored) {
                // 真起不来就停止，避免 ANR
                stopSelfSafely();
            }
        }
    }

    private void requestNotifyUpdate() {
        long now = System.currentTimeMillis();
        if (now - lastNotifyAt < NOTIFY_THROTTLE_MS) {
            return;
        }
        lastNotifyAt = now;
        updateNotification();
    }

    private void updateNotification() {
        if (!foreground) {
            return;
        }
        try {
            Notification notification = buildNotification();
            android.app.NotificationManager manager =
                    (android.app.NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (manager != null) {
                manager.notify(NOTIFY_ID, notification);
            }
        } catch (Throwable ignored) {
            // 通知失败不影响中继
        }
    }

    private Notification buildNotification() {
        LinkStatus platform = agent.platformStatus();
        LinkStatus peer = agent.peerStatus();
        String text = "平台 " + shortState(platform.state) + " · 对端 " + shortState(peer.state);
        if (!agent.hasPlatformConfig()) {
            text = agent.isManualEnabled() ? "直连配置不完整" : "未配对";
        } else {
            text = (agent.isManualEnabled() ? "直连 · " : "") + agent.modeLabel() + " · " + text;
        }

        PendingIntent openIntent = PendingIntent.getActivity(
                this,
                1,
                new Intent(this, MainActivity.class)
                        .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        PendingIntent stopIntent = PendingIntent.getService(
                this,
                2,
                new Intent(this, BridgeService.class).setAction(ACTION_STOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        PendingIntent openServiceIntent = PendingIntent.getService(
                this,
                3,
                new Intent(this, BridgeService.class).setAction(ACTION_OPEN),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Counters counters = agent.counters();
        String big = text + "\n收发 " + counters.fromPeerFrames() + "/" + counters.toPeerFrames()
                + " 帧 · 丢弃 " + counters.dropped();

        return new NotificationCompat.Builder(this, BridgeApp.CHANNEL_STATUS)
                .setSmallIcon(R.drawable.ic_stat_bridge)
                .setContentTitle(getString(R.string.notif_title))
                .setContentText(text)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(big))
                .setContentIntent(openIntent)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .addAction(0, getString(R.string.notif_action_stop), stopIntent)
                .addAction(0, getString(R.string.notif_action_open), openServiceIntent)
                .build();
    }

    private static String shortState(String state) {
        if (LinkStatus.OPEN.equals(state)) {
            return "✓";
        }
        if (LinkStatus.CONNECTING.equals(state)) {
            return "连接中";
        }
        if (LinkStatus.RETRYING.equals(state)) {
            return "重连中";
        }
        if (LinkStatus.LISTENING.equals(state)) {
            return "监听中";
        }
        if (LinkStatus.CLOSED.equals(state)) {
            return "已断开";
        }
        return "未开始";
    }

    private void openApp() {
        try {
            startActivity(new Intent(this, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP));
        } catch (Throwable ignored) {
            // ignore
        }
    }

    private void stopSelfSafely() {
        try {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        } catch (Throwable ignored) {
            // ignore
        }
        foreground = false;
        stopSelf();
    }
}