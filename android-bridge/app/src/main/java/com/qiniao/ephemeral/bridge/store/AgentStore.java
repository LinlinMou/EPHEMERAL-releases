package com.qiniao.ephemeral.bridge.store;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKeys;

import com.qiniao.ephemeral.bridge.core.BridgeMode;
import com.qiniao.ephemeral.bridge.core.ForwardSettings;
import com.qiniao.ephemeral.bridge.core.ManualConfig;

/**
 * 配对凭据 + 客户端本地设置存储（契约 §2.5：token 只存系统安全存储）。
 *
 * 用 EncryptedSharedPreferences（Android Keystore + AES256_SIV/GCM）。极少数 ROM 上 Keystore
 * 会坏（厂商魔改 / 用户清过凭据），此时**降级到普通 SharedPreferences 并记一条日志**，
 * 绝不因存储异常让应用起不来；降级状态在 UI 上可见（AgentStore.isEncrypted()）。
 *
 * v1.1 新增：mode / 上游地址（peer_url）/ 正向监听地址与端口 / peer_token。
 * 旧版本只存过 `astrbot_url`，读取时自动迁移为 peer_url（方向仍是 reverse）。
 */
public final class AgentStore {
    private static final String TAG = "AgentStore";
    private static final String FILE_SECURE = "qiniao_bridge_secure";
    private static final String FILE_FALLBACK = "qiniao_bridge_fallback";

    private static final String K_TOKEN = "agent_token";
    private static final String K_AGENT_ID = "agent_id";
    private static final String K_BOT_ID = "bot_id";
    private static final String K_BASE = "base";
    private static final String K_GATEWAY = "gateway_url";
    private static final String K_DEVICE = "device_name";
    private static final String K_BATTERY_PROMPTED = "battery_prompted";

    /** v1.3.0：用户点过「跳过本次更新」的版本号（同版本不再提示） */
    private static final String K_SKIP_UPDATE_VERSION = "skip_update_version";
    /** v1.3.0：正在下载/待安装的更新包（进程被杀后仍能继续） */
    private static final String K_PENDING_DOWNLOAD_ID = "pending_download_id";
    private static final String K_PENDING_DOWNLOAD_VERSION = "pending_download_version";
    private static final String K_PENDING_DOWNLOAD_SHA256 = "pending_download_sha256";
    private static final String K_PENDING_DOWNLOAD_SIZE = "pending_download_size";

    /** v1.0 字段（保留读取用于迁移） */
    private static final String K_ASTRBOT_LEGACY = "astrbot_url";
    /** v1.1 字段 */
    private static final String K_MODE = "mode";
    private static final String K_PEER_URL = "peer_url";
    private static final String K_LISTEN_HOST = "listen_host";
    private static final String K_LISTEN_PORT = "listen_port";
    private static final String K_PEER_TOKEN = "peer_token";

    /**
     * v1.4.0 直连模式（manual，契约 docs/handoff/v89-bridge-direct.md §2）。
     * token 与 agent token 一样只落在加密存储里；读取时缺省 = 空/未启用（旧配置无需迁移）。
     *
     * 说明：`manual.forward.*` 与「方向/监听」面板共用 listen_host / listen_port / peer_token
     * 三个键（Android 端只有一个正向监听，契约语义一致，避免两份真源打架）。
     */
    private static final String K_MANUAL_ENABLED = "manual_enabled";
    private static final String K_MANUAL_MODE = "manual_mode";
    private static final String K_MANUAL_PLATFORM_URL = "manual_platform_url";
    private static final String K_MANUAL_PLATFORM_TOKEN = "manual_platform_token";
    private static final String K_MANUAL_PLATFORM_SELF_ID = "manual_platform_self_id";
    private static final String K_MANUAL_PEER_URL = "manual_peer_url";
    private static final String K_MANUAL_PEER_TOKEN = "manual_peer_token";
    private static final String K_MANUAL_PEER_SELF_ID = "manual_peer_self_id";

    public static final String DEFAULT_PEER_URL = "ws://127.0.0.1:8780/ws";

    private final SharedPreferences prefs;
    private final boolean encrypted;

    private AgentStore(SharedPreferences prefs, boolean encrypted) {
        this.prefs = prefs;
        this.encrypted = encrypted;
    }

    @SuppressWarnings("deprecation")
    public static AgentStore create(Context context) {
        Context app = context.getApplicationContext();
        try {
            // security-crypto 1.0.0 只有 MasterKeys（1.1.0 起才有 MasterKey.Builder）。
            // 契约锁的是 1.0.0，所以这里用 getOrCreate + alias 版 API。
            String masterKeyAlias = MasterKeys.getOrCreate(MasterKeys.AES256_GCM_SPEC);
            SharedPreferences secure = EncryptedSharedPreferences.create(
                    FILE_SECURE,
                    masterKeyAlias,
                    app,
                    EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                    EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM);
            return new AgentStore(secure, true);
        } catch (Throwable t) {
            Log.w(TAG, "EncryptedSharedPreferences unavailable, falling back to private prefs", t);
            return new AgentStore(app.getSharedPreferences(FILE_FALLBACK, Context.MODE_PRIVATE), false);
        }
    }

