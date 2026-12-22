package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.Random;

public class BackoffTest {

    /** 用固定种子的 Random 验证区间与增长曲线（契约 §3.3：1s→30s，±20%）。 */
    @Test
    public void growsFromOneSecondToThirtySecondsWithJitter() {
        Random random = new Random(42L);
        for (int attempt = 0; attempt <= 6; attempt++) {
            for (int i = 0; i < 50; i++) {
                long delay = Backoff.delayFor(attempt, random);
                long base = Math.min(Backoff.MAX_MS, Backoff.BASE_MS << attempt);
                assertTrue("delay must be >= 1s, got " + delay, delay >= 1000L);
                assertTrue("delay must be <= 36s, got " + delay, delay <= 36000L);
                assertTrue("delay " + delay + " outside ±20% of " + base,
                        delay >= Math.round(base * 0.8) - 1 && delay <= Math.round(base * 1.2) + 1);
            }
        }
    }

    /** 大 attempt 时封顶在 30s±20%，不会无限增长。 */
    @Test
    public void capsAtThirtySecondsForLargeAttempts() {
        Random random = new Random(7L);
        for (int attempt = 5; attempt <= 20; attempt++) {
            long min = Long.MAX_VALUE;
            long max = Long.MIN_VALUE;
            for (int i = 0; i < 100; i++) {
                long delay = Backoff.delayFor(attempt, random);
                min = Math.min(min, delay);
                max = Math.max(max, delay);
            }
            assertTrue("attempt " + attempt + " min " + min + " should be >= 24s", min >= 24000L);
            assertTrue("attempt " + attempt + " max " + max + " should be <= 36s", max <= 36000L);
        }
    }

    @Test
    public void negativeAttemptTreatedAsFirst() {
        Random random = new Random(1L);
        long delay = Backoff.delayFor(-3, random);
        assertTrue(delay >= 1000L && delay <= 1200L);
    }
}