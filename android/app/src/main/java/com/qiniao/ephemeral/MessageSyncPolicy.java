package com.qiniao.ephemeral;

import java.util.Set;

/** Pure sync limits shared by Android scheduling and JVM tests. */
final class MessageSyncPolicy {
    static final long FALLBACK_INTERVAL_MINUTES = 15L;
    static final int PAGE_SIZE = 50;
    static final int MAX_PAGES_PER_RUN = 3;
    static final int MAX_CONTINUATION_DEPTH = 2;
    static final int MAX_RETRIES = 4;
    static final int HTTP_TIMEOUT_MS = 10_000;
    static final int MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
    static final long DEFAULT_SOCKET_GRACE_MS = 30_000L;
    static final long MIN_SOCKET_GRACE_MS = 5_000L;
    static final long MAX_SOCKET_GRACE_MS = 120_000L;
    /** 与页面标题 (99+) 的展示口径一致：后台取到服务端精确总数时也压到这个上限。 */
    static final int MAX_UNREAD_BADGE = 99;

    static int clampUnreadBadge(int total) {
        if (total <= 0) return 0;
        return Math.min(total, MAX_UNREAD_BADGE);
    }

    static long clampSocketGrace(long requestedMs) {
        return Math.max(MIN_SOCKET_GRACE_MS, Math.min(MAX_SOCKET_GRACE_MS, requestedMs));
    }

    static boolean shouldRetry(int runAttemptCount) { return runAttemptCount < MAX_RETRIES; }

    static MessageSyncCursor initialCursor(MessageSyncCursor pushTarget, long now) {
        return MessageSyncCursor.initial(pushTarget == null
                ? Math.max(0L, now) : pushTarget.createdAt());
    }

    static boolean shouldNotifyPushMessage(boolean pushTriggered, String targetMessageId,
                                           String messageId) {
        return pushTriggered && targetMessageId != null && !targetMessageId.isEmpty()
                && messageId != null && targetMessageId.equals(messageId);
    }

    static String contactMuteKey(String kind, String id) {
        if (!("user".equals(kind) || "group".equals(kind)) || id == null || id.isEmpty()
                || id.length() > 128 || id.indexOf(':') >= 0) return null;
        return kind + ":" + id;
    }

    static boolean isContactMuted(Set<String> mutedKeys, String kind, String id) {
        String key = contactMuteKey(kind, id);
        return key != null && mutedKeys != null && mutedKeys.contains(key);
    }

    static boolean shouldContinue(int remaining, MessageSyncCursor previous,
                                  MessageSyncCursor next, int pagesRun) {
        return remaining > 0 && pagesRun >= MAX_PAGES_PER_RUN && previous != null
                && next != null && next.compareTo(previous) > 0;
    }

    static boolean isValidPage(int itemCount, int remaining, int pageSize,
                               MessageSyncCursor requestCursor, MessageSyncCursor nextCursor,
                               MessageSyncCursor lastItemCursor) {
        if (itemCount < 0 || itemCount > pageSize || remaining < 0 || requestCursor == null) return false;
        if (nextCursor != null && nextCursor.compareTo(requestCursor) < 0) return false;
        if (itemCount > 0 && (lastItemCursor == null || nextCursor == null
                || nextCursor.compareTo(requestCursor) <= 0
                || nextCursor.compareTo(lastItemCursor) < 0)) return false;
        return remaining == 0 || (nextCursor != null && nextCursor.compareTo(requestCursor) > 0);
    }

    static boolean shouldScheduleContinuation(int depth, int remaining,
                                              MessageSyncCursor previous,
                                              MessageSyncCursor next, int pagesRun) {
        return depth >= 0 && depth < MAX_CONTINUATION_DEPTH
                && shouldContinue(remaining, previous, next, pagesRun);
    }

    private MessageSyncPolicy() { }
}