    public boolean isEncrypted() {
        return encrypted;
    }

    public boolean isPaired() {
        return !getToken().isEmpty() && !getBotId().isEmpty() && !getGatewayUrl().isEmpty();
    }

    public String getToken() {
        return value(K_TOKEN);
    }

    public String getAgentId() {
        return value(K_AGENT_ID);
    }

    public String getBotId() {
        return value(K_BOT_ID);
    }

    public String getBase() {
        return value(K_BASE);
    }

    public String getGatewayUrl() {
        return value(K_GATEWAY);
    }

    public String getDeviceName() {
        String saved = value(K_DEVICE);
        return saved.isEmpty() ? com.qiniao.ephemeral.bridge.util.DeviceInfo.name() : saved;
    }

    // ------------------------------------------------------------ 方向 --

    public String getMode() {
        return BridgeMode.normalize(value(K_MODE));
    }

    public void saveMode(String mode) {
        prefs.edit().putString(K_MODE, BridgeMode.normalize(mode)).apply();
    }

    // ------------------------------------------------- 反向：上游地址 --

    public String getPeerUrl() {
        String saved = value(K_PEER_URL);
        if (!saved.isEmpty()) {
            return saved;
        }
        // v1.0 → v1.1 迁移：老版本把上游地址存在 astrbot_url
        String legacy = value(K_ASTRBOT_LEGACY);
        return legacy.isEmpty() ? DEFAULT_PEER_URL : legacy;
    }

    public void savePeerUrl(String url) {
        prefs.edit().putString(K_PEER_URL, url == null ? "" : url).apply();
    }

    // ------------------------------------------------ 正向：监听参数 --

    public String getListenHost() {
        return ForwardSettings.normalizeHost(value(K_LISTEN_HOST));
    }

    public int getListenPort() {
        String raw = value(K_LISTEN_PORT);
        if (raw.isEmpty()) {
            return ForwardSettings.DEFAULT_PORT;
        }
        try {
            return ForwardSettings.parsePort(raw);
        } catch (IllegalArgumentException e) {
            return ForwardSettings.DEFAULT_PORT;
        }
    }

    public String getPeerToken() {
        return value(K_PEER_TOKEN);
    }

    public boolean hasPeerToken() {
        return !getPeerToken().isEmpty();
    }

    public void saveForward(String host, int port, String peerToken) {
        prefs.edit()
                .putString(K_LISTEN_HOST, ForwardSettings.normalizeHost(host))
                .putString(K_LISTEN_PORT, String.valueOf(port))
                .putString(K_PEER_TOKEN, peerToken == null ? "" : peerToken)
                .apply();
    }

    // ------------------------------------------------ v1.4.0 直连模式 --

    public boolean isManualEnabled() {
        return prefs.getBoolean(K_MANUAL_ENABLED, false);
    }

    /**
     * 完整直连配置（**含 token 明文**，只给引擎用；UI 走 {@link ManualConfig#toState()}）。
     * 旧配置没有 manual 键 → 回到默认值（enabled=false、平台/对端全空、方向沿用现有方向）。
     */
    public ManualConfig getManual() {
        ManualConfig config = new ManualConfig();
        config.enabled = isManualEnabled();
        String savedMode = value(K_MANUAL_MODE);
        config.mode = BridgeMode.normalize(savedMode.isEmpty() ? getMode() : savedMode);
        config.platform.url = value(K_MANUAL_PLATFORM_URL);
        config.platform.token = value(K_MANUAL_PLATFORM_TOKEN);
        config.platform.selfId = value(K_MANUAL_PLATFORM_SELF_ID);
        config.peer.url = value(K_MANUAL_PEER_URL);
        config.peer.token = value(K_MANUAL_PEER_TOKEN);
        config.peer.selfId = value(K_MANUAL_PEER_SELF_ID);
        // manual.forward.*：与正向监听面板共用同一组存储（见类头注释）
        config.forward.host = getListenHost();
        config.forward.port = getListenPort();
        config.forward.peerToken = getPeerToken();
        return config;
    }

    /** 落盘一份校验过的完整配置（token 落在加密存储里，读取不区分来源）。 */
    public void saveManual(ManualConfig config) {
        if (config == null) {
            return;
        }
        prefs.edit()
                .putBoolean(K_MANUAL_ENABLED, Boolean.TRUE.equals(config.enabled))
                .putString(K_MANUAL_MODE, BridgeMode.normalize(config.mode))
                .putString(K_MANUAL_PLATFORM_URL, nonNull(config.platform.url))
                .putString(K_MANUAL_PLATFORM_TOKEN, nonNull(config.platform.token))
                .putString(K_MANUAL_PLATFORM_SELF_ID, nonNull(config.platform.selfId))
                .putString(K_MANUAL_PEER_URL, nonNull(config.peer.url))
                .putString(K_MANUAL_PEER_TOKEN, nonNull(config.peer.token))
                .putString(K_MANUAL_PEER_SELF_ID, nonNull(config.peer.selfId))
                .apply();
    }

