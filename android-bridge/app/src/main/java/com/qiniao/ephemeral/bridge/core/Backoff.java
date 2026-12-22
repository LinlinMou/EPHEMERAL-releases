package com.qiniao.ephemeral.bridge.core;

import java.util.Random;

/**
 * 重连退避：1s → 2s → 4s → 8s → 16s → 30s（封顶），每次 ±20% 抖动。
 *
 * 契约 §3.3：两条腿各自独立重连，1s→30s ±20%；链路 open 后计数归零。
 * 另外 AstrBot 侧同 X-Self-ID 快速重连会触发 aiocqhttp 误删缺陷，所以**下限锁死 1s**。
 */
public final class Backoff {
    public static final long BASE_MS = 1_000L;
    public static final long MAX_MS = 30_000L;
    private static final int MAX_EXP = 5; // 1s << 5 = 32s，已被 MAX_MS 截断

    private Backoff() {
    }

    /** attempt 从 0 开始（第一次重连）。带抖动，便于测试注入固定 Random。 */
    public static long delayFor(int attempt, Random rnd) {
        int exp = Math.min(Math.max(attempt, 0), MAX_EXP);
        long base = Math.min(MAX_MS, BASE_MS << exp);
        double jitter = 0.8d + rnd.nextDouble() * 0.4d; // ±20%
        long delay = Math.round(base * jitter);
        if (delay < BASE_MS) {
            delay = BASE_MS; // 契约硬要求：AstrBot 侧重连前至少等 1s
        }
        long upper = MAX_MS + MAX_MS / 5; // 36s
        return Math.min(delay, upper);
    }
}