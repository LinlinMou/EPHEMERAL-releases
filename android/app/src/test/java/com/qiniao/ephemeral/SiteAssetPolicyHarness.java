package com.qiniao.ephemeral;

/** Small JDK-only regression harness for site asset policy and update-dialog decisions. */
public final class SiteAssetPolicyHarness {

    private static int passed;
    private static int failed;

    public static void main(String[] args) {
        pathAndEntryValidation();
        requestOriginAndVersionValidation();
        manifestSnapshotValidation();
        updateDialogDecisions();
        System.out.println("Site asset policy: " + passed + " passed, " + failed + " failed");
        if (failed != 0) {
            System.exit(1);
        }
    }

    private static void pathAndEntryValidation() {
        check(true, SiteAssetManifest.isSafeAssetPath("/assets/app/main.js"), "nested asset path accepted");
        check(false, SiteAssetManifest.isSafeAssetPath("/api/site/assets"), "API path rejected");
        check(false, SiteAssetManifest.isSafeAssetPath("/assets/../api"), "dot traversal rejected");
        check(false, SiteAssetManifest.isSafeAssetPath("/assets/%2e%2e/private"), "encoded path rejected");
        check(false, SiteAssetManifest.isSafeAssetPath("/assets//main.js"), "empty segment rejected");
        check(false, SiteAssetManifest.isSafeAssetPath("https://127.0.0.1/private"), "private URL rejected");
        check(true, SiteAssetManifest.isValidVersion("k8f-2a"), "base36 mtime-size version accepted");
        check(false, SiteAssetManifest.isValidVersion("v=latest"), "arbitrary version rejected");
        new SiteAssetManifest.Entry("/assets/app.js", "k8f-2a", repeat("a", 64), 0,
                "text/javascript; charset=utf-8");
        checkThrows(() -> new SiteAssetManifest.Entry("/assets/app.js", "k8f-2a", "bad", 0,
                "text/javascript"), "bad sha rejected");
        checkThrows(() -> new SiteAssetManifest.Entry("/assets/app.js", "k8f-2a", repeat("a", 64),
                SiteAssetManifest.MAX_FILE_BYTES + 1, "text/javascript"), "oversize asset rejected");
        checkThrows(() -> new SiteAssetManifest.Entry("/assets/app.js", "k8f-2a", repeat("a", 64), 0,
                "text/html; redirect=1"), "unexpected MIME parameter rejected");
    }

    private static void requestOriginAndVersionValidation() {
        SiteAssetManifest.AssetRequest request = SiteAssetManifest.parseRequest("GET",
                "https://qiniao.us.ci/assets/app.js?x=1&v=k8f-2a", "https://qiniao.us.ci/chat");
        check(true, request != null, "same-origin HTTPS GET accepted");
        check("/assets/app.js", request == null ? null : request.path, "request path retained");
        check("k8f-2a", request == null ? null : request.version, "single v constraint parsed");
        SiteAssetManifest.AssetRequest noVersion = SiteAssetManifest.parseRequest("GET",
                "https://qiniao.us.ci/assets/app.js?theme=dark", "https://qiniao.us.ci/chat");
        check(null, noVersion == null ? "not-an-asset-request" : noVersion.version,
                "request without v remains unconstrained");
        check(null, SiteAssetManifest.parseRequest("POST",
                "https://qiniao.us.ci/assets/app.js", "https://qiniao.us.ci/chat"), "POST bypasses cache");
        check(null, SiteAssetManifest.parseRequest("GET",
                "http://qiniao.us.ci/assets/app.js", "https://qiniao.us.ci/chat"), "HTTP bypasses cache");
        check(null, SiteAssetManifest.parseRequest("GET",
                "https://www.qiniao.us.ci/assets/app.js", "https://qiniao.us.ci/chat"),
                "cross-host alias is not same-origin");
        check(null, SiteAssetManifest.parseRequest("GET",
                "https://qiniao.us.ci:444/assets/app.js", "https://qiniao.us.ci/chat"),
                "non-default port rejected");
        check(null, SiteAssetManifest.parseRequest("GET",
                "https://user@qiniao.us.ci/assets/app.js", "https://qiniao.us.ci/chat"),
                "userinfo URL rejected");
        check(null, SiteAssetManifest.parseRequest("GET",
                "https://qiniao.us.ci/assets/app.js?v=k8f-2a&v=k8f-2a", "https://qiniao.us.ci/chat"),
                "duplicate version constraint rejected");
        check(null, SiteAssetManifest.parseRequest("GET",
                "https://qiniao.us.ci/assets/app.js?v=latest", "https://qiniao.us.ci/chat"),
                "malformed version constraint rejected");
        check("k8f-2a", SiteAssetManifest.parseRequest("GET",
                "https://qiniao.us.ci/assets/app.js?%76=k8f-2a", "https://qiniao.us.ci/chat").version,
                "encoded version key parsed");
        check(null, SiteAssetManifest.parseRequest("GET",
                "https://qiniao.us.ci/assets/app.js?v=k8f-2a&%76=k8f-2a",
                "https://qiniao.us.ci/chat"), "encoded duplicate version constraint rejected");
    }

