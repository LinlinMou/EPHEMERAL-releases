package com.qiniao.ephemeral;

import android.content.Context;
import android.util.Log;

import androidx.webkit.ProxyConfig;
import androidx.webkit.ProxyController;
import androidx.webkit.WebViewFeature;

import androidx.core.content.ContextCompat;

/**
 * 把「最优 IP」接到 WebView 的 DNS 覆盖通道上（Android 13 以下同样适用）。
 *
 * 为什么不是 onResolveHostname：Android WebView 并没有这个回调
 * （android.webkit.WebViewClient 与 androidx.webkit 1.14 都没有 DNS 相关 API），
 * 官方唯一可用的域名级入口是 ProxyController：
 *   - 只把目标站点（qiniao.us.ci / www.qiniao.us.ci）的流量交给本地代理；
 *   - 其它域名一律 direct，等价于 Dns.SYSTEM；
 *   - 代理只做 CONNECT 隧道，TLS 由 WebView 端到端完成，证书校验不受影响。
 *
 * 该覆盖只在本进程内生效，进程结束即失效，不写系统 hosts / DNS。
 */
final class ProxyOverrideInstaller {

    private static final String TAG = "QiNiaoProxy";

    private ProxyOverrideInstaller() {
    }

    /** 需要同时支持「代理覆盖」和「反向 bypass」（只代理白名单域名）。 */
    static boolean supported() {
        try {
            return WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)
                    && WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE_REVERSE_BYPASS);
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * 安装代理覆盖。必须在 UI 线程、且 WebView 已实例化之后调用。
     *
     * @param onApplied 真正生效后回调（WebView 是异步应用的；同步返回 true 只代表已下发）
     * @return true 表示已下发
     */
    static boolean apply(Context context, int port, Runnable onApplied, String... hosts) {
        if (port <= 0 || hosts == null || hosts.length == 0) {
            return false;
        }
        if (!supported()) {
            Log.i(TAG, "proxy override not supported by this WebView");
            return false;
        }
        try {
            ProxyConfig.Builder builder = new ProxyConfig.Builder()
                    .addProxyRule(AccelConfig.LOCAL_PROXY_HOST + ":" + port)
                    .addDirect()
                    .setReverseBypassEnabled(true);
            StringBuilder want = new StringBuilder();
            for (String host : hosts) {
                if (host == null || host.isEmpty()) {
                    continue;
                }
                // 反向 bypass：只有命中的域名才走代理，其余全部 direct
                builder.addBypassRule(host);
                want.append(want.length() == 0 ? "" : ",").append(host);
            }
            ProxyConfig config = builder.build();
            ProxyController.getInstance().setProxyOverride(config,
                    ContextCompat.getMainExecutor(context.getApplicationContext()),
                    () -> {
                        Log.i(TAG, "proxy override active");
                        if (onApplied != null) {
                            try {
                                onApplied.run();
                            } catch (Throwable ignored) {
                                // ignore
                            }
                        }
                    });
            Log.i(TAG, "proxy override requested: 127.0.0.1:" + port + " for " + want);
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "install proxy override failed", t);
            return false;
        }
    }

    /** 关掉覆盖，恢复系统解析。 */
    static void clear(Context context) {
        try {
            ProxyController.getInstance().clearProxyOverride(
                    ContextCompat.getMainExecutor(context.getApplicationContext()), () -> {
                    });
        } catch (Throwable ignored) {
            // 不支持就什么都不用做
        }
    }
}