package app.localai.android;

import android.content.ContentResolver;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.ImageDecoder;
import android.net.Uri;
import android.util.LruCache;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.DataInputStream;
import java.io.File;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.net.HttpURLConnection;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.LinkedHashMap;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.BooleanSupplier;
import java.util.regex.Pattern;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

import org.json.JSONArray;

final class PreviewMedia {
    static final String CACHE_PATH = "/_android/preview-cache";
    static final String CLOUD_THUMBNAILS = "/_android/cloud-thumbnails";
    private static final String LIMIT_KEY = "limitBytes";
    private static final String CLOUD_LIMIT_KEY = "cloudLimitBytes";
    private static final long DEFAULT_LIMIT = 1L << 30;
    private static final long MAX_SAFE_BYTES = (1L << 53) - 1; // JavaScript Number.MAX_SAFE_INTEGER
    private static final String ID = "[a-f0-9]{32}";
    private static final Pattern CLOUD_ID = Pattern.compile(ID);
    private static final Pattern CLOUD = Pattern.compile("/api/cloud/" + ID + "/(?:thumb|preview|image)");
    private static final Pattern IMPORT = Pattern.compile("/api/projects/" + ID + "/assets/" + ID
            + "/cloud/(" + ID + "/(?:thumb|preview|image))");
    private static final Pattern ARCHIVE = Pattern.compile("/api/recycle-bin/" + ID + "/media/[0-9]{1,9}/(?:thumb|image)");
    private static final Pattern PATH = Pattern.compile("/api/projects/" + ID
            + "/(?:assets/" + ID + "/(?:image|thumb|heic)|versions/" + ID + "/outputs/[0-9]+(?:/thumb|/heic)?)");
    private static final Pattern NATIVE_PATH = Pattern.compile("/api/projects/" + ID
            + "/(?:assets/" + ID + "/(?:image|heic)|versions/" + ID + "/outputs/[0-9]+(?:/heic)?)");
    private static final Pattern DOWNLOAD = Pattern.compile("/api/projects/" + ID
            + "/(?:assets/" + ID + "/image|versions/" + ID + "/outputs/[0-9]+(?:/download)?)");
    private static final Pattern SESSION = Pattern.compile("(?:^|;\\s*)local_ai_session=([^;]+)");
    private static final Pattern IMAGE = Pattern.compile("image/[a-z0-9][a-z0-9.+-]{0,63}");
    private final Store projects, photos;
    private final SharedPreferences cachePreferences;
    private final long maxNativePixels;
    private record FrameKey(boolean cloud, String digest) {}
    private record FrameRequest(FrameKey key, long generation, long epoch) {}
    private final PreviewFlights<FrameRequest, Bitmap> cameraFrames = new PreviewFlights<>();
    private final PreviewFlights<ThumbRequest, byte[]> cameraPreviews = new PreviewFlights<>();
    private final LruCache<FrameKey, Bitmap> decoded;
    private final PreviewDecodeBudget decodeBudget;
    private volatile long decodedGeneration;
    private record Thumb(String mime, byte[] bytes) {
        PreviewCache.Image open() {
            return new PreviewCache.Image(mime, bytes.length, new ByteArrayInputStream(bytes));
        }
    }
    private record ThumbRequest(String key, long generation) {}

    private static final class Store {
        final String limitKey;
        final PreviewCache disk;
        final LruCache<String, Thumb> thumbnails;
        final LruCache<String, Bitmap> filmFrames;
        final ConcurrentHashMap<ThumbRequest, CountDownLatch> loading = new ConcurrentHashMap<>();

        Store(File directory, SharedPreferences preferences, String limitKey, int thumbBudget) {
            this.limitKey = limitKey;
            long limit = preferences.getLong(limitKey, DEFAULT_LIMIT);
            disk = new PreviewCache(directory, limit >= 0 && limit <= MAX_SAFE_BYTES ? limit : DEFAULT_LIMIT);
            thumbnails = new LruCache<>(thumbBudget) {
                @Override protected int sizeOf(String key, Thumb image) {
                    return image.bytes().length + 384;
                }
            };
            filmFrames = new LruCache<>(thumbBudget) {
                @Override protected int sizeOf(String key, Bitmap image) {
                    return image.getAllocationByteCount() + 384;
                }
            };
        }

        void clearThumbnails() {
            thumbnails.evictAll();
            filmFrames.evictAll();
        }
    }

    private final ThreadPoolExecutor packs = new ThreadPoolExecutor(2, 2, 8, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(10), r -> new Thread(r, "LocalAI thumbnail pack"));
    private final ConcurrentHashMap<String, CountDownLatch> pending = new ConcurrentHashMap<>();
    private volatile long retryPacksAfter;

