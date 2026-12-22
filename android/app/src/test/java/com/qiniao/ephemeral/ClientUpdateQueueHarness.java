package com.qiniao.ephemeral;

public final class ClientUpdateQueueHarness {
    private static int checks;

    public static void main(String[] args) {
        ClientUpdateQueue<String> queue = new ClientUpdateQueue<>();
        check(queue.offer("first", "1.1", false), "first update can display");
        check("first".equals(queue.poll().payload), "first update is active");
        check(!queue.offer("duplicate", "1.1", false), "visible duplicate is coalesced");
        check(!queue.offer("second", "1.2", false), "ordinary update waits");
        check(!queue.offer("latest", "1.3", false), "latest ordinary replaces pending");
        queue.dismissed();
        check("latest".equals(queue.poll().payload), "latest pending survives dismissal");
        check(queue.offer("forced", "1.3", true), "same version can escalate to force");
        check(queue.poll() == null, "pending does not replace active until dismissed");
        check(queue.offer("new-force", "1.4", true), "latest force replaces pending force");
        check(queue.offer("ordinary", "1.5", false), "pending force retains priority");
        queue.dismissed();
        ClientUpdateQueue.Update<String> forced = queue.poll();
        check(forced.force && "new-force".equals(forced.payload), "force not overwritten by ordinary");
        check(!queue.offer("same-force", "1.4", true), "visible force is not reopened");
        check(!queue.offer("future", "1.6", false), "ordinary cannot preempt active force");
        check(queue.offer("latest-force", "1.7", true), "new force preempts active force");
        queue.dismissed();
        check("latest-force".equals(queue.poll().payload), "latest force is shown");

        ClientUpdateQueue<String> ordinary = new ClientUpdateQueue<>();
        ordinary.offer("cancel", "2.0", false);
        ordinary.poll();
        ordinary.dismissed();
        check(ordinary.poll() == null, "cancel or ignore closes without reopening");
        check(ordinary.offer("repush", "2.0", false), "next push is not permanently ignored");
        check("repush".equals(ordinary.poll().payload), "repush can display same version");
        System.out.println("Client update queue passed (" + checks + " checks).");
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
        checks++;
    }

    private ClientUpdateQueueHarness() {
    }
}
