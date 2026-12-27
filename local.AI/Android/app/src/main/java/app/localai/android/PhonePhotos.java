package app.localai.android;

import android.Manifest;
import android.content.ContentResolver;
import android.content.Context;
import android.content.pm.PackageManager;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.ColorSpace;
import android.graphics.ImageDecoder;
import android.graphics.Matrix;
import android.net.Uri;
import android.os.Build;
import android.os.CancellationSignal;
import android.provider.MediaStore;
import android.provider.MediaStore.Images.Media;
import android.util.JsonWriter;
import android.util.LruCache;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import java.io.BufferedWriter;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InterruptedIOException;
import java.io.InputStream;
import java.io.OutputStreamWriter;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import java.util.function.BooleanSupplier;
import java.util.regex.Pattern;

import app.localai.android.PhoneCameraIndex.Source;

/** Only opaque, versioned handles cross the WebView boundary. No photo files are copied. */
final class PhonePhotos {
    private static final String PREFIX = "/_android/phone/";
    private static final Pattern FILE = Pattern.compile(PREFIX + "([0-9a-f]{32})/(thumb|preview|image)");
    private static final long MAX_BYTES = 256L << 20;
    private static final int THUMB = 320;
    private static final int SDK = Build.VERSION.SDK_INT;
    private static final String CAMERA = "DCIM/Camera/";
    private static final String[] COLUMNS = {
            Media._ID, Media.SIZE, Media.DATE_MODIFIED, Media.DATE_ADDED, Media.DATE_TAKEN,
            Media.MIME_TYPE, Media.DISPLAY_NAME, Media.WIDTH, Media.HEIGHT, Media.ORIENTATION,
            SDK >= 29 ? Media.RELATIVE_PATH : Media.DATA, SDK >= 30 ? Media.GENERATION_MODIFIED : Media.DATE_MODIFIED
    };
    private static final String VISIBLE = Media.SIZE + " > 0 AND " + COLUMNS[10] + " LIKE ?"
            + (SDK >= 29 ? " AND " + Media.IS_PENDING + " = 0" : "")
            + (SDK >= 30 ? " AND " + Media.IS_TRASHED + " = 0" : "");
    private static final String[] ARGS = {(SDK >= 29 ? "" : "%/") + CAMERA + "%"};
    private static final byte[] SALT = UUID.randomUUID().toString().getBytes(StandardCharsets.US_ASCII);

    private final Context context;
    private final ContentResolver resolver;
    private final PhoneCameraIndex cameras;
    private final File modelFile, placeFile, peopleFile;
    private final Object scanLock = new Object();
    private final LruCache<String, Bitmap> thumbs = new LruCache<>(12 << 20) {
        @Override protected int sizeOf(String key, Bitmap bitmap) { return bitmap.getAllocationByteCount(); }
    };
    // Keep compact JPEGs for reverse scrolling after WebView recycles its
    // cells. The filmstrip's decoded cache only covers a few dozen photos.
    private final LruCache<String, byte[]> tiles = new LruCache<>(6 << 20) {
        @Override protected int sizeOf(String key, byte[] data) { return data.length + 128; }
    };
    private final PreviewFlights<ThumbKey, Bitmap> decoding = new PreviewFlights<>();
    // The grid and filmstrip share this limit. Android's thumbnail service
    // can exhaust its own heap when many cold images are requested at once.
    private final Semaphore tileDecoders = new Semaphore(2, true);
    private volatile long epoch;
    private volatile Catalog catalog;
    private CancellationSignal scanning;

    private record Session(long epoch, String token, String access) {}
    private record ThumbKey(Session session, String id) {}
    private record Catalog(Session session, Map<String, Source> ids, List<Source> pending,
                           Map<String, String> versions, String revision) {}
    private record Photo(Source source, String name, long time, int width, int height, int rotation, String mime) {}

    PhonePhotos(Context context) {
        this.context = context.getApplicationContext();
        resolver = this.context.getContentResolver();
        cameras = new PhoneCameraIndex(this.context);
        File dir = this.context.getExternalFilesDir(null);
        modelFile = dir == null ? null : new File(dir, "models-v1.bin");
        placeFile = dir == null ? null : new File(dir, "places-v1.bin");
        peopleFile = dir == null ? null : new File(dir, "people-v1.bin");
    }