    /** 方向是全局设置：配对模式与直连模式共用一个方向，切换时两边一起写。 */
    public void saveManualMode(String mode) {
        prefs.edit().putString(K_MANUAL_MODE, BridgeMode.normalize(mode)).apply();
    }

    /** 清空手填配置并关掉 manual；保留方向与正向监听参数（契约 §4 `bridge:clear-manual`）。 */
    public void clearManual() {
        prefs.edit()
                .putBoolean(K_MANUAL_ENABLED, false)
                .remove(K_MANUAL_MODE)
                .remove(K_MANUAL_PLATFORM_URL)
                .remove(K_MANUAL_PLATFORM_TOKEN)
                .remove(K_MANUAL_PLATFORM_SELF_ID)
                .remove(K_MANUAL_PEER_URL)
                .remove(K_MANUAL_PEER_TOKEN)
                .remove(K_MANUAL_PEER_SELF_ID)
                .apply();
    }

    public boolean isBatteryPrompted() {
        return prefs.getBoolean(K_BATTERY_PROMPTED, false);
    }

    public void setBatteryPrompted() {
        prefs.edit().putBoolean(K_BATTERY_PROMPTED, true).apply();
    }

    // ---------------------------------------------------- v1.3.0 更新 --

    /** 用户跳过提示的版本（空串 = 没跳过任何版本）。 */
    public String getSkipUpdateVersion() {
        return value(K_SKIP_UPDATE_VERSION);
    }

    public void setSkipUpdateVersion(String version) {
        prefs.edit().putString(K_SKIP_UPDATE_VERSION, version == null ? "" : version).apply();
    }

    /** DownloadManager 的下载 id（0 = 没有进行中的更新）。 */
    public long getPendingDownloadId() {
        String raw = value(K_PENDING_DOWNLOAD_ID);
        if (raw.isEmpty()) {
            return 0L;
        }
        try {
            return Long.parseLong(raw);
        } catch (NumberFormatException e) {
            return 0L;
        }
    }

    public String getPendingDownloadVersion() {
        return value(K_PENDING_DOWNLOAD_VERSION);
    }

    public String getPendingDownloadSha256() {
        return value(K_PENDING_DOWNLOAD_SHA256);
    }

    /** 期望的安装包字节数（0 = 站点没给）。 */
    public long getPendingDownloadSize() {
        String raw = value(K_PENDING_DOWNLOAD_SIZE);
        if (raw.isEmpty()) {
            return 0L;
        }
        try {
            return Math.max(0L, Long.parseLong(raw));
        } catch (NumberFormatException e) {
            return 0L;
        }
    }

    public void savePendingDownload(long downloadId, String version, String sha256, long size) {
        prefs.edit()
                .putString(K_PENDING_DOWNLOAD_ID, String.valueOf(downloadId))
                .putString(K_PENDING_DOWNLOAD_VERSION, version == null ? "" : version)
                .putString(K_PENDING_DOWNLOAD_SHA256, sha256 == null ? "" : sha256)
                .putString(K_PENDING_DOWNLOAD_SIZE, String.valueOf(Math.max(0L, size)))
                .apply();
    }

    public void clearPendingDownload() {
        prefs.edit()
                .remove(K_PENDING_DOWNLOAD_ID)
                .remove(K_PENDING_DOWNLOAD_VERSION)
                .remove(K_PENDING_DOWNLOAD_SHA256)
                .remove(K_PENDING_DOWNLOAD_SIZE)
                .apply();
    }

    public void savePairing(String token, String agentId, String botId, String base, String gatewayUrl) {
        prefs.edit()
                .putString(K_TOKEN, token == null ? "" : token)
                .putString(K_AGENT_ID, agentId == null ? "" : agentId)
                .putString(K_BOT_ID, botId == null ? "" : botId)
                .putString(K_BASE, base == null ? "" : base)
                .putString(K_GATEWAY, gatewayUrl == null ? "" : gatewayUrl)
                .putString(K_DEVICE, com.qiniao.ephemeral.bridge.util.DeviceInfo.name())
                .apply();
    }

    /** 撤销/失效时清掉配对凭据（保留方向、地址、电池提示标记，避免重复打扰）。 */
    public void clearPairing() {
        prefs.edit()
                .remove(K_TOKEN)
                .remove(K_AGENT_ID)
                .remove(K_BOT_ID)
                .remove(K_BASE)
                .remove(K_GATEWAY)
                .apply();
    }

    private String value(String key) {
        String raw = prefs.getString(key, "");
        return raw == null ? "" : raw;
    }

    private static String nonNull(String value) {
        return value == null ? "" : value;
    }
}