package com.qiniao.ephemeral;

/** Pure policy for the site update dialog's "do not remind" checkbox and buttons. */
final class SiteUpdatePolicy {

    enum Choice {
        REFRESH,
        LATER
    }

    static final class Decision {
        /** Null means leave the persisted prompt preference unchanged. */
        final String modeToPersist;
        final boolean reload;

        Decision(String modeToPersist, boolean reload) {
            this.modeToPersist = modeToPersist;
            this.reload = reload;
        }
    }

    static Decision decide(boolean noReminderChecked, Choice choice) {
        if (choice == null) {
            throw new IllegalArgumentException("choice is required");
        }
        return new Decision(noReminderChecked ? Config.SITE_UPDATE_MODE_AUTO : null,
                choice == Choice.REFRESH);
    }

    private SiteUpdatePolicy() {
    }
}
