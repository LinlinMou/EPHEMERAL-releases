package com.qiniao.ephemeral.bridge;

import android.app.Application;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.os.Build;

/** 应用入口：只负责建通知渠道（前台服务与 UI 都要用）。 */
public final class BridgeApp extends Application {
    public static final String CHANNEL_STATUS = "qiniao_bridge_status";

    @Override
    public void onCreate() {
        super.onCreate();
        ensureChannel();
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) {
            return;
        }
        if (manager.getNotificationChannel(CHANNEL_STATUS) != null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_STATUS,
                getString(R.string.notif_channel_name),
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription(getString(R.string.notif_channel_desc));
        channel.setShowBadge(false);
        channel.enableVibration(false);
        channel.enableLights(false);
        channel.setSound(null, null);
        manager.createNotificationChannel(channel);
    }
}