package com.qiniao.ephemeral;

/**
 * 节点优选（测速选优）的全部可调参数。
 *
 * 这里刻意不依赖 Android API：测速与代理核心可以在 JVM 上直接跑，
 * 便于用 tools/jvm-harness 做真实网络验证。
 */
final class AccelConfig {

    /** 探测端口：Cloudflare 边缘统一 443。 */
    static final int PROBE_PORT = 443;
    /**
     * 探测路径。站点根路径 `/` 返回 200；`/chat` 是前端路由，服务端会回 404，
     * 拿它当探测路径会误杀全部节点。
     */
    static final String PROBE_PATH = "/";

    /** 单轮测速硬上限：到点即用当前已有结果排序，绝不拖慢启动。 */
    static final long SCAN_BUDGET_MS = 3000L;
    /** 收尾预留：取消未完成任务、排序、回调都要时间，从预算里先扣掉，保证实测不超 3 秒。 */
    static final long TEARDOWN_RESERVE_MS = 150L;

    /** 第一层 TCP 握手的超时（规范要求 1500ms）。 */
    static final int TCP_TIMEOUT_MS = 1500;
    /** 第二层 HTTPS HEAD 的 TTFB 超时。 */
    static final int TTFB_TIMEOUT_MS = 1500;
    /** 单轮最多把多少候选节点送进测速窗口（候选表更长，靠轮转逐轮覆盖）。 */
    static final int MAX_NODES_PER_SCAN = 32;

    /** 并行度：同时最多 12 个探测，兼顾速度与设备资源。 */
    static final int CONCURRENCY = 12;

    /** 抖动采样：对 TTFB 最好的前 N 个节点再各测 3 次。 */
    static final int JITTER_TOP_N = 3;
    static final int JITTER_SAMPLES = 3;
    /** 抖动惩罚系数：score = 平均 TTFB + weight × 标准差。 */
    static final double JITTER_WEIGHT = 0.6;
    /** 剩余预算不足这么多就跳过抖动采样，保证 3 秒硬上限。 */
    static final long JITTER_MIN_BUDGET_MS = 700L;
    /**
     * 给抖动采样预留的预算：第一层收集到这个时间点还没扫完就直接排序，
     * 把剩下的时间留给「前 3 名各测 3 次」，否则节点一多抖动阶段永远跑不到。
     */
    static final long JITTER_RESERVE_MS = 900L;

    /** 缓存有效期：超过 1 小时或网络类型变化就重新测速。 */
    static final long CACHE_TTL_MS = 60 * 60 * 1000L;

    /**
     * 换节点的门槛：新节点要比当前节点至少快 25% 且绝对快出 30ms 才换。
     * 差距不大就保持不动，避免每次测速都抖动、把长连接切来切去。
     */
    static final double SWITCH_MIN_RATIO = 1.25;
    static final int SWITCH_MIN_DELTA_MS = 30;

    /** 启动后每隔 1 小时复查一次（应用长时间停留前台时也能按时复测）。 */
    static final long PERIODIC_CHECK_MS = 60 * 60 * 1000L;
    /** 任意两次测速的最小间隔，防止页面重建/网络抖动造成连续扫描。 */
    static final long MIN_SCAN_INTERVAL_MS = 60 * 1000L;

    /** 页面 UA 后缀之外，探测请求自己的 UA。 */
    static final String PROBE_UA = "QiNiaoProbe/1.0";

    /** 代理侧：连不上优选 IP 时快速回退，避免长时间白屏。 */
    static final int PROXY_TUNNEL_CONNECT_TIMEOUT_MS = 1500;
    /** 代理侧：非优选域名（回退系统解析）的连接超时。 */
    static final int PROXY_SYSTEM_CONNECT_TIMEOUT_MS = 5000;
    /** 代理侧：读取请求头的超时。 */
    static final int PROXY_HEAD_TIMEOUT_MS = 15000;
    /** 代理侧：单个请求头缓冲上限，防止恶意超长头。 */
    static final int PROXY_MAX_HEAD_BYTES = 32 * 1024;

    static final String LOCAL_PROXY_HOST = "127.0.0.1";

    private AccelConfig() {
    }
}