package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class DeepLinkModeTest {

    @Test
    public void parsesForwardMode() {
        DeepLink.Params params = DeepLink.parse(
                "qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci&bot=20260926&mode=forward&v=1");
        assertNull(params.error);
        assertEquals(BridgeMode.FORWARD, params.mode);
        assertEquals("ABCDEFGHJKMN", params.code);
    }

    @Test
    public void defaultsToReverseWhenModeMissing() {
        DeepLink.Params params = DeepLink.parse(
                "qiniao-bridge://pair?code=ABCDEFGHJKMN&base=http://127.0.0.1:3100&v=1");
        assertNull(params.error);
        assertEquals(BridgeMode.REVERSE, params.mode);
    }

    @Test
    public void invalidModeFallsBackToReverse() {
        DeepLink.Params params = DeepLink.parse(
                "qiniao-bridge://pair?code=ABCDEFGHJKMN&mode=PROXY&v=1");
        assertNull(params.error);
        assertEquals(BridgeMode.REVERSE, params.mode);
    }

    @Test
    public void forwardModeWithUrlEncodedBase() {
        DeepLink.Params params = DeepLink.parse(
                "qiniao-bridge://pair?code=abcd%2Defgh%2Djkmn&base=https%3A%2F%2Fqiniao.us.ci%2F&mode=forward&v=1");
        assertNull(params.error);
        assertEquals(BridgeMode.FORWARD, params.mode);
        assertEquals("https://qiniao.us.ci", params.base);
        assertEquals("ABCDEFGHJKMN", params.code);
    }

    @Test
    public void modeDoesNotAffectVersionGuard() {
        DeepLink.Params params = DeepLink.parse(
                "qiniao-bridge://pair?code=ABCDEFGHJKMN&mode=forward&v=2");
        assertNotNull(params.error);
        assertTrue(params.error.contains("升级"));
    }
}