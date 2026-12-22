package com.qiniao.ephemeral;

/** Provider-neutral FCM data-message receiver. */
public final class QiNiaoMessagingService extends com.google.firebase.messaging.FirebaseMessagingService {
    private static final java.util.Set<String> REQUIRED_KEYS = new java.util.HashSet<>(
            java.util.Arrays.asList("messageId", "sessionId", "syncCursor"));

    @Override
    public void onMessageReceived(com.google.firebase.messaging.RemoteMessage message) {
        java.util.Map<String, String> data = message.getData();
        if (message.getNotification() != null
                || data == null || data.size() != REQUIRED_KEYS.size()
                || !data.keySet().containsAll(REQUIRED_KEYS)) return;
        String messageId = data.get("messageId");
        String sessionId = data.get("sessionId");
        String cursor = data.get("syncCursor");
        if (messageId == null || messageId.isEmpty() || messageId.length() > 128
                || sessionId == null || sessionId.isEmpty() || sessionId.length() > 128
                || cursor == null || cursor.length() > 128
                || MessageSyncCursor.parse(cursor) == null) return;

        // sessionId is the authenticated account user ID stored with the encrypted JWT.
        SessionTokenVault.Session session = SessionTokenVault.load(this);
        if (session == null || !session.sessionId.equals(sessionId)) return;
        SyncCoordinator.enqueuePush(this, messageId, sessionId, cursor);
    }

    @Override
    public void onNewToken(String token) {
        super.onNewToken(token);
        PushTokenStore.save(this, "fcm", token);
        // Token registration endpoint is a deployment integration; no network call is made here.
    }
}
