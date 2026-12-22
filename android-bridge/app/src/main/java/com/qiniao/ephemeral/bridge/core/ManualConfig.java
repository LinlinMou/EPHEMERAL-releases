package com.qiniao.ephemeral.bridge.core;

/**
 * 直连模式（manual）配置模型（契约 docs/handoff/v89-bridge-direct.md §2）。
 *
 * 语义与桌面桥 `bridge-prefs.json` 的 `manual` 段一致：
 *  - `enabled` 为 true 时 relay **完全按手填配置**工作，配对信息只用于回退/展示；
 *  - 平台腿：`platform.url`（必填）+ 可选 `token` / `selfId`；
 *  - 对端腿（reverse）：`peer.url`（必填）+ 可选 `token` / `selfId`；
 *  - 对端腿（forward）：沿用现有监听语义（`forward.host/port/peerToken`）；
 *    v1.4.1 起 host 除 loopback/all 外还接受具体 IPv4（非法值 → `listen_host_invalid`）。
 *
 * **token 只进不出**：本类只在引擎内部携带明文；给 UI 的一律是
 * {@link #toState()} 产出的 {@link State}（只有 `tokenSet` 布尔）。
 *
 * 补丁语义（与桌面 IPC `bridge:apply-manual` 相同）：字段 `null` = 保持不变，
 * 空串 `""` = 清除，其它字符串 = 设置。{@link #merge(ManualConfig)} 负责套用补丁。
 */
public final class ManualConfig {
    /** 契约 §4 错误码：平台地址不合法 */
    public static final String ERR_PLATFORM_URL = "platform_url_invalid";
    /** 契约 §4 错误码：对端地址不合法 */
    public static final String ERR_PEER_URL = "peer_url_invalid";
    /** 契约 §4 错误码：方向不合法 */
    public static final String ERR_MODE = "mode_invalid";
    /** 契约 §4 错误码：端口不合法 */
    public static final String ERR_PORT = "port_invalid";
    /** 契约 §4 错误码：监听 0.0.0.0 但没有 peerToken */
    public static final String ERR_PEER_TOKEN = "peer_token_required";
    /** v1.4.1 错误码：监听地址既不是 loopback / all 也不是合法 IPv4 */
    public static final String ERR_LISTEN_HOST = "listen_host_invalid";

    /** null = 保持不变 */
    public Boolean enabled;
    /** reverse | forward；null = 保持不变 */
    public String mode;
    public final Leg platform = new Leg();
    public final Leg peer = new Leg();
    public final Forward forward = new Forward();

    /** 校验失败：带契约错误码 + 可直接展示的中文消息。 */
    public static final class InvalidConfig extends IllegalArgumentException {
        private final String code;

        public InvalidConfig(String code, String message) {
            super(message);
            this.code = code;
        }

        public String code() {
            return code;
        }
    }

    /** 一条腿的手填参数。token 为 null 表示补丁里没给（不改）。 */
    public static final class Leg {
        public String url;
        public String token;
        public String selfId;

        public Leg copy() {
            Leg out = new Leg();
            out.url = url;
            out.token = token;
            out.selfId = selfId;
            return out;
        }

        void apply(Leg patch) {
            if (patch == null) {
                return;
            }
            if (patch.url != null) {
                url = patch.url;
            }
            if (patch.token != null) {
                token = patch.token;
            }
            if (patch.selfId != null) {
                selfId = patch.selfId;
            }
        }

        public boolean tokenSet() {
            return token != null && !token.isEmpty();
        }
    }

    /** 正向监听参数（与现有 forward 语义一致）。 */
    public static final class Forward {
        public String host;
        public Integer port;
        public String peerToken;

        public Forward copy() {
            Forward out = new Forward();
            out.host = host;
            out.port = port;
            out.peerToken = peerToken;
            return out;
        }

        void apply(Forward patch) {
            if (patch == null) {
                return;
            }
            if (patch.host != null) {
                host = patch.host;
            }
            if (patch.port != null) {
                port = patch.port;
            }
            if (patch.peerToken != null) {
                peerToken = patch.peerToken;
            }
        }

        public boolean changed() {
            return host != null || port != null || peerToken != null;
        }
    }

    // ------------------------------------------------- 给 UI 的只读视图 --

    /** UI / 状态视图：**不含明文 token**，只有 tokenSet（契约 §2.2）。 */
    public static final class State {
        public boolean enabled;
        public String mode = BridgeMode.REVERSE;
        public LegState platform = new LegState();
        public LegState peer = new LegState();
        public ForwardState forward = new ForwardState();
    }

    public static final class LegState {
        public String url = "";
        public String selfId = "";
        public boolean tokenSet;
    }

    public static final class ForwardState {
        public String host = ForwardSettings.HOST_LOOPBACK;
        public int port = ForwardSettings.DEFAULT_PORT;
        public boolean peerTokenSet;
    }

    // ------------------------------------------------------------ 组合 --

    public ManualConfig copy() {
        ManualConfig out = new ManualConfig();
        out.enabled = enabled;
        out.mode = mode;
        out.platform.url = platform.url;
        out.platform.token = platform.token;
        out.platform.selfId = platform.selfId;
        out.peer.url = peer.url;
        out.peer.token = peer.token;
        out.peer.selfId = peer.selfId;
        out.forward.host = forward.host;
        out.forward.port = forward.port;
        out.forward.peerToken = forward.peerToken;
        return out;
    }