    String access() {
        if (context.checkSelfPermission(SDK >= 33 ? Manifest.permission.READ_MEDIA_IMAGES
                : Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED) return "full";
        return SDK >= 34 && context.checkSelfPermission(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
                == PackageManager.PERMISSION_GRANTED ? "limited" : "none";
    }

    void trim() {
        thumbs.evictAll();
        tiles.evictAll();
    }

    void clear() {
        CancellationSignal cancel;
        synchronized (this) {
            epoch++;
            catalog = null;
            trim();
            cancel = scanning;
        }
        if (cancel != null) cancel.cancel();
    }

    private static String header(WebResourceRequest request, String name) {
        for (var entry : request.getRequestHeaders().entrySet())
            if (name.equalsIgnoreCase(entry.getKey())) return entry.getValue();
        return null;
    }

    private static String token() { return PreviewMedia.sessionToken(LoopbackTransport.SERVER_URL); }

    private boolean valid(Session session) {
        return session.epoch == epoch && session.access.equals(access()) && session.token.equals(token());
    }

    WebResourceResponse intercept(WebResourceRequest request, BooleanSupplier trusted) {
        try {
            long start = epoch;
            Uri uri = request.getUrl();
            String path = uri.getEncodedPath();
            boolean people = (PREFIX + "people").equals(path);
            String origin = header(request, "Origin"), site = header(request, "Sec-Fetch-Site");
            if (!trusted.getAsBoolean() || !LoopbackTransport.isServer(uri) || request.isForMainFrame()
                    || !"GET".equals(request.getMethod()) || (!people && uri.getEncodedQuery() != null)
                    || uri.getEncodedFragment() != null || header(request, "Range") != null
                    || (origin != null && !origin.equals(uri.getScheme() + "://" + uri.getEncodedAuthority()))
                    || (site != null && !"same-origin".equals(site))) return error(403);
            String token = token();
            if (token == null) return error(403);
            String action = header(request, "X-LocalAI-Android-Action");
            String revision = header(request, "X-LocalAI-Phone-Revision");
            if (people) {
                if (!"phone-people".equals(action)) return error(403);
                String query = uri.getEncodedQuery();
                boolean phone = "source=phone".equals(query);
                if (!phone && !"source=cloud".equals(query)) return error(403);
                Catalog owner = phone ? catalog : null;
                if (phone && (owner == null || "none".equals(owner.session.access)
                        || !owner.session.equals(new Session(start, token, access())))) return error(403);
                return people(owner, start, token, trusted, revision);
            }
            if ((PREFIX + "index").equals(path)) {
                if (!"phone-index".equals(action)) return error(403);
                synchronized (scanLock) {
                    return index(new Session(start, token, access()), revision, trusted);
                }
            }
            if ((PREFIX + "cameras").equals(path)) {
                if (!"phone-cameras".equals(action)) return error(403);
                Catalog current = catalog;
                if (current == null || !current.session.equals(new Session(start, token, access()))
                        || !current.revision.equals(revision)) return error(403);
                return scan(current, header(request, "X-LocalAI-Phone-Offset"), trusted);
            }
            var match = FILE.matcher(path);
            if (!match.matches()) return error(404);
            String id = match.group(1), kind = match.group(2);
            if ("image".equals(kind) && !"phone-original".equals(action)) return error(403);
            Catalog current = lookup(id, token);
            if (current.session.epoch != start) return error(403);
            if ("image".equals(kind)) return original(current, id, trusted);
            boolean thumb = "thumb".equals(kind);
            if (thumb) {
                byte[] hit = tiles.get(id);
                if (hit != null) {
                    // Selected-photo access can change without a permission
                    // mode change. Check the exact version on every hit.
                    if ("limited".equals(current.session.access)) verify(current, id);
                    return send(current, trusted, "image/jpeg", hit.length, new ByteArrayInputStream(hit));
                }
            }
            Bitmap bitmap = thumb ? thumbnail(id, token) : decode(verify(current, id), 2048);
            Buffer data = new Buffer(thumb ? 16384 : 262144);
            try {
                if (!bitmap.compress(Bitmap.CompressFormat.JPEG, thumb ? 85 : 92, data)) return error(404);
            } finally {
                if (!thumb) bitmap.recycle();
            }
            if (thumb) {
                if (!valid(current.session)) return error(403);
                byte[] jpeg = data.finishedBytes();
                synchronized (this) {
                    if (current == catalog) tiles.put(id, jpeg);
                }
                return send(current, trusted, "image/jpeg", jpeg.length, new ByteArrayInputStream(jpeg));
            }
            return send(current, trusted, "image/jpeg", data.size(), data.stream());
        } catch (android.os.OperationCanceledException | InterruptedIOException cancelled) {
            return error(409);
        } catch (SecurityException denied) {
            return error(403);
        } catch (IOException | RuntimeException unavailable) {
            String path = request.getUrl().getEncodedPath();
            if ((PREFIX + "index").equals(path) || (PREFIX + "cameras").equals(path)
                    || (PREFIX + "people").equals(path)) {
                android.util.Log.w("LocalAIPhotos", path.substring(PREFIX.length()) + ": "
                        + unavailable.getClass().getSimpleName());
                return error(503);
            }
            return error(404);
        }
    }

    // Cloud IDs are intersected with the mounted catalog by the client. Only phone
    // results need MediaStore access. Neither case may outlive the requesting page.
    private WebResourceResponse people(Catalog owner, long start, String token, BooleanSupplier trusted, String revision)
            throws IOException {
        BooleanSupplier active = () -> trusted.getAsBoolean() && epoch == start && (owner == null || owner == catalog);
        BooleanSupplier authorized = () -> owner == null ? token.equals(token()) : valid(owner.session);
        if (!active.getAsBoolean() || !authorized.getAsBoolean()) return error(403);
        PeopleIndex index = PeopleIndex.open(peopleFile);
        if (index.partial && index.revision.equals(revision)
                && (owner == null || ("full".equals(owner.session.access) && owner.versions != null
                    && owner.versions.equals(versions(owner.session))))
                && active.getAsBoolean() && authorized.getAsBoolean()) {
            return new WebResourceResponse("application/json", "UTF-8", 204, "No Content", headers(0),
                    new ByteArrayInputStream(new byte[0]));
        }
        Buffer data = new Buffer(8192);
        try (JsonWriter out = data.json()) {
            out.beginObject().name("revision").value(index.revision).name("partial").value(index.partial)
                    .name("items").beginObject();
            PeopleIndex.Photos write = (id, first, end) -> {
                if (!active.getAsBoolean()) throw new InterruptedIOException();
                out.name(id).beginArray();
                for (int row = first; row < end; row++) {
                    out.beginArray().value(index.person(row));
                    for (int field = 0; field < 5; field++) out.value(Float.valueOf(index.value(row, field)));
                    out.endArray();
                }
                out.endArray();
            };
            if (owner == null) index.cloud(write);
            else if (index.hasPhone()) phonePeople(owner, index, write, active);
            out.endObject().endObject();
        }
        if (!active.getAsBoolean() || !authorized.getAsBoolean()) return error(403);
        return guarded(start, active, authorized, "application/json", data.size(), data.stream());
    }

    private void phonePeople(Catalog owner, PeopleIndex index, PeopleIndex.Photos write, BooleanSupplier active)
            throws IOException {
        MessageDigest hash = PhoneLabels.digester();
        if (owner.versions != null && owner.versions.equals(versions(owner.session))) {
            for (Source source : owner.ids.values())
                index.phone(hash, source.id(), source.mediaId(), source.size(), source.modified(), write);
            return;
        }
        // Selected-photo grants can change without advancing MediaStore's generation.
        // Intersect one fresh visibility query with the existing opaque handles.
        Ids ids = new Ids();
        try (Cursor cursor = resolver.query(Media.EXTERNAL_CONTENT_URI, COLUMNS, VISIBLE, ARGS, null)) {
            if (cursor == null) throw new IOException();
            while (cursor.moveToNext()) {
                if (!active.getAsBoolean()) throw new InterruptedIOException();
                Photo photo = read(cursor, ids);
                Source source = photo == null ? null : owner.ids.get(photo.source.id());
                if (source != null)
                    index.phone(hash, source.id(), source.mediaId(), source.size(), source.modified(), write);
            }
        }
    }

    // Generation counters are volume-local and can reset when MediaStore is rebuilt.
    // A change to the user's selected set need not advance any counter.
    private Map<String, String> versions(Session session) {
        if (SDK < 30 || !"full".equals(session.access)) return null;
        try {
            Map<String, String> result = new HashMap<>();
            for (String volume : MediaStore.getExternalVolumeNames(context)) {
                String version = MediaStore.getVersion(context, volume);
                if (version == null) return null;
                result.put(volume, version + ":" + MediaStore.getGeneration(context, volume));
            }
            if (result.isEmpty()) return null;
            result.put("@models", Long.toString(PhoneLabels.version(modelFile)));
            result.put("@places", Long.toString(PhoneLabels.version(placeFile)));
            return result;
        } catch (RuntimeException unavailable) {
            return null;
        }
    }

    private WebResourceResponse index(Session session, String revision, BooleanSupplier trusted) throws IOException {
        if (!valid(session) || !trusted.getAsBoolean()) return error(403);
        Catalog previous = catalog;
        Map<String, String> before = versions(session);
        if (previous != null && previous.session.equals(session) && previous.revision.equals(revision)
                && before != null && before.equals(previous.versions)) {
            byte[] body = ("{\"access\":\"full\",\"revision\":\"" + revision + "\",\"unchanged\":true}")
                    .getBytes(StandardCharsets.UTF_8);
            return send(previous, trusted, "application/json", body.length, new ByteArrayInputStream(body));
        }
        CancellationSignal signal = new CancellationSignal();
        synchronized (this) {
            if (session.epoch != epoch) return error(403);
            scanning = signal;
        }
        try {
            ArrayList<Photo> rows = new ArrayList<>();
            if (!"none".equals(session.access)) {
                Ids ids = new Ids();
                try (Cursor cursor = resolver.query(Media.EXTERNAL_CONTENT_URI, COLUMNS, VISIBLE, ARGS, null, signal)) {
                    if (cursor == null) throw new IOException();
                    while (cursor.moveToNext()) {
                        signal.throwIfCanceled();
                        Photo photo = read(cursor, ids);
                        if (photo != null) rows.add(photo);
                    }
                }
            }
            if (before != null && !before.equals(versions(session))) before = null;
            rows.sort(Comparator.comparingLong(Photo::time).thenComparingLong(row -> row.source.mediaId()).reversed());
            List<Source> sources = new ArrayList<>(rows.size());
            Map<String, Source> handles = new HashMap<>(rows.size() * 4 / 3 + 1);
            for (Photo row : rows) {
                sources.add(row.source);
                handles.put(row.source.id(), row.source);
            }
            signal.throwIfCanceled();
            Map<String, String> known = cameras.known(sources);
            PhoneLabels models = PhoneLabels.open(rows.isEmpty() ? null : modelFile);
            PhoneLabels places = PhoneLabels.open(rows.isEmpty() ? null : placeFile);
            MessageDigest digest = PhoneLabels.digester();
            int imported = 0, located = 0;
            List<Source> pending = new ArrayList<>();
            Catalog next = new Catalog(session, handles, pending, before, UUID.randomUUID().toString());
            // Avoid a JSONObject tree, a UTF-16 copy of the catalog and a second full byte array.
            Buffer data = new Buffer(128 + rows.size() * 192);
            try (JsonWriter out = data.json()) {
                out.beginObject().name("access").value(session.access).name("revision").value(next.revision)
                        .name("items").beginArray();
                for (Photo row : rows) {
                    signal.throwIfCanceled();
                    byte[] match = models.empty() && places.empty() ? null
                            : PhoneLabels.key(digest, row.name, row.source.size());
                    String camera = models.get(match);
                    String place = places.get(match);
                    if (camera == null) camera = known.get(row.source.id());
                    else imported++;
                    if (place != null) located++;
                    if (camera == null) pending.add(row.source);
                    out.beginObject().name("id").value(row.source.id()).name("name").value(row.name)
                            .name("created").value(row.time / 1000).name("width").value(row.width)
                            .name("height").value(row.height).name("size").value(row.source.size())
                            .name("camera").value(camera);
                    if (place != null) out.name("place").value(place);
                    out.endObject();
                }
                out.endArray().name("remaining").value(pending.size())
                        .name("modelMatches").value(imported).name("placeMatches").value(located).endObject();
            }
            if (!valid(session) || !trusted.getAsBoolean()) return error(403);
            synchronized (this) {
                if (epoch != session.epoch) return error(403);
                if (previous == null || !previous.session.equals(session) || !"full".equals(session.access))
                    trim();
                catalog = next;
            }
            return send(next, trusted, "application/json", data.size(), data.stream());
        } finally {
            synchronized (this) { scanning = null; }
        }
    }

    // The cursor belongs to the caller. A dropped response can be retried with the same offset.
    private WebResourceResponse scan(Catalog current, String offsetText, BooleanSupplier trusted) throws IOException {
        int offset = offsetText == null ? 0 : Integer.parseInt(offsetText);
        if (offset < 0 || offset > current.pending.size()) return error(403);
        List<Source> batch = current.pending.subList(offset, Math.min(offset + 128, current.pending.size()));
        BooleanSupplier active = () -> current == catalog && trusted.getAsBoolean() && valid(current.session);
        if (!active.getAsBoolean()) return error(403);
        List<Source> eligible = new ArrayList<>();
        if (!batch.isEmpty()) {
            // Recheck the whole batch with one query in case files have moved out of Camera.
            StringBuilder where = new StringBuilder(VISIBLE).append(" AND ").append(Media._ID).append(" IN (");
            for (Source source : batch) where.append(source.mediaId()).append(',');
            where.setCharAt(where.length() - 1, ')');
            Map<String, Source> visible = new HashMap<>();
            Ids ids = new Ids();
            try (Cursor cursor = resolver.query(Media.EXTERNAL_CONTENT_URI, COLUMNS, where.toString(), ARGS, null)) {
                if (cursor == null) throw new IOException();
                while (cursor.moveToNext()) {
                    Photo photo = read(cursor, ids);
                    if (photo != null) visible.put(photo.source.id(), photo.source);
                }
            }
            for (Source source : batch) if (visible.containsKey(source.id())) eligible.add(source);
        }
        Map<String, String> results = cameras.scan(eligible, active);
        Buffer data = new Buffer(8192);
        int next = offset;
        try (JsonWriter out = data.json()) {
            out.beginObject().name("revision").value(current.revision).name("cameras").beginObject();
            for (Source source : batch) {
                String model = results.get(source.id());
                if (model == null && eligible.contains(source)) break;
                out.name(source.id()).value(model == null ? "" : model);
                next++;
            }
            out.endObject().name("nextOffset").value(next).name("remaining")
                    .value(current.pending.size() - next).endObject();
        }
        return send(current, trusted, "application/json", data.size(), data.stream());
    }

    private static final class Ids {
        private final MessageDigest digest;
        private final ByteBuffer fields = ByteBuffer.allocate(6 * Long.BYTES);

        Ids() {
            try { digest = MessageDigest.getInstance("SHA-256"); }
            catch (NoSuchAlgorithmException impossible) { throw new AssertionError(impossible); }
        }

        String handle(Cursor cursor) {
            fields.clear();
            for (int i = 0; i < 5; i++) fields.putLong(cursor.getLong(i));
            fields.putLong(cursor.getLong(11));
            digest.update(SALT);
            byte[] bytes = digest.digest(fields.array());
            char[] hex = new char[32];
            for (int i = 0; i < 16; i++) {
                hex[2 * i] = Character.forDigit((bytes[i] & 255) >>> 4, 16);
                hex[2 * i + 1] = Character.forDigit(bytes[i] & 15, 16);
            }
            return new String(hex);
        }
    }

    private static final Pattern LEGACY_CAMERA = Pattern.compile(
            "^/(?:storage/(?:emulated/[0-9]+|self/primary|[^/]+)|sdcard)/DCIM/Camera/.*");

    static boolean cameraPath(String path, boolean relative) {
        return path != null && !path.contains("/../") && !path.contains("/./") && !path.contains("\\")
                && (relative ? path.startsWith(CAMERA) : LEGACY_CAMERA.matcher(path).matches());
    }

    private static Photo read(Cursor cursor, Ids ids) {
        long mediaId = cursor.getLong(0), size = cursor.getLong(1);
        String mime = cursor.getString(5), path = cursor.getString(10);
        if (mediaId <= 0 || size <= 0 || mime == null || !cameraPath(path, SDK >= 29)) return null;
        mime = mime.toLowerCase(Locale.ROOT);
        switch (mime) {
            case "image/jpeg", "image/jpg", "image/heic", "image/heif", "image/png", "image/webp",
                    "image/gif", "image/bmp", "image/x-ms-bmp", "image/tiff" -> {}
            default -> { return null; }
        }
        long time = cursor.getLong(4);
        if (time <= 0) time = 1000L * (cursor.getLong(3) > 0 ? cursor.getLong(3) : Math.max(0, cursor.getLong(2)));
        int width = Math.max(0, cursor.getInt(7)), height = Math.max(0, cursor.getInt(8));
        int rotation = cursor.getInt(9);
        boolean swap = rotation == 90 || rotation == 270;
        String name = cursor.getString(6);
        if (name == null || name.isEmpty() || name.contains("/") || name.contains("\\")) name = "image";
        Source source = new Source(ids.handle(cursor), mediaId, size, cursor.getLong(2));
        return new Photo(source, name, time, swap ? height : width, swap ? width : height, rotation, mime);
    }

    private Catalog lookup(String id, String token) throws IOException {
        Catalog current = catalog;
        if (current == null || !current.session.token.equals(token) || !current.ids.containsKey(id)
                || !valid(current.session) || catalog != current) throw new IOException();
        return current;
    }

    private Photo verify(Catalog current, String id) throws IOException {
        Uri uri = current.ids.get(id).uri();
        try (Cursor cursor = resolver.query(uri, COLUMNS, VISIBLE, ARGS, null)) {
            Photo photo = cursor != null && cursor.moveToFirst() ? read(cursor, new Ids()) : null;
            if (photo == null || !id.equals(photo.source.id()) || !valid(current.session) || catalog != current)
                throw new IOException();
            return photo;
        } catch (RuntimeException unavailable) {
            throw new IOException("Photo unavailable");
        }
    }

    Uri resolve(String id, String token) throws IOException {
        return verify(lookup(id, token), id).source.uri();
    }

    Bitmap thumbnail(String id, String token) throws IOException {
        Catalog current = lookup(id, token);
        return decoding.load(new ThumbKey(current.session, id), () -> thumbnail(current, id));
    }

    private Bitmap thumbnail(Catalog current, String id) throws IOException {
        Bitmap bitmap = thumbs.get(id);
        if (bitmap != null) {
            if ("limited".equals(current.session.access)) verify(current, id);
            return bitmap;
        }
        try {
            tileDecoders.acquire();
        } catch (InterruptedException cancelled) {
            Thread.currentThread().interrupt();
            throw new InterruptedIOException();
        }
        try {
            if (catalog != current || !valid(current.session)) throw new InterruptedIOException();
            // Decode ordinary file data at thumbnail size in this process.
            bitmap = decode(verify(current, id), THUMB);
        } finally {
            tileDecoders.release();
        }
        if (!valid(current.session)) throw new IOException();
        synchronized (this) {
            if (catalog != current) throw new IOException();
            thumbs.put(id, bitmap);
        }
        return bitmap;
    }

    private Bitmap decode(Photo photo, int edge) throws IOException {
        Uri uri = photo.source.uri();
        try {
            if (SDK >= 28) {
                return ImageDecoder.decodeBitmap(ImageDecoder.createSource(resolver, uri), (decoder, info, source) -> {
                    int w = info.getSize().getWidth(), h = info.getSize().getHeight();
                    double scale = Math.min(1.0, (double) edge / Math.max(w, h));
                    decoder.setTargetSize(Math.max(1, (int) (w * scale)), Math.max(1, (int) (h * scale)));
                    decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                    decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB));
                });
            }
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inJustDecodeBounds = true;
            try (InputStream input = resolver.openInputStream(uri)) { BitmapFactory.decodeStream(input, null, options); }
            if (options.outWidth <= 0 || options.outHeight <= 0) throw new IOException();
            options.inJustDecodeBounds = false;
            options.inSampleSize = 1;
            while (Math.max(options.outWidth, options.outHeight) / options.inSampleSize > edge) options.inSampleSize *= 2;
            try (InputStream input = resolver.openInputStream(uri)) {
                Bitmap bitmap = BitmapFactory.decodeStream(input, null, options);
                if (bitmap == null) throw new IOException();
                if (photo.rotation == 0) return bitmap;
                Matrix matrix = new Matrix();
                matrix.setRotate(photo.rotation);
                return Bitmap.createBitmap(bitmap, 0, 0, bitmap.getWidth(), bitmap.getHeight(), matrix, true);
            }
        } catch (RuntimeException unavailable) {
            throw new IOException("Photo unavailable");
        }
    }

