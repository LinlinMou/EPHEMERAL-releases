package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class DeepLinkTest {

    @Test
    public void parsesFullLink() {
        DeepLink.Params params = DeepLink.parse(
                "qiniao-bridge://pair?code=ABCD-EFGH-JKMN&base=https%3A%2F%2Fqiniao.us.ci&bot=20260926&v=1");
        assertNull(params.error);
        assertEquals("ABCDEFGHJKMN", params.code);
        assertEquals("https://qiniao.us.ci", params.base);
        assertEquals("20260926", params.botId);
        assertEquals(1, params.version);
    }

    @Test
    public void defaultsVersionToOneWhenMissing() {
        DeepLink.Params params = DeepLink.parse("qiniao-bridge://pair?code=ABCDEFGHJKMN&base=http://127.0.0.1:3100");
        assertNull(params.error);
        assertEquals(1, params.version);
        assertEquals("http://127.0.0.1:3100", params.base);
    }

    @Test
    public void rejectsFutureVersion() {
        DeepLink.Params params = DeepLink.parse("qiniao-bridge://pair?code=ABCDEFGHJKMN&v=2");
        assertNotNull(params.error);
        assertTrue(params.error.contains("升级"));
    }

    @Test
    public void rejectsShortCode() {
        DeepLink.Params params = DeepLink.parse("qiniao-bridge://pair?code=ABCD&v=1");
        assertNotNull(params.error);
    }

    @Test
    public void rejectsForeignScheme() {
        DeepLink.Params params = DeepLink.parse("https://example.com/pair?code=ABCDEFGHJKMN");
        assertNotNull(params.error);
    }

    @Test
    public void rejectsGarbage() {
        assertNotNull(DeepLink.parse("not a uri").error);
        assertNotNull(DeepLink.parse("").error);
        assertNotNull(DeepLink.parse(null).error);
    }

    @Test
    public void trimsTrailingSlashesFromBase() {
        DeepLink.Params params = DeepLink.parse(
                "qiniao-bridge://pair?code=ABCDEFGHJKMN&base=https%3A%2F%2Fqiniao.us.ci%2F&v=1");
        assertEquals("https://qiniao.us.ci", params.base);
    }

    @Test
    public void matchesOnlyOwnSchemeAndHost() {
        assertTrue(DeepLink.matches(java.net.URI.create("qiniao-bridge://pair?code=X")));
        assertTrue(!DeepLink.matches(java.net.URI.create("qiniao-bridge://other?code=X")));
        assertTrue(!DeepLink.matches(java.net.URI.create("https://pair?code=X")));
        assertTrue(!DeepLink.matches(null));
    }
}