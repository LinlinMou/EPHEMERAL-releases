package com.qiniao.ephemeral;

import android.content.Context;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Performs a bounded, authenticated cursor pull without ACKing server messages. */
public final class MessageSyncWorker extends Worker {
    static final String KEY_MESSAGE_ID = "messageId";
    static final String KEY_SESSION_ID = "sessionId";
    static final String KEY_TARGET_CURSOR = "syncCursor";
    static final String KEY_PUSH_TRIGGERED = "pushTriggered";
    static final String KEY_CONTINUATION_DEPTH = "continuationDepth";

    private static final Object SYNC_LOCK = new Object();
    private static final String TAG = "QiNiaoSync";
    private volatile HttpURLConnection activeConnection;

    public MessageSyncWorker(Context context, WorkerParameters params) { super(context, params); }

    @NonNull
    @Override
    public Result doWork() {
        synchronized (SYNC_LOCK) {
            return runSync();
        }
    }

    @Override
    public void onStopped() {
        HttpURLConnection connection = activeConnection;
        if (connection != null) connection.disconnect();
        super.onStopped();
    }

    private Result runSync() {
        Context context = getApplicationContext();
        if (AppVisibility.isForeground()) return Result.success();
        SessionTokenVault.Session session = SessionTokenVault.load(context);
        if (session == null) return Result.success();
        String expectedSessionId = getInputData().getString(KEY_SESSION_ID);
        if (expectedSessionId != null && !expectedSessionId.equals(session.sessionId)) {
            return Result.success();
        }

        MessageSyncCursor target = MessageSyncCursor.parse(getInputData().getString(KEY_TARGET_CURSOR));
        MessageSyncCursor current = SyncStateStore.ensureInitialized(context, session.sessionId, target);
        if (target != null && current.compareTo(target) >= 0) return Result.success();

        MessageSyncCursor runStart = current;
        int remaining = 0;
        boolean unreadRefreshAttempted = false;
        boolean pushTriggered = getInputData().getBoolean(KEY_PUSH_TRIGGERED, false);
        String targetMessageId = getInputData().getString(KEY_MESSAGE_ID);
        int continuationDepth = Math.max(0, getInputData().getInt(KEY_CONTINUATION_DEPTH, 0));
        for (int page = 0; page < MessageSyncPolicy.MAX_PAGES_PER_RUN; page++) {
            if (isStopped() || AppVisibility.isForeground()
                    || !isCurrentSession(context, session)) return Result.success();
            MessageSyncCursor before = current;
            PullResult pull;
            try {
                pull = pullPage(session.token, current);
            } catch (HttpStatusException e) {
                if (isStopped()) return Result.success();
                if (e.retryable && MessageSyncPolicy.shouldRetry(getRunAttemptCount())) return Result.retry();
                return Result.failure();
            } catch (IOException e) {
                if (isStopped()) return Result.success();
                return MessageSyncPolicy.shouldRetry(getRunAttemptCount()) ? Result.retry() : Result.failure();
            } catch (Exception e) {
                return isStopped() ? Result.success() : Result.failure();
            }

            if (isStopped() || AppVisibility.isForeground()
                    || !isCurrentSession(context, session)) return Result.success();
            NotificationCenter notifications = new NotificationCenter(context);
            for (int i = 0; i < pull.items.length(); i++) {
                if (isStopped()) return Result.success();
                JSONObject item = pull.items.optJSONObject(i);
                if (item == null || !MessageSyncPolicy.shouldNotifyPushMessage(
                        pushTriggered, targetMessageId, item.optString("message_id", ""))) continue;
                String groupId = item.optString("group_id", "");
                String contactKind = groupId.isEmpty() ? "user" : "group";
                String contactId = groupId.isEmpty() ? item.optString("from", "") : groupId;
                if (SyncStateStore.isContactMuted(context, session.sessionId,
                        contactKind, contactId)) continue;
                JSONObject payload = MessageNotificationMapper.map(item);
                if (payload == null) continue;
                synchronized (SyncSessionGuard.LOCK) {
                    if (isStopped() || AppVisibility.isForeground()
                            || !isCurrentSession(context, session)) return Result.success();
                    notifications.showMessageOnce(
                            payload, session.sessionId, payload.optString("id", ""));
                }
            }
            if (!unreadRefreshAttempted) {
                unreadRefreshAttempted = true;
                // Best-effort: a new server exposes the authoritative total at
                // GET /api/unread. Old servers return 404/HTML, which is ignored
                // and keeps the legacy Math.max behavior. Never fail the pull for this.
                refreshUnreadBadge(context, session, notifications);
            }
            synchronized (SyncSessionGuard.LOCK) {
                if (isStopped() || AppVisibility.isForeground()
                        || !isCurrentSession(context, session)) return Result.success();
                if (pull.cursor != null && pull.cursor.compareTo(current) > 0) {
                    current = SyncStateStore.advance(context, session.sessionId, pull.cursor);
                }
            }
            remaining = pull.remaining;

            if (target != null && current.compareTo(target) >= 0) return Result.success();
            if (remaining <= 0 || current.compareTo(before) <= 0) return Result.success();
        }

        if (MessageSyncPolicy.shouldScheduleContinuation(continuationDepth, remaining,
                runStart, current, MessageSyncPolicy.MAX_PAGES_PER_RUN)) {
            synchronized (SyncSessionGuard.LOCK) {
                if (!isStopped() && !AppVisibility.isForeground()
                        && isCurrentSession(context, session)) {
                    SyncCoordinator.enqueueContinuation(context,
                            target == null ? null : target.encode(), pushTriggered,
                            session.sessionId, targetMessageId, continuationDepth + 1);
                }
            }
        }
        return Result.success();
    }