    private WebResourceResponse original(Catalog current, String id, BooleanSupplier trusted) throws IOException {
        Photo photo = verify(current, id);
        long size = photo.source.size();
        if (size > MAX_BYTES) return error(413);
        AssetFileDescriptor file = resolver.openAssetFileDescriptor(photo.source.uri(), "r");
        if (file == null) throw new IOException();
        try {
            if (file.getLength() >= 0 && file.getLength() != size) throw new IOException();
            verify(current, id);
            return send(current, trusted, photo.mime, size, file.createInputStream());
        } catch (IOException | RuntimeException failure) {
            file.close();
            throw failure;
        }
    }

    private static final class Buffer extends ByteArrayOutputStream {
        Buffer(int size) { super(size); }
        // Only call after the JPEG encoder is finished writing.
        byte[] finishedBytes() { return count == buf.length ? buf : toByteArray(); }
        InputStream stream() { return new ByteArrayInputStream(buf, 0, count); }
        JsonWriter json() {
            return new JsonWriter(new BufferedWriter(new OutputStreamWriter(this, StandardCharsets.UTF_8)));
        }
    }

    private WebResourceResponse send(Catalog owner, BooleanSupplier trusted, String mime,
                                     long length, InputStream input) throws IOException {
        if (!trusted.getAsBoolean() || !valid(owner.session) || catalog != owner) {
            input.close();
            return error(403);
        }
        return guarded(owner.session.epoch, trusted, () -> valid(owner.session), mime, length, input);
    }

