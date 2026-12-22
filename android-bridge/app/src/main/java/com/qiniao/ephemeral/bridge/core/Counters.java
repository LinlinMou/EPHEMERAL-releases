package com.qiniao.ephemeral.bridge.core;

/**
 * 六个计数器（契约 §4.1）。
 *
 * 会被中继线程写、主线程读，所以全部方法同步；UI/上报只拿 {@link #copy()} 的快照。
 *
 * 方向约定：**对端 = 反向时的 AstrBot / 正向时连进来的 MaiBot**。
 *  - from_peer_*：从对端收进来、正发往平台网关的帧；
 *  - to_peer_*：从平台网关收进来、正发往对端的帧；
 *  - dropped：binary 帧 + 背压丢帧 + 单帧超限 + 对端未连接丢帧；
 *  - errors：两条腿的连接失败 / 握手被拒 / 监听失败。
 */
public final class Counters {
    private long fromPeerFrames;
    private long fromPeerBytes;
    private long toPeerFrames;
    private long toPeerBytes;
    private long dropped;
    private long errors;

    private Counters(long fromPeerFrames, long fromPeerBytes, long toPeerFrames, long toPeerBytes,
                     long dropped, long errors) {
        this.fromPeerFrames = fromPeerFrames;
        this.fromPeerBytes = fromPeerBytes;
        this.toPeerFrames = toPeerFrames;
        this.toPeerBytes = toPeerBytes;
        this.dropped = dropped;
        this.errors = errors;
    }

    public Counters() {
    }

    public synchronized void addFromPeer(long bytes) {
        fromPeerFrames++;
        fromPeerBytes += bytes;
    }

    public synchronized void addToPeer(long bytes) {
        toPeerFrames++;
        toPeerBytes += bytes;
    }

    public synchronized void addDropped() {
        dropped++;
    }

    public synchronized void addError() {
        errors++;
    }

    public synchronized void reset() {
        fromPeerFrames = 0;
        fromPeerBytes = 0;
        toPeerFrames = 0;
        toPeerBytes = 0;
        dropped = 0;
        errors = 0;
    }

    public synchronized Counters copy() {
        return new Counters(fromPeerFrames, fromPeerBytes, toPeerFrames, toPeerBytes, dropped, errors);
    }

    public synchronized long fromPeerFrames() {
        return fromPeerFrames;
    }

    public synchronized long fromPeerBytes() {
        return fromPeerBytes;
    }

    public synchronized long toPeerFrames() {
        return toPeerFrames;
    }

    public synchronized long toPeerBytes() {
        return toPeerBytes;
    }

    public synchronized long dropped() {
        return dropped;
    }

    public synchronized long errors() {
        return errors;
    }
}