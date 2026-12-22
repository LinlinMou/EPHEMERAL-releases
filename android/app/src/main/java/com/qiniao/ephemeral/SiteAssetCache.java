package com.qiniao.ephemeral;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.AtomicFile;
import android.util.Log;
import android.webkit.WebResourceResponse;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.net.ssl.HttpsURLConnection;

/**
 * Long lived, content-addressed site asset cache. All remote paths are derived from a validated
 * same-origin request or manifest path; the manifest cannot supply a host or URL.
 */
final class SiteAssetCache {

    private static final String TAG = "QiNiaoAssets";
    private static final String EMBEDDED_ROOT = "site-assets/";
    private static final int CONNECT_TIMEOUT_MS = 10000;
    private static final int READ_TIMEOUT_MS = 20000;
    private static volatile SiteAssetCache instance;

    private final Context app;
    private final File root;
    private final File filesDir;
    private final File manifestFile;
    private final AtomicFile manifestAtomic;
    private final AtomicFile previousAtomic;
    private final AtomicFile latestAtomic;
    private final ExecutorService io = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "qiniao-site-assets");
        thread.setDaemon(true);
        return thread;
    });
    private final Object refreshLock = new Object();
    private final List<Runnable> refreshCallbacks = new ArrayList<>();
    private final ConcurrentHashMap<String, Object> fileLocks = new ConcurrentHashMap<>();

    private volatile SiteAssetManifest.Manifest activeManifest;
    private volatile SiteAssetManifest.Manifest previousManifest;
    private volatile SiteAssetManifest.Manifest embeddedManifest;
    private volatile boolean allowUnversionedDisk;
    private boolean refreshing;
    private boolean refreshAgain;
    private String nextRefreshOrigin;

    static SiteAssetCache get(Context context) {
        SiteAssetCache local = instance;
        if (local == null) {
            synchronized (SiteAssetCache.class) {
                local = instance;
                if (local == null) {
                    local = new SiteAssetCache(context.getApplicationContext());
                    instance = local;
                }
            }
        }
        return local;
    }

    private SiteAssetCache(Context app) {
        this.app = app;
        root = new File(app.getFilesDir(), "site-assets");
        filesDir = new File(root, "files");
        manifestFile = new File(root, "manifest.json");
        manifestAtomic = new AtomicFile(manifestFile);
        previousAtomic = new AtomicFile(new File(root, "previous-manifest.json"));
        latestAtomic = new AtomicFile(new File(root, "latest-validated"));
        ensureDirectory(filesDir);
        activeManifest = readStoredManifest(manifestAtomic, "active");
        previousManifest = readStoredManifest(previousAtomic, "previous");
        allowUnversionedDisk = activeManifest != null && readLatestFlag();
    }

    /** Starts or joins a background manifest/resource refresh. Callbacks always return on main. */
    void refreshAsync(String pageUrl, Runnable callback) {
        String origin = SiteAssetManifest.originOf(pageUrl);
        synchronized (refreshLock) {
            if (callback != null) {
                refreshCallbacks.add(callback);
            }
            if (refreshing) {
                if (origin != null) {
                    refreshAgain = true;
                    nextRefreshOrigin = origin;
                }
                return;
            }
            if (origin == null) {
                finishCallbacksLocked();
                return;
            }
            refreshing = true;
        }
        io.execute(() -> runRefreshLoop(origin));
    }

    private void runRefreshLoop(String firstOrigin) {
        String origin = firstOrigin;
        while (origin != null) {
            try {
                refreshFrom(origin);
            } catch (Throwable t) {
                Log.w(TAG, "asset refresh failed; keeping the last verified cache", t);
            }

            List<Runnable> callbacks = null;
            synchronized (refreshLock) {
                if (refreshAgain && nextRefreshOrigin != null) {
                    origin = nextRefreshOrigin;
                    nextRefreshOrigin = null;
                    refreshAgain = false;
                    continue;
                }
                refreshing = false;
                callbacks = new ArrayList<>(refreshCallbacks);
                refreshCallbacks.clear();
            }
            postCallbacks(callbacks);
            return;
        }
    }

    private static void postCallbacks(List<Runnable> callbacks) {
        if (callbacks.isEmpty()) {
            return;
        }
        android.os.Handler main = new android.os.Handler(android.os.Looper.getMainLooper());
        main.post(() -> {
            for (Runnable runnable : callbacks) {
                try {
                    runnable.run();
                } catch (Throwable t) {
                    Log.w(TAG, "asset refresh callback failed", t);
                }
            }
        });
    }

    /** Returns a response only for safe, same-origin HTTPS GET /assets requests. */
    WebResourceResponse intercept(String method, String requestUrl, String pageUrl) {
        SiteAssetManifest.AssetRequest request =
                SiteAssetManifest.parseRequest(method, requestUrl, pageUrl);
        if (request == null) {
            return null;
        }

        String requestOrigin = SiteAssetManifest.originOf(pageUrl);
        if (requestOrigin == null) {
            return null;
        }
        SiteAssetManifest.Manifest active = activeManifest;
        SiteAssetManifest.Entry cached = active == null ? null
                : request.version == null ? active.find(request.path)
                : active.findVersioned(request.path, request.version);
        if (cached != null && (request.version != null || allowUnversionedDisk)) {
            WebResourceResponse response = responseFromStored(cached, requestOrigin);
            if (response != null) {
                return response;
            }
        }

        if (request.version != null) {
            SiteAssetManifest.Manifest previous = previousManifest;
            SiteAssetManifest.Entry old = previous == null ? null
                    : previous.findVersioned(request.path, request.version);
            if (old != null) {
                WebResourceResponse response = responseFromStored(old, requestOrigin);
                if (response != null) {
                    return response;
                }
            }
        }

        SiteAssetManifest.Manifest embedded = embeddedManifest();
        SiteAssetManifest.Entry bundled = embedded == null ? null : embedded.find(request.path);
        if (bundled != null && (request.version == null || request.version.equals(bundled.version))) {
            WebResourceResponse response = responseFromEmbedded(bundled);
            if (response != null) {
                return response;
            }
        }
        return null;
    }

    private void refreshFrom(String origin) throws IOException {
        byte[] raw = fetchManifest(origin);
        if (raw == null) {
            return;
        }
        SiteAssetManifest.Manifest remote = parseManifest(raw);
        SiteAssetManifest.Manifest old = activeManifest;
        boolean changed = old == null || !old.sameContent(remote);
        if (changed) {
            // A new manifest is known, but is not "latest" for unversioned requests until every
            // referenced hash has been fetched and verified and the manifest has switched.
            setAllowUnversionedDisk(false);
        }

        for (SiteAssetManifest.Entry entry : remote.files) {
            if (!isStoredFileValid(entry) && !downloadAsset(origin, entry)) {
                Log.w(TAG, "asset refresh incomplete; old manifest remains active, build="
                        + remote.build + ", path=" + entry.path);
                return;
            }
        }
        if (changed && old != null && !preservePreviousManifest(old)) {
            Log.w(TAG, "cannot preserve previous asset manifest; retaining the active snapshot");
            return;
        }
        if (!writeManifest(raw)) {
            Log.w(TAG, "cannot atomically replace cached asset manifest");
            return;
        }
        activeManifest = remote;
        setAllowUnversionedDisk(true);
        Log.i(TAG, "site asset cache ready: build=" + remote.build + ", files=" + remote.files.size());
    }

    private byte[] fetchManifest(String origin) {
        HttpsURLConnection connection = null;
        try {
            URL url = new URL(origin + "/api/site/assets");
            connection = openHttps(url);
            int status = connection.getResponseCode();
            if (status != HttpsURLConnection.HTTP_OK) {
                Log.i(TAG, "site asset manifest unavailable (HTTP " + status
                        + "); normal site requests and embedded fallback remain enabled");
                return null;
            }
            try (InputStream input = connection.getInputStream()) {
                return readBounded(input, SiteAssetManifest.MAX_MANIFEST_BYTES);
            }
        } catch (Throwable t) {
            Log.i(TAG, "site asset manifest fetch failed; keeping network/embedded fallback", t);
            return null;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    private boolean downloadAsset(String origin, SiteAssetManifest.Entry entry) {
        Object lock = fileLocks.computeIfAbsent(entry.sha256, ignored -> new Object());
        synchronized (lock) {
            if (isStoredFileValid(entry)) {
                return true;
            }
            if (!ensureDirectory(filesDir)) {
                return false;
            }
            File target = fileForHash(entry.sha256);
            File temp = new File(filesDir, entry.sha256 + ".part-" + UUID.randomUUID());
            HttpsURLConnection connection = null;
            try {
                URL url = new URL(origin + entry.path + "?v=" + entry.version);
                connection = openHttps(url);
                if (connection.getResponseCode() != HttpsURLConnection.HTTP_OK) {
                    Log.w(TAG, "asset fetch failed with HTTP " + connection.getResponseCode()
                            + ": " + entry.path);
                    return false;
                }
                long advertised = connection.getContentLengthLong();
                if (advertised >= 0 && advertised != entry.size) {
                    Log.w(TAG, "asset size header mismatch: " + entry.path);
                    return false;
                }
                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                long written = 0L;
                try (InputStream input = connection.getInputStream();
                     FileOutputStream output = new FileOutputStream(temp)) {
                    byte[] buffer = new byte[32 * 1024];
                    int count;
                    while ((count = input.read(buffer)) != -1) {
                        if (count == 0) {
                            continue;
                        }
                        written += count;
                        if (written > entry.size || written > SiteAssetManifest.MAX_FILE_BYTES) {
                            throw new IOException("asset exceeds declared size");
                        }
                        digest.update(buffer, 0, count);
                        output.write(buffer, 0, count);
                    }
                    output.getFD().sync();
                }
                if (written != entry.size || !entry.sha256.equals(toHex(digest.digest()))) {
                    Log.w(TAG, "asset checksum mismatch: " + entry.path);
                    return false;
                }
                if (target.exists() && !target.delete()) {
                    return false;
                }
                if (!temp.renameTo(target)) {
                    Log.w(TAG, "cannot atomically store asset hash " + entry.sha256);
                    return false;
                }
                return true;
            } catch (Throwable t) {
                Log.w(TAG, "asset fetch failed: " + entry.path, t);
                return false;
            } finally {
                if (connection != null) {
                    connection.disconnect();
                }
                if (temp.exists()) {
                    // Partial or rejected downloads are never referenced by the active manifest.
                    //noinspection ResultOfMethodCallIgnored
                    temp.delete();
                }
            }
        }
    }

    private WebResourceResponse responseFromStored(SiteAssetManifest.Entry entry, String origin) {
        File file = fileForHash(entry.sha256);
        if (!isStoredFileValid(entry)) {
            if (!downloadAsset(origin, entry) || !isStoredFileValid(entry)) {
                return null;
            }
        }
        try {
            return response(entry, new FileInputStream(file));
        } catch (IOException e) {
            Log.w(TAG, "cannot open cached asset " + entry.path, e);
            return null;
        }
    }

    private WebResourceResponse responseFromEmbedded(SiteAssetManifest.Entry entry) {
        try (InputStream input = app.getAssets().open(EMBEDDED_ROOT + "files/" + entry.sha256)) {
            byte[] bytes = readBounded(input, (int) Math.min(Integer.MAX_VALUE,
                    SiteAssetManifest.MAX_FILE_BYTES));
            if (bytes.length != entry.size || !entry.sha256.equals(sha256(bytes))) {
                Log.w(TAG, "embedded asset checksum mismatch: " + entry.path);
                return null;
            }
            return response(entry, new ByteArrayInputStream(bytes));
        } catch (IOException e) {
            Log.w(TAG, "embedded site asset missing: " + entry.path, e);
            return null;
        }
    }

    private WebResourceResponse response(SiteAssetManifest.Entry entry, InputStream stream) {
        String encoding = entry.encoding;
        if (encoding == null && (entry.mimeType.startsWith("text/")
                || entry.mimeType.contains("javascript") || entry.mimeType.contains("json")
                || entry.mimeType.contains("xml") || entry.mimeType.contains("svg"))) {
            encoding = "UTF-8";
        }
        Map<String, String> headers = Collections.singletonMap(
                "Cache-Control", "public, max-age=31536000, immutable");
        return new WebResourceResponse(entry.mimeType, encoding, 200, "OK", headers, stream);
    }

    private SiteAssetManifest.Manifest embeddedManifest() {
        SiteAssetManifest.Manifest current = embeddedManifest;
        if (current != null) {
            return current;
        }
        synchronized (this) {
            if (embeddedManifest != null) {
                return embeddedManifest;
            }
            try (InputStream input = app.getAssets().open(EMBEDDED_ROOT + "manifest.json")) {
                embeddedManifest = parseManifest(readBounded(input,
                        SiteAssetManifest.MAX_MANIFEST_BYTES));
            } catch (Throwable t) {
                // Older APKs may not contain generated site assets; the WebView can still use the
                // ordinary HTTPS path and the bridge assets continue to load from their old paths.
                Log.i(TAG, "embedded site asset manifest unavailable; using normal network", t);
            }
            return embeddedManifest;
        }
    }

    private SiteAssetManifest.Manifest readStoredManifest(AtomicFile source, String label) {
        try (InputStream input = source.openRead()) {
            return parseManifest(readBounded(input, SiteAssetManifest.MAX_MANIFEST_BYTES));
        } catch (Throwable t) {
            if (source.getBaseFile().exists()) {
                Log.w(TAG, "cached " + label + " site asset manifest invalid; ignoring it", t);
            }
            return null;
        }
    }

    private boolean readLatestFlag() {
        try (InputStream input = latestAtomic.openRead()) {
            return input.read() == '1';
        } catch (IOException e) {
            return false;
        }
    }

    private boolean isStoredFileValid(SiteAssetManifest.Entry entry) {
        File file = fileForHash(entry.sha256);
        if (!file.isFile() || file.length() != entry.size) {
            return false;
        }
        try (InputStream input = new FileInputStream(file)) {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[32 * 1024];
            int count;
            while ((count = input.read(buffer)) != -1) {
                if (count > 0) {
                    digest.update(buffer, 0, count);
                }
            }
            return entry.sha256.equals(toHex(digest.digest()));
        } catch (Throwable t) {
            Log.w(TAG, "cannot verify cached asset " + entry.path, t);
            return false;
        }
    }

    private File fileForHash(String sha256) {
        return new File(filesDir, sha256);
    }

    private boolean writeManifest(byte[] raw) {
        return writeAtomic(manifestAtomic, raw);
    }

    private boolean preservePreviousManifest(SiteAssetManifest.Manifest expected) {
        try (InputStream input = manifestAtomic.openRead()) {
            byte[] raw = readBounded(input, SiteAssetManifest.MAX_MANIFEST_BYTES);
            SiteAssetManifest.Manifest stored = parseManifest(raw);
            if (!stored.sameContent(expected) || !writeAtomic(previousAtomic, raw)) {
                return false;
            }
            previousManifest = stored;
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "cannot read active manifest for versioned fallback", t);
            return false;
        }
    }

    private void setAllowUnversionedDisk(boolean allowed) {
        allowUnversionedDisk = allowed;
        writeAtomic(latestAtomic, allowed ? new byte[]{'1'} : new byte[]{'0'});
    }

    private static boolean writeAtomic(AtomicFile atomic, byte[] bytes) {
        FileOutputStream output = null;
        try {
            output = atomic.startWrite();
            output.write(bytes);
            output.getFD().sync();
            atomic.finishWrite(output);
            return true;
        } catch (Throwable t) {
            if (output != null) {
                atomic.failWrite(output);
            }
            Log.w(TAG, "atomic site asset metadata write failed", t);
            return false;
        }
    }

    private static SiteAssetManifest.Manifest parseManifest(byte[] raw) throws IOException {
        if (raw == null || raw.length == 0 || raw.length > SiteAssetManifest.MAX_MANIFEST_BYTES) {
            throw new IOException("manifest size out of range");
        }
        try {
            JSONObject root = new JSONObject(new String(raw, StandardCharsets.UTF_8));
            if (root.length() != 3 || !(root.get("schema") instanceof String)
                    || !SiteAssetManifest.SCHEMA.equals(root.getString("schema"))
                    || !(root.get("build") instanceof String)
                    || !(root.get("files") instanceof JSONArray)) {
                throw new IOException("manifest schema mismatch");
            }
            JSONArray filesJson = root.getJSONArray("files");
            if (filesJson.length() > SiteAssetManifest.MAX_FILES) {
                throw new IOException("manifest has too many files");
            }
            List<SiteAssetManifest.Entry> entries = new ArrayList<>(filesJson.length());
            for (int i = 0; i < filesJson.length(); i++) {
                JSONObject item = filesJson.optJSONObject(i);
                if (item == null || item.length() != 5
                        || !(item.opt("path") instanceof String)
                        || !(item.opt("version") instanceof String)
                        || !(item.opt("sha256") instanceof String)
                        || !(item.opt("mime") instanceof String)) {
                    throw new IOException("invalid manifest entry at index " + i);
                }
                Object sizeValue = item.opt("size");
                if (!(sizeValue instanceof Integer) && !(sizeValue instanceof Long)) {
                    throw new IOException("asset size must be an integer");
                }
                entries.add(new SiteAssetManifest.Entry(item.getString("path"),
                        item.getString("version"), item.getString("sha256"),
                        ((Number) sizeValue).longValue(), item.getString("mime")));
            }
            return new SiteAssetManifest.Manifest(root.getString("build"), entries);
        } catch (JSONException | IllegalArgumentException e) {
            throw new IOException("invalid site asset manifest", e);
        }
    }

    private static HttpsURLConnection openHttps(URL url) throws IOException {
        if (!"https".equalsIgnoreCase(url.getProtocol())
                || SiteAssetManifest.originOf(url.toString()) == null) {
            throw new IOException("asset URL is outside the trusted HTTPS origin");
        }
        HttpsURLConnection connection = (HttpsURLConnection) url.openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
        connection.setReadTimeout(READ_TIMEOUT_MS);
        connection.setRequestProperty("Accept-Encoding", "identity");
        connection.setUseCaches(false);
        return connection;
    }

    private static byte[] readBounded(InputStream input, int maxBytes) throws IOException {
        ByteArrayOutputStream output = new ByteArrayOutputStream(Math.min(maxBytes, 16 * 1024));
        byte[] buffer = new byte[16 * 1024];
        int count;
        int total = 0;
        while ((count = input.read(buffer)) != -1) {
            if (count == 0) {
                continue;
            }
            if (count > maxBytes - total) {
                throw new IOException("response exceeds size limit");
            }
            output.write(buffer, 0, count);
            total += count;
        }
        return output.toByteArray();
    }

    private static String sha256(byte[] bytes) throws IOException {
        try {
            return toHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (Exception e) {
            throw new IOException("SHA-256 unavailable", e);
        }
    }

    private static String toHex(byte[] bytes) {
        StringBuilder result = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) {
            int unsigned = value & 0xff;
            if (unsigned < 16) {
                result.append('0');
            }
            result.append(Integer.toHexString(unsigned));
        }
        return result.toString();
    }

    private static boolean ensureDirectory(File directory) {
        return directory.isDirectory() || directory.mkdirs() || directory.isDirectory();
    }

    private void finishCallbacksLocked() {
        if (refreshCallbacks.isEmpty()) {
            return;
        }
        List<Runnable> callbacks = new ArrayList<>(refreshCallbacks);
        refreshCallbacks.clear();
        android.os.Handler main = new android.os.Handler(android.os.Looper.getMainLooper());
        main.post(() -> {
            for (Runnable runnable : callbacks) {
                try {
                    runnable.run();
                } catch (Throwable t) {
                    Log.w(TAG, "asset refresh callback failed", t);
                }
            }
        });
    }
}