    /** 以本对象为基线套用补丁（null = 不改），返回**新对象**。 */
    public ManualConfig merge(ManualConfig patch) {
        ManualConfig out = copy();
        if (patch == null) {
            return out;
        }
        if (patch.enabled != null) {
            out.enabled = patch.enabled;
        }
        if (patch.mode != null) {
            out.mode = patch.mode;
        }
        out.platform.apply(patch.platform);
        out.peer.apply(patch.peer);
        out.forward.apply(patch.forward);
        return out;
    }

    /**
     * 契约 §8.2：配对成功要写入直连配置的补丁（只碰平台腿 + enabled + mode）。
     *
     * @param base 现有手填配置（`manual.peer` 原样保留）；null 视作空配置
     * @return 合并后的新配置（`enabled=true`、平台腿 = 配对结果、方向取配对方向）
     */
    public static ManualConfig pairingPrefill(String gatewayUrl, String agentToken,
                                              String botId, String pairMode, ManualConfig base) {
        ManualConfig patch = new ManualConfig();
        patch.enabled = true;
        patch.mode = BridgeMode.normalize(pairMode);
        patch.platform.url = gatewayUrl;
        patch.platform.token = agentToken;
        patch.platform.selfId = botId;
        return (base == null ? new ManualConfig() : base).merge(patch);
    }

    public boolean isEnabled() {
        return Boolean.TRUE.equals(enabled);
    }

    // ------------------------------------------------------------ 校验 --

    /**
     * 归一化 + 校验（契约 §2 表 + §4 错误码）。失败抛 {@link InvalidConfig}。
     * 校验通过后字段全部非 null，可直接落库。
     */
    public void validate() {
        validate(true);
    }

    /**
     * 配对成功预填（契约 §8.2）：只要求平台腿可用，**反向允许对端地址为空**
     * （没配过就空着等接入向导）；其余字段仍按直连规则归一化/校验。
     */
    public void validatePairPrefill() {
        validate(false);
    }

    private void validate(boolean requireReversePeer) {
        normalize();
        boolean on = Boolean.TRUE.equals(enabled);
        mode = BridgeMode.normalize(mode);

        if (platform.url.isEmpty()) {
            if (on) {
                throw new InvalidConfig(ERR_PLATFORM_URL, "启用直连模式时必须填写平台地址（ws:// 或 wss://）");
            }
        } else if (!WsUrl.isValid(platform.url)) {
            throw new InvalidConfig(ERR_PLATFORM_URL, "平台地址必须是 ws:// 或 wss://");
        }

        if (!peer.url.isEmpty() && !WsUrl.isValid(peer.url)) {
            throw new InvalidConfig(ERR_PEER_URL, "对端地址必须是 ws:// 或 wss://");
        }
        if (requireReversePeer && on && BridgeMode.REVERSE.equals(mode) && peer.url.isEmpty()) {
            throw new InvalidConfig(ERR_PEER_URL, "反向直连必须填写对端地址（ws:// 或 wss://）");
        }

        if (forward.port == null) {
            forward.port = ForwardSettings.DEFAULT_PORT;
        }
        if (forward.port < 1 || forward.port > 65535) {
            throw new InvalidConfig(ERR_PORT, "端口必须是 1–65535 的整数");
        }
        if (!ForwardSettings.isValidListenHost(forward.host)) {
            throw new InvalidConfig(ERR_LISTEN_HOST,
                    "监听地址只支持 127.0.0.1、0.0.0.0/all 或本机具体 IPv4（例如 192.168.1.5）");
        }
        forward.host = ForwardSettings.normalizeHost(forward.host);
        if (ForwardSettings.tokenRequired(forward.host) && forward.peerToken.isEmpty()) {
            throw new InvalidConfig(ERR_PEER_TOKEN, "监听 0.0.0.0 时必须设置对端 Token");
        }
    }

    private void normalize() {
        platform.url = WsUrl.trim(platform.url);
        platform.token = WsUrl.trim(platform.token);
        platform.selfId = WsUrl.trim(platform.selfId);
        peer.url = WsUrl.trim(peer.url);
        peer.token = WsUrl.trim(peer.token);
        peer.selfId = WsUrl.trim(peer.selfId);
        forward.host = WsUrl.trim(forward.host);
        forward.peerToken = WsUrl.trim(forward.peerToken);
    }

    // ------------------------------------------------------- 状态视图 --

    public State toState() {
        State state = new State();
        state.enabled = Boolean.TRUE.equals(enabled);
        state.mode = BridgeMode.normalize(mode);
        state.platform.url = WsUrl.trim(platform.url);
        state.platform.selfId = WsUrl.trim(platform.selfId);
        state.platform.tokenSet = platform.tokenSet();
        state.peer.url = WsUrl.trim(peer.url);
        state.peer.selfId = WsUrl.trim(peer.selfId);
        state.peer.tokenSet = peer.tokenSet();
        state.forward.host = ForwardSettings.normalizeHost(forward.host);
        state.forward.port = forward.port == null ? ForwardSettings.DEFAULT_PORT : forward.port;
        state.forward.peerTokenSet = forward.peerToken != null && !forward.peerToken.isEmpty();
        return state;
    }
}
