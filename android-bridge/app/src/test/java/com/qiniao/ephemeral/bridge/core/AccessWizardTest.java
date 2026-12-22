package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Collections;

import org.junit.Test;

/**
 * v1.4.2 接入向导的纯函数：方向 → tab、实时地址、token 状态文案
 * （契约 docs/handoff/v89-bridge-direct.md §8.3）。
 */
public class AccessWizardTest {

    @Test
    public void mapsModeToWizardTab() {
        assertEquals(AccessWizard.TAB_ASTRBOT, AccessWizard.tabForMode(BridgeMode.REVERSE));
        assertEquals(AccessWizard.TAB_MAIBOT, AccessWizard.tabForMode(BridgeMode.FORWARD));
        assertEquals(AccessWizard.TAB_ASTRBOT, AccessWizard.tabForMode(null));
        assertEquals(AccessWizard.TAB_MAIBOT, AccessWizard.tabForMode("FORWARD"));
    }

    @Test
    public void pinnedTabDoesNotFollowMode() {
        assertEquals(AccessWizard.TAB_MAIBOT,
                AccessWizard.resolveTab(true, AccessWizard.TAB_MAIBOT, BridgeMode.REVERSE));
        assertEquals(AccessWizard.TAB_ASTRBOT,
                AccessWizard.resolveTab(true, AccessWizard.TAB_ASTRBOT, BridgeMode.FORWARD));
        // 未固定：始终跟随方向
        assertEquals(AccessWizard.TAB_ASTRBOT,
                AccessWizard.resolveTab(false, AccessWizard.TAB_MAIBOT, BridgeMode.REVERSE));
        assertEquals(AccessWizard.TAB_MAIBOT,
                AccessWizard.resolveTab(false, AccessWizard.TAB_ASTRBOT, BridgeMode.FORWARD));
        // 固定值本身非法时回退 astrbot
        assertEquals(AccessWizard.TAB_ASTRBOT,
                AccessWizard.resolveTab(true, "nope", BridgeMode.FORWARD));
    }

    @Test
    public void knowsWizardTabs() {
        assertTrue(AccessWizard.isTab("astrbot"));
        assertTrue(AccessWizard.isTab(" MAIBOT "));
        assertFalse(AccessWizard.isTab(""));
        assertFalse(AccessWizard.isTab(null));
        assertFalse(AccessWizard.isTab("qq"));
        assertEquals(AccessWizard.TAB_MAIBOT, AccessWizard.normalizeTab("MaiBot"));
        assertEquals(AccessWizard.TAB_ASTRBOT, AccessWizard.normalizeTab(""));
    }

    @Test
    public void reverseTargetFollowsQuickFields() {
        assertEquals("ws://127.0.0.1:8780/ws",
                AccessWizard.reverseTarget("ws", "127.0.0.1", "8780", ""));
        assertEquals("wss://astrbot.example.com:8443/ws",
                AccessWizard.reverseTarget("wss", " astrbot.example.com ", "8443", ""));
        // 快速字段没填全 → 回退详细配置里的手写 URL
        assertEquals("ws://10.0.0.5:9999/custom",
                AccessWizard.reverseTarget("ws", "", "8780", "ws://10.0.0.5:9999/custom"));
        assertEquals("", AccessWizard.reverseTarget("ws", "", "", ""));
        // 快速字段非法端口 → 不猜，交给界面提示
        assertEquals("", AccessWizard.reverseTarget("ws", "127.0.0.1", "70000", "ws://x:1/ws"));
    }

    @Test
    public void listenTargetUsesLocalIpv4WhenBoundToAll() {
        assertEquals("ws://127.0.0.1:8781",
                AccessWizard.listenTarget("127.0.0.1", "8781", Collections.emptyList()));
        assertEquals("ws://127.0.0.1:8781",
                AccessWizard.listenTarget("", "8781", Collections.emptyList()));
        assertEquals("ws://192.168.1.5:8781",
                AccessWizard.listenTarget("192.168.1.5", "8781", Collections.emptyList()));
        assertEquals("ws://192.168.1.23:8781",
                AccessWizard.listenTarget("0.0.0.0", "8781",
                        Arrays.asList("ws://192.168.1.23:8781", "ws://10.0.0.8:8781")));
        // 0.0.0.0 且枚举不到本机 IPv4：给不可复制的占位
        String placeholder = AccessWizard.listenTarget("all", "8781", Collections.emptyList());
        assertEquals("ws://" + AccessWizard.LOCAL_IP_PLACEHOLDER + ":8781", placeholder);
        assertFalse(AccessWizard.isCopyable(placeholder));
        assertEquals("", AccessWizard.listenTarget("not-an-ip", "8781", Collections.emptyList()));
        assertEquals("", AccessWizard.listenTarget("127.0.0.1", "", Collections.emptyList()));
    }

    @Test
    public void refusesToCopyUrlsCarryingTokens() {
        assertFalse(AccessWizard.hasQueryToken("ws://127.0.0.1:8780/ws"));
        assertFalse(AccessWizard.hasQueryToken("wss://astrbot.example.com:8443/ws"));
        assertTrue(AccessWizard.hasQueryToken("ws://127.0.0.1:8780/ws?access_token=secret"));
        assertTrue(AccessWizard.hasQueryToken("ws://127.0.0.1:8780/ws?token=secret"));
        assertTrue(AccessWizard.hasQueryToken("ws://127.0.0.1:8780/ws?a=1&token=secret"));
        assertTrue(AccessWizard.hasQueryToken("ws://127.0.0.1:8780/ws?Access_Token=secret"));
    }

    @Test
    public void tokenHintsNeverContainSecrets() {
        assertTrue(AccessWizard.reverseTokenHint(true).contains("已设置"));
        assertTrue(AccessWizard.reverseTokenHint(false).contains("未设置"));
        assertTrue(AccessWizard.listenTokenHint(true, true).contains("Bearer <token>"));
        assertTrue(AccessWizard.listenTokenHint(true, true).contains("防火墙"));
        assertTrue(AccessWizard.listenTokenHint(false, true).contains("建议设置桥 Token"));
        assertTrue(AccessWizard.listenTokenHint(false, false).contains("只监听本机"));
        assertTrue(AccessWizard.selfIdHint("20260926").contains("20260926"));
        assertTrue(AccessWizard.selfIdHint("").contains("不发送"));
    }
}
