package com.qiniao.ephemeral;

/**
 * 全局常量与轻量工具。
 */
final class Config {

    /** 站点入口（与用户要求一致：qiniao.us.ci）。 */
    static final String BASE_URL = "https://qiniao.us.ci/";
    /** 冷启动默认落在聊天页，而不是官网落地页。 */
    static final String START_PATH = "/chat";
    static final String HOST = "qiniao.us.ci";
    /**
     * 需要被本地代理接管的域名（只代理这两个，其余一律系统解析）。
     * ProxyController 的 bypass 白名单与 LocalProxy 的隧道白名单都用这一份，避免两处漂移。
     */
    static final String[] TUNNEL_HOSTS = {HOST, "www." + HOST};

    /** 追加到系统 UA 后面，站点可据此识别套壳客户端。 */
    static final String UA_SUFFIX = " QiNiaoApp/1.0";

    static final String PREFS = "qiniao_prefs";
    static final String PREF_NOTIFY_ASKED = "notification_asked";
    static final String PREF_NOTIFY_SETTINGS_SHOWN = "notification_settings_shown";

    /**
     * 站点更新的处理方式（v76）：`ask`（默认，弹「是 / 否 / 不再询问」）
     * 或 `auto`（静默清缓存并刷新）。用户在「不再询问」里选了之后写 auto。
     */
    static final String PREF_SITE_UPDATE_MODE = "site_update_mode";
    static final String SITE_UPDATE_MODE_ASK = "ask";
    static final String SITE_UPDATE_MODE_AUTO = "auto";
    /** 已经处理过的最新站点 build：同一次更新只弹一次（跨进程重启也记住） */
    static final String PREF_LAST_SITE_BUILD = "site_update_last_build";

    /** 「跳过本次更新」的版本号：同版本不再提示（持久化） */
    static final String PREF_SKIP_UPDATE_VERSION = "client_update_skip_version";
    /** 正在下载的 APK（DownloadManager id）：进程被杀后回到前台仍能继续安装 */
    static final String PREF_PENDING_DOWNLOAD_ID = "client_update_download_id";
    /** 正在下载的版本号（进程重启后用来还原目标文件名） */
    static final String PREF_PENDING_DOWNLOAD_VERSION = "client_update_download_version";

    /** APK 的 MIME：安装时 Intent 的 type 必须是这个，否则系统不认 */
    static final String APK_MIME = "application/vnd.android.package-archive";

    static final String CHANNEL_MESSAGES = "messages";
    /** 没有会话通知时的静默角标载体渠道：低重要性、不响铃、可显示桌面角标。 */
    static final String CHANNEL_UNREAD_BADGE = "unread_badge";
    static final String GROUP_KEY = "qiniao.messages";

    static final int ID_MESSAGE = 2000;
    static final int ID_SUMMARY = 2999;
    /** 没有会话通知时的静默角标载体（只承载未读总数，用于启动器角标）。 */
    static final int ID_BADGE = 2998;

    static final String EXTRA_PATH = "com.qiniao.ephemeral.extra.PATH";
    static final String EXTRA_TAG = "com.qiniao.ephemeral.extra.TAG";

    /** 把站内路径拼成完整 URL；已是绝对 URL 时原样返回。 */
    static String urlForPath(String path) {
        if (path == null || path.trim().isEmpty()) {
            return BASE_URL;
        }
        String p = path.trim();
        if (p.startsWith("http://") || p.startsWith("https://")) {
            return p;
        }
        if (p.startsWith("/")) {
            return BASE_URL.substring(0, BASE_URL.length() - 1) + p;
        }
        return BASE_URL + p;
    }

    private Config() {
    }
}