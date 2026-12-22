package com.qiniao.ephemeral.bridge.net;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.concurrent.TimeUnit;

import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.BufferedSink;

/**
 * 配对兑换：POST {base}/api/bridge/pair/redeem（契约 §2.2）。
 *
 * 请求体：{ code, platform, version, device_name }
 * 响应体：{ token, agent_id, bot_id, bot_name, base, gateway_url, ttl_seconds }
 *
 * 注意：token 明文只在这一次响应里出现；本类不打印、不缓存，交给 AgentStore 存进安全存储。
 */
public final class PairClient {
    public static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    /** 撤销配对通知的硬超时（契约：best-effort，5s 内没结果就按失败处理，不阻塞本地清理） */
    public static final int UNPAIR_TIMEOUT_SECONDS = 5;
    /** 撤销配对接口路径（与服务端契约一致） */
    public static final String UNPAIR_PATH = "/api/bridge/agent/unpair";

    public interface Callback2 {
        void onSuccess(Result result);

        void onError(String message, int httpStatus);
    }

    /** 撤销配对的结果（本地清理总会被执行，这里只反映「服务端是否已删除记录」）。 */
    public interface UnpairCallback {
        void onSuccess();

        /** httpStatus=0 表示没拿到 HTTP 响应（网络/超时/URL 非法） */
        void onFailure(String message, int httpStatus);
    }

    public static final class Result {
        public String token;
        public String agentId;
        public String botId;
        public String botName;
        public String base;
        public String gatewayUrl;
    }

    private PairClient() {
    }

    public static void redeem(OkHttpClient client, String base, String code, String platform,
                              String version, String deviceName, Callback2 callback) {
        String url = trimSlash(base) + "/api/bridge/pair/redeem";
        JSONObject body = new JSONObject();
        try {
            body.put("code", code);
            body.put("platform", platform);
            body.put("version", version);
            body.put("device_name", deviceName);
        } catch (JSONException e) {
            callback.onError("请求构造失败", 0);
            return;
        }
        Request request = new Request.Builder()
                .url(url)
                .post(jsonBody(body.toString()))
                .build();
        client.newCall(request).enqueue(new Callback() {
            @Override
            public void onFailure(Call call, IOException e) {
                callback.onError("网络不可用：" + safeMessage(e), 0);
            }

            @Override
            public void onResponse(Call call, Response response) {
                try (ResponseBody responseBody = response.body()) {
                    String text = responseBody == null ? "" : responseBody.string();
                    if (!response.isSuccessful()) {
                        callback.onError(errorMessage(text, response.code()), response.code());
                        return;
                    }
                    Result result = parse(text);
                    if (result == null) {
                        callback.onError("服务器返回异常", response.code());
                        return;
                    }
                    callback.onSuccess(result);
                } catch (IOException e) {
                    callback.onError("读取响应失败", 0);
                }
            }
        });
    }

    /**
     * 通知服务端删除本设备的配对记录：POST {base}/api/bridge/agent/unpair（Bearer agent token）。
     *
     * 语义：成功 204 空体；token 无效/已被删除 401。本方法**从不抛异常**：
     * 401/404/超时/网络异常都走 onFailure，调用方按「本地解除、服务端记录可能仍在」处理。
     * 超时 5s：在传入 client 的基础上加 callTimeout，不改变原 client 的其它调用。
     */
    public static void unpair(OkHttpClient client, String base, String token, UnpairCallback callback) {
        String url = unpairUrl(base);
        if (url == null) {
            callback.onFailure("平台地址为空或格式不正确", 0);
            return;
        }
        if (token == null || token.trim().isEmpty()) {
            callback.onFailure("缺少 agent token", 0);
            return;
        }
        if (client == null) {
            callback.onFailure("网络客户端不可用", 0);
            return;
        }
        OkHttpClient bounded = client.newBuilder()
                .callTimeout(UNPAIR_TIMEOUT_SECONDS, TimeUnit.SECONDS)
                .build();
        Request request;
        try {
            request = new Request.Builder()
                    .url(url)
                    .header("Authorization", "Bearer " + token.trim())
                    .post(emptyBody())
                    .build();
        } catch (IllegalArgumentException e) {
            callback.onFailure("平台地址不正确", 0);
            return;
        }
        bounded.newCall(request).enqueue(new Callback() {
            @Override
            public void onFailure(Call call, IOException e) {
                callback.onFailure("网络不可用：" + safeMessage(e), 0);
            }

            @Override
            public void onResponse(Call call, Response response) {
                try (ResponseBody body = response.body()) {
                    int status = response.code();
                    if (isUnpairSuccess(status)) {
                        callback.onSuccess();
                    } else {
                        callback.onFailure(unpairFailureMessage(status), status);
                    }
                } catch (Throwable t) {
                    callback.onFailure("读取响应失败", response.code());
                }
            }
        });
    }

