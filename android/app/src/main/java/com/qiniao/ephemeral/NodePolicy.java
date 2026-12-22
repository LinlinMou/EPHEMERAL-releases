package com.qiniao.ephemeral;

import java.util.Locale;

/**
 * 换节点的判定策略（纯 Java，便于 JVM 单测）。
 *
 * 目标不是「每轮都选最快」，而是「稳定 + 该换才换」：
 *   - 当前节点本轮测通了，且新最优没有明显更快（<25% 或 <30ms）→ 不动；
 *   - 新最优明显更快 → 换；
 *   - 当前节点本轮直接探测失败（TCP/TLS/HTTP 任一环节）→ 立刻换；
 *   - 本轮没有任何可用节点 → 保留原节点（不清缓存，下次再试）。
 */
final class NodePolicy {

    static final class Pick {
        final String ip;
        final boolean switched;
        final String reason;
        final int newScore;

        Pick(String ip, boolean switched, String reason, int newScore) {
            this.ip = ip;
            this.switched = switched;
            this.reason = reason;
            this.newScore = newScore;
        }

        @Override
        public String toString() {
            return "pick=" + (ip == null ? "system-dns" : ip)
                    + " switched=" + switched + " reason=" + reason;
        }
    }

    private NodePolicy() {
    }

    static Pick decide(String currentIp, NodeScanner.Outcome outcome) {
        if (outcome == null || outcome.best == null) {
            return new Pick(currentIp, false, "no-usable-node", -1);
        }
        NodeScanner.Ranked best = outcome.best;
        if (currentIp == null || currentIp.isEmpty()) {
            return new Pick(best.ip, true, "no-previous-node", (int) Math.round(best.score));
        }
        if (currentIp.equals(best.ip)) {
            return new Pick(currentIp, false, "already-best", (int) Math.round(best.score));
        }

        NodeScanner.Ranked current = find(outcome, currentIp);
        if (current == null) {
            if (outcome.isFailed(currentIp)) {
                // 当前节点本轮明确探测失败（TCP/TLS/HTTP 任一环节）：立刻切到最优
                return new Pick(best.ip, true, "current-unavailable",
                        (int) Math.round(best.score));
            }
            // 只是 3 秒预算没扫到它，不是它坏了：保持不动，避免一次截断就把节点换掉
            return new Pick(currentIp, false, "current-unmeasured", -1);
        }

        double currentScore = current.score;
        boolean bigRatio = best.score * AccelConfig.SWITCH_MIN_RATIO <= currentScore;
        boolean bigDelta = currentScore - best.score >= AccelConfig.SWITCH_MIN_DELTA_MS;
        if (bigRatio && bigDelta) {
            return new Pick(best.ip, true,
                    String.format(Locale.ROOT, "faster(-%dms)", Math.round(currentScore - best.score)),
                    (int) Math.round(best.score));
        }
        return new Pick(currentIp, false,
                String.format(Locale.ROOT, "keep(diff=%dms)", Math.round(currentScore - best.score)),
                (int) Math.round(currentScore));
    }

    private static NodeScanner.Ranked find(NodeScanner.Outcome outcome, String ip) {
        for (NodeScanner.Ranked ranked : outcome.ranked) {
            if (ranked.ip.equals(ip)) {
                return ranked;
            }
        }
        return null;
    }
}