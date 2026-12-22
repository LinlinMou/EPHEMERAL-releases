package com.qiniao.ephemeral.bridge.net;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * 撤销配对通知的纯函数部分（URL 构造 / 成功码 / 失败文案），不发起真实网络请求。
 *
 * 网络路径本身（OkHttp enqueue）无法在 JVM 单测里安全跑，靠编译 + 真机验证；
 * 这里保证「地址拼错」「把 401 当成功」这类低级错误不会漏出去。
 */
public class PairClientUnpairTest {

    @Test
    public void buildsUnpairUrlAndTrimsTrailingSlashes() {
        assertEquals("https://qiniao.us.ci/api/bridge/agent/unpair",
                PairClient.unpairUrl("https://qiniao.us.ci"));
        assertEquals("https://qiniao.us.ci/api/bridge/agent/unpair",
                PairClient.unpairUrl("https://qiniao.us.ci/"));
        assertEquals("https://qiniao.us.ci/api/bridge/agent/unpair",
                PairClient.unpairUrl("  https://qiniao.us.ci///  "));
        assertEquals("http://127.0.0.1:3100/api/bridge/agent/unpair",
                PairClient.unpairUrl("http://127.0.0.1:3100"));
    }

    @Test
    public void rejectsEmptyOrNonHttpBase() {
        assertNull(PairClient.unpairUrl(null));
        assertNull(PairClient.unpairUrl(""));
        assertNull(PairClient.unpairUrl("   "));
        assertNull(PairClient.unpairUrl("ftp://example.com"));
        assertNull(PairClient.unpairUrl("qiniao.us.ci"));
    }

    @Test
    public void onlyTwoHundredsCountAsSuccess() {
        assertTrue(PairClient.isUnpairSuccess(200));
        assertTrue(PairClient.isUnpairSuccess(204)); // 契约要求的成功码
        assertTrue(PairClient.isUnpairSuccess(299));
        assertFalse(PairClient.isUnpairSuccess(300));
        assertFalse(PairClient.isUnpairSuccess(400));
        assertFalse(PairClient.isUnpairSuccess(401));
        assertFalse(PairClient.isUnpairSuccess(404));
        assertFalse(PairClient.isUnpairSuccess(500));
        assertFalse(PairClient.isUnpairSuccess(0)); // 没有 HTTP 响应
    }

    @Test
    public void failureMessagesAreFixedAndDoNotEchoBody() {
        assertTrue(PairClient.unpairFailureMessage(401).contains("配对已失效"));
        assertTrue(PairClient.unpairFailureMessage(404).contains("未找到"));
        assertTrue(PairClient.unpairFailureMessage(429).contains("频繁"));
        assertTrue(PairClient.unpairFailureMessage(503).contains("HTTP 503"));
        assertTrue(PairClient.unpairFailureMessage(400).contains("HTTP 400"));
        assertEquals("通知服务端失败（HTTP 418）", PairClient.unpairFailureMessage(418));
    }

    @Test
    public void emptyBodyHasZeroLength() throws Exception {
        assertEquals(0L, PairClient.emptyBody().contentLength());
        assertNull(PairClient.emptyBody().contentType());
    }

    @Test
    public void timeoutConstantIsFiveSeconds() {
        assertEquals(5, PairClient.UNPAIR_TIMEOUT_SECONDS);
        assertEquals("/api/bridge/agent/unpair", PairClient.UNPAIR_PATH);
    }
}