    /**
     * Pulls the authoritative unread total for badge/notification counts. This is
     * deliberately best-effort: the endpoint may not exist on an older server, the
     * response may be an HTML fallback, or the network may fail — in every case we
     * keep the existing count and never affect message pull / cursor progress.
     */
    private void refreshUnreadBadge(Context context, SessionTokenVault.Session session,
                                    NotificationCenter notifications) {
        if (isStopped() || AppVisibility.isForeground()
                || !isCurrentSession(context, session)) return;
        Integer total = fetchUnreadTotal(session.token);
        if (total == null || isStopped() || AppVisibility.isForeground()
                || !isCurrentSession(context, session)) return;
        synchronized (SyncSessionGuard.LOCK) {
            if (isStopped() || AppVisibility.isForeground()
                    || !isCurrentSession(context, session)) return;
            notifications.setUnread(MessageSyncPolicy.clampUnreadBadge(total));
        }
    }

    private Integer fetchUnreadTotal(String token) {
        HttpURLConnection connection = null;
        try {
            URL endpoint = new URL(new URL(Config.BASE_URL), "api/unread");
            if (!"https".equalsIgnoreCase(endpoint.getProtocol())
                    || !Config.HOST.equalsIgnoreCase(endpoint.getHost())) {
                return null;
            }
            connection = (HttpURLConnection) endpoint.openConnection();
            activeConnection = connection;
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(MessageSyncPolicy.HTTP_TIMEOUT_MS);
            connection.setReadTimeout(MessageSyncPolicy.HTTP_TIMEOUT_MS);
            connection.setUseCaches(false);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("Authorization", "Bearer " + token);
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) return null;
            InputStream stream = connection.getInputStream();
            String responseText = stream == null ? "" : readBounded(stream);
            JSONObject response = new JSONObject(responseText);
            Object rawUnread = response.opt("unread");
            if (!(rawUnread instanceof JSONObject)) return null;
            Object rawTotal = ((JSONObject) rawUnread).opt("total");
            if (!(rawTotal instanceof Number)) return null;
            double total = ((Number) rawTotal).doubleValue();
            if (!Double.isFinite(total) || total < 0 || total != Math.rint(total)
                    || total > Integer.MAX_VALUE) {
                return null;
            }
            return (int) total;
        } catch (Exception e) {
            if (!isStopped()) Log.d(TAG, "unread badge refresh unavailable", e);
            return null;
        } finally {
            if (activeConnection == connection) activeConnection = null;
            if (connection != null) connection.disconnect();
        }
    }

    private PullResult pullPage(String token, MessageSyncCursor cursor) throws Exception {
        URL endpoint = new URL(new URL(Config.BASE_URL), "api/messages/pull");
        if (!"https".equalsIgnoreCase(endpoint.getProtocol())
                || !Config.HOST.equalsIgnoreCase(endpoint.getHost())) {
            throw new IOException("Unexpected sync endpoint");
        }
        HttpURLConnection connection = (HttpURLConnection) endpoint.openConnection();
        activeConnection = connection;
        connection.setRequestMethod("POST");
        connection.setConnectTimeout(MessageSyncPolicy.HTTP_TIMEOUT_MS);
        connection.setReadTimeout(MessageSyncPolicy.HTTP_TIMEOUT_MS);
        connection.setUseCaches(false);
        connection.setInstanceFollowRedirects(false);
        connection.setDoOutput(true);
        connection.setRequestProperty("Accept", "application/json");
        connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        connection.setRequestProperty("Authorization", "Bearer " + token);
        JSONObject request = new JSONObject();
        request.put("limit", MessageSyncPolicy.PAGE_SIZE);
        request.put("since", cursor.createdAt());
        request.put("after", cursor.id());
        byte[] body = request.toString().getBytes(StandardCharsets.UTF_8);

        try {
            if (isStopped()) throw new IOException("Sync work stopped");
            connection.setFixedLengthStreamingMode(body.length);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(body);
            }
            int status = connection.getResponseCode();
            InputStream stream = status >= 200 && status < 300
                    ? connection.getInputStream() : connection.getErrorStream();
            String responseText = stream == null ? "" : readBounded(stream);
            if (status < 200 || status >= 300) {
                boolean retryable = status == 408 || status == 429 || status >= 500;
                throw new HttpStatusException(status, retryable);
            }
            JSONObject response = new JSONObject(responseText);
            Object rawVersion = response.opt("version");
            if (!(rawVersion instanceof String) || ((String) rawVersion).isEmpty()) {
                throw new IOException("Missing response version");
            }
            Object rawItems = response.opt("items");
            if (!(rawItems instanceof JSONArray)) throw new IOException("Missing items array");
            JSONArray items = (JSONArray) rawItems;
            if (items.length() > MessageSyncPolicy.PAGE_SIZE) throw new IOException("Page exceeds limit");

            Object rawRemaining = response.opt("remaining");
            if (!(rawRemaining instanceof Number)) throw new IOException("Missing remaining count");
            double remainingNumber = ((Number) rawRemaining).doubleValue();
            if (!Double.isFinite(remainingNumber) || remainingNumber < 0
                    || remainingNumber != Math.rint(remainingNumber)
                    || remainingNumber > Integer.MAX_VALUE) {
                throw new IOException("Invalid remaining count");
            }
            int remaining = (int) remainingNumber;

            MessageSyncCursor next = null;
            Object rawCursorValue = response.opt("cursor");
            if (rawCursorValue != null && rawCursorValue != JSONObject.NULL) {
                if (!(rawCursorValue instanceof JSONObject)) throw new IOException("Invalid cursor object");
                JSONObject rawCursor = (JSONObject) rawCursorValue;
                Object rawCreatedAt = rawCursor.opt("created_at");
                Object rawId = rawCursor.opt("id");
                if (!(rawCreatedAt instanceof Number) || !(rawId instanceof String)) {
                    throw new IOException("Invalid cursor fields");
                }
                double createdAt = ((Number) rawCreatedAt).doubleValue();
                if (!Double.isFinite(createdAt) || createdAt < 0 || createdAt != Math.rint(createdAt)) {
                    throw new IOException("Invalid cursor timestamp");
                }
                next = MessageSyncCursor.of((long) createdAt, (String) rawId);
                if (next == null) throw new IOException("Invalid cursor value");
            }

            MessageSyncCursor lastItem = null;
            for (int i = 0; i < items.length(); i++) {
                Object rawItem = items.opt(i);
                if (!(rawItem instanceof JSONObject)) throw new IOException("Invalid item row");
                JSONObject item = (JSONObject) rawItem;
                Object rawItemTime = item.opt("created_at");
                Object rawItemId = item.opt("message_id");
                Object rawSender = item.opt("from");
                Object rawEnvelope = item.opt("envelope");
                if (!(rawItemTime instanceof Number) || !(rawItemId instanceof String)
                        || ((String) rawItemId).isEmpty() || ((String) rawItemId).length() > 128
                        || !(rawSender instanceof String) || ((String) rawSender).isEmpty()
                        || !(rawEnvelope instanceof JSONObject)) {
                    throw new IOException("Invalid item fields");
                }
                double itemTime = ((Number) rawItemTime).doubleValue();
                if (!Double.isFinite(itemTime) || itemTime < 0 || itemTime != Math.rint(itemTime)) {
                    throw new IOException("Invalid item timestamp");
                }
                MessageSyncCursor itemCursor = MessageSyncCursor.of((long) itemTime, (String) rawItemId);
                if (itemCursor == null || (lastItem != null && itemCursor.compareTo(lastItem) <= 0)) {
                    throw new IOException("Unordered item cursors");
                }
                lastItem = itemCursor;
            }
            if (!MessageSyncPolicy.isValidPage(items.length(), remaining,
                    MessageSyncPolicy.PAGE_SIZE, cursor, next, lastItem)) {
                throw new IOException("Invalid page progression");
            }
            return new PullResult(items, remaining, next);
        } finally {
            if (activeConnection == connection) activeConnection = null;
            connection.disconnect();
        }
    }

    private static boolean isCurrentSession(Context context, SessionTokenVault.Session expected) {
        SessionTokenVault.Session current = SessionTokenVault.load(context);
        return current != null && current.sessionId.equals(expected.sessionId)
                && current.token.equals(expected.token);
    }

    private static String readBounded(InputStream input) throws IOException {
        try (InputStream source = input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int total = 0;
            int count;
            while ((count = source.read(buffer)) != -1) {
                total += count;
                if (total > MessageSyncPolicy.MAX_RESPONSE_BYTES) {
                    throw new IOException("Sync response exceeds limit");
                }
                output.write(buffer, 0, count);
            }
            return output.toString(StandardCharsets.UTF_8.name());
        }
    }

    private static final class PullResult {
        final JSONArray items;
        final int remaining;
        final MessageSyncCursor cursor;
        PullResult(JSONArray items, int remaining, MessageSyncCursor cursor) {
            this.items = items;
            this.remaining = remaining;
            this.cursor = cursor;
        }
    }

    private static final class HttpStatusException extends IOException {
        final boolean retryable;
        HttpStatusException(int status, boolean retryable) {
            super("Sync HTTP status " + status);
            this.retryable = retryable;
        }
    }
}
