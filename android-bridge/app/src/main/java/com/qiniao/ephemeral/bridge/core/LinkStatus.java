package com.qiniao.ephemeral.bridge.core;

/** 单条链路的状态（只读快照交给 UI / 上报用）。 */
public final class LinkStatus {
    public static final String IDLE = "idle";
    public static final String CONNECTING = "connecting";
    public static final String OPEN = "open";
    public static final String RETRYING = "retrying";
    public static final String CLOSED = "closed";
    /** 正向专用：端口已监听、尚无对端连入 */
    public static final String LISTENING = "listening";

    public String state = IDLE;
    /** 仅 retrying 时有值：距下次重连的毫秒数（展示用） */
    public Long retryInMs;
    /** 脱敏后的最后错误（不含 token / 帧内容） */
    public String lastError;
    /** 平台腿：网关 host；正向：已连入对端的 remoteAddress */
    public String remote;

    public LinkStatus copy() {
        LinkStatus s = new LinkStatus();
        s.state = state;
        s.retryInMs = retryInMs;
        s.lastError = lastError;
        s.remote = remote;
        return s;
    }
}