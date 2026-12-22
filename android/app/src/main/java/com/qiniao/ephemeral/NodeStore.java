package com.qiniao.ephemeral;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * 优选结果的本地缓存（SharedPreferences）。
 *
 * 只存「选了哪个 IP / 什么时候选的 / 当时是什么网络 / 轮转窗口偏移」，
 * 测速失败时绝不覆盖已有值，下次启动继续用缓存值。
 */
final class NodeStore {

    private static final String K_BEST_IP = "accel_best_ip";
    private static final String K_BEST_TS = "accel_best_ts";
    private static final String K_BEST_NET = "accel_best_net";
    private static final String K_BEST_SCORE = "accel_best_score";
    private static final String K_SWEEP_OFFSET = "accel_sweep_offset";
    private static final String K_ENABLED = "accel_enabled";
    private static final String K_APPLY_FAILED = "accel_proxy_apply_failed";

    private final SharedPreferences prefs;

    NodeStore(Context context) {
        this.prefs = context.getSharedPreferences(Config.PREFS, Context.MODE_PRIVATE);
    }

    boolean enabled() {
        return prefs.getBoolean(K_ENABLED, true);
    }

    void setEnabled(boolean enabled) {
        prefs.edit().putBoolean(K_ENABLED, enabled).apply();
    }

    String bestIp() {
        String ip = prefs.getString(K_BEST_IP, null);
        return ip == null || ip.isEmpty() ? null : ip;
    }

    long bestAt() {
        return prefs.getLong(K_BEST_TS, 0L);
    }

    String bestNet() {
        return prefs.getString(K_BEST_NET, "");
    }

    int bestScore() {
        return prefs.getInt(K_BEST_SCORE, -1);
    }

    void saveBest(String ip, String netType, int score) {
        if (ip == null || ip.isEmpty()) {
            return;
        }
        prefs.edit()
                .putString(K_BEST_IP, ip)
                .putLong(K_BEST_TS, System.currentTimeMillis())
                .putString(K_BEST_NET, netType == null ? "" : netType)
                .putInt(K_BEST_SCORE, score)
                .apply();
    }

    int sweepOffset() {
        return prefs.getInt(K_SWEEP_OFFSET, 0);
    }

    void setSweepOffset(int offset) {
        prefs.edit().putInt(K_SWEEP_OFFSET, offset).apply();
    }

    boolean proxyApplyFailed() {
        return prefs.getBoolean(K_APPLY_FAILED, false);
    }

    void setProxyApplyFailed(boolean failed) {
        prefs.edit().putBoolean(K_APPLY_FAILED, failed).apply();
    }
}