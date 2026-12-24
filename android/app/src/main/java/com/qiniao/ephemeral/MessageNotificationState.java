package com.qiniao.ephemeral;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Pure in-memory state behind Android message notifications.
 *
 * <p>NotificationCenter owns all Android rendering and synchronization. Keeping
 * the count rules here (authoritative title total, active-notification refresh,
 * silent badge carrier eligibility) lets the JVM harness verify them without an
 * Android runtime.</p>
 */
final class MessageNotificationState {

    /** Snapshot of one active conversation notification, in display order. */
    static final class Entry {
        final String title;
        final String body;
        final String path;
        final boolean silent;
        final long when;

        Entry(String title, String body, String path, boolean silent, long when) {
            this.title = title == null ? "" : title;
            this.body = body == null ? "" : body;
            this.path = path == null ? "" : path;
            this.silent = silent;
            this.when = when;
        }
    }

    private final Map<String, Entry> active = new LinkedHashMap<>();
    private int unread;

    /**
     * Records a conversation notification. The payload count is only a hint
     * (the page title may lag behind the message that just arrived), so it may
     * raise the total but never lowers it. An authoritative
     * {@link #setUnread(int)} call lowers it again.
     */
    int record(String tag, Entry entry, int payloadCount) {
        if (tag == null || tag.isEmpty() || entry == null) return unread;
        if (payloadCount > 0) unread = Math.max(unread, payloadCount);
        active.remove(tag);
        active.put(tag, entry);
        return unread;
    }

    /**
     * Applies an authoritative total from document.title or GET /api/unread.
     * Zero clears the conversation list and the total; positive values keep
     * existing entries so NotificationCenter can refresh them in place.
     */
    int setUnread(int total) {
        unread = Math.max(0, total);
        if (unread == 0) active.clear();
        return unread;
    }

    boolean remove(String tag) {
        return tag != null && active.remove(tag) != null;
    }

    /** Drops conversation entries without resetting the unread total. */
    void dismissActive() {
        active.clear();
    }

    /**
     * Keeps only entries whose notification is still active in the system
     * (the user may have swiped or tapped one away). A null set is ignored so
     * a failed system query never wipes the state.
     */
    void retainTags(Set<String> tags) {
        if (tags == null) return;
        active.keySet().retainAll(tags);
    }

    void clear() {
        active.clear();
        unread = 0;
    }

    int unread() {
        return unread;
    }

    int activeCount() {
        return active.size();
    }

    boolean isEmpty() {
        return active.isEmpty();
    }

    boolean shouldShowSummary() {
        return active.size() > 1;
    }

    /** True when the silent launcher-badge carrier must stand in for message notifications. */
    boolean shouldShowBadgeCarrier() {
        return active.isEmpty() && unread > 0;
    }

    List<Map.Entry<String, Entry>> entries() {
        return new ArrayList<>(active.entrySet());
    }
}
