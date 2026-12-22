package com.qiniao.ephemeral;

import android.content.Context;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Collections;
import java.util.List;

/**
 * 候选节点表的加载入口：优先读 assets/cf-nodes.txt。
 *
 * 以后要改成远端下发，只需在这里加一次 HTTP 拉取并回写本地缓存，
 * 测速与代理层完全不用动（它们只认「IP 列表」）。
 */
final class NodeCatalog {

    private static final String TAG = "QiNiaoNodes";

    private final Context app;
    private volatile List<String> cached;

    NodeCatalog(Context context) {
        this.app = context.getApplicationContext();
    }

    List<String> load() {
        List<String> local = cached;
        if (local != null) {
            return local;
        }
        String text = null;
        try (InputStream in = app.getAssets().open(CfNodes.ASSET);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) > 0) {
                out.write(buffer, 0, read);
            }
            text = out.toString("UTF-8");
        } catch (IOException e) {
            Log.w(TAG, "read " + CfNodes.ASSET + " failed", e);
        }
        List<String> nodes = CfNodes.parse(text);
        if (nodes.isEmpty()) {
            // 读失败/空表不写缓存：下次调用可以重试，避免整个进程都 0 节点
            Log.w(TAG, "no usable node in " + CfNodes.ASSET);
            return Collections.emptyList();
        }
        Log.i(TAG, "loaded " + CfNodes.describe(nodes));
        cached = Collections.unmodifiableList(nodes);
        return cached;
    }

    /** 已加载的候选数量；没加载过返回 0（不触发磁盘/资产读取）。 */
    int cachedSize() {
        List<String> local = cached;
        return local == null ? 0 : local.size();
    }
}