    PreviewMedia(File projectDirectory, File cloudDirectory, SharedPreferences preferences, long totalRam) {
        cachePreferences = preferences;
        packs.allowCoreThreadTimeOut(true);
        // Keep small encoded WebPs hot across virtual grid unmounts. Charge for
        // keys and objects too, so even tiny thumbnails cannot grow unbounded.
        int thumbBudget = (int) Math.min(Runtime.getRuntime().maxMemory() / 8,
                Math.min(32L << 20, Math.max(8L << 20, totalRam / 384)));
        // Split the previous thumbnail allowance. Large previews still share
        // one admission budget, with a scoped key for independent clearing.
        projects = new Store(projectDirectory, preferences, LIMIT_KEY, thumbBudget / 2);
        photos = new Store(cloudDirectory, preferences, CLOUD_LIMIT_KEY, thumbBudget / 2);
        // A rendered image uses about four bytes per pixel. Scale the full-size budget with device RAM.
        maxNativePixels = Math.min(48L << 20, Math.max(16L << 20, totalRam / 256));
        int cacheBytes = (int) Math.min(384L << 20, Math.max(96L << 20, totalRam / 32));
        decoded = new LruCache<>(cacheBytes) {
            @Override protected int sizeOf(FrameKey key, Bitmap bitmap) {
                return bitmap.getAllocationByteCount();
            }
        };
        decodeBudget = new PreviewDecodeBudget(cacheBytes, decoded::trimToSize);
    }

    static String nativeUrl(String path) {
        if (!NATIVE_PATH.matcher(path).matches() && !(path.endsWith("/image") && ARCHIVE.matcher(path).matches())
                && !(path.endsWith("/preview") && IMPORT.matcher(path).matches())) return null;
        return LoopbackTransport.SERVER_URL + path.substring(1);
    }

    // Cloud entries have a single immutable JPEG. Keep them out of the
    // project-only comparison, deletion and cache eviction paths.
    static String cloudImageUrl(String path) {
        if (!path.endsWith("/image") || !CLOUD.matcher(path).matches()) return null;
        return LoopbackTransport.SERVER_URL + path.substring(1);
    }

    static String cloudPreviewUrl(String path) {
        if (!path.endsWith("/preview") || !CLOUD.matcher(path).matches()) return null;
        return LoopbackTransport.SERVER_URL + path.substring(1);
    }

    static final class MissingCloudPreview extends IOException {}

    static boolean cloud(String url) {
        return url.startsWith(LoopbackTransport.SERVER_URL + "api/cloud/")
                && CLOUD.matcher(url).region(LoopbackTransport.SERVER_URL.length() - 1, url.length()).matches();
    }

    // Only the server's immutable import route shares the cloud cache. Keep
    // the project URL for transport, comparison, tracing and deletion.
    static String cacheUrl(String url) {
        if (!url.startsWith(LoopbackTransport.SERVER_URL + "api/projects/") || !url.contains("/cloud/")) return url;
        var match = IMPORT.matcher(url).region(LoopbackTransport.SERVER_URL.length() - 1, url.length());
        return match.matches() ? LoopbackTransport.SERVER_URL + "api/cloud/" + match.group(1) : url;
    }

    static String cameraOriginal(String url) {
        if (!url.endsWith("/preview") || !cloud(cacheUrl(url))) return null;
        return url.substring(0, url.length() - "/preview".length()) + "/image";
    }

    private Store storeFor(String url) {
        return cloud(cacheUrl(url)) ? photos : projects;
    }

    private static boolean cacheable(String path) {
        return PATH.matcher(path).matches() || CLOUD.matcher(path).matches() || IMPORT.matcher(path).matches();
    }

    static boolean archived(String url) {
        return url.startsWith(LoopbackTransport.SERVER_URL + "api/recycle-bin/");
    }

    static String downloadUrl(String path) {
        return DOWNLOAD.matcher(path).matches() ? LoopbackTransport.SERVER_URL + path.substring(1) : null;
    }

    static String sessionToken(String url) {
        String cookies = CookieManager.getInstance().getCookie(url);
        if (cookies == null) return null;
        var session = SESSION.matcher(cookies);
        return session.find() ? session.group(1) : null;
    }

    WebResourceResponse intercept(WebResourceRequest request) {
        Uri uri = request.getUrl();
        String path = uri.getEncodedPath();
        if (request.isForMainFrame() || !"GET".equals(request.getMethod()) || uri.getEncodedQuery() != null
                || uri.getEncodedFragment() != null || path == null || !cacheable(path) || path.endsWith("/heic")
                || request.getRequestHeaders().keySet().stream().anyMatch("Range"::equalsIgnoreCase)) {
            return null;
        }

        String url = uri.toString();
        Store store = storeFor(url);
        long generation = store.disk.generation();
        String token = sessionToken(url);
        if (token == null) return null;
        String key = key(url, token);
        try {
            if (path.endsWith("/thumb")) {
                PreviewCache.Image thumb = thumbnail(store, url, token, key, generation);
                if (thumb == null && store == photos) return json(502, "Thumbnail unavailable", "{}");
                return thumb == null ? null : response(thumb.mime(), thumb.length(), thumb.stream());
            }
            if (store == photos && path.endsWith("/preview")) {
                byte[] data = cameraPreview(url, token, key, generation);
                return data == null ? null : response("image/jpeg", data.length, new ByteArrayInputStream(data));
            }
            PreviewCache.Image cached = store.disk.open(key);
            if (cached != null) return response(cached.mime(), cached.length(), cached.stream());
            PreviewCache.Image image = fetch(url, token);
            if (image == null) return null;
            InputStream stream = store.disk.copyWhileReading(generation, key, image.mime(), image.length(), image.stream());
            return response(image.mime(), image.length(), stream);
        } catch (IOException error) {
            if (store == photos && path.endsWith("/thumb")) return json(502, "Thumbnail unavailable", "{}");
            return null;
        }
    }

