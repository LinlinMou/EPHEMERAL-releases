package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * 直连配置模型（契约 docs/handoff/v89-bridge-direct.md §2 / §4）。
 */
public class ManualConfigTest {

    private static ManualConfig base() {
        ManualConfig config = new ManualConfig();
        config.enabled = true;
        config.mode = BridgeMode.REVERSE;
        config.platform.url = "wss://qiniao.us.ci/onebot/v11/ws/20260926";
        config.platform.token = "tok-platform";
        config.platform.selfId = "20260926";
        config.peer.url = "ws://127.0.0.1:8780/ws";
        config.peer.token = "tok-peer";
        config.peer.selfId = "20260927";
        config.forward.host = ForwardSettings.HOST_LOOPBACK;
        config.forward.port = 8780;
        config.forward.peerToken = "";
        return config;
    }

    @Test
    public void acceptsCompleteConfig() {
        ManualConfig config = base();
        config.validate();
        assertEquals(BridgeMode.REVERSE, config.mode);
        assertEquals(8780, config.forward.port.intValue());
    }

    @Test
    public void enabledRequiresPlatformUrl() {
        ManualConfig config = base();
        config.platform.url = "";
        try {
            config.validate();
            throw new AssertionError("expected InvalidConfig");
        } catch (ManualConfig.InvalidConfig e) {
            assertEquals(ManualConfig.ERR_PLATFORM_URL, e.code());
        }
    }

    @Test
    public void rejectsHttpPlatformUrl() {
        ManualConfig config = base();
        config.platform.url = "https://qiniao.us.ci/onebot/v11/ws/1";
        try {
            config.validate();
            throw new AssertionError("expected InvalidConfig");
        } catch (ManualConfig.InvalidConfig e) {
            assertEquals(ManualConfig.ERR_PLATFORM_URL, e.code());
            assertTrue(e.getMessage().contains("ws://"));
        }
    }

    @Test
    public void reverseRequiresPeerUrl() {
        ManualConfig config = base();
        config.peer.url = "";
        try {
            config.validate();
            throw new AssertionError("expected InvalidConfig");
        } catch (ManualConfig.InvalidConfig e) {
            assertEquals(ManualConfig.ERR_PEER_URL, e.code());
        }
    }

    @Test
    public void forwardModeDoesNotRequirePeerUrl() {
        ManualConfig config = base();
        config.mode = BridgeMode.FORWARD;
        config.peer.url = "";
        config.validate();
        assertEquals(BridgeMode.FORWARD, config.mode);
    }

    @Test
    public void disabledWithoutUrlsIsValid() {
        ManualConfig config = new ManualConfig();
        config.enabled = false;
        config.validate();
        assertEquals(BridgeMode.REVERSE, config.mode);
        assertEquals(ForwardSettings.HOST_LOOPBACK, config.forward.host);
    }

    @Test
    public void acceptsConcreteIpv4ListenHost() {
        ManualConfig config = base();
        config.forward.host = "192.168.1.5";
        config.forward.port = 8781;
        config.forward.peerToken = "";
        config.validate();
        assertEquals("192.168.1.5", config.forward.host);
        assertEquals(8781, config.forward.port.intValue());
        assertEquals("192.168.1.5", config.toState().forward.host);
    }

    @Test
    public void rejectsInvalidListenHost() {
        ManualConfig config = base();
        config.forward.host = "192.168.1.999";
        try {
            config.validate();
            throw new AssertionError("expected InvalidConfig");
        } catch (ManualConfig.InvalidConfig e) {
            assertEquals(ManualConfig.ERR_LISTEN_HOST, e.code());
            assertTrue(e.getMessage().contains("监听地址"));
        }
    }

    @Test
    public void allAliasStillRequiresPeerToken() {
        ManualConfig config = base();
        config.forward.host = "0.0.0.0";
        config.forward.peerToken = "";
        try {
            config.validate();
            throw new AssertionError("expected InvalidConfig");
        } catch (ManualConfig.InvalidConfig e) {
            assertEquals(ManualConfig.ERR_PEER_TOKEN, e.code());
        }
    }

    @Test
    public void listenAllRequiresPeerToken() {
        ManualConfig config = base();
        config.forward.host = ForwardSettings.HOST_ALL;
        config.forward.peerToken = "";
        try {
            config.validate();
            throw new AssertionError("expected InvalidConfig");
        } catch (ManualConfig.InvalidConfig e) {
            assertEquals(ManualConfig.ERR_PEER_TOKEN, e.code());
        }
    }

    @Test
    public void rejectsOutOfRangePort() {
        ManualConfig config = base();
        config.forward.port = 70000;
        try {
            config.validate();
            throw new AssertionError("expected InvalidConfig");
        } catch (ManualConfig.InvalidConfig e) {
            assertEquals(ManualConfig.ERR_PORT, e.code());
        }
    }

