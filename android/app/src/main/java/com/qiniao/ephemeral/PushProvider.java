package com.qiniao.ephemeral;

import android.content.Context;

/** Provider-neutral registration seam for FCM and optional vendor push SDKs. */
interface PushProvider {
    String id();
    void requestToken(Context context, TokenCallback callback);

    interface TokenCallback {
        void onToken(String token);
        void onUnavailable(Throwable error);
    }
}
