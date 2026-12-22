package com.qiniao.ephemeral.bridge.net;

import android.util.Log;

import com.qiniao.ephemeral.bridge.core.UpdateCandidate;

import java.io.IOException;
import java.util.concurrent.TimeUnit;

import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * 站点更新检查（v1.3.0，契约 docs/handoff/v76-client-update.md §3）。
 *
 * 只做一件事：`GET {base}/api/site/bridge` → {@link UpdateCandidate#selectForAndroid(String)}。
 * 请求失败、超时、JSON 坏掉**一律静默**（只写日志），绝不影响桥的主流程。
 * 不弹任何 UI：回调只代表「拿到了/没拿到信息」，是否提示由 {@code ui.UpdateController} 决定。
 */
public final class UpdateClient {
    private static final String TAG = "UpdateClient";
    public static final String DEFAULT_BASE = "https://qiniao.us.ci";
    public static final String PATH = "/api/site/bridge";
    private static final long CONNECT_TIMEOUT_SECONDS = 8L;
    private static final long READ_TIMEOUT_SECONDS = 10L;

    /** 回调在 OkHttp 的工作线程上执行；调用方自行切回主线程。 */
    public interface Listener {
        /** @param link 没有更新信息 / 请求失败 / 解析失败时均为 null */
        void onChecked(UpdateCandidate.Link link);
    }

    private final OkHttpClient client;

    public UpdateClient() {
        this.client = new OkHttpClient.Builder()
                .connectTimeout(CONNECT_TIMEOUT_SECONDS, TimeUnit.SECONDS)
                .readTimeout(READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
                .writeTimeout(READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
                .retryOnConnectionFailure(true)
                .build();
    }

    /** 平台地址归一化：去空白、去尾部斜杠；空则用官方站点。 */
    public static String normalizeBase(String raw) {
        String base = raw == null ? "" : raw.trim();
        while (base.endsWith("/")) {
            base = base.substring(0, base.length() - 1);
        }
        return base.isEmpty() ? DEFAULT_BASE : base;
    }

    /** 发起一次检查（异步）。base 允许带尾部斜杠；空则回退官方站点。 */
    public void check(String base, Listener listener) {
        final Listener target = listener == null ? link -> {
        } : listener;
        final String url = normalizeBase(base) + PATH;
        final Request request;
        try {
            request = new Request.Builder()
                    .url(url)
                    // 契约要求站点配置接口 no-store：别让代理/客户端缓存旧版本号
                    .header("Cache-Control", "no-store")
                    .get()
                    .build();
        } catch (IllegalArgumentException e) {
            Log.w(TAG, "update check url invalid: " + url, e);
            target.onChecked(null);
            return;
        }
        client.newCall(request).enqueue(new Callback() {
            @Override
            public void onFailure(Call call, IOException e) {
                Log.w(TAG, "update check failed", e);
                target.onChecked(null);
            }

            @Override
            public void onResponse(Call call, Response response) {
                try (ResponseBody body = response.body()) {
                    if (!response.isSuccessful() || body == null) {
                        Log.w(TAG, "update check http " + response.code());
                        target.onChecked(null);
                        return;
                    }
                    target.onChecked(UpdateCandidate.selectForAndroid(body.string()));
                } catch (IOException | RuntimeException e) {
                    Log.w(TAG, "update check parse failed", e);
                    target.onChecked(null);
                }
            }
        });
    }
}