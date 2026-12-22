package com.qiniao.ephemeral.bridge.core;

/** 一条面向用户/上报的日志。msg 必须脱敏：不得含 token、配对码、消息帧内容。 */
public final class LogEntry {
    public final long t;
    public final String level; // info | warn | error
    public final String msg;

    public LogEntry(long t, String level, String msg) {
        this.t = t;
        this.level = level;
        this.msg = msg;
    }
}