    @Test
    public void mergeKeepsValuesForNullPatchFieldsAndClearsOnEmptyString() {
        ManualConfig patch = new ManualConfig();
        patch.platform.token = "";
        ManualConfig next = base().merge(patch);
        assertEquals("", next.platform.token);
        assertEquals("20260927", next.peer.selfId);
        assertTrue(next.isEnabled());
    }

    @Test
    public void stateNeverCarriesPlainTextTokens() {
        ManualConfig.State state = base().toState();
        assertTrue(state.platform.tokenSet);
        assertTrue(state.peer.tokenSet);
        assertFalse(state.forward.peerTokenSet);
        assertEquals("wss://qiniao.us.ci/onebot/v11/ws/20260926", state.platform.url);
        // 结构上 State 只有 tokenSet，没有 token 字段；这里用反射兜底确认
        for (java.lang.reflect.Field field : ManualConfig.LegState.class.getDeclaredFields()) {
            assertFalse("LegState 不得暴露明文 token：" + field.getName(),
                    field.getName().toLowerCase().contains("token")
                            && !field.getName().equals("tokenSet"));
        }
    }

    @Test
    public void trimsWhitespaceAroundValues() {
        ManualConfig config = base();
        config.platform.url = "  wss://qiniao.us.ci/ws  ";
        config.peer.token = "  tok-peer  ";
        config.validate();
        assertEquals("wss://qiniao.us.ci/ws", config.platform.url);
        assertEquals("tok-peer", config.peer.token);
    }

    @Test
    public void unknownModeIsNormalizedToReverse() {
        ManualConfig config = base();
        config.mode = "PROXY";
        config.validate();
        assertEquals(BridgeMode.REVERSE, config.mode);
        assertNotNull(config.mode);
    }

    @Test
    public void pairingPrefillWritesPlatformAndKeepsPeer() {
        ManualConfig base = new ManualConfig();
        base.enabled = false;
        base.mode = BridgeMode.FORWARD;
        base.peer.url = "ws://old-peer:8780/ws";
        base.peer.token = "old-peer-token";
        base.peer.selfId = "old-peer-id";
        base.forward.host = "127.0.0.1";
        base.forward.port = 9000;
        base.forward.peerToken = "";

        ManualConfig next = ManualConfig.pairingPrefill(
                "wss://qiniao.us.ci/onebot/v11/ws/20260926", "qnb_agent_token", "20260926",
                BridgeMode.REVERSE, base);
        next.validatePairPrefill();

        assertTrue(next.isEnabled());
        assertEquals(BridgeMode.REVERSE, next.mode);
        assertEquals("wss://qiniao.us.ci/onebot/v11/ws/20260926", next.platform.url);
        assertEquals("qnb_agent_token", next.platform.token);
        assertEquals("20260926", next.platform.selfId);
        // manual.peer 保持原值（契约 §8.2）
        assertEquals("ws://old-peer:8780/ws", next.peer.url);
        assertEquals("old-peer-token", next.peer.token);
        assertEquals("old-peer-id", next.peer.selfId);
        assertEquals(9000, next.forward.port.intValue());
    }

    @Test
    public void pairPrefillAllowsEmptyPeerForReverse() {
        // 契约 §8.2：配对成功只预填平台腿，对端腿可以空着等接入向导
        ManualConfig config = new ManualConfig();
        config.enabled = true;
        config.mode = BridgeMode.REVERSE;
        config.platform.url = "wss://qiniao.us.ci/onebot/v11/ws/20260926";
        config.platform.token = "qnb_agent";
        config.platform.selfId = "20260926";
        config.validatePairPrefill();
        assertEquals("", config.peer.url);
        assertTrue(config.isEnabled());

        // 严格校验（界面「应用并连接」/ 深链）仍然要求反向对端地址
        try {
            config.validate();
            throw new AssertionError("expected InvalidConfig");
        } catch (ManualConfig.InvalidConfig e) {
            assertEquals(ManualConfig.ERR_PEER_URL, e.code());
        }
    }

    @Test
    public void pairPrefillStillRejectsInvalidPlatformUrl() {
        ManualConfig config = new ManualConfig();
        config.enabled = true;
        config.mode = BridgeMode.REVERSE;
        config.platform.url = "https://qiniao.us.ci/onebot/v11/ws/1";
        try {
            config.validatePairPrefill();
            throw new AssertionError("expected InvalidConfig");
        } catch (ManualConfig.InvalidConfig e) {
            assertEquals(ManualConfig.ERR_PLATFORM_URL, e.code());
        }
    }
}
