package com.qiniao.ephemeral;

/** Shared lock for session mutation and background notification commits. */
final class SyncSessionGuard {
    static final Object LOCK = new Object();

    private SyncSessionGuard() { }
}
