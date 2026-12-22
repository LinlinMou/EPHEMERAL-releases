package com.qiniao.ephemeral;

import android.content.Context;

import com.google.firebase.messaging.FirebaseMessaging;

/** Optional Google FCM adapter. Firebase application configuration is required at runtime. */
final class FcmPushProvider implements PushProvider {
    @Override public String id() { return "fcm"; }

    @Override
    public void requestToken(Context context, TokenCallback callback) {
        try {
            FirebaseMessaging.getInstance().getToken().addOnCompleteListener(task -> {
                if (task.isSuccessful() && task.getResult() != null) {
                    String token = task.getResult();
                    PushTokenStore.save(context, id(), token);
                    callback.onToken(token);
                } else {
                    callback.onUnavailable(task.getException());
                }
            });
        } catch (Throwable error) {
            callback.onUnavailable(error);
        }
    }
}