    private static boolean trustedControl(WebResourceRequest request, boolean trustedPage) {
        Uri uri = request.getUrl();
        Map<String, String> headers = request.getRequestHeaders();
        String origin = header(headers, "Origin");
        String fetchSite = header(headers, "Sec-Fetch-Site");
        return trustedPage && LoopbackTransport.isServer(uri) && !request.isForMainFrame() && uri.getEncodedFragment() == null
                && (origin == null || origin.equals(uri.getScheme() + "://" + uri.getEncodedAuthority()))
                && (fetchSite == null || "same-origin".equals(fetchSite));
    }

    WebResourceResponse interceptCacheControl(WebResourceRequest request, boolean trustedPage) {
        Map<String, String> headers = request.getRequestHeaders();
        if (!trustedControl(request, trustedPage) || request.getUrl().getEncodedQuery() != null) {
            return json(403, "Forbidden", "{}");
        }
        String scope = header(headers, "X-LocalAI-Android-Cache");
        if (scope != null && !"cloud".equals(scope)) return json(400, "Invalid cache", "{}");
        Store store = scope == null ? projects : photos;
        String action = header(headers, "X-LocalAI-Android-Action");
        boolean status = "GET".equals(request.getMethod()) && "preview-cache-status".equals(action);
        boolean clear = "POST".equals(request.getMethod()) && "preview-cache-clear".equals(action);
        boolean evict = store == projects && "POST".equals(request.getMethod()) && "preview-cache-evict".equals(action);
        boolean resize = "POST".equals(request.getMethod()) && "preview-cache-resize".equals(action);
        if (!status && !clear && !evict && !resize) return json(403, "Forbidden", "{}");
        try {
            if (evict) {
                String path = header(headers, "X-LocalAI-Android-Path");
                String url = path == null || path.endsWith("/heic") || !NATIVE_PATH.matcher(path).matches() ? null : nativeUrl(path);
                String token = url == null ? null : sessionToken(url);
                if (token == null) return json(403, "Forbidden", "{}");
                synchronized (projects) {
                    evictImage(url, token);
                }
                return json(200, "OK", "{\"evicted\":true}");
            }
            synchronized (store) {
                long bytes;
                if (resize) {
                    String value = header(headers, "X-LocalAI-Android-Limit-Bytes");
                    if (value == null || !value.matches("[0-9]{1,16}")) return json(400, "Invalid limit", "{}");
                    long limit = Long.parseLong(value);
                    if (limit > MAX_SAFE_BYTES) return json(400, "Invalid limit", "{}");
                    bytes = resizeCache(store, limit);
                } else {
                    bytes = clear ? clearCaches(store) : store.disk.bytes();
                }
                String body = "{\"bytes\":" + bytes + ",\"limitBytes\":" + store.disk.limit() + "}";
                if (clear && bytes != 0) return json(500, "Could not clear image cache", body);
                return json(200, "OK", body);
            }
        } catch (IOException error) {
            return json(500, "Image cache unavailable", "{}");
        }
    }

    private static String header(Map<String, String> headers, String name) {
        return headers.entrySet().stream().filter(entry -> name.equalsIgnoreCase(entry.getKey()))
                .map(Map.Entry::getValue).findFirst().orElse(null);
    }

    // Only literal, comma-separated IDs cross the WebView boundary. No
    // arbitrary URLs, encoded separators, alternate parameters or duplicate IDs.
    static List<String> cloudThumbnailPaths(String query) {
        if (query == null || !query.startsWith("ids=") || query.length() > 3 + 33 * ThumbnailPack.MAX_ITEMS) return null;
        String[] ids = query.substring(4).split(",", -1);
        if (ids.length > ThumbnailPack.MAX_ITEMS) return null;
        List<String> paths = new ArrayList<>(ids.length);
        for (String id : ids) {
            if (!CLOUD_ID.matcher(id).matches()) return null;
            String path = "/api/cloud/" + id + "/thumb";
            if (paths.contains(path)) return null;
            paths.add(path);
        }
        return paths;
    }

    // shouldInterceptRequest runs on a WebView worker. The page predicate
    // only reads MainActivity's volatile page identity, never WebView methods.
    WebResourceResponse interceptCloudThumbnails(WebResourceRequest request, BooleanSupplier trustedPage) {
        Map<String, String> headers = request.getRequestHeaders();
        if (!trustedControl(request, trustedPage.getAsBoolean()) || request.isRedirect()
                || !CLOUD_THUMBNAILS.equals(request.getUrl().getEncodedPath()) || !"GET".equals(request.getMethod())
                || !"cloud-thumbnails".equals(header(headers, "X-LocalAI-Android-Action"))
                || "navigate".equals(header(headers, "Sec-Fetch-Mode"))
                || header(headers, "Range") != null) return json(403, "Forbidden", "{}");
        List<String> paths = cloudThumbnailPaths(request.getUrl().getEncodedQuery());
        if (paths == null) return json(400, "Invalid cloud IDs", "{}");
        String token = sessionToken(LoopbackTransport.SERVER_URL);
        if (token == null) return json(401, "Unauthorized", "{}");
        long generation = photos.disk.generation();
        try {
            byte[][] frames = cloudThumbnails(paths, token, generation);
            if (!trustedPage.getAsBoolean() || !token.equals(sessionToken(LoopbackTransport.SERVER_URL))
                    || generation != photos.disk.generation()) return json(403, "Forbidden", "{}");
            byte[] body = ThumbnailPack.encode(frames);
            return response(ThumbnailPack.MIME, body.length, new ByteArrayInputStream(body));
        } catch (IOException | RuntimeException unavailable) {
            return json(503, "Cloud thumbnails unavailable", "{}");
        }
    }

    private byte[] cachedCloudThumbnail(ThumbRequest request) throws IOException {
        Thumb hot = photos.thumbnails.get(request.key());
        if (hot != null && ThumbnailPack.cloudFrame(hot.bytes())) return hot.bytes();
        PreviewCache.Image disk = photos.disk.open(request.key());
        if (disk == null) return null;
        byte[] data;
        try {
            data = readImage(disk, ThumbnailPack.MAX_IMAGE);
        } catch (InterruptedIOException interrupted) {
            throw interrupted;
        } catch (IOException unreadable) {
            return null;
        }
        if (!ThumbnailPack.cloudFrame(data)) return null;
        rememberCloudThumbnail(request, data);
        return data;
    }

    private void rememberCloudThumbnail(ThumbRequest request, byte[] data) {
        synchronized (photos) {
            if (request.generation() == photos.disk.generation() && !photos.disk.retired(request.key())) {
                photos.thumbnails.put(request.key(), new Thumb(ThumbnailPack.imageType(data, true), data));
            }
        }
    }

    private byte[][] cloudThumbnails(List<String> paths, String token, long generation) throws IOException {
        int count = paths.size();
        byte[][] frames = new byte[count][];
        ThumbRequest[] requests = new ThumbRequest[count];
        CountDownLatch[] waitFor = new CountDownLatch[count];
        CountDownLatch done = new CountDownLatch(1);
        Map<String, Integer> missing = new LinkedHashMap<>();
        try {
            for (int i = 0; i < count; i++) {
                String path = paths.get(i);
                String key = key(LoopbackTransport.SERVER_URL + path.substring(1), token);
                ThumbRequest request = requests[i] = new ThumbRequest(key, generation);
                // A cache hit must never wait for unrelated misses in another
                // pack. Claim only absent keys, then recheck for racing hits.
                frames[i] = cachedCloudThumbnail(request);
                if (frames[i] != null) continue;
                waitFor[i] = photos.loading.putIfAbsent(request, done);
                if (waitFor[i] != null) continue;
                Thumb loaded = photos.thumbnails.get(key);
                if (loaded != null && ThumbnailPack.cloudFrame(loaded.bytes())) frames[i] = loaded.bytes();
                else missing.put(path, i);
            }
            if (!missing.isEmpty()) {
                List<byte[]> fresh = ThumbnailPack.read(token, missing.keySet(), true);
                if (!token.equals(sessionToken(LoopbackTransport.SERVER_URL))) throw new IOException("Preview session changed");
                int j = 0;
                for (int i : missing.values()) {
                    frames[i] = fresh.get(j++);
                    if (frames[i] != null) rememberCloudThumbnail(requests[i], frames[i]);
                }
                try {
                    packs.execute(() -> {
                        int pos = 0;
                        for (int i : missing.values()) {
                            byte[] data = fresh.get(pos++);
                            if (data != null) photos.disk.store(generation, requests[i].key(), ThumbnailPack.imageType(data, true), data);
                        }
                    });
                } catch (RejectedExecutionException full) { /* Hot bytes already available. */ }
            }
        } finally {
            // Release owned items before joining any overlapping request.
            // Two batches can otherwise wait on one another indefinitely.
            done.countDown();
            for (ThumbRequest request : requests) if (request != null) photos.loading.remove(request, done);
        }
        for (int i = 0; i < count; i++) {
            if (waitFor[i] == null) continue;
            awaitThumbnail(waitFor[i], true);
            frames[i] = cachedCloudThumbnail(requests[i]);
        }
        return frames;
    }

    // Called under the selected store's publication lock. Its disk generation
    // also fences stale decodes, fallback GETs and queued thumbnail writes.
    private long clearCaches(Store store) throws IOException {
        store.clearThumbnails();
        for (FrameKey key : decoded.snapshot().keySet()) {
            if (key.cloud() == (store == photos)) decoded.remove(key);
        }
        if (store == projects) {
            retryPacksAfter = 0;
            pending.clear();
        }
        return store.disk.clear();
    }

    // WebView invokes shouldInterceptRequest on a worker thread. Serialize
    // persistence and trimming with reservations so a failed save can roll back.
    private long resizeCache(Store store, long limit) throws IOException {
        PreviewCache cache = store.disk;
        synchronized (cache) {
            long previous = cache.limit();
            if (limit == previous) return cache.bytes();
            if (!cachePreferences.edit().putLong(store.limitKey, limit).commit()) {
                cachePreferences.edit().putLong(store.limitKey, previous).apply();
                throw new IOException("Could not save image cache limit");
            }
            try {
                return cache.resize(limit);
            } catch (IOException error) {
                cachePreferences.edit().putLong(store.limitKey, previous).apply();
                throw error;
            }
        }
    }

    private void evictImage(String url, String token) throws IOException {
        String base = url.endsWith("/image") ? url.substring(0, url.length() - "/image".length()) : url;
        boolean removed = true;
        for (String variant : new String[]{url, base + "/thumb", base + "/heic"}) {
            decoded.remove(bitmapKey(variant, token, true));
            decoded.remove(bitmapKey(variant, token, false));
            String key = key(variant, token);
            projects.thumbnails.remove(key);
            projects.filmFrames.remove("hw:" + key);
            projects.filmFrames.remove("sw:" + key);
            removed &= projects.disk.evict(key);
        }
        if (!removed) throw new IOException("Could not evict deleted image");
    }

    synchronized void clearDecoded() {
        decodedGeneration++;
        decoded.evictAll();
        projects.clearThumbnails();
        photos.clearThumbnails();
    }

    // Coalesce only newly mounted grid thumbnails. The existing receiver
    // still owns every image URL and can always fall back to a normal GET.
    void primeGrid(JSONArray paths) {
        if (paths == null || paths.length() < 4 || paths.length() > ThumbnailPack.MAX_ITEMS ||
                android.os.SystemClock.elapsedRealtime() < retryPacksAfter) return;
        PreviewCache cache = projects.disk;
        long generation = cache.generation();
        List<String> batch = new ArrayList<>();
        CountDownLatch done = new CountDownLatch(1);
        for (int i = 0; i < paths.length(); ++i) {
            String path = paths.optString(i);
            if (path.length() <= 160 && path.endsWith("/thumb") && PATH.matcher(path).matches()
                    && pending.putIfAbsent(path, done) == null) batch.add(path);
        }
        if (batch.isEmpty()) return;
        Runnable release = () -> {
            done.countDown();
            for (String path : batch) pending.remove(path, done);
        };
        try {
            packs.execute(() -> {
                try {
                    // CookieManager.getCookie can block on WebView's cookie store.
                    // Never wait for it in the main-thread grid message handler.
                    String token = sessionToken(LoopbackTransport.SERVER_URL);
                    if (android.os.SystemClock.elapsedRealtime() < retryPacksAfter ||
                            generation != cache.generation() || token == null) return;
                    Map<String,String> missing = new LinkedHashMap<>();
                    for (String path : batch) {
                        String key = key(LoopbackTransport.SERVER_URL + path.substring(1), token);
                        if (!projects.loading.containsKey(new ThumbRequest(key, generation))
                                && projects.thumbnails.get(key) == null && cache.missing(key)) missing.put(path, key);
                    }
                    if (missing.size() < 3) return;
                    List<byte[]> images = ThumbnailPack.read(token, missing.keySet(), false);
                    if (!token.equals(sessionToken(LoopbackTransport.SERVER_URL))) return;
                    int i = 0;
                    for (String key : missing.values()) {
                        byte[] data = images.get(i++);
                        if (data == null) continue;
                        synchronized (projects) {
                            if (generation != cache.generation()) return;
                            if (!cache.retired(key)) projects.thumbnails.put(key, new Thumb("image/webp", data));
                        }
                    }
                    // Wake the grid before persisting. The disk LRU reserves each key once.
                    done.countDown();
                    i = 0;
                    for (String key : missing.values()) {
                        byte[] data = images.get(i++);
                        if (data != null) cache.store(generation, key, "image/webp", data);
                    }
                } catch (IOException | RuntimeException unavailable) {
                    synchronized (projects) {
                        if (generation == cache.generation()) retryPacksAfter = android.os.SystemClock.elapsedRealtime() + 30000;
                    }
                } finally { release.run(); }
            });
        } catch (RejectedExecutionException full) { release.run(); }
    }

    private PreviewCache.Image thumbnail(Store store, String url, String token, String key, long generation) throws IOException {
        Thumb hot = store.thumbnails.get(key);
        if (hot != null) return hot.open();
        PreviewCache.Image disk = store.disk.open(key);
        if (disk == null) {
            CountDownLatch pack = store == projects ? pending.get(url.substring(LoopbackTransport.SERVER_URL.length() - 1)) : null;
            if (pack != null) {
                awaitThumbnail(pack, false);
            }
            // A remounted tile and the native filmstrip can miss the same pack.
            // Share their fallback GET, with a bounded wait for slow connections.
            ThumbRequest request = new ThumbRequest(key, generation);
            CountDownLatch done = new CountDownLatch(1);
            CountDownLatch existing = store.loading.putIfAbsent(request, done);
            if (existing != null) awaitThumbnail(existing, store == photos);
            try {
                hot = store.thumbnails.get(key);
                if (hot != null) return hot.open();
                return readThumbnail(store, url, token, key, generation, store.disk.open(key));
            } finally {
                if (existing == null) {
                    done.countDown();
                    store.loading.remove(request, done);
                }
            }
        }
        return readThumbnail(store, url, token, key, generation, disk);
    }

    private static void awaitThumbnail(CountDownLatch done, boolean cloud) throws InterruptedIOException {
        try {
            // A cloud batch owns its transfer. Don't start another GET just
            // because a response took longer than the grid hint delay.
            if (!done.await(cloud ? 7000 : 800, TimeUnit.MILLISECONDS) && cloud)
                throw new InterruptedIOException("Cloud thumbnail request timed out");
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new InterruptedIOException();
        }
    }

    private PreviewCache.Image readThumbnail(Store store, String url, String token, String key, long generation,
                                             PreviewCache.Image disk) throws IOException {
        PreviewCache cache = store.disk;
        PreviewCache.Image image = disk != null ? disk : fetch(url, token);
        if (image == null) return null;
        // Some legacy output URLs return the original instead of a thumbnail.
        // Stream those without consuming the thumbnail budget.
        if (store == projects && (image.length() <= 0 || image.length() > 512 * 1024)) {
            if (disk != null) return disk;
            return new PreviewCache.Image(image.mime(), image.length(),
                    cache.copyWhileReading(generation, key, image.mime(), image.length(), image.stream()));
        }
        byte[] data = readImage(image, store == photos ? 2 * 1024 * 1024 : 512 * 1024);
        if (store == photos && !image.mime().equals(ThumbnailPack.imageType(data, true)))
            throw new IOException("Invalid cloud thumbnail");
        Thumb entry = new Thumb(image.mime(), data);
        synchronized (store) {
            if (generation == cache.generation() && !cache.retired(key)) store.thumbnails.put(key, entry);
        }
        if (disk == null) cache.store(generation, key, entry.mime(), entry.bytes());
        return entry.open();
    }

    Bitmap cachedNative(List<String> urls, String token, boolean hardwareCanvas) {
        for (String url : urls) {
            if (archived(url)) continue;
            Bitmap bitmap = decoded.get(bitmapKey(url, token, hardwareCanvas));
            String original = bitmap == null ? cameraOriginal(url) : null;
            if (original != null) bitmap = decoded.get(bitmapKey(original, token, hardwareCanvas));
            if (bitmap != null) return bitmap;
        }
        return null;
    }

    boolean canPrefetch(Bitmap bitmap) {
        return bitmap.getAllocationByteCount() <= decoded.maxSize() / 2;
    }

    // Local frames never enter either server cache. Recheck the grant after
    // decoding because a provider can finish reading an already-open descriptor.
    @android.annotation.TargetApi(28)
    Bitmap loadPhone(ContentResolver resolver, PhonePhotos photos, String id, String token,
                     boolean hardwareCanvas, boolean original) throws IOException {
        if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
        Uri uri = photos.resolve(id, token);
        try (var reservation = decodeBudget.new Reservation()) {
            Bitmap bitmap = PreviewBitmap.decodePhone(ImageDecoder.createSource(resolver, uri),
                    maxNativePixels, hardwareCanvas, original, reservation);
            try {
                if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
                if (!uri.equals(photos.resolve(id, token))) throw new IOException("Phone photo changed");
                if (hardwareCanvas) bitmap.prepareToDraw();
                return bitmap;
            } catch (IOException | RuntimeException failure) {
                bitmap.recycle();
                throw failure;
            }
        }
    }

    Bitmap loadNative(List<String> urls, String token, boolean hardwareCanvas) throws IOException {
        if (urls.isEmpty()) throw new IOException("Preview unavailable");
        Store store = storeFor(urls.get(0));
        long generation = store.disk.generation();
        long epoch = decodedGeneration;
        if (!token.equals(sessionToken(LoopbackTransport.SERVER_URL))) throw new IOException("Preview session changed");
        Bitmap hit = cachedNative(urls, token, hardwareCanvas);
        if (hit != null) return hit;
        for (String url : urls) {
            if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
            if (storeFor(url) != store) throw new IOException("Invalid preview fallback");
            if (!token.equals(sessionToken(url))) throw new IOException("Preview session changed");
            try {
                Bitmap bitmap = loadNative(store, url, token, generation, epoch, hardwareCanvas);
                if (bitmap != null) return bitmap;
            } catch (IOException | IllegalArgumentException error) {
                if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
                if (error instanceof MissingCloudPreview missing) throw missing;
            }
        }
        throw new IOException("Preview unavailable");
    }

    private byte[] cameraPreview(String url, String token, String key, long generation) throws IOException {
        return cameraPreviews.load(new ThumbRequest(key, generation), () -> {
            PreviewCache.Image cached = photos.disk.open(key);
            PreviewCache.Image source = cached != null ? cached : fetch(url, token);
            if (source == null) return null;
            byte[] data = readImage(source, 2L << 20);
            if (!"image/jpeg".equals(ThumbnailPack.imageType(data, true))) throw new IOException("Invalid camera preview");
            if (cached == null) photos.disk.store(generation, key, "image/jpeg", data);
            return data;
        });
    }

    private Bitmap loadNative(Store store, String url, String token, long generation, long epoch, boolean hardwareCanvas) throws IOException {
        if (store != photos) return decodeNative(store, url, token, generation, epoch, hardwareCanvas);
        String original = cameraOriginal(url);
        // A previous zoom may have left only the full JPEG on disk. Never
        // publish that larger frame under the preview key or charge it twice.
        String source = original != null && !store.disk.contains(key(url, token)) && store.disk.contains(key(original, token))
                ? original : url;
        FrameKey frame = bitmapKey(source, token, hardwareCanvas);
        return cameraFrames.load(new FrameRequest(frame, generation, epoch), () -> {
            Bitmap hit = decoded.get(frame);
            return hit != null ? hit : decodeNative(store, source, token, generation, epoch, hardwareCanvas);
        });
    }

    private Bitmap decodeNative(Store store, String url, String token, long generation, long epoch, boolean hardwareCanvas) throws IOException {
        // Recycled photos exist only for the current viewer. Never retain them
        // in the shared bitmap cache or the persistent project image cache.
        boolean temporary = archived(url);
        PreviewCache cache = store.disk;
        String key = key(url, token);
        boolean camera = store == photos;
        boolean preview = camera && url.endsWith("/preview");
        ByteBuffer encoded;
        String persistMime = null;
        if (preview) {
            byte[] data = cameraPreview(url, token, key, generation);
            if (data == null) return null;
            encoded = ByteBuffer.wrap(data);
        } else {
            PreviewCache.Image cached = temporary ? null : cache.open(key);
            PreviewCache.Image source = cached != null ? cached : fetch(url, token);
            if (source == null) return null;
            // Keep ordinary photos on the fast path. Larger JPEGs are mapped
            // from storage and still decoded at the RAM-aware sample size.
            boolean mapped = camera && source.length() > (16L << 20);
            encoded = mapped ? cache.mapJpeg(generation, key, source) : ByteBuffer.wrap(readImage(source, maxNativePixels));
            if (cached == null && !mapped) persistMime = source.mime();
        }
        if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
        FrameKey frameKey = bitmapKey(url, token, hardwareCanvas);
        // The other worker may have completed this image while the bytes were in transit.
        Bitmap hit = temporary ? null : decoded.get(frameKey);
        if (hit != null) return hit;
        Bitmap bitmap;
        try (var reservation = decodeBudget.new Reservation()) {
            bitmap = PreviewBitmap.decode(encoded, maxNativePixels, hardwareCanvas, camera, reservation);
            if (Thread.currentThread().isInterrupted()) {
                bitmap.recycle();
                throw new InterruptedIOException();
            }
            if (hardwareCanvas) bitmap.prepareToDraw();
            if (temporary) return bitmap;
            synchronized (store) {
                if (generation == cache.generation() && !cache.retired(key)) {
                    synchronized (this) {
                        if (epoch == decodedGeneration)
                            reservation.publish(bitmap.getAllocationByteCount(), () -> decoded.put(frameKey, bitmap));
                    }
                }
            }
        }
        if (persistMime != null) cache.store(generation, key, persistMime, encoded.array());
        return bitmap;
    }

    @android.annotation.TargetApi(28)
    Bitmap loadThumbnail(String path, String token, boolean hardwareCanvas) throws IOException {
        boolean temporary = ARCHIVE.matcher(path).matches();
        if (!path.endsWith("/thumb") || (!temporary && !cacheable(path))) return null;
        String url = LoopbackTransport.SERVER_URL + path.substring(1);
        Store store = storeFor(url);
        long generation = store.disk.generation();
        if (!token.equals(sessionToken(url))) return null;
        long epoch = decodedGeneration;
        if (store == photos) {
            return cameraFrames.load(new FrameRequest(bitmapKey(url, token, hardwareCanvas), generation, epoch),
                    () -> decodeThumbnail(store, url, token, generation, epoch, hardwareCanvas));
        }
        return decodeThumbnail(store, url, token, generation, epoch, hardwareCanvas);
    }

