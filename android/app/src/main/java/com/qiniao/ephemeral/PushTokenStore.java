package com.qiniao.ephemeral;

import android.content.Context;
import android.content.SharedPreferences;

/** FCM registration token cache; it is not a login credential. */
final class PushTokenStore {
    private static final String PREFS = "qiniao_push_registration";
    private static final String KEY_PROVIDER = "provider";
    private static final String KEY_TOKEN = "token";

    static void save(Context context, String provider, String token) {
        if (provider == null || token == null || token.isEmpty() || token.length() > 4096) return;
        prefs(context).edit().putString(KEY_PROVIDER, provider).putString(KEY_TOKEN, token).apply();
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private PushTokenStore() { }
}
