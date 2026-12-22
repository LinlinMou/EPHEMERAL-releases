package com.qiniao.ephemeral;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

/**
 * 监听默认网络的切换（Wi-Fi ↔ 蜂窝 ↔ 断网），变化后触发重新测速。
 *
 * 系统回调在 Binder 线程上密集触发，这里做 1.2s 去抖，
 * 并且只有「网络类型真的变了」才上报，避免同一次切换反复测速。
 */
final class NetworkWatcher {

    private static final String TAG = "QiNiaoNet";
    private static final long DEBOUNCE_MS = 1200L;

    interface Listener {
        void onNetworkChanged(String type);
    }

    private final Context app;
    private final Listener listener;
    private final Handler main = new Handler(Looper.getMainLooper());

    private ConnectivityManager.NetworkCallback callback;
    private String lastType = "unknown";

    private final Runnable check;

    NetworkWatcher(Context context, Listener listener) {
        this.app = context.getApplicationContext();
        this.listener = listener;
        this.check = () -> {
            String type = currentType(app);
            if (!type.equals(lastType)) {
                lastType = type;
                if (listener != null) {
                    listener.onNetworkChanged(type);
                }
            }
        };
    }

    void start() {
        if (callback != null) {
            return;
        }
        lastType = currentType(app);
        callback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                schedule();
            }

            @Override
            public void onLost(Network network) {
                schedule();
            }

            @Override
            public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
                schedule();
            }
        };
        try {
            ConnectivityManager manager =
                    (ConnectivityManager) app.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (manager == null) {
                callback = null;
                return;
            }
            manager.registerDefaultNetworkCallback(callback);
            Log.i(TAG, "network watcher started, type=" + lastType);
        } catch (Throwable t) {
            Log.w(TAG, "register network callback failed", t);
            callback = null;
        }
    }

    void stop() {
        main.removeCallbacks(check);
        if (callback == null) {
            return;
        }
        try {
            ConnectivityManager manager =
                    (ConnectivityManager) app.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (manager != null) {
                manager.unregisterNetworkCallback(callback);
            }
        } catch (Throwable ignored) {
            // ignore
        }
        callback = null;
    }

    private void schedule() {
        main.removeCallbacks(check);
        main.postDelayed(check, DEBOUNCE_MS);
    }

    /** 当前默认网络的类型；用于缓存比对（网络变了就重新测速）。 */
    static String currentType(Context context) {
        try {
            ConnectivityManager manager =
                    (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (manager == null) {
                return "unknown";
            }
            Network network = manager.getActiveNetwork();
            if (network == null) {
                return "none";
            }
            NetworkCapabilities caps = manager.getNetworkCapabilities(network);
            if (caps == null) {
                return "unknown";
            }
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                return "wifi";
            }
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) {
                return "cellular";
            }
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) {
                return "ethernet";
            }
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                return "vpn";
            }
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_BLUETOOTH)) {
                return "bluetooth";
            }
            return "other";
        } catch (Throwable t) {
            return "unknown";
        }
    }
}