package com.qiniao.ephemeral;

/** Monotonic cursor used by the native background puller. */
final class MessageSyncCursor implements Comparable<MessageSyncCursor> {
    private final long createdAt;
    private final String id;

    private MessageSyncCursor(long createdAt, String id) {
        this.createdAt = createdAt;
        this.id = id;
    }

    static MessageSyncCursor of(long createdAt, String id) {
        if (createdAt < 0 || id == null || id.length() > 64 || id.indexOf(':') >= 0) return null;
        return new MessageSyncCursor(createdAt, id);
    }

    static MessageSyncCursor initial(long createdAt) {
        return of(Math.max(0, createdAt), "");
    }

    static MessageSyncCursor parse(String encoded) {
        if (encoded == null) return null;
        int separator = encoded.indexOf(':');
        if (separator <= 0) return null;
        try {
            return of(Long.parseLong(encoded.substring(0, separator)), encoded.substring(separator + 1));
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    long createdAt() { return createdAt; }
    String id() { return id; }
    String encode() { return createdAt + ":" + id; }

    @Override
    public int compareTo(MessageSyncCursor other) {
        if (other == null) return 1;
        int time = Long.compare(createdAt, other.createdAt);
        return time != 0 ? time : id.compareTo(other.id);
    }

    @Override
    public boolean equals(Object other) {
        if (!(other instanceof MessageSyncCursor)) return false;
        MessageSyncCursor cursor = (MessageSyncCursor) other;
        return createdAt == cursor.createdAt && id.equals(cursor.id);
    }

    @Override
    public int hashCode() { return 31 * Long.hashCode(createdAt) + id.hashCode(); }
}
