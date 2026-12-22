package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;

/**
 * v1.3.0 站点更新的纯函数测试：版本比较 / 链接选择 / JSON 解析 / 大小格式化。
 *
 * 这些逻辑全部在 {@link UpdateCandidate} 里，没有 Android 依赖，所以不需要模拟器。
 */
public final class UpdateCandidateTest {

    private static final String PAYLOAD = "{\n"
            + "  \"configured\": true,\n"
            + "  \"links\": [\n"
            + "    {\"platform\": \"windows\", \"label\": \"Windows\",\n"
            + "     \"url\": \"https://qiniao.us.ci/dl/qiniao-bridge-1.3.0-windows.exe\",\n"
            + "     \"version\": \"1.3.0\", \"size\": 12345678},\n"
            + "    {\"platform\": \"android\", \"label\": \"Android\",\n"
            + "     \"url\": \"https://qiniao.us.ci/dl/qiniao-bridge-1.3.0-android.apk\",\n"
            + "     \"version\": \"1.3.0\", \"note\": \"新增自动更新\",\n"
            + "     \"sha256\": \"" + sha256Of('a') + "\", \"size\": 5084947}\n"
            + "  ]\n"
            + "}";

    private static String sha256Of(char c) {
        StringBuilder sb = new StringBuilder(64);
        for (int i = 0; i < 64; i += 1) {
            sb.append(c);
        }
        return sb.toString();
    }

    private static UpdateCandidate.Link link(String platform, String url, String version) {
        return new UpdateCandidate.Link(platform, platform, url, version, "", "", 0L);
    }

    // ------------------------------------------------------- 版本比较 --

    @Test
    public void isNewerComparesNumericSegments() {
        assertTrue(UpdateCandidate.isNewer("1.3.0", "1.2.0"));
        assertTrue(UpdateCandidate.isNewer("1.10.0", "1.9.9"));
        assertTrue(UpdateCandidate.isNewer("2", "1.9.9"));
        assertTrue(UpdateCandidate.isNewer("1.3.1", "1.3.0"));
    }

    @Test
    public void isNewerIsFalseForSameOrOlder() {
        assertFalse(UpdateCandidate.isNewer("1.2.0", "1.2.0"));
        assertFalse(UpdateCandidate.isNewer("1.2.0", "1.3.0"));
        assertFalse(UpdateCandidate.isNewer("1.2.9", "1.10.0"));
    }

    @Test
    public void isNewerTreatsMissingSegmentsAsZero() {
        assertFalse(UpdateCandidate.isNewer("1.3", "1.3.0"));
        assertFalse(UpdateCandidate.isNewer("1.3.0", "1.3"));
        assertTrue(UpdateCandidate.isNewer("1.3.0.1", "1.3.0"));
        assertTrue(UpdateCandidate.isNewer("v1.3.0", "1.2.0"));
    }

    @Test
    public void isNewerRejectsUnparsableVersions() {
        assertFalse(UpdateCandidate.isNewer("", "1.0.0"));
        assertFalse(UpdateCandidate.isNewer(null, "1.0.0"));
        assertFalse(UpdateCandidate.isNewer("1.3.0", ""));
        assertFalse(UpdateCandidate.isNewer("1.3.0-beta", "1.2.0"));
        assertFalse(UpdateCandidate.isNewer("1..3", "1.0.0"));
        assertFalse(UpdateCandidate.isNewer("latest", "1.0.0"));
    }

    @Test
    public void versionWithoutVersionFieldNeverUpdates() {
        UpdateCandidate.Link noVersion = link("android", "https://example.com/a.apk", "");
        assertFalse(UpdateCandidate.isNewer(noVersion.version, "1.3.0"));
    }

    // ------------------------------------------------------- 链接选择 --

    @Test
    public void picksAndroidLinkOnly() {
        List<UpdateCandidate.Link> links = UpdateCandidate.parseLinks(PAYLOAD);
        assertEquals(2, links.size());
        UpdateCandidate.Link android = UpdateCandidate.pickLinkForPlatform(links, "android");
        assertNotNull(android);
        assertEquals("android", android.platform);
        assertEquals("1.3.0", android.version);
        assertEquals("https://qiniao.us.ci/dl/qiniao-bridge-1.3.0-android.apk", android.url);
        assertEquals("新增自动更新", android.note);
        assertEquals(5084947L, android.size);
        assertEquals(sha256Of('a'), android.sha256);
        assertTrue(android.hasSize());
        assertTrue(android.hasChecksum());
        assertNull(UpdateCandidate.pickLinkForPlatform(links, "ios"));
    }

    @Test
    public void platformMatchIsCaseInsensitiveAndUsesFirstMatch() {
        List<UpdateCandidate.Link> links = Arrays.asList(
                link("Android", "https://example.com/first.apk", "1.0.0"),
                link("android", "https://example.com/second.apk", "1.0.1"));
        UpdateCandidate.Link picked = UpdateCandidate.pickLinkForPlatform(links, "android");
        assertNotNull(picked);
        assertEquals("https://example.com/first.apk", picked.url);
    }