    /** 撤销配对的 URL（可单测）：base 为空 / 非 http(s) → null。 */
    static String unpairUrl(String base) {
        String trimmed = trimSlash(base);
        if (trimmed.isEmpty()) {
            return null;
        }
        if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
            return null;
        }
        return trimmed + UNPAIR_PATH;
    }

    /** 2xx 视为成功（契约要求 204，同时兼容返回 200 的服务端实现）。 */
    static boolean isUnpairSuccess(int status) {
        return status >= 200 && status < 300;
    }

    /** 撤销失败的展示文案：只按状态码给固定文案，不回显服务端响应体（避免带出内部信息）。 */
    static String unpairFailureMessage(int status) {
        if (status == 401) {
            return "配对已失效（服务端不认这个 agent token）";
        }
        if (status == 404) {
            return "服务端未找到该设备记录";
        }
        if (status == 429) {
            return "请求过于频繁，请稍后再试";
        }
        if (status >= 500) {
            return "服务端暂时不可用（HTTP " + status + "）";
        }
        return "通知服务端失败（HTTP " + status + "）";
    }

    /** 空体 POST（OkHttp 要求 POST 必须有 body）。 */
    static RequestBody emptyBody() {
        return new RequestBody() {
            @Override
            public MediaType contentType() {
                return null;
            }

            @Override
            public void writeTo(BufferedSink sink) {
                // 空体：服务端只认 Bearer 头
            }

            @Override
            public long contentLength() {
                return 0L;
            }
        };
    }

    private static Result parse(String text) {
        try {
            JSONObject json = new JSONObject(text);
            Result r = new Result();
            r.token = json.optString("token", "");
            r.agentId = json.optString("agent_id", "");
            r.botId = json.optString("bot_id", "");
            r.botName = json.optString("bot_name", "");
            r.base = json.optString("base", "");
            r.gatewayUrl = json.optString("gateway_url", "");
            if (r.token.isEmpty() || r.botId.isEmpty() || r.gatewayUrl.isEmpty()) {
                return null;
            }
            return r;
        } catch (JSONException e) {
            return null;
        }
    }

    /** 服务端错误形状：{ error: { code, message, field? } }，也兼容 { error: "..." }。 */
    private static String errorMessage(String text, int status) {
        if (text != null && !text.isEmpty()) {
            try {
                JSONObject json = new JSONObject(text);
                Object error = json.opt("error");
                if (error instanceof JSONObject) {
                    String code = ((JSONObject) error).optString("code", "");
                    String message = ((JSONObject) error).optString("message", "");
                    if ("pair_code_invalid".equals(code)) {
                        return "配对码无效、已使用或已过期";
                    }
                    if (!message.isEmpty()) {
                        return message;
                    }
                } else if (error instanceof String) {
                    return (String) error;
                }
            } catch (JSONException ignored) {
                // 非 JSON 响应
            }
        }
        if (status == 429) {
            return "尝试过于频繁，请稍后再试";
        }
        return "配对失败（HTTP " + status + "）";
    }

    static RequestBody jsonBody(String json) {
        return new RequestBody() {
            @Override
            public MediaType contentType() {
                return JSON;
            }

            @Override
            public void writeTo(BufferedSink sink) throws IOException {
                sink.writeUtf8(json);
            }
        };
    }

    static String trimSlash(String base) {
        String value = base == null ? "" : base.trim();
        while (value.endsWith("/")) {
            value = value.substring(0, value.length() - 1);
        }
        return value;
    }

    static String safeMessage(Throwable t) {
        String msg = t == null ? "" : t.getMessage();
        if (msg == null || msg.isEmpty()) {
            return t == null ? "未知错误" : t.getClass().getSimpleName();
        }
        return msg.length() > 120 ? msg.substring(0, 120) : msg;
    }
}