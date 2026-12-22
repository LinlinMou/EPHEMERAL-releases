package com.qiniao.ephemeral;

import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLDecoder;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/** Pure validation rules for the remotely supplied site asset manifest. */
final class SiteAssetManifest {

    static final String SCHEMA = "qiniao.assets.v1";
    static final int MAX_MANIFEST_BYTES = 1024 * 1024;
    static final int MAX_FILES = 4096;
    static final long MAX_FILE_BYTES = 64L * 1024 * 1024;
    static final long MAX_TOTAL_BYTES = 512L * 1024 * 1024;

    private static final Pattern VERSION = Pattern.compile("[0-9a-z]{1,16}-[0-9a-z]{1,16}");
    private static final Pattern SHA256 = Pattern.compile("[0-9a-fA-F]{64}");
    private static final Pattern MIME = Pattern.compile(
            "[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+");
    private static final Pattern ASSET_PATH = Pattern.compile(
            "/assets/[A-Za-z0-9._~!$&'()*+,;=:@/-]+");

    static final class Entry {
        final String path;
        final String version;
        final String sha256;
        final long size;
        final String mimeType;
        final String encoding;

        Entry(String path, String version, String sha256, long size, String mime) {
            if (!isSafeAssetPath(path)) {
                throw new IllegalArgumentException("unsafe asset path");
            }
            if (!isValidVersion(version)) {
                throw new IllegalArgumentException("invalid asset version");
            }
            if (sha256 == null || !SHA256.matcher(sha256).matches()) {
                throw new IllegalArgumentException("invalid sha256");
            }
            if (size < 0 || size > MAX_FILE_BYTES) {
                throw new IllegalArgumentException("asset size out of range");
            }
            Mime parsedMime = parseMime(mime);
            this.path = path;
            this.version = version;
            this.sha256 = sha256.toLowerCase(Locale.ROOT);
            this.size = size;
            this.mimeType = parsedMime.type;
            this.encoding = parsedMime.encoding;
        }
    }

    static final class Manifest {
        final String build;
        final List<Entry> files;
        private final Map<String, Entry> byPath;

        Manifest(String build, List<Entry> files) {
            if (!isValidBuild(build)) {
                throw new IllegalArgumentException("invalid build");
            }
            if (files == null || files.size() > MAX_FILES) {
                throw new IllegalArgumentException("too many asset files");
            }
            long total = 0L;
            Map<String, Entry> indexed = new LinkedHashMap<>();
            for (Entry entry : files) {
                if (entry == null || indexed.put(entry.path, entry) != null) {
                    throw new IllegalArgumentException("duplicate or missing asset path");
                }
                if (total > MAX_TOTAL_BYTES - entry.size) {
                    throw new IllegalArgumentException("asset manifest is too large");
                }
                total += entry.size;
            }
            this.build = build;
            this.files = Collections.unmodifiableList(new ArrayList<>(files));
            this.byPath = Collections.unmodifiableMap(indexed);
        }

        Entry find(String path) {
            return byPath.get(path);
        }

        Entry findVersioned(String path, String version) {
            Entry entry = byPath.get(path);
            return entry != null && version != null && version.equals(entry.version) ? entry : null;
        }

        boolean sameContent(Manifest other) {
            if (other == null || !build.equals(other.build) || byPath.size() != other.byPath.size()) {
                return false;
            }
            for (Map.Entry<String, Entry> item : byPath.entrySet()) {
                Entry right = other.byPath.get(item.getKey());
                Entry left = item.getValue();
                if (right == null || !left.version.equals(right.version)
                        || !left.sha256.equals(right.sha256) || left.size != right.size
                        || !left.mimeType.equals(right.mimeType)
                        || !same(left.encoding, right.encoding)) {
                    return false;
                }
            }
            return true;
        }
    }

    static final class AssetRequest {
        final String path;
        /** Null means the request did not specify ?v=. */
        final String version;

        AssetRequest(String path, String version) {
            this.path = path;
            this.version = version;
        }
    }

    private static final class Mime {
        final String type;
        final String encoding;

        Mime(String type, String encoding) {
            this.type = type;
            this.encoding = encoding;
        }
    }

    static boolean isSafeAssetPath(String path) {
        if (path == null || path.length() > 1024 || !ASSET_PATH.matcher(path).matches()) {
            return false;
        }
        String[] segments = path.split("/", -1);
        if (segments.length < 3 || !"assets".equals(segments[1])) {
            return false;
        }
        for (int i = 2; i < segments.length; i++) {
            String segment = segments[i];
            if (segment.isEmpty() || ".".equals(segment) || "..".equals(segment)) {
                return false;
            }
        }
        return true;
    }

    static boolean isValidVersion(String version) {
        return version != null && VERSION.matcher(version).matches();
    }