    @android.annotation.TargetApi(28)
    private Bitmap decodeThumbnail(Store store, String url, String token, long generation, long epoch,
                                   boolean hardwareCanvas) throws IOException {
        boolean temporary = archived(url);
        String key = key(url, token);
        String frameKey = (hardwareCanvas ? "hw:" : "sw:") + key;
        Bitmap frame = temporary ? null : store.filmFrames.get(frameKey);
        if (frame != null) return frame;
        Thumb hot = temporary ? null : store.thumbnails.get(key);
        byte[] bytes;
        if (hot != null) bytes = hot.bytes();
        else {
            PreviewCache.Image source = temporary ? fetch(url, token) : thumbnail(store, url, token, key, generation);
            if (source == null) return null;
            bytes = readImage(source, 2 * 1024 * 1024);
        }
        if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
        Bitmap bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes)),
                (decoder, info, unused) -> {
                    int width = info.getSize().getWidth(), height = info.getSize().getHeight();
                    if (width <= 0 || height <= 0 || width > 4096 || height > 4096) {
                        throw new IllegalArgumentException("Invalid thumbnail size");
                    }
                    float scale = Math.min(1f, 160f / Math.max(width, height));
                    decoder.setTargetSize(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
                    // Default permits hardware bitmaps and keeps Android's fallback
                    // for tiny images. A software canvas cannot draw hardware bitmaps.
                    if (!hardwareCanvas) decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                });
        if (Thread.currentThread().isInterrupted() || !token.equals(sessionToken(url))) return null;
        if (hardwareCanvas) bitmap.prepareToDraw();
        if (!temporary) synchronized (store) {
            if (generation == store.disk.generation() && !store.disk.retired(key)) synchronized (this) {
                if (epoch == decodedGeneration) store.filmFrames.put(frameKey, bitmap);
            }
        }
        return bitmap;
    }

    private static byte[] readImage(PreviewCache.Image source, long limit) throws IOException {
        try (DataInputStream input = new DataInputStream(source.stream())) {
            if (source.length() <= 0 || source.length() > limit) throw new IOException("Invalid preview length");
            byte[] bytes = new byte[(int) source.length()];
            for (int offset = 0; offset < bytes.length;) {
                if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
                int count = input.read(bytes, offset, Math.min(128 * 1024, bytes.length - offset));
                if (count < 0) throw new IOException("Incomplete preview");
                offset += count;
            }
            return bytes;
        }
    }

    private PreviewCache.Image fetch(String url, String token) throws IOException {
        HttpURLConnection connection = null;
        boolean streamOwnsConnection = false;
        try {
            connection = LoopbackTransport.openConnection(url, "local_ai_session=" + token);
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(5_000);
            connection.setReadTimeout(20_000);
            connection.setUseCaches(false);
            connection.setRequestProperty("Accept-Encoding", "identity");
            int status = connection.getResponseCode();
            if (status == HttpURLConnection.HTTP_NOT_FOUND && cameraOriginal(url) != null)
                throw new MissingCloudPreview();
            if (status != HttpURLConnection.HTTP_OK) return null;
            String type = connection.getContentType();
            String mime = type == null ? "" : type.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
            String encoding = connection.getContentEncoding();
            if (!IMAGE.matcher(mime).matches() || (encoding != null && !"identity".equalsIgnoreCase(encoding))) return null;
            if (storeFor(url) == photos && !url.endsWith("/thumb") && !"image/jpeg".equals(mime)) return null;
            long length = connection.getContentLengthLong();
            HttpURLConnection request = connection;
            InputStream source = new FilterInputStream(request.getInputStream()) {
                @Override
                public void close() throws IOException {
                    try {
                        super.close();
                    } finally {
                        request.disconnect();
                    }
                }
            };
            streamOwnsConnection = true;
            return new PreviewCache.Image(mime, length, source);
        } finally {
            if (!streamOwnsConnection && connection != null) connection.disconnect();
        }
    }

    private static WebResourceResponse json(int status, String reason, String body) {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        return new WebResourceResponse("application/json", "UTF-8", status, reason, headers(bytes.length),
                new ByteArrayInputStream(bytes));
    }

    private static WebResourceResponse response(String mime, long length, InputStream stream) {
        return new WebResourceResponse(mime, null, 200, "OK", headers(length), stream);
    }

    private static Map<String, String> headers(long length) {
        Map<String, String> headers = new LinkedHashMap<>();
        if (length >= 0) headers.put("Content-Length", Long.toString(length));
        headers.put("Cache-Control", "no-store");
        headers.put("Cross-Origin-Resource-Policy", "same-origin");
        headers.put("X-Content-Type-Options", "nosniff");
        return headers;
    }

    private static String key(String url, String token) {
        return digest(cacheUrl(url), token);
    }

    private static String digest(String url, String token) {
        // Partition by the current login while keeping the cookie out of filenames and cache metadata.
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest((token + "\n" + url).getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(digest.length * 2);
            for (byte value : digest) {
                hex.append(Character.forDigit((value & 0xff) >>> 4, 16));
                hex.append(Character.forDigit(value & 0x0f, 16));
            }
            return hex.toString();
        } catch (NoSuchAlgorithmException error) {
            throw new AssertionError(error);
        }
    }

    private static FrameKey bitmapKey(String url, String token, boolean hardwareCanvas) {
        String canonical = cacheUrl(url);
        return new FrameKey(cloud(canonical), digest((hardwareCanvas ? "hw\n" : "sw\n") + canonical, token));
    }
}
