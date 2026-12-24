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

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 通知中心：
 *   - 每个会话一条通知（tag = 会话键），多会话时再发一条聚合通知；
 *   - 通知点按带站内路径，回到应用后直接软跳转到对应会话；
 *   - 未读总数以页面标题（document.title）/ 服务端快照为准，活跃通知、聚合通知
 *     与静默角标载体的 number / 文案都使用同一个总数。
 */
final class NotificationCenter {

    private static final String TAG = "QiNiaoNotify";
    private static final String BADGE_TAG = "qiniao:badge";
    private static final int COLOR_BRAND = Color.parseColor("#B7D47F");

    private final Context context;
    private final NotificationManagerCompat managerCompat;
    /** 会话通知 / 未读总数在 Activity 与 Worker 之间共享。 */
    private static final MessageNotificationState state = new MessageNotificationState();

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

        // 没有会话通知时的静默角标载体：低重要性，不响铃 / 不振动 / 不弹横幅，
        // 只提供通知数字与桌面角标。
        NotificationChannel unreadBadge = new NotificationChannel(
                Config.CHANNEL_UNREAD_BADGE,
                context.getString(R.string.notify_channel_badge_name),
                NotificationManager.IMPORTANCE_LOW);
        unreadBadge.setDescription(context.getString(R.string.notify_channel_badge_desc));
        unreadBadge.setShowBadge(true);
        unreadBadge.setSound(null, null);
        unreadBadge.enableVibration(false);
        manager.createNotificationChannel(unreadBadge);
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
        int count = payload.optInt("count", state.unread());

        // 用户可能已经划掉/点掉旧通知；先按系统里的实际活跃通知收敛，避免聚合
        // 通知列出已经不存在的会话，也避免 setUnread() 刷新时把旧通知复活。
        boolean unmanagedChildren = pruneInactiveEntriesLocked();

        MessageNotificationState.Entry entry = new MessageNotificationState.Entry(
                title, body, path, silent, System.currentTimeMillis());
        state.record(tag, entry, count);

