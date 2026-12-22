package com.qiniao.ephemeral;

final class ClientUpdateQueue<T> {
    static final class Update<T> {
        final T payload;
        final String version;
        final boolean force;

        Update(T payload, String version, boolean force) {
            this.payload = payload;
            this.version = version;
            this.force = force;
        }
    }

    private Update<T> active;
    private Update<T> pending;

    boolean offer(T payload, String version, boolean force) {
        if (active != null && active.version.equals(version) && active.force == force) {
            return false;
        }
        if (pending == null || force || !pending.force) {
            pending = new Update<>(payload, version, force);
        }
        return active == null || pending.force;
    }

    Update<T> poll() {
        if (active != null) return null;
        active = pending;
        pending = null;
        return active;
    }

    void dismissed() {
        active = null;
    }
}
