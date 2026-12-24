package com.qiniao.ephemeral;

import android.view.View;
import android.webkit.WebView;

/**
 * 源端 flavor：只使用系统 WebView，不编译 / 不依赖 GeckoView。
 * 源端布局里的 geckoview 只是隐藏占位节点，这里直接返回 false。
 */
final class EmbeddedEngine {
    static boolean setUp(MainActivity activity, View engineView, WebView webView) {
        if (engineView != null) engineView.setVisibility(View.GONE);
        return false;
    }

    private EmbeddedEngine() { }
}
