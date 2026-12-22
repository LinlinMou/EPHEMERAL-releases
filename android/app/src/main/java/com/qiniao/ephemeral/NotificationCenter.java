package com.qiniao.ephemeral;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.os.Build;
import android.service.notification.StatusBarNotification;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

import org.json.JSONObject;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 通知中心：
 *   - 每个会话一条通知（tag = 会话键），多会话时再发一条聚合通知；
 *   - 通知点按带站内路径，回到应用后直接软跳转到对应会话。
 */
final class NotificationCenter {

    private static final String TAG = "QiNiaoNotify";
    private static final int COLOR_BRAND = Color.parseColor("#B7D47F");

    private final Context context;
    private final NotificationManagerCompat managerCompat;
    /** tag -> 会话标题，按最近活跃排序，用于聚合通知。 */
    private static final Map<String, String> active = new LinkedHashMap<>();
    private static int unread;

    NotificationCenter(Context context) {
        this.context = context.getApplicationContext();
        this.managerCompat = NotificationManagerCompat.from(this.context);
        ensureChannels();
    }

    void ensureChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager manager =
                (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) {
            return;
        }
        NotificationChannel messages = new NotificationChannel(
                Config.CHANNEL_MESSAGES,
                context.getString(R.string.notify_channel_messages_name),
                NotificationManager.IMPORTANCE_HIGH);
        messages.setDescription(context.getString(R.string.notify_channel_messages_desc));
        messages.enableVibration(true);
        messages.setShowBadge(true);
        manager.createNotificationChannel(messages);

    }

    /** 页面桥接上报的新消息。 */
    void showMessage(JSONObject payload) {
        if (payload != null) showMessage(payload.toString());
    }

    void showMessage(String json) {
        synchronized (SyncSessionGuard.LOCK) {
            showMessageLocked(json);
        }
    }

    boolean showMessageOnce(JSONObject payload, String sessionId, String messageId) {
        if (payload == null) return false;
        synchronized (SyncSessionGuard.LOCK) {
            if (!SyncStateStore.claimNotificationId(context, sessionId, messageId)) return false;
            showMessageLocked(payload.toString());
            return true;
        }
    }

    private void showMessageLocked(String json) {
        if (json == null || json.isEmpty()) {
            return;
        }
        JSONObject payload;
        try {
            payload = new JSONObject(json);
        } catch (Exception e) {
            Log.w(TAG, "bad payload", e);
            return;
        }

        String tag = optString(payload, "tag", "default");
        if (tag.isEmpty()) {
            tag = "default";
        }
        String title = optString(payload, "title", context.getString(R.string.app_name));
        String body = optString(payload, "body", "");
        String path = optString(payload, "path", "/chat");
        boolean silent = payload.optBoolean("silent", false);
        int count = payload.optInt("count", unread);
        if (count > 0) {
            unread = Math.max(unread, count);
        }
        active.remove(tag);
        active.put(tag, title);

        try {
            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, Config.CHANNEL_MESSAGES)
                    .setSmallIcon(R.drawable.ic_stat_qiniao)
                    .setColor(COLOR_BRAND)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                    .setAutoCancel(true)
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                    .setGroup(Config.GROUP_KEY)
                    .setShowWhen(true)
                    .setWhen(System.currentTimeMillis())
                    .setNumber(Math.max(count, 0))
                    .setContentIntent(contentIntent(path, tag));
            if (unread > 1) {
                builder.setSubText(context.getString(R.string.notify_summary_text, unread));
            }
            if (silent) {
                builder.setSilent(true);
            }
            managerCompat.notify(tag, Config.ID_MESSAGE, builder.build());
            postSummaryIfNeeded();
        } catch (SecurityException e) {
            Log.w(TAG, "notification permission missing", e);
        } catch (Throwable t) {
            Log.w(TAG, "notify failed", t);
        }
    }

    private void postSummaryIfNeeded() {
        if (active.size() <= 1) {
            managerCompat.cancel(Config.ID_SUMMARY);
            return;
        }
        try {
            NotificationCompat.InboxStyle style = new NotificationCompat.InboxStyle();
            int lines = 0;
            for (String name : active.values()) {
                if (lines++ >= 5) {
                    break;
                }
                style.addLine(name);
            }
            style.setSummaryText(context.getString(R.string.notify_summary_text, active.size()));

            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, Config.CHANNEL_MESSAGES)
                    .setSmallIcon(R.drawable.ic_stat_qiniao)
                    .setColor(COLOR_BRAND)
                    .setContentTitle(context.getString(R.string.notify_summary_title))
                    .setContentText(context.getString(R.string.notify_summary_text, active.size()))
                    .setStyle(style)
                    .setGroup(Config.GROUP_KEY)
                    .setGroupSummary(true)
                    .setAutoCancel(true)
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setNumber(unread)
                    .setContentIntent(contentIntent("/chat", "summary"));
            managerCompat.notify(Config.ID_SUMMARY, builder.build());
        } catch (SecurityException e) {
            Log.w(TAG, "summary permission missing", e);
        } catch (Throwable t) {
            Log.w(TAG, "summary failed", t);
        }
    }

    void cancelMessage(String tag) {
        synchronized (SyncSessionGuard.LOCK) {
            if (tag == null || tag.isEmpty()) {
                return;
            }
            active.remove(tag);
            try {
                managerCompat.cancel(tag, Config.ID_MESSAGE);
            } catch (Throwable ignored) {
                // 通知服务不可用时忽略
            }
            if (active.isEmpty()) {
                managerCompat.cancel(Config.ID_SUMMARY);
            } else {
                postSummaryIfNeeded();
            }
        }
    }

    void cancelAllMessages() {
        synchronized (SyncSessionGuard.LOCK) {
            cancelAllMessageNotifications(context);
        }
    }

    static void cancelAllMessageNotifications(Context context) {
        synchronized (SyncSessionGuard.LOCK) {
            active.clear();
            unread = 0;
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return;
            NotificationManager manager = (NotificationManager) context.getApplicationContext()
                    .getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) return;
            try {
                for (StatusBarNotification notification : manager.getActiveNotifications()) {
                    int id = notification.getId();
                    if (id == Config.ID_MESSAGE || id == Config.ID_SUMMARY) {
                        manager.cancel(notification.getTag(), id);
                    }
                }
            } catch (Throwable t) {
                Log.w(TAG, "cancel active message notifications failed", t);
            }
        }
    }

    void setUnread(int count) {
        synchronized (SyncSessionGuard.LOCK) {
            unread = Math.max(0, count);
            if (unread == 0) {
                cancelAllMessages();
            }
        }
    }

    private PendingIntent contentIntent(String path, String tag) {
        Intent intent = new Intent(context, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                | Intent.FLAG_ACTIVITY_SINGLE_TOP
                | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        intent.putExtra(Config.EXTRA_PATH, path == null || path.isEmpty() ? "/chat" : path);
        intent.putExtra(Config.EXTRA_TAG, tag);
        int requestCode = tag == null ? 0 : tag.hashCode();
        return PendingIntent.getActivity(context, requestCode, intent, pendingFlags());
    }

    private static int pendingFlags() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            return PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.FLAG_UPDATE_CURRENT;
    }

    private static String optString(JSONObject json, String key, String fallback) {
        String value = json.optString(key, null);
        return value == null ? fallback : value;
    }
}