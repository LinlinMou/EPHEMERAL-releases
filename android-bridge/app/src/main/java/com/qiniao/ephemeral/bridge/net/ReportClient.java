package com.qiniao.ephemeral.bridge.net;

import java.io.IOException;

import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * 状态上报：POST {base}/api/bridge/agent/report（契约 §4.1，Bearer agent token）。
 *
 * - 状态变化立即报、无变化每 5s 报；
 * - 204 视为成功；401 视为 token 已撤销（上层清 token 回配对）；
 * - 日志里绝不打印 body（里面有网关地址与日志文本）。
 */
public final class ReportClient {
    public interface Callback2 {
        void onSuccess();

        void onUnauthorized();

        void onError(String message);
    }

    private ReportClient() {
    }

    public static void report(OkHttpClient client, String base, String token, String json,
                              Callback2 callback) {
        String url = PairClient.trimSlash(base) + "/api/bridge/agent/report";
        RequestBody body = PairClient.jsonBody(json);
        Request request;
        try {
            request = new Request.Builder()
                    .url(url)
                    .header("Authorization", "Bearer " + token)
                    .post(body)
                    .build();
        } catch (IllegalArgumentException e) {
            callback.onError("平台地址不正确");
            return;
        }
        client.newCall(request).enqueue(new Callback() {
            @Override
            public void onFailure(Call call, IOException e) {
                callback.onError(PairClient.safeMessage(e));
            }

            @Override
            public void onResponse(Call call, Response response) {
                try (ResponseBody responseBody = response.body()) {
                    if (response.code() == 204 || response.isSuccessful()) {
                        callback.onSuccess();
                        return;
                    }
                    if (response.code() == 401) {
                        callback.onUnauthorized();
                        return;
                    }
                    callback.onError("上报失败（HTTP " + response.code() + "）");
                }
            }
        });
    }
}