package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import org.junit.Test;

/**
 * v1.4.1 快速配置：反向 URL 拼装 / 反解（纯函数）。
 *
 * 快速形态固定 `<scheme>://<host>:<port>/ws`；路径或查询参数自定义时不能切回快速
 * （UI 据此提示「请用详细配置」，且不丢原配置）。
 */
public class QuickConfigTest {

    @Test
    public void buildsWsUrl() {
        assertEquals("ws://127.0.0.1:8780/ws",
                QuickConfig.buildReverseUrl("ws", "127.0.0.1", 8780));
        assertEquals("wss://astrbot.example.com:8443/ws",
                QuickConfig.buildReverseUrl("wss", " astrbot.example.com ", 8443));
        // 不认识的 scheme 归一化成 ws
        assertEquals("ws://10.0.0.5:8780/ws",
                QuickConfig.buildReverseUrl("http", "10.0.0.5", 8780));
    }

    @Test
    public void rejectsHostWithSchemeOrPort() {
        assertInvalidHost("ws://127.0.0.1");
        assertInvalidHost("127.0.0.1:8780");
        assertInvalidHost("192.168.1.5/ws");
        assertInvalidHost("");
        assertInvalidHost("   ");
    }

    @Test
    public void reversesQuickFormUrl() {
        QuickConfig.Reverse parsed = QuickConfig.parseReverse("ws://192.168.1.10:8780/ws");
        assertTrue(parsed.parsed);
        assertTrue(parsed.matchesQuickForm());
        assertEquals(QuickConfig.SCHEME_WS, parsed.scheme);
        assertEquals("192.168.1.10", parsed.host);
        assertEquals(8780, parsed.port);
        assertEquals(QuickConfig.DEFAULT_PATH, parsed.path);
    }

    @Test
    public void reverseRoundTripsBuiltUrl() {
        String url = QuickConfig.buildReverseUrl("wss", "astrbot.example.com", 8443);
        QuickConfig.Reverse parsed = QuickConfig.parseReverse(url);
        assertTrue(parsed.matchesQuickForm());
        assertEquals(QuickConfig.SCHEME_WSS, parsed.scheme);
        assertEquals("astrbot.example.com", parsed.host);
        assertEquals(8443, parsed.port);
        assertEquals(url, QuickConfig.buildReverseUrl(parsed.scheme, parsed.host, parsed.port));
    }

    @Test
    public void fillsDefaultPortFromScheme() {
        QuickConfig.Reverse ws = QuickConfig.parseReverse("ws://127.0.0.1/ws");
        assertTrue(ws.matchesQuickForm());
        assertEquals(80, ws.port);
        QuickConfig.Reverse wss = QuickConfig.parseReverse("wss://example.com/ws");
        assertTrue(wss.matchesQuickForm());
        assertEquals(443, wss.port);
    }

    @Test
    public void customPathBlocksQuickForm() {
        QuickConfig.Reverse parsed = QuickConfig.parseReverse("ws://127.0.0.1:8780/custom");
        assertTrue(parsed.parsed);
        assertTrue(parsed.customPath);
        assertFalse(parsed.matchesQuickForm());
        assertTrue(parsed.customReason.contains("路径已自定义"));
        assertTrue(parsed.customReason.contains("详细配置"));
    }

    @Test
    public void missingPathBlocksQuickForm() {
        QuickConfig.Reverse parsed = QuickConfig.parseReverse("ws://127.0.0.1:8780");
        assertTrue(parsed.parsed);
        assertTrue(parsed.customPath);
        assertFalse(parsed.matchesQuickForm());
        assertTrue(parsed.customReason.contains("/ws"));
    }

    @Test
    public void queryStringBlocksQuickForm() {
        QuickConfig.Reverse parsed = QuickConfig.parseReverse(
                "ws://127.0.0.1:8780/ws?access_token=secret");
        assertTrue(parsed.parsed);
        assertTrue(parsed.customPath);
        assertFalse(parsed.matchesQuickForm());
        assertTrue(parsed.customReason.contains("查询参数"));
    }

    @Test
    public void rejectsNonWsUrl() {
        QuickConfig.Reverse http = QuickConfig.parseReverse("http://127.0.0.1:8780/ws");
        assertFalse(http.parsed);
        assertTrue(http.error.contains("ws://"));
        QuickConfig.Reverse empty = QuickConfig.parseReverse("");
        assertFalse(empty.parsed);
        assertFalse(empty.error.isEmpty());
        QuickConfig.Reverse broken = QuickConfig.parseReverse("not a url");
        assertFalse(broken.parsed);
    }

    private static void assertInvalidHost(String host) {
        try {
            QuickConfig.buildReverseUrl("ws", host, 8780);
            fail("host should be invalid: " + host);
        } catch (IllegalArgumentException expected) {
            // ok
        }
    }
}
