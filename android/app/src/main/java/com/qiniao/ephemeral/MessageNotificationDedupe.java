package com.qiniao.ephemeral;

import java.util.Iterator;
import java.util.LinkedHashSet;

/** Pure bounded ledger shared by persisted notification dedupe and JVM regression tests. */
final class MessageNotificationDedupe {
    static final int MAX_IDS = 512;

    static boolean claim(LinkedHashSet<String> ids, String messageId) {
        if (ids == null || messageId == null || messageId.isEmpty() || messageId.length() > 128) {
            return false;
        }
        if (!ids.add(messageId)) return false;
        while (ids.size() > MAX_IDS) {
            Iterator<String> iterator = ids.iterator();
            if (!iterator.hasNext()) break;
            iterator.next();
            iterator.remove();
        }
        return true;
    }

    private MessageNotificationDedupe() { }
}
