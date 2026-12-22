package com.qiniao.ephemeral.bridge.net;

import com.qiniao.ephemeral.bridge.core.LinkStatus;

/**
 * 「对端腿」的抽象：反向时是拨出去的 OkHttp 客户端（{@link RelayLink}），
 * 正向时是监听端口的 Java-WebSocket 服务端（{@link ForwardPeer}）。
 *
 * 上层（{@link BridgeAgent}）只依赖这个接口做中继、背压与状态展示。
 */
public interface PeerLeg {
    void start();

    void stop(int code, String reason);

    boolean isOpen();

    /** 发一帧文本；false = 未连接 / 被背压丢弃。 */
    boolean send(String text);

    LinkStatus status();

    /** 展示 / 上报用的目标：反向=上游 URL；正向=监听地址:端口 */
    String target();
}