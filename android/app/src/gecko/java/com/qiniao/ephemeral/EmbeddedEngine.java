package com.qiniao.ephemeral;

import android.util.Log;
import android.view.View;
import android.webkit.WebView;

import org.mozilla.geckoview.GeckoRuntime;
import org.mozilla.geckoview.GeckoSession;
import org.mozilla.geckoview.GeckoView;

/**
 * embedded / embeddedBundled flavor 的 GeckoView 初始化。
 *
 * 源端 flavor 不编译这个文件（见 app/build.gradle 的 sourceSets 与
 * src/source/java 里的空实现），所以不会把 GeckoView 依赖带进源端包。
 */
final class EmbeddedEngine {
    private static final String TAG = "QiNiaoMain";
    private static GeckoRuntime runtime;
    private static GeckoSession session;

    static boolean setUp(MainActivity activity, View engineView, WebView webView) {
        if (!(engineView instanceof GeckoView)) return false;
        GeckoView geckoView = (GeckoView) engineView;
        try {
            runtime = GeckoRuntime.getDefault(activity);
            session = new GeckoSession();
            session.open(runtime);
            geckoView.setSession(session);
            geckoView.setVisibility(View.VISIBLE);
            if (webView != null) webView.setVisibility(View.GONE);
            session.setProgressDelegate(new GeckoSession.ProgressDelegate() {
                @Override
                public void onPageStart(GeckoSession session, String url) {
                    activity.onPageStarted(url);
                }

                @Override
                public void onPageStop(GeckoSession session, boolean success) {
                    if (success) {
                        activity.onPageFinished(activity.currentPageUrl());
                    } else {
                        activity.onMainFrameError(-1);
                    }
                }

                @Override
                public void onProgressChange(GeckoSession session, int progress) {
                    activity.updateProgress(progress);
                }
            });
            return true;
        } catch (Throwable t) {
            Log.e(TAG, "GeckoView initialization failed; using WebView", t);
            geckoView.setVisibility(View.GONE);
            if (webView != null) webView.setVisibility(View.VISIBLE);
            return false;
        }
    }

    private EmbeddedEngine() { }
}
