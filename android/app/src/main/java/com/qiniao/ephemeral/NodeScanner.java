package com.qiniao.ephemeral;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorCompletionService;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * 一轮节点测速：并行探测 → 按 TTFB 排序 → 对头部候选补做抖动采样 → 加权选出最优。
 *
 * 关键约束：
 *   - 总耗时硬上限 {@link AccelConfig#SCAN_BUDGET_MS}，超时就用已有结果排序；
 *   - 目标是「最优」而不是「最快可用」，因此不会第一个成功就返回；
 *   - 只有标准 Java 并发原语，不碰 Android API，JVM 上可直接跑。
 */
final class NodeScanner {

    /** 排序后的单个节点。 */
    static final class Ranked {
        final String ip;
        final int tcpMs;
        final int ttfbMs;
        final int tlsMs;
        /** 抖动（标准差），-1 表示没做抖动采样。 */
        final int jitterMs;
        /** 最终得分：平均 TTFB + 0.6 × 抖动。 */
        final double score;
        final int samples;

        Ranked(String ip, int tcpMs, int ttfbMs, int tlsMs, int jitterMs, double score, int samples) {
            this.ip = ip;
            this.tcpMs = tcpMs;
            this.ttfbMs = ttfbMs;
            this.tlsMs = tlsMs;
            this.jitterMs = jitterMs;
            this.score = score;
            this.samples = samples;
        }

        @Override
        public String toString() {
            return ip + " tcp=" + tcpMs + " ttfb=" + ttfbMs
                    + (jitterMs >= 0 ? " jitter=" + jitterMs + "(n=" + samples + ")" : "")
                    + " score=" + String.format(Locale.ROOT, "%.0f", score);
        }
    }

    /** 一轮测速的结果。best 为 null 表示没找到可用节点。 */
    static final class Outcome {
        final List<Ranked> ranked;
        final Ranked best;
        /** 是否碰到时间上限（含为抖动采样提前收口）。 */
        final boolean timedOut;
        /** 是否为了保证抖动采样而提前结束收集（不是真的超时）。 */
        final boolean earlyCutoff;
        final long elapsedMs;
        final int requested;
        final int probed;
        final int reachable;
        /** 本轮探测过、但没通过验证的节点。 */
        final List<String> failedIps;
        /** 本轮预算不够、压根没探测到的节点数。 */
        final int unmeasured;
        final String reason;

        Outcome(List<Ranked> ranked, Ranked best, boolean timedOut, boolean earlyCutoff,
                long elapsedMs, int requested, int probed, int reachable,
                List<String> failedIps, int unmeasured, String reason) {
            this.ranked = ranked;
            this.best = best;
            this.timedOut = timedOut;
            this.earlyCutoff = earlyCutoff;
            this.elapsedMs = elapsedMs;
            this.requested = requested;
            this.probed = probed;
            this.reachable = reachable;
            this.failedIps = failedIps == null ? Collections.<String>emptyList() : failedIps;
            this.unmeasured = unmeasured;
            this.reason = reason;
        }

        static Outcome empty(String reason) {
            return new Outcome(Collections.<Ranked>emptyList(), null, false, false, 0, 0, 0, 0,
                    Collections.<String>emptyList(), 0, reason);
        }

        /** 该节点本轮是否被明确判定为不可用（探测过但失败）。 */
        boolean isFailed(String ip) {
            return ip != null && failedIps.contains(ip);
        }

        String summary() {
            String tail = ", elapsed=" + elapsedMs + "ms"
                    + (earlyCutoff ? ", jitter-cut" : "") + (timedOut && !earlyCutoff ? ", timeout" : "");
            if (best == null) {
                return "no usable node (probed=" + probed + "/" + requested + tail
                        + (reason == null ? "" : ", " + reason) + ")";
            }
            return "best=" + best.ip + " score="
                    + String.format(Locale.ROOT, "%.0f", best.score)
                    + " usables=" + reachable + "/" + requested + tail;
        }
    }

    private NodeScanner() {
    }

    /**
     * 测速进度回调（v76）：每拿到一个探测结果回调一次，用于测速面板实时显示「最低延迟」。
     *
     * 只读地观察，不影响算法与预算：回调在**扫描线程**上触发，UI 侧要自己切主线程
     * （{@link NetworkTuner} 负责转发）；回调里抛异常会被吞掉，绝不打断本轮扫描。
     */
    interface ProgressListener {
        /**
         * @param completed 已经拿到的探测结果数（含失败；0 表示还没有任何结果）
         * @param requested 本轮请求探测的节点总数
         * @param best      目前 TTFB 最低的**成功**结果；还没有成功结果时为 null
         */
        void onProgress(int completed, int requested, NodeProbe.Result best);
    }

    /** 兼容旧调用：不带进度回调 */
    static Outcome scan(List<String> nodes, String host, int port, String path, long budgetMs) {
        return scan(nodes, host, port, path, budgetMs, null);
    }

    static Outcome scan(List<String> nodes, String host, int port, String path, long budgetMs,
            ProgressListener listener) {
        final long startedAt = System.nanoTime();
        // 先扣掉收尾开销，保证从调用到返回始终落在预算内
        final long deadline = startedAt
                + (budgetMs - AccelConfig.TEARDOWN_RESERVE_MS) * 1_000_000L;
        final int requested = nodes == null ? 0 : nodes.size();
        if (requested == 0) {
            return Outcome.empty("empty-candidate-list");
        }

        ExecutorService pool = Executors.newFixedThreadPool(AccelConfig.CONCURRENCY, daemonFactory());
        // 抖动采样单独一个小池：前序探测被 cancel 后阻塞在 socket 上不响应中断，
        // 共用 12 线程池会把抖动任务饿死。
        ExecutorService jitterPool = Executors.newFixedThreadPool(
                Math.max(1, AccelConfig.JITTER_TOP_N), daemonFactory());
        try {
            ExecutorCompletionService<NodeProbe.Result> completions =
                    new ExecutorCompletionService<>(pool);
            List<Future<NodeProbe.Result>> submitted = new ArrayList<>(requested);
            for (final String node : nodes) {
                submitted.add(completions.submit(() -> {
                    long left = remainingMs(deadline);
                    if (left <= 0) {
                        // 预算已用完：后面的节点直接放弃，不再发起新连接
                        return null;
                    }
                    int tcpTimeout = (int) Math.min(AccelConfig.TCP_TIMEOUT_MS, Math.max(120, left));
                    int ttfbTimeout = (int) Math.min(AccelConfig.TTFB_TIMEOUT_MS,
                            Math.max(200, remainingMs(deadline)));
                    return NodeProbe.probe(node, host, port, path, tcpTimeout, ttfbTimeout);
                }));
            }

            List<NodeProbe.Result> results = new ArrayList<>(requested);
            /** 目前 TTFB 最低的成功结果（只用于进度展示，不参与排序/选点） */
            NodeProbe.Result bestSoFar = null;
            boolean timedOut = false;
            boolean earlyCutoff = false;
            int usableSoFar = 0;
            int left = requested;
            while (left-- > 0) {
                long wait = remainingMs(deadline);
                if (wait <= 0) {
                    timedOut = true;
                    break;
                }
                if (usableSoFar > 0 && wait <= AccelConfig.JITTER_RESERVE_MS) {
                    // 已经有可用节点，且再收集下去会挤占抖动采样：提前收口
                    earlyCutoff = true;
                    break;
                }
                Future<NodeProbe.Result> done;
                try {
                    done = completions.poll(wait, TimeUnit.MILLISECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    timedOut = true;
                    break;
                }
                if (done == null) {
                    timedOut = true;
                    break;
                }
                try {
                    NodeProbe.Result result = done.get();
                    if (result != null) {
                        results.add(result);
                        if (result.ok) {
                            usableSoFar++;
                            if (bestSoFar == null || result.ttfbMs < bestSoFar.ttfbMs) {
                                bestSoFar = result;
                            }
                        }
                        // v76：每拿到一个结果就报一次进度（含失败，best 可能仍为 null）
                        notifyProgress(listener, results.size(), requested, bestSoFar);
                    }
                } catch (ExecutionException ignored) {
                    // 单个节点内部异常不影响整轮
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            for (Future<NodeProbe.Result> future : submitted) {
                future.cancel(true);
            }

            List<NodeProbe.Result> usable = new ArrayList<>();
            List<String> failedIps = new ArrayList<>();
            for (NodeProbe.Result result : results) {
                if (result.ok) {
                    usable.add(result);
                } else {
                    failedIps.add(result.ip);
                }
            }
            usable.sort(Comparator.comparingInt(r -> r.ttfbMs));

            // ---- 抖动采样：只对头部候选补测，剩余预算不足就跳过
            List<JitterSample> jitter = new ArrayList<>();
            if (!usable.isEmpty() && remainingMs(deadline) >= AccelConfig.JITTER_MIN_BUDGET_MS) {
                int topN = Math.min(AccelConfig.JITTER_TOP_N, usable.size());
                List<Future<JitterSample>> jitterTasks = new ArrayList<>(topN);
                for (int i = 0; i < topN; i++) {
                    final NodeProbe.Result candidate = usable.get(i);
                    jitterTasks.add(jitterPool.submit(
                            () -> sample(candidate.ip, host, port, path, deadline)));
                }
                for (Future<JitterSample> task : jitterTasks) {
                    long wait = Math.max(50, remainingMs(deadline));
                    try {
                        JitterSample sample = task.get(wait, TimeUnit.MILLISECONDS);
                        if (sample != null && sample.values.length >= 2) {
                            jitter.add(sample);
                        }
                    } catch (Throwable ignored) {
                        // 抖动只是加分项，超时/失败就用单次 TTFB 排序
                    }
                }
            }

            List<Ranked> ranked = new ArrayList<>(usable.size());
            for (NodeProbe.Result result : usable) {
                JitterSample sample = findSample(jitter, result.ip);
                if (sample != null) {
                    double mean = sample.mean();
                    double sd = sample.stdDev(mean);
                    double score = mean + AccelConfig.JITTER_WEIGHT * sd;
                    ranked.add(new Ranked(result.ip, result.tcpMs, result.ttfbMs, result.tlsMs,
                            (int) Math.round(sd), score, sample.values.length));
                } else {
                    ranked.add(new Ranked(result.ip, result.tcpMs, result.ttfbMs, result.tlsMs,
                            -1, result.ttfbMs, 1));
                }
            }
            ranked.sort((a, b) -> {
                int byScore = Double.compare(a.score, b.score);
                return byScore != 0 ? byScore : Integer.compare(a.tcpMs, b.tcpMs);
            });

            long elapsed = (System.nanoTime() - startedAt) / 1_000_000L;
            String reason = ranked.isEmpty()
                    ? (timedOut ? "budget-exhausted" : "all-nodes-failed") : null;
            return new Outcome(ranked, ranked.isEmpty() ? null : ranked.get(0),
                    timedOut || earlyCutoff, earlyCutoff, elapsed, requested, results.size(),
                    usable.size(), failedIps, requested - results.size(), reason);
        } finally {
            pool.shutdownNow();
            jitterPool.shutdownNow();
        }
    }

    // ---------------------------------------------------------------- 抖动

    private static final class JitterSample {
        final String ip;
        final int[] values;

        JitterSample(String ip, int[] values) {
            this.ip = ip;
            this.values = values;
        }

        double mean() {
            double sum = 0;
            for (int value : values) {
                sum += value;
            }
            return sum / values.length;
        }

        double stdDev(double mean) {
            double sum = 0;
            for (int value : values) {
                double diff = value - mean;
                sum += diff * diff;
            }
            return Math.sqrt(sum / values.length);
        }
    }

    private static JitterSample sample(String ip, String host, int port, String path, long deadline) {
        int[] values = new int[AccelConfig.JITTER_SAMPLES];
        int count = 0;
        // 抖动采样共用剩余预算：每次探测分到的超时不能超过「剩余 / 剩余次数」，
        // 否则 3 次串行探测会把 3 秒预算吃穿。
        int leftMs = (int) Math.max(0, remainingMs(deadline));
        for (int i = 0; i < AccelConfig.JITTER_SAMPLES; i++) {
            long left = remainingMs(deadline);
            if (left <= 120) {
                break;
            }
            int share = (int) Math.max(120, Math.min(700,
                    leftMs / Math.max(1, AccelConfig.JITTER_SAMPLES - i)));
            int timeout = (int) Math.min(share, Math.max(120, left));
            NodeProbe.Result result = NodeProbe.probe(ip, host, port, path, timeout, timeout);
            if (result.ok) {
                values[count++] = result.ttfbMs;
            }
        }
        if (count == 0) {
            return null;
        }
        int[] trimmed = new int[count];
        System.arraycopy(values, 0, trimmed, 0, count);
        return new JitterSample(ip, trimmed);
    }

    private static JitterSample findSample(List<JitterSample> samples, String ip) {
        for (JitterSample sample : samples) {
            if (sample.ip.equals(ip)) {
                return sample;
            }
        }
        return null;
    }

    // ---------------------------------------------------------------- 工具

    /** 进度回调只是展示：任何异常都吞掉，绝不能影响本轮测速 */
    private static void notifyProgress(ProgressListener listener, int completed, int requested,
            NodeProbe.Result best) {
        if (listener == null) {
            return;
        }
        try {
            listener.onProgress(completed, requested, best);
        } catch (Throwable ignored) {
            // ignore
        }
    }

    private static long remainingMs(long deadline) {
        return (deadline - System.nanoTime()) / 1_000_000L;
    }

    private static ThreadFactory daemonFactory() {
        final AtomicInteger seq = new AtomicInteger();
        return runnable -> {
            Thread thread = new Thread(runnable, "qiniao-probe-" + seq.incrementAndGet());
            thread.setDaemon(true);
            return thread;
        };
    }
}