package com.qiniao.ephemeral;

import android.content.Context;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;

import java.util.concurrent.TimeUnit;

/** Schedules push-triggered pulls and the low-frequency network-constrained fallback. */
final class SyncCoordinator {
    private static final String UNIQUE_SYNC = "qiniao-message-sync";
    private static final String UNIQUE_PERIODIC = "qiniao-message-periodic-sync";

    static void enqueuePush(Context context, String messageId, String sessionId, String syncCursor) {
        Data input = new Data.Builder()
                .putString(MessageSyncWorker.KEY_MESSAGE_ID, messageId)
                .putString(MessageSyncWorker.KEY_SESSION_ID, sessionId)
                .putString(MessageSyncWorker.KEY_TARGET_CURSOR, syncCursor)
                .putBoolean(MessageSyncWorker.KEY_PUSH_TRIGGERED, true)
                .putInt(MessageSyncWorker.KEY_CONTINUATION_DEPTH, 0)
                .build();
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(MessageSyncWorker.class)
                .setInputData(input)
                .setConstraints(networkConstraint())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
                .addTag("qiniao-message-sync")
                .build();
        WorkManager.getInstance(context.getApplicationContext())
                .enqueueUniqueWork(UNIQUE_SYNC, ExistingWorkPolicy.REPLACE, request);
    }

    static void enqueueContinuation(Context context, String targetCursor, boolean pushTriggered,
                                    String sessionId, String messageId, int continuationDepth) {
        Data.Builder inputBuilder = new Data.Builder()
                .putBoolean(MessageSyncWorker.KEY_PUSH_TRIGGERED, pushTriggered)
                .putString(MessageSyncWorker.KEY_SESSION_ID, sessionId)
                .putInt(MessageSyncWorker.KEY_CONTINUATION_DEPTH, continuationDepth);
        if (messageId != null && !messageId.isEmpty()) {
            inputBuilder.putString(MessageSyncWorker.KEY_MESSAGE_ID, messageId);
        }
        if (targetCursor != null && !targetCursor.isEmpty()) {
            inputBuilder.putString(MessageSyncWorker.KEY_TARGET_CURSOR, targetCursor);
        }
        Data input = inputBuilder.build();
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(MessageSyncWorker.class)
                .setInputData(input)
                .setConstraints(networkConstraint())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
                .addTag("qiniao-message-sync")
                .build();
        WorkManager.getInstance(context.getApplicationContext())
                .enqueueUniqueWork(UNIQUE_SYNC, ExistingWorkPolicy.APPEND_OR_REPLACE, request);
    }

    static void scheduleFallback(Context context) {
        long interval = Math.max(MessageSyncPolicy.FALLBACK_INTERVAL_MINUTES, 15L);
        PeriodicWorkRequest request = new PeriodicWorkRequest.Builder(
                MessageSyncWorker.class, interval, TimeUnit.MINUTES)
                .setConstraints(networkConstraint())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
                .addTag("qiniao-message-sync-fallback")
                .build();
        WorkManager.getInstance(context.getApplicationContext()).enqueueUniquePeriodicWork(
                UNIQUE_PERIODIC, ExistingPeriodicWorkPolicy.KEEP, request);
    }

    static void cancelPending(Context context) {
        WorkManager manager = WorkManager.getInstance(context.getApplicationContext());
        manager.cancelUniqueWork(UNIQUE_SYNC);
        manager.cancelUniqueWork(UNIQUE_PERIODIC);
    }

    static void cancelFallback(Context context) {
        WorkManager.getInstance(context.getApplicationContext()).cancelUniqueWork(UNIQUE_PERIODIC);
    }

    private static Constraints networkConstraint() {
        return new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
    }

    private SyncCoordinator() { }
}
