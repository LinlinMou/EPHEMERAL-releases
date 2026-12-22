package com.qiniao.ephemeral;

import android.graphics.Bitmap;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.util.Log;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * 站内导航留在 WebView，站外链接交给系统浏览器/对应 App。
 * 主文档加载失败时显示原生错误页。
 */
class ShellWebViewClient extends WebViewClient {

    private static final String TAG = "QiNiaoWebView";
    private final MainActivity activity;
    /** The latest top-level URL is the origin boundary for subresource interception. */
    private volatile String mainFrameUrl = Config.BASE_URL;

    ShellWebViewClient(MainActivity activity) {
        this.activity = activity;
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        if (request == null) {
            return false;
        }
        if (!request.isForMainFrame() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            // iframe 内的跳转不接管，避免误伤页面内嵌内容
            return false;
        }
        return activity.handleUri(request.getUrl());
    }

    @Override
    public void onPageStarted(WebView view, String url, Bitmap favicon) {
        super.onPageStarted(view, url, favicon);
        mainFrameUrl = url == null ? "" : url;
        activity.onPageStarted(url);
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        if (request == null || request.getUrl() == null) {
            return null;
        }
        return activity.interceptSiteAsset(request.getMethod(),
                request.getUrl().toString(), mainFrameUrl);
    }

    @Override
    public void onPageFinished(WebView view, String url) {
        super.onPageFinished(view, url);
        activity.onPageFinished(url);
    }

    @Override
    public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
        super.onReceivedError(view, request, error);
        if (request != null && request.isForMainFrame()) {
            int code = error == null ? 0 : error.getErrorCode();
            activity.onMainFrameError(code);
        }
    }

    @Override
    public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
        // 绝不忽略证书错误；站点是 HTTPS，出错就提示重试
        try {
            handler.cancel();
        } catch (Throwable ignored) {
            // ignore
        }
        activity.onSslError();
    }

    @Override
    public void onReceivedHttpError(WebView view, WebResourceRequest request,
                                    WebResourceResponse errorResponse) {
        super.onReceivedHttpError(view, request, errorResponse);
        // 5xx 多数是网关/源站临时不可用，同样交给原生错误页 + 自动重试；
        // 4xx 属于正常业务响应（比如鉴权失败页面），不接管
        if (request != null && request.isForMainFrame() && errorResponse != null
                && errorResponse.getStatusCode() >= 500) {
            activity.onMainFrameError(errorResponse.getStatusCode());
        }
    }

    @Override
    public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        Log.w(TAG, "render process gone");
        activity.onRendererGone();
        return true;
    }
}