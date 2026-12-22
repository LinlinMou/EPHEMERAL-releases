package com.qiniao.ephemeral;

import android.app.Application;

/**
 * 应用入口。
 *
 * 测速 / 本地代理是进程级能力，放在 Application 里启动：
 * Activity 重建（横竖屏、深链返回）不会重复起代理、也不会重复测速。
 */
public class QiNiaoApp extends Application {

    @Override
    public void onCreate() {
        super.onCreate();
        NetworkTuner.get(this).begin();
        new FcmPushProvider().requestToken(this, new PushProvider.TokenCallback() {
            @Override public void onToken(String token) { }
            @Override public void onUnavailable(Throwable error) { }
        });
    }
}