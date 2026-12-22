package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * 深链 `qiniao-bridge://direct`（契约 docs/handoff/v89-bridge-direct.md §3）。
 */
public class DeepLinkDirectTest {

    private static final String DIRECT = "qiniao-bridge://direct"
            + "?platform=wss%3A%2F%2Fqiniao.us.ci%2Fonebot%2Fv11%2Fws%2F20260926"
            + "&platform_token=tok-platform"
            + "&platform_self_id=20260926"
            + "&peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws"
            + "&peer_token=tok-peer"
            + "&peer_self_id=20260927"
            + "&mode=reverse&v=1";

    @Test
    public void parsesFullDirectLink() {
        DeepLink.DirectParams params = DeepLink.parseDirect(DIRECT);
        assertNull(params.error);
        assertEquals("wss://qiniao.us.ci/onebot/v11/ws/20260926", params.platform);
        assertEquals("tok-platform", params.platformToken);
        assertEquals("20260926", params.platformSelfId);
        assertEquals("ws://127.0.0.1:8780/ws", params.peer);
        assertEquals("tok-peer", params.peerToken);
        assertEquals("20260927", params.peerSelfId);
        assertEquals(BridgeMode.REVERSE, params.mode);
        assertEquals(1, params.version);

        ManualConfig patch = params.toManualConfig();
        assertTrue(patch.isEnabled());
        assertEquals(params.platform, patch.platform.url);
        assertEquals(params.platformToken, patch.platform.token);
        assertEquals(params.peer, patch.peer.url);
    }

    @Test
    public void missingTokenKeysStayNullSoExistingTokenIsKept() {
        DeepLink.DirectParams params = DeepLink.parseDirect(
                "qiniao-bridge://direct?platform=wss%3A%2F%2Fa.example%2Fws"
                        + "&peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws&v=1");
        assertNull(params.error);
        assertNull(params.platformToken);
        assertNull(params.peerToken);
        assertNull(params.toManualConfig().platform.token);
    }

    @Test
    public void explicitEmptyTokenClearsIt() {
        DeepLink.DirectParams params = DeepLink.parseDirect(
                "qiniao-bridge://direct?platform=wss%3A%2F%2Fa.example%2Fws"
                        + "&platform_token=&peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws&v=1");
        assertNull(params.error);
        assertEquals("", params.platformToken);
        assertEquals("", params.toManualConfig().platform.token);
    }

    @Test
    public void modeDefaultsToReverseAndIsNormalized() {
        DeepLink.DirectParams missing = DeepLink.parseDirect(
                "qiniao-bridge://direct?platform=wss%3A%2F%2Fa.example%2Fws"
                        + "&peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws");
        assertNull(missing.error);
        assertEquals(BridgeMode.REVERSE, missing.mode);

        DeepLink.DirectParams unknown = DeepLink.parseDirect(
                "qiniao-bridge://direct?platform=wss%3A%2F%2Fa.example%2Fws"
                        + "&peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws&mode=PROXY&v=1");
        assertNull(unknown.error);
        assertEquals(BridgeMode.REVERSE, unknown.mode);

        DeepLink.DirectParams forward = DeepLink.parseDirect(
                "qiniao-bridge://direct?platform=wss%3A%2F%2Fa.example%2Fws&mode=forward&v=1");
        assertNull(forward.error);
        assertEquals(BridgeMode.FORWARD, forward.mode);
    }

    @Test
    public void rejectsMissingPlatformUrl() {
        DeepLink.DirectParams params = DeepLink.parseDirect(
                "qiniao-bridge://direct?peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws&v=1");
        assertNotNull(params.error);
        assertTrue(params.error.contains("平台地址"));
    }

    @Test
    public void rejectsHttpPlatformUrl() {
        DeepLink.DirectParams params = DeepLink.parseDirect(
                "qiniao-bridge://direct?platform=https%3A%2F%2Fa.example%2Fws"
                        + "&peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws&v=1");
        assertNotNull(params.error);
        assertTrue(params.error.contains("ws://"));
    }

    @Test
    public void rejectsInvalidPeerUrl() {
        DeepLink.DirectParams params = DeepLink.parseDirect(
                "qiniao-bridge://direct?platform=wss%3A%2F%2Fa.example%2Fws"
                        + "&peer=http%3A%2F%2F127.0.0.1%3A8780%2Fws&v=1");
        assertNotNull(params.error);
        assertTrue(params.error.contains("对端地址"));
    }

    @Test
    public void rejectsReverseWithoutPeerUrl() {
        DeepLink.DirectParams params = DeepLink.parseDirect(
                "qiniao-bridge://direct?platform=wss%3A%2F%2Fa.example%2Fws&v=1");
        assertNotNull(params.error);
        assertTrue(params.error.contains("对端地址"));
    }

    @Test
    public void rejectsFutureVersion() {
        DeepLink.DirectParams params = DeepLink.parseDirect(
                "qiniao-bridge://direct?platform=wss%3A%2F%2Fa.example%2Fws"
                        + "&peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws&v=2");
        assertNotNull(params.error);
        assertTrue(params.error.contains("升级"));
    }

    @Test
    public void rejectsUnsupportedVersion() {
        DeepLink.DirectParams params = DeepLink.parseDirect(
                "qiniao-bridge://direct?platform=wss%3A%2F%2Fa.example%2Fws"
                        + "&peer=ws%3A%2F%2F127.0.0.1%3A8780%2Fws&v=0");
        assertNotNull(params.error);
        assertTrue(params.error.contains("v=1"));
    }

    @Test
    public void rejectsPairLinkAndForeignScheme() {
        assertNotNull(DeepLink.parseDirect(
                "qiniao-bridge://pair?code=ABCDEFGHJKMN&base=https%3A%2F%2Fa.example").error);
        assertNotNull(DeepLink.parseDirect("https://example.com/direct?platform=x").error);
        assertNotNull(DeepLink.parseDirect("").error);
        assertNotNull(DeepLink.parseDirect(null).error);
    }

    @Test
    public void directAndPairHostsDoNotCrossMatch() {
        assertTrue(DeepLink.isDirectLink("qiniao-bridge://direct?platform=x"));
        assertTrue(!DeepLink.isDirectLink("qiniao-bridge://pair?code=X"));
        assertTrue(DeepLink.matches(java.net.URI.create("qiniao-bridge://pair?code=X")));
        assertTrue(!DeepLink.matches(java.net.URI.create("qiniao-bridge://direct?platform=x")));
    }
}