        postMessageLocked(tag, entry, false);
        postUnreadSurfacesLocked(false, unmanagedChildren);
    }

    /** 单条会话通知：number 与 subText 使用当前未读总数，不用 payload 里的旧计数。 */
    private void postMessageLocked(String tag, MessageNotificationState.Entry entry, boolean refresh) {
        int total = Math.max(state.unread(), 0);
        try {
            NotificationCompat.Builder builder = new NotificationCompat.Builder(
                    context, Config.CHANNEL_MESSAGES)
                    .setSmallIcon(R.drawable.ic_stat_qiniao)
                    .setColor(COLOR_BRAND)
                    .setContentTitle(entry.title)
                    .setContentText(entry.body)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(entry.body))
                    .setAutoCancel(true)
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                    .setGroup(Config.GROUP_KEY)
                    .setShowWhen(true)
                    .setWhen(entry.when)
                    .setNumber(total)
                    .setContentIntent(contentIntent(entry.path, tag));
            if (total > 1) {
                builder.setSubText(context.getString(R.string.notify_unread_text, total));
            }
            if (entry.silent) {
                builder.setSilent(true);
            }
            if (refresh) {
                // 只是同步总数：不要重复响铃 / 震动。
                builder.setOnlyAlertOnce(true);
            }
            managerCompat.notify(tag, Config.ID_MESSAGE, builder.build());
        } catch (SecurityException e) {
            Log.w(TAG, "notification permission missing", e);
        } catch (Throwable t) {
            Log.w(TAG, "notify failed", t);
        }
    }

    /**
     * 聚合通知：仅当有 2 个以上活跃会话时显示；文本计数同样使用未读总数。
     * 应用刚回到前台 / 未读总数暂时为空时，沿用会话数作为防御性兜底。
     */
    private void postSummaryIfNeededLocked(boolean refresh) {
        if (!state.shouldShowSummary()) {
            try {
                managerCompat.cancel(Config.ID_SUMMARY);
            } catch (Throwable ignored) {
                // 通知服务不可用时忽略
            }
            return;
        }
        try {
            int total = state.unread();
            String countText = total > 0
                    ? context.getString(R.string.notify_unread_text, total)
                    : context.getString(R.string.notify_summary_text, state.activeCount());
            NotificationCompat.InboxStyle style = new NotificationCompat.InboxStyle();
            int lines = 0;
            List<Map.Entry<String, MessageNotificationState.Entry>> entries = state.entries();
            for (int i = 0; i < entries.size() && lines < 5; i++) {
                style.addLine(entries.get(i).getValue().title);
                lines++;
            }
            style.setSummaryText(countText);

            NotificationCompat.Builder builder = new NotificationCompat.Builder(
                    context, Config.CHANNEL_MESSAGES)
                    .setSmallIcon(R.drawable.ic_stat_qiniao)
                    .setColor(COLOR_BRAND)
                    .setContentTitle(context.getString(R.string.notify_summary_title))
                    .setContentText(countText)
                    .setStyle(style)
                    .setGroup(Config.GROUP_KEY)
                    .setGroupSummary(true)
                    .setAutoCancel(true)
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setNumber(Math.max(total, 0))
                    .setContentIntent(contentIntent("/chat", "summary"));
            if (refresh) {
                builder.setOnlyAlertOnce(true);
            }
            managerCompat.notify(Config.ID_SUMMARY, builder.build());
        } catch (SecurityException e) {
            Log.w(TAG, "summary permission missing", e);
        } catch (Throwable t) {
            Log.w(TAG, "summary failed", t);
        }
    }

    /**
     * 静默角标载体：没有会话通知时，用一条静默通知把未读总数带到启动器角标；
     * 前台不显示（保持「前台不打扰」），切后台时由 onAppBackground() 重建。
     * 只有系统里还存在本进程无法管理的旧会话通知时才不显示，避免重复。
     */
    private void postBadgeCarrierIfNeededLocked(boolean hasUnmanagedChildren) {
        boolean shouldShow = state.shouldShowBadgeCarrier()
                && !hasUnmanagedChildren
                && !AppVisibility.isForeground();
        if (!shouldShow) {
            try {
                managerCompat.cancel(Config.ID_BADGE);
            } catch (Throwable ignored) {
                // 通知服务不可用时忽略
            }
            return;
        }
        try {
            String countText = context.getString(R.string.notify_unread_text, state.unread());
            NotificationCompat.Builder builder = new NotificationCompat.Builder(
                    context, Config.CHANNEL_UNREAD_BADGE)
                    .setSmallIcon(R.drawable.ic_stat_qiniao)
                    .setColor(COLOR_BRAND)
                    .setContentTitle(context.getString(R.string.notify_summary_title))
                    .setContentText(countText)
                    .setNumber(state.unread())
                    .setAutoCancel(false)
                    .setOnlyAlertOnce(true)
                    .setSilent(true)
                    .setPriority(NotificationCompat.PRIORITY_LOW)
                    .setShowWhen(false)
                    .setContentIntent(contentIntent("/chat", BADGE_TAG));
            managerCompat.notify(Config.ID_BADGE, builder.build());
        } catch (SecurityException e) {
            Log.w(TAG, "badge carrier permission missing", e);
        } catch (Throwable t) {
            Log.w(TAG, "badge carrier failed", t);
        }
    }

    /** 聚合通知与角标载体互斥：会话通知在时由会话通知 / 聚合通知承载数字。 */
    private void postUnreadSurfacesLocked(boolean refresh, boolean hasUnmanagedChildren) {
        postSummaryIfNeededLocked(refresh);
        postBadgeCarrierIfNeededLocked(hasUnmanagedChildren);
    }

    /**
     * 按系统当前活跃通知收敛内存状态；返回系统里是否还留有本进程不认识的
     * 会话通知（例如上一进程留下的通知）。聚合通知本身不算，因为本进程会按
     * 活跃会话重新生成 / 取消它。
     */
    private boolean pruneInactiveEntriesLocked() {
        NotificationManager manager =
                (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) {
            return false;
        }
        try {
            Set<String> activeTags = new HashSet<>();
            int activeChildren = 0;
            for (StatusBarNotification notification : manager.getActiveNotifications()) {
                if (notification.getId() == Config.ID_MESSAGE) {
                    activeChildren++;
                    if (notification.getTag() != null) {
                        activeTags.add(notification.getTag());
                    }
                }
            }
            state.retainTags(activeTags);
            return activeChildren > state.activeCount();
        } catch (Throwable t) {
            Log.w(TAG, "query active message notifications failed", t);
            return false;
        }
    }

    /** 重新上报所有仍活跃的会话通知（只更新计数，不重复提醒）。 */
    private void refreshActiveNotificationsLocked() {
        for (Map.Entry<String, MessageNotificationState.Entry> item : state.entries()) {
            postMessageLocked(item.getKey(), item.getValue(), true);
        }
    }

    /** 标题 / 服务端总数变化：刷新所有活跃通知与聚合通知，零则全部清理。 */
    void setUnread(int count) {
        synchronized (SyncSessionGuard.LOCK) {
            int total = state.setUnread(count);
            if (total == 0) {
                cancelAllMessageNotifications(context);
                return;
            }
            boolean unmanagedChildren = pruneInactiveEntriesLocked();
            refreshActiveNotificationsLocked();
            postUnreadSurfacesLocked(true, unmanagedChildren);
        }
    }

    void cancelMessage(String tag) {
        synchronized (SyncSessionGuard.LOCK) {
            if (tag == null || tag.isEmpty()) {
                return;
            }
            state.remove(tag);
            try {
                managerCompat.cancel(tag, Config.ID_MESSAGE);
            } catch (Throwable ignored) {
                // 通知服务不可用时忽略
            }
            boolean unmanagedChildren = pruneInactiveEntriesLocked();
            postUnreadSurfacesLocked(false, unmanagedChildren);
        }
    }

    /**
     * 清空所有消息通知与角标载体，但保留未读总数；回到前台、点按通知时调用。
     * 未读清零由 setUnread(0) 负责；切后台时 onAppBackground() 会用保留的总数
     * 重建静默角标载体，避免「回到应用后未读仍在、一按 Home 角标就没了」。
     */
    void cancelAllMessages() {
        synchronized (SyncSessionGuard.LOCK) {
            state.dismissActive();
            cancelMessageNotifications(context, true);
        }
    }

    /**
     * 切到后台：没有会话通知时用当前未读总数重建静默角标载体，让启动器角标
     * 与标题总数保持一致；前台不显示该载体。
     */
    void onAppBackground() {
        synchronized (SyncSessionGuard.LOCK) {
            if (state.unread() <= 0) {
                cancelAllMessageNotifications(context);
                return;
            }
            boolean unmanagedChildren = pruneInactiveEntriesLocked();
            refreshActiveNotificationsLocked();
            postUnreadSurfacesLocked(true, unmanagedChildren);
        }
    }

    static void cancelAllMessageNotifications(Context context) {
        synchronized (SyncSessionGuard.LOCK) {
            state.clear();
            cancelMessageNotifications(context, true);
        }
    }

    private static void cancelMessageNotifications(Context context, boolean includeBadge) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return;
        NotificationManager manager = (NotificationManager) context.getApplicationContext()
                .getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        try {
            for (StatusBarNotification notification : manager.getActiveNotifications()) {
                int id = notification.getId();
                if (id == Config.ID_MESSAGE || id == Config.ID_SUMMARY
                        || (includeBadge && id == Config.ID_BADGE)) {
                    manager.cancel(notification.getTag(), id);
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "cancel active message notifications failed", t);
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