    static boolean isValidBuild(String build) {
        if (build == null || build.isEmpty() || build.length() > 128
                || !build.equals(build.trim())) {
            return false;
        }
        for (int i = 0; i < build.length(); i++) {
            if (Character.isISOControl(build.charAt(i))) {
                return false;
            }
        }
        return true;
    }

    /** Returns null unless this is a GET for a safe /assets path on the page's exact HTTPS origin. */
    static AssetRequest parseRequest(String method, String requestUrl, String pageUrl) {
        if (!"GET".equalsIgnoreCase(method) || requestUrl == null || pageUrl == null) {
            return null;
        }
        try {
            URI request = new URI(requestUrl);
            URI page = new URI(pageUrl);
            if (!isTrustedHttps(request) || !isTrustedHttps(page)
                    || !sameOrigin(request, page) || request.getRawFragment() != null
                    || !isSafeAssetPath(request.getRawPath())) {
                return null;
            }
            String version = requestedVersion(request.getRawQuery());
            if (INVALID_VERSION.equals(version)) {
                return null;
            }
            return new AssetRequest(request.getRawPath(), version);
        } catch (URISyntaxException | IllegalArgumentException e) {
            return null;
        }
    }

    static boolean isTrustedHttps(String url) {
        if (url == null) {
            return false;
        }
        try {
            return isTrustedHttps(new URI(url));
        } catch (URISyntaxException e) {
            return false;
        }
    }

    static String originOf(String url) {
        if (url == null) {
            return null;
        }
        try {
            URI uri = new URI(url);
            if (!isTrustedHttps(uri)) {
                return null;
            }
            return "https://" + uri.getHost().toLowerCase(Locale.ROOT);
        } catch (URISyntaxException e) {
            return null;
        }
    }

    private static final String INVALID_VERSION = "!";

    private static String requestedVersion(String rawQuery) {
        if (rawQuery == null || rawQuery.isEmpty()) {
            return null;
        }
        String found = null;
        String[] parts = rawQuery.split("&", -1);
        for (String part : parts) {
            int equals = part.indexOf('=');
            String rawKey = equals < 0 ? part : part.substring(0, equals);
            final String key;
            try {
                key = URLDecoder.decode(rawKey, "UTF-8");
            } catch (java.io.UnsupportedEncodingException | IllegalArgumentException e) {
                return INVALID_VERSION;
            }
            if (!"v".equals(key)) {
                continue;
            }
            if (found != null || equals < 0) {
                return INVALID_VERSION;
            }
            String value = part.substring(equals + 1);
            if (!isValidVersion(value)) {
                return INVALID_VERSION;
            }
            found = value;
        }
        return found;
    }

    private static boolean isTrustedHttps(URI uri) {
        if (uri == null || uri.getScheme() == null || !"https".equalsIgnoreCase(uri.getScheme())
                || uri.getHost() == null || uri.getUserInfo() != null
                || (uri.getPort() != -1 && uri.getPort() != 443)) {
            return false;
        }
        String host = uri.getHost().toLowerCase(Locale.ROOT);
        return Config.HOST.equals(host) || ("www." + Config.HOST).equals(host);
    }

    private static boolean sameOrigin(URI left, URI right) {
        if (left.getScheme() == null || right.getScheme() == null
                || !left.getScheme().equalsIgnoreCase(right.getScheme())
                || left.getHost() == null || right.getHost() == null
                || !left.getHost().equalsIgnoreCase(right.getHost())) {
            return false;
        }
        int leftPort = left.getPort() == -1 ? 443 : left.getPort();
        int rightPort = right.getPort() == -1 ? 443 : right.getPort();
        return leftPort == rightPort;
    }

    private static Mime parseMime(String value) {
        if (value == null || value.length() > 128) {
            throw new IllegalArgumentException("invalid asset mime");
        }
        String[] parts = value.split(";", -1);
        String type = parts[0].trim().toLowerCase(Locale.ROOT);
        if (!MIME.matcher(type).matches()) {
            throw new IllegalArgumentException("invalid asset mime");
        }
        String encoding = null;
        if (parts.length > 2) {
            throw new IllegalArgumentException("unsupported asset mime parameters");
        }
        if (parts.length == 2) {
            String parameter = parts[1].trim().toLowerCase(Locale.ROOT);
            if (!parameter.startsWith("charset=")) {
                throw new IllegalArgumentException("unsupported asset mime parameter");
            }
            String charset = parameter.substring("charset=".length()).trim();
            if ("utf-8".equals(charset) || "utf8".equals(charset)) {
                encoding = "UTF-8";
            } else if ("us-ascii".equals(charset)) {
                encoding = "US-ASCII";
            } else {
                throw new IllegalArgumentException("unsupported asset charset");
            }
        }
        return new Mime(type, encoding);
    }

    private static boolean same(String left, String right) {
        return left == null ? right == null : left.equals(right);
    }

    private SiteAssetManifest() {
    }
}