    @Test
    public void unsafeUrlsAreDropped() {
        List<UpdateCandidate.Link> links = Arrays.asList(
                link("android", "javascript:alert(1)", "9.0.0"),
                link("android", "file:///data/local/tmp/evil.apk", "9.0.0"),
                link("android", "/relative/evil.apk", "9.0.0"),
                link("android", "https://example.com/good.apk", "9.0.0"));
        UpdateCandidate.Link picked = UpdateCandidate.pickLinkForPlatform(links, "android");
        assertNotNull(picked);
        assertEquals("https://example.com/good.apk", picked.url);
        assertNull(UpdateCandidate.selectForAndroid(
                "{\"links\":[{\"platform\":\"android\",\"url\":\"file:///x.apk\",\"version\":\"9.0.0\"}]}"));
    }

    @Test
    public void parsedLinksSkipEntriesWithMissingFields() {
        String json = "{\"links\":["
                + "{\"url\":\"https://example.com/noplatform.apk\"},"
                + "{\"platform\":\"android\"},"
                + "{\"platform\":\"android\",\"url\":\"https://example.com/ok.apk\"},"
                + "42]}";
        List<UpdateCandidate.Link> links = UpdateCandidate.parseLinks(json);
        assertEquals(1, links.size());
        assertEquals("https://example.com/ok.apk", links.get(0).url);
        assertEquals("", links.get(0).version);
        assertEquals(0L, links.get(0).size);
        assertFalse(links.get(0).hasChecksum());
    }

    @Test
    public void malformedJsonIsTreatedAsNoUpdate() {
        assertTrue(UpdateCandidate.parseLinks("{not json").isEmpty());
        assertTrue(UpdateCandidate.parseLinks("").isEmpty());
        assertTrue(UpdateCandidate.parseLinks(null).isEmpty());
        assertTrue(UpdateCandidate.parseLinks("{\"links\":{}}").isEmpty());
        assertNull(UpdateCandidate.selectForAndroid("<html>oops</html>"));
        assertTrue(UpdateCandidate.parseLinks("{\"configured\":false,\"links\":[]}").isEmpty());
        assertNull(UpdateCandidate.selectForAndroid("{\"configured\":false,\"links\":[]}"));
    }

    @Test
    public void linkWithNoOptionalFieldsParses() {
        UpdateCandidate.Link parsed = UpdateCandidate.selectForAndroid(
                "{\"links\":[{\"platform\":\"android\",\"url\":\"https://example.com/a.apk\"}]}");
        assertNotNull(parsed);
        assertEquals("", parsed.version);
        assertEquals("", parsed.note);
        assertEquals("", parsed.sha256);
        assertEquals("", parsed.label);
        assertEquals(0L, parsed.size);
    }

    @Test
    public void invalidSha256IsTreatedAsAbsent() {
        String json = "{\"links\":[{\"platform\":\"android\",\"url\":\"https://example.com/a.apk\","
                + "\"sha256\":\"zzz\",\"size\":-5}]}";
        UpdateCandidate.Link parsed = UpdateCandidate.selectForAndroid(json);
        assertNotNull(parsed);
        assertEquals("", parsed.sha256);
        assertEquals(0L, parsed.size);
    }

    @Test
    public void sha256IsNormalizedToLowerCase() {
        String upper = sha256Of('A');
        String json = "{\"links\":[{\"platform\":\"android\",\"url\":\"https://example.com/a.apk\","
                + "\"sha256\":\"" + upper + "\"}]}";
        UpdateCandidate.Link parsed = UpdateCandidate.selectForAndroid(json);
        assertNotNull(parsed);
        assertEquals(sha256Of('a'), parsed.sha256);
    }

    // ------------------------------------------------------- 大小文案 --

    @Test
    public void formatSizeIsReadable() {
        assertEquals("", UpdateCandidate.formatSize(0));
        assertEquals("", UpdateCandidate.formatSize(-1));
        assertEquals("512 B", UpdateCandidate.formatSize(512));
        assertEquals("2.0 KiB", UpdateCandidate.formatSize(2048));
        assertEquals("4.85 MiB", UpdateCandidate.formatSize(5084947L));
        assertEquals("1.00 MiB", UpdateCandidate.formatSize(1024L * 1024L));
    }

    @Test
    public void emptyLinksListPicksNothing() {
        assertNull(UpdateCandidate.pickLinkForPlatform(Collections.emptyList(), "android"));
        assertNull(UpdateCandidate.pickLinkForPlatform(null, "android"));
        assertNull(UpdateCandidate.pickLinkForPlatform(Collections.emptyList(), null));
    }
}