package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class BridgeModeTest {

    @Test
    public void defaultsToReverse() {
        assertEquals(BridgeMode.REVERSE, BridgeMode.normalize(null));
        assertEquals(BridgeMode.REVERSE, BridgeMode.normalize(""));
        assertEquals(BridgeMode.REVERSE, BridgeMode.normalize("  "));
        assertEquals(BridgeMode.REVERSE, BridgeMode.normalize("reverse"));
    }

    @Test
    public void acceptsForwardInAnyCase() {
        assertEquals(BridgeMode.FORWARD, BridgeMode.normalize("forward"));
        assertEquals(BridgeMode.FORWARD, BridgeMode.normalize("FORWARD"));
        assertEquals(BridgeMode.FORWARD, BridgeMode.normalize(" Forward "));
    }

    @Test
    public void unknownValuesFallBackToReverseLikeServer() {
        // 契约 §11.3：服务端对非法 mode 归一化为 reverse，不再回 400
        assertEquals(BridgeMode.REVERSE, BridgeMode.normalize("proxy"));
        assertEquals(BridgeMode.REVERSE, BridgeMode.normalize("server"));
    }

    @Test
    public void isForwardAndLabel() {
        assertTrue(BridgeMode.isForward("forward"));
        assertFalse(BridgeMode.isForward("reverse"));
        assertEquals("正向", BridgeMode.label(BridgeMode.FORWARD));
        assertEquals("反向", BridgeMode.label(BridgeMode.REVERSE));
    }
}