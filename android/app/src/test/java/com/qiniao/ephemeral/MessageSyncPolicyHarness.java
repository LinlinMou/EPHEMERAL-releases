package com.qiniao.ephemeral;

public final class MessageSyncPolicyHarness {
    public static void main(String[] args) {
        MessageSyncCursor pushTarget = MessageSyncCursor.of(1_700_000_000_000L, "message-1");
        assertCursor("1700000000000:", MessageSyncPolicy.initialCursor(pushTarget, 99L),
                "first push sync starts at its timestamp to exclude old history");
        assertCursor("200:", MessageSyncPolicy.initialCursor(null, 200L),
                "first periodic sync starts now to exclude old history");
        assertCursor("0:", MessageSyncPolicy.initialCursor(null, -1L),
                "initial timestamp never goes negative");
        check(true, MessageSyncPolicy.shouldNotifyPushMessage(true, "new-1", "new-1"),
                "matching FCM message is eligible");
        check(false, MessageSyncPolicy.shouldNotifyPushMessage(true, "new-1", "old-1"),
                "other pulled messages are not eligible");
        check(false, MessageSyncPolicy.shouldNotifyPushMessage(false, "new-1", "new-1"),
                "fallback sync cannot notify");
        check(false, MessageSyncPolicy.shouldNotifyPushMessage(true, "", "new-1"),
                "missing FCM id cannot fall back to any message");
        java.util.Set<String> muted = new java.util.HashSet<>();
        muted.add("user:alice");
        muted.add("group:42");
        check(true, MessageSyncPolicy.isContactMuted(muted, "user", "alice"),
                "muted user contact matches");
        check(true, MessageSyncPolicy.isContactMuted(muted, "group", "42"),
                "muted group contact matches");
        check(false, MessageSyncPolicy.isContactMuted(muted, "user", "bob"),
                "unmuted contact remains eligible");
        check(false, MessageSyncPolicy.isContactMuted(muted, "group", "user:alice"),
                "invalid contact key cannot match");
        check(true, MessageSyncPolicy.clampUnreadBadge(-1) == 0, "negative unread badge total clamps to zero");
        check(true, MessageSyncPolicy.clampUnreadBadge(7) == 7, "unread badge total below cap is preserved");
        check(true, MessageSyncPolicy.clampUnreadBadge(99) == 99, "unread badge total at cap is preserved");
        check(true, MessageSyncPolicy.clampUnreadBadge(120) == 99, "unread badge total follows the title 99+ cap");
        System.out.println("Message sync policy: " + passed + " passed, " + failed + " failed");
        if (failed != 0) System.exit(1);
    }

    private static void assertCursor(String expected, MessageSyncCursor actual, String label) {
        if (actual == null || !expected.equals(actual.encode())) {
            throw new AssertionError(label + ": expected " + expected + ", got "
                    + (actual == null ? "null" : actual.encode()));
        }
        passed++;
    }

    private static void check(boolean expected, boolean actual, String label) {
        if (expected != actual) {
            failed++;
            System.err.println("FAIL: " + label);
            return;
        }
        passed++;
    }

    private MessageSyncPolicyHarness() { }

    private static int passed;
    private static int failed;
}
