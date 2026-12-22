package com.qiniao.ephemeral;

/** Process-local visible-window state used to skip redundant background pulls. */
final class AppVisibility {
    private static volatile boolean foreground;

    static boolean isForeground() { return foreground; }
    static void setForeground(boolean value) { foreground = value; }

    private AppVisibility() { }
}
