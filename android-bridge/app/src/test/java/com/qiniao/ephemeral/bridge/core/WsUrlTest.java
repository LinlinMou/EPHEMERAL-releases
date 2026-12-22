package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** ws(s) 地址校验与上报 base 推导（契约 v89 §2.3 / §2.4）。 */
public class WsUrlTest {

    @Test
    public void acceptsOnlyWsSchemes() {
        assertTrue(WsUrl.isValid("ws://127.0.0.1:8780/ws"));
        assertTrue(WsUrl.isValid("wss://qiniao.us.ci/onebot/v11/ws/1"));
        assertFalse(WsUrl.isValid("http://127.0.0.1:8780/ws"));
        assertFalse(WsUrl.isValid("https://qiniao.us.ci/ws"));
        assertFalse(WsUrl.isValid("ws://"));
        assertFalse(WsUrl.isValid(""));
        assertFalse(WsUrl.isValid(null));
    }

    @Test
    public void derivesSecureBaseFromWss() {
        assertEquals("https://qiniao.us.ci",
                WsUrl.reportBase("wss://qiniao.us.ci/onebot/v11/ws/1"));
        assertEquals("https://qiniao.us.ci:8443",
                WsUrl.reportBase("wss://qiniao.us.ci:8443/onebot/v11/ws/1"));
        assertEquals("https://qiniao.us.ci",
                WsUrl.reportBase("wss://qiniao.us.ci:443/ws"));
    }

    @Test
    public void derivesPlainBaseOnlyForLoopbackWs() {
        assertEquals("http://127.0.0.1:3100", WsUrl.reportBase("ws://127.0.0.1:3100/ws"));
        assertEquals("http://localhost:3100", WsUrl.reportBase("ws://localhost:3100/ws"));
        assertEquals("", WsUrl.reportBase("ws://10.0.0.5:3100/ws"));
        assertEquals("", WsUrl.reportBase("ws://example.com/ws"));
    }

    @Test
    public void hostAndPortForDisplay() {
        assertEquals("qiniao.us.ci", WsUrl.hostAndPort("wss://qiniao.us.ci/ws"));
        assertEquals("127.0.0.1:8780", WsUrl.hostAndPort("ws://127.0.0.1:8780/ws"));
        assertEquals("", WsUrl.hostAndPort("not a url"));
    }
}