    private static void manifestSnapshotValidation() {
        SiteAssetManifest.Entry first = new SiteAssetManifest.Entry("/assets/app.js", "k8f-2a",
                repeat("a", 64), 1, "text/javascript");
        SiteAssetManifest.Entry duplicate = new SiteAssetManifest.Entry("/assets/app.js", "k8f-2a",
                repeat("b", 64), 1, "text/javascript");
        SiteAssetManifest.Manifest original = new SiteAssetManifest.Manifest("build-1", java.util.List.of(first));
        SiteAssetManifest.Manifest same = new SiteAssetManifest.Manifest("build-1", java.util.List.of(first));
        SiteAssetManifest.Manifest changed = new SiteAssetManifest.Manifest("build-2", java.util.List.of(first));
        SiteAssetManifest.Entry newer = new SiteAssetManifest.Entry("/assets/app.js", "k90-2b",
                repeat("b", 64), 1, "text/javascript");
        SiteAssetManifest.Manifest newerSnapshot = new SiteAssetManifest.Manifest("build-3",
                java.util.List.of(newer));
        check(true, original.sameContent(same), "identical manifest recognized");
        check(false, original.sameContent(changed), "new build recognized");
        check(first, original.findVersioned("/assets/app.js", "k8f-2a"),
                "previous manifest serves its explicit version");
        check(null, newerSnapshot.findVersioned("/assets/app.js", "k8f-2a"),
                "new manifest cannot serve an older version as current");
        check(newer, newerSnapshot.findVersioned("/assets/app.js", "k90-2b"),
                "new manifest serves its explicit version");
        checkThrows(() -> new SiteAssetManifest.Manifest("build-1", java.util.List.of(first, duplicate)),
                "duplicate path rejected");
        checkThrows(() -> new SiteAssetManifest.Manifest("", java.util.List.of()), "empty build rejected");
    }

    private static void updateDialogDecisions() {
        SiteUpdatePolicy.Decision uncheckedRefresh = SiteUpdatePolicy.decide(false,
                SiteUpdatePolicy.Choice.REFRESH);
        check(null, uncheckedRefresh.modeToPersist, "unchecked refresh does not persist auto");
        check(true, uncheckedRefresh.reload, "refresh button reloads");

        SiteUpdatePolicy.Decision uncheckedLater = SiteUpdatePolicy.decide(false,
                SiteUpdatePolicy.Choice.LATER);
        check(null, uncheckedLater.modeToPersist, "unchecked later does not persist auto");
        check(false, uncheckedLater.reload, "later does not reload");

        SiteUpdatePolicy.Decision checkedRefresh = SiteUpdatePolicy.decide(true,
                SiteUpdatePolicy.Choice.REFRESH);
        check(Config.SITE_UPDATE_MODE_AUTO, checkedRefresh.modeToPersist,
                "checked refresh persists auto mode");
        check(true, checkedRefresh.reload, "checked refresh still refreshes now");

        SiteUpdatePolicy.Decision checkedLater = SiteUpdatePolicy.decide(true,
                SiteUpdatePolicy.Choice.LATER);
        check(Config.SITE_UPDATE_MODE_AUTO, checkedLater.modeToPersist,
                "checked later persists auto mode");
        check(false, checkedLater.reload, "checked later only saves preference");
    }

    private static void check(Object expected, Object actual, String label) {
        boolean ok = expected == null ? actual == null : expected.equals(actual);
        if (ok) {
            passed++;
        } else {
            failed++;
            System.err.println("FAIL " + label + ": expected=" + expected + ", actual=" + actual);
        }
    }

    private static void checkThrows(Runnable action, String label) {
        try {
            action.run();
            check(false, true, label);
        } catch (IllegalArgumentException expected) {
            check(true, true, label);
        }
    }

    private static String repeat(String value, int count) {
        StringBuilder result = new StringBuilder(count);
        for (int i = 0; i < count; i++) {
            result.append(value);
        }
        return result.toString();
    }

    private SiteAssetPolicyHarness() {
    }
}
