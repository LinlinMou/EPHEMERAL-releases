package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * v1.4.2 深链 `qiniao-bridge://config`（契约 §8.2）：只打开配置页，幂等、不改配置。
 */
public class DeepLinkConfigTest {

    @Test
    public void detectsConfigLink() {
        assertTrue(DeepLink.isConfigLink("qiniao-bridge://config"));
        assertTrue(DeepLink.isConfigLink("qiniao-bridge://config?tab=maibot"));
        assertFalse(DeepLink.isConfigLink("qiniao-bridge://pair?code=ABCDEFGHJKMN"));
        assertFalse(DeepLink.isConfigLink("qiniao-bridge://direct?platform=ws://x"));
        assertFalse(DeepLink.isConfigLink("https://example.com/config"));
        assertFalse(DeepLink.isConfigLink(null));
    }

    @Test
    public void parsesOptionalWizardTab() {
        assertEquals(AccessWizard.TAB_ASTRBOT,
                DeepLink.parseConfigTab("qiniao-bridge://config?tab=astrbot"));
        assertEquals(AccessWizard.TAB_MAIBOT,
                DeepLink.parseConfigTab("qiniao-bridge://config?tab=MAIBOT"));
        // 缺省/未知 tab → 空串（界面按当前方向自动选）
        assertEquals("", DeepLink.parseConfigTab("qiniao-bridge://config"));
        assertEquals("", DeepLink.parseConfigTab("qiniao-bridge://config?tab=qq"));
        assertEquals("", DeepLink.parseConfigTab("qiniao-bridge://pair?tab=maibot"));
    }
}
