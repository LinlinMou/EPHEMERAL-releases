package com.qiniao.ephemeral;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;

import org.json.JSONArray;

import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.Set;

/** Stores one monotonic pull cursor per authenticated account. */
final class SyncStateStore {
    private static final String PREFS = "qiniao_message_sync";
    private static final String KEY_PREFIX = "cursor_v1_";

    static synchronized MessageSyncCursor current(Context context, String sessionId) {
        return MessageSyncCursor.parse(prefs(context).getString(key(sessionId), null));
    }

    static synchronized MessageSyncCursor ensureInitialized(
            Context context, String sessionId, MessageSyncCursor pushTarget) {
        MessageSyncCursor cursor = current(context, sessionId);
        if (cursor != null) return cursor;
        cursor = MessageSyncPolicy.initialCursor(pushTarget, System.currentTimeMillis());
        prefs(context).edit().putString(key(sessionId), cursor.encode()).commit();
        return cursor;
    }

    static synchronized MessageSyncCursor advance(
            Context context, String sessionId, MessageSyncCursor candidate) {
        if (candidate == null) return current(context, sessionId);
        MessageSyncCursor existing = current(context, sessionId);
        if (existing == null || candidate.compareTo(existing) > 0) {
            prefs(context).edit().putString(key(sessionId), candidate.encode()).commit();
            return candidate;
        }
        return existing;
    }

    static synchronized boolean claimNotificationId(Context context, String sessionId, String messageId) {
        if (messageId == null || messageId.isEmpty() || messageId.length() > 128) return false;
        String key = "notified_v1_" + accountKey(sessionId);
        LinkedHashSet<String> ids = new LinkedHashSet<>();
        try {
            JSONArray stored = new JSONArray(prefs(context).getString(key, "[]"));
            for (int i = 0; i < stored.length(); i++) {
                String storedId = stored.optString(i, "");
                if (!storedId.isEmpty() && storedId.length() <= 128) ids.add(storedId);
            }
        } catch (Exception ignored) {
            // A corrupt ledger is safely rebuilt from the next message.
        }
        if (!MessageNotificationDedupe.claim(ids, messageId)) return false;
        JSONArray stored = new JSONArray();
        for (String id : ids) stored.put(id);
        return prefs(context).edit().putString(key, stored.toString()).commit();
    }

    static synchronized void setContactMuted(Context context, String sessionId,
                                             String kind, String id, boolean muted) {
        String contactKey = MessageSyncPolicy.contactMuteKey(kind, id);
        if (contactKey == null) return;
        Set<String> keys = mutedContactKeys(context, sessionId);
        if (muted) keys.add(contactKey);
        else keys.remove(contactKey);
        writeMutedContactKeys(context, sessionId, keys);
    }

    static synchronized void replaceMutedContacts(Context context, String sessionId,
                                                  JSONArray values) {
        Set<String> keys = new HashSet<>();
        if (values != null) {
            for (int i = 0; i < values.length(); i++) {
                String value = values.optString(i, "");
                int separator = value.indexOf(':');
                if (separator <= 0) continue;
                String key = MessageSyncPolicy.contactMuteKey(
                        value.substring(0, separator), value.substring(separator + 1));
                if (key != null && key.equals(value)) keys.add(key);
            }
        }
        writeMutedContactKeys(context, sessionId, keys);
    }

    static synchronized boolean isContactMuted(Context context, String sessionId,
                                               String kind, String id) {
        return MessageSyncPolicy.isContactMuted(mutedContactKeys(context, sessionId), kind, id);
    }

    private static Set<String> mutedContactKeys(Context context, String sessionId) {
        String stored = prefs(context).getString("muted_contacts_v1_" + accountKey(sessionId), "[]");
        Set<String> keys = new HashSet<>();
        try {
            JSONArray values = new JSONArray(stored);
            for (int i = 0; i < values.length(); i++) {
                String value = values.optString(i, "");
                int separator = value.indexOf(':');
                if (separator <= 0) continue;
                String key = MessageSyncPolicy.contactMuteKey(
                        value.substring(0, separator), value.substring(separator + 1));
                if (key != null && key.equals(value)) keys.add(key);
            }
        } catch (Exception ignored) {
            return keys;
        }
        return keys;
    }

    private static void writeMutedContactKeys(Context context, String sessionId, Set<String> keys) {
        JSONArray values = new JSONArray();
        for (String key : keys) values.put(key);
        prefs(context).edit().putString(
                "muted_contacts_v1_" + accountKey(sessionId), values.toString()).apply();
    }

    private static String key(String sessionId) {
        return KEY_PREFIX + accountKey(sessionId);
    }

    private static String accountKey(String sessionId) {
        if (sessionId == null || sessionId.isEmpty()) throw new IllegalArgumentException("sessionId required");
        return Base64.encodeToString(
                sessionId.getBytes(StandardCharsets.UTF_8),
                Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private SyncStateStore() { }
}