    private WebResourceResponse guarded(long start, BooleanSupplier trusted, BooleanSupplier authorized, String mime,
                                        long length, InputStream input) {
        InputStream guarded = new InputStream() {
            private long left = length;
            private long check = length;

            @Override public int read(byte[] buffer, int offset, int count) throws IOException {
                if (count == 0) return 0;
                if (left == 0) return -1;
                if (epoch != start || !trusted.getAsBoolean()) throw new IOException();
                if (left <= check) {
                    if (!authorized.getAsBoolean()) throw new IOException();
                    check = left - (256 << 10);
                }
                int n = input.read(buffer, offset, (int) Math.min(count, left));
                if (n < 0) throw new IOException();
                left -= n;
                return n;
            }

            @Override public int read() throws IOException {
                byte[] one = new byte[1];
                return read(one, 0, 1) < 0 ? -1 : one[0] & 255;
            }

            @Override public void close() throws IOException { input.close(); }
        };
        return new WebResourceResponse(mime, "application/json".equals(mime) ? "UTF-8" : null,
                200, "OK", headers(length), guarded);
    }

    private static Map<String, String> headers(long length) {
        Map<String, String> result = new HashMap<>();
        result.put("Content-Length", Long.toString(length));
        result.put("Cache-Control", "no-store");
        result.put("Cross-Origin-Resource-Policy", "same-origin");
        result.put("X-Content-Type-Options", "nosniff");
        return result;
    }

    private static WebResourceResponse error(int status) {
        String reason = switch (status) {
            case 403 -> "Forbidden";
            case 409 -> "Conflict";
            case 413 -> "Payload Too Large";
            case 503 -> "Service Unavailable";
            default -> "Not Found";
        };
        String message = switch (status) {
            case 403 -> "照片访问权限或登录状态已变化，请刷新。";
            case 409 -> "照片目录已变化，请刷新。";
            case 503 -> "手机媒体库暂时不可用，请稍后重试。";
            default -> "无法读取这张手机照片。";
        };
        byte[] body = ("{\"error\":\"" + message + "\"}").getBytes(StandardCharsets.UTF_8);
        return new WebResourceResponse("application/json", "UTF-8", status,
                reason, headers(body.length), new ByteArrayInputStream(body));
    }
}
