package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import org.junit.Test;

public class ForwardSettingsTest {

    @Test
    public void hostNormalization() {
        assertEquals(ForwardSettings.HOST_LOOPBACK, ForwardSettings.normalizeHost(null));
        assertEquals(ForwardSettings.HOST_LOOPBACK, ForwardSettings.normalizeHost(""));
        assertEquals(ForwardSettings.HOST_LOOPBACK, ForwardSettings.normalizeHost("127.0.0.1"));
        assertEquals(ForwardSettings.HOST_ALL, ForwardSettings.normalizeHost("all"));
        assertEquals(ForwardSettings.HOST_ALL, ForwardSettings.normalizeHost("ALL"));
        assertEquals(ForwardSettings.ADDR_LOOPBACK, ForwardSettings.bindAddress("loopback"));
        assertEquals(ForwardSettings.ADDR_ALL, ForwardSettings.bindAddress("all"));
    }

    @Test
    public void listenHostAcceptsConcreteIpv4() {
        assertEquals("192.168.1.5", ForwardSettings.normalizeListenHost("192.168.1.5"));
        assertEquals("192.168.1.5", ForwardSettings.normalizeHost(" 192.168.1.5 "));
        assertEquals("192.168.1.5", ForwardSettings.bindAddress("192.168.1.5"));
        assertEquals("192.168.1.5:8781", ForwardSettings.describe("192.168.1.5", 8781));
        assertTrue(ForwardSettings.isValidListenHost("192.168.1.5"));
        assertTrue(ForwardSettings.isCustomHost("192.168.1.5"));
        assertFalse(ForwardSettings.isCustomHost(ForwardSettings.HOST_LOOPBACK));
    }

    @Test
    public void listenHostAliasesAndInvalidValues() {
        assertEquals(ForwardSettings.HOST_ALL, ForwardSettings.normalizeListenHost("0.0.0.0"));
        assertEquals(ForwardSettings.HOST_ALL, ForwardSettings.normalizeListenHost(" 0.0.0.0 "));
        assertEquals(ForwardSettings.HOST_ALL, ForwardSettings.normalizeListenHost("any"));
        assertEquals(ForwardSettings.HOST_LOOPBACK, ForwardSettings.normalizeListenHost("localhost"));
        assertTrue(ForwardSettings.isValidListenHost(""));
        assertTrue(ForwardSettings.isValidListenHost("all"));
        assertFalse(ForwardSettings.isValidListenHost("192.168.1.999"));
        assertFalse(ForwardSettings.isValidListenHost("192.168.1"));
        assertFalse(ForwardSettings.isValidListenHost("astrbot.local"));
        assertFalse(ForwardSettings.isValidListenHost("127.0.0.1:8781"));
        assertFalse(ForwardSettings.isValidListenHost("192.168.01.5"));
        // 读旧配置/防御性路径：非法值回退 loopback，而不是把非法串当绑定地址
        assertEquals(ForwardSettings.HOST_LOOPBACK, ForwardSettings.normalizeHost("192.168.1.999"));
        assertEquals(ForwardSettings.ADDR_LOOPBACK, ForwardSettings.bindAddress("192.168.1.999"));
    }

    @Test
    public void portMustBeOneTo65535() {
        assertEquals(8780, ForwardSettings.parsePort("8780"));
        assertEquals(1, ForwardSettings.parsePort(" 1 "));
        assertEquals(65535, ForwardSettings.parsePort("65535"));
        assertInvalidPort("");
        assertInvalidPort("0");
        assertInvalidPort("65536");
        assertInvalidPort("abc");
        assertInvalidPort("1.5");
        assertInvalidPort("-1");
    }

    @Test
    public void tokenRequiredOnlyForAllInterfaces() {
        assertFalse(ForwardSettings.tokenRequired("loopback"));
        assertTrue(ForwardSettings.tokenRequired("all"));
        assertTrue(ForwardSettings.tokenRequired("0.0.0.0"));
        // 具体网卡 IP 不再要求 Token（沿用「只有 all 必填」的既有规则）
        assertFalse(ForwardSettings.tokenRequired("192.168.1.5"));
        assertTrue(ForwardSettings.tokenRequired(null) == false);
    }

    @Test
    public void loopbackAllowsEmptyTokenButAllRejectsIt() {
        assertEquals("", ForwardSettings.validateTokenForHost("loopback", null));
        assertEquals("", ForwardSettings.validateTokenForHost("loopback", "   "));
        assertEquals("secret", ForwardSettings.validateTokenForHost("loopback", " secret "));
        assertEquals("secret", ForwardSettings.validateTokenForHost("all", "secret"));
        try {
            ForwardSettings.validateTokenForHost("all", "");
            fail("listening on 0.0.0.0 without token must be rejected");
        } catch (IllegalArgumentException expected) {
            // ok
        }
    }

    @Test
    public void tokenTooLongRejected() {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < ForwardSettings.MAX_TOKEN_CHARS + 1; i++) {
            sb.append('x');
        }
        try {
            ForwardSettings.normalizeToken(sb.toString());
            fail("over-long token must be rejected");
        } catch (IllegalArgumentException expected) {
            // ok
        }
        assertEquals(ForwardSettings.MAX_TOKEN_CHARS, ForwardSettings.normalizeToken(
                sb.substring(0, ForwardSettings.MAX_TOKEN_CHARS)).length());
    }

    @Test
    public void describeForReport() {
        assertEquals("127.0.0.1:8780", ForwardSettings.describe("loopback", 8780));
        assertEquals("0.0.0.0:18790", ForwardSettings.describe("all", 18790));
    }

    private static void assertInvalidPort(String raw) {
        try {
            ForwardSettings.parsePort(raw);
            fail("port should be invalid: " + raw);
        } catch (IllegalArgumentException expected) {
            // ok
        }
    }
}