package app.localai.android;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class ShareInbox {
    private static final String ROUTE = "/_android/share";
    private static final String MANIFEST = "batch.json";
    private static final String INCOMING = ".incoming-";
    private static final String COMPLETED = ".completed-";
    private static final String OCTET_STREAM = "application/octet-stream";
    private static final long MAX_BYTES = 256L * 1024 * 1024;
    private static final long MAX_BATCH_BYTES = 8L * 1024 * 1024 * 1024;
    private static final int MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
    private static final Pattern BATCH_ID = Pattern.compile("[0-9a-f]{32}");
    private static final Pattern BATCH_ROUTE = Pattern.compile(
            ROUTE + "/([0-9a-f]{32})/(complete|0|[1-9][0-9]{0,8})");
    private static final Pattern IMAGE_TYPE = Pattern.compile("image/[a-z0-9][a-z0-9.+_-]*");
    private static final Object STORAGE = new Object();
    private static final ExecutorService WRITER = Executors.newSingleThreadExecutor();

    private final Context context;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final File directory;

    ShareInbox(Context context) {
        this.context = context.getApplicationContext();
        directory = new File(this.context.getNoBackupFilesDir(), "gallery-share");
        WRITER.execute(this::cleanIncompleteBatches);
    }

    void receive(Intent intent, Runnable notifyWeb) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return;

        Intent share = new Intent(intent);
        WRITER.execute(() -> {
            String message = null;
            try {
                store(share);
            } catch (ImportError error) {
                message = error.getMessage();
            } catch (SecurityException error) {
                message = "无法读取分享的照片，请从相册重新分享。";
            } catch (IOException | JSONException | RuntimeException error) {
                message = "无法暂存分享的照片，请检查手机可用空间后重试。";
            }
            String result = message;
            main.post(() -> {
                if (result != null) Toast.makeText(context, result, Toast.LENGTH_LONG).show();
                notifyWeb.run();
            });
        });
    }

    private void store(Intent intent) throws ImportError, IOException, JSONException {
        String intentType = normalizeType(intent.getType());
        if (!"image/*".equals(intentType) && !isImageType(intentType)) {
            throw new ImportError("请从相册分享照片。");
        }
        LinkedHashSet<Uri> uris;
        try {
            uris = collectUris(intent);
        } catch (ClassCastException error) {
            throw new ImportError("相册没有提供可读取的照片链接，请重新分享。");
        }
        if (uris.isEmpty()) throw new ImportError("没有收到可读取的照片。");
        if (!directory.mkdirs() && !directory.isDirectory()) {
            throw new IOException("Could not create share inbox");
        }

        String id = UUID.randomUUID().toString().replace("-", "");
        File staging = new File(directory, INCOMING + id);
        if (!staging.mkdir()) throw new IOException("Could not stage share batch");
        try {
            ContentResolver resolver = context.getContentResolver();
            JSONArray files = new JSONArray();
            byte[] buffer = new byte[64 * 1024];
            long total = 0;
            for (Uri uri : uris) {
                int index = files.length();
                String name = displayName(resolver, uri);
                String type = fileType(resolver, uri, name, intentType);
                if (name.isEmpty()) name = fallbackName(index, type);
                long size = copy(resolver, uri, fileAt(staging, index), buffer, MAX_BATCH_BYTES - total);
                total += size;
                files.put(new JSONObject().put("name", name).put("type", type).put("size", size));
            }
            JSONObject batch = new JSONObject().put("id", id).put("files", files);
            byte[] manifest = batch.toString().getBytes(StandardCharsets.UTF_8);
            if (manifest.length > MAX_MANIFEST_BYTES) throw new ImportError("照片清单过大，请分批分享。");
            try (FileOutputStream output = new FileOutputStream(new File(staging, MANIFEST))) {
                output.write(manifest);
                output.getFD().sync();
            }
            synchronized (STORAGE) {
                if (!staging.renameTo(new File(directory, id))) {
                    throw new IOException("Could not publish share batch");
                }
            }
        } finally {
            deleteBatch(staging);
        }
    }

    @SuppressWarnings("deprecation")
    private static LinkedHashSet<Uri> collectUris(Intent intent) throws ImportError {
        LinkedHashSet<Uri> uris = new LinkedHashSet<>();
        if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            ArrayList<Uri> streams = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (streams != null) {
                for (Uri uri : streams) addUri(uris, uri);
            }
        } else {
            addUri(uris, intent.getParcelableExtra(Intent.EXTRA_STREAM));
        }
        ClipData clip = intent.getClipData();
        if (clip != null) {
            for (int index = 0; index < clip.getItemCount(); index++) {
                addUri(uris, clip.getItemAt(index).getUri());
            }
        }
        return uris;
    }

    private static void addUri(LinkedHashSet<Uri> uris, Uri uri) throws ImportError {
        if (uri == null) return;
        String authority = uri.getAuthority();
        if (!ContentResolver.SCHEME_CONTENT.equals(uri.getScheme()) || authority == null || authority.isEmpty()) {
            throw new ImportError("相册没有提供可读取的照片链接，请重新分享。");
        }
        uris.add(uri);
    }

    private static String displayName(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (column >= 0 && !cursor.isNull(column)) return safeName(cursor.getString(column));
            }
        } catch (RuntimeException ignored) {
            // Some content providers allow opening a shared file without exposing metadata.
        }
        return "";
    }

    private static String safeName(String raw) {
        int start = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1;
        StringBuilder name = new StringBuilder();
        for (int index = start; index < raw.length(); ) {
            int character = raw.codePointAt(index);
            if (!Character.isISOControl(character) && "<>:\"|?*".indexOf(character) < 0) {
                name.appendCodePoint(character);
            }
            index += Character.charCount(character);
        }
        String result = name.toString().trim();
        if (result.equals(".") || result.equals("..")) return "";
        if (result.codePointCount(0, result.length()) <= 200) return result;
        int dot = result.lastIndexOf('.');
        String suffix = dot > 0 && result.length() - dot <= 12 ? result.substring(dot) : "";
        return result.substring(0, result.offsetByCodePoints(0, 200 - suffix.length())) + suffix;
    }

    private static String fileType(ContentResolver resolver, Uri uri, String name, String intentType)
            throws ImportError {
        String type = "";
        try {
            type = normalizeType(resolver.getType(uri));
        } catch (RuntimeException ignored) {
            // File access is verified independently when opening the stream.
        }
        if (isImageType(type)) return type;
        if (!type.isEmpty() && !"image/*".equals(type) && !OCTET_STREAM.equals(type)) {
            throw new ImportError("分享内容中包含非图片文件。");
        }

        int dot = name.lastIndexOf('.');
        if (dot >= 0) {
            String extension = name.substring(dot + 1).toLowerCase(Locale.ROOT);
            if ("heic".equals(extension)) return "image/heic";
            if ("heif".equals(extension)) return "image/heif";
            String inferred = normalizeType(MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension));
            if (isImageType(inferred)) return inferred;
        }
        return isImageType(intentType) ? intentType : OCTET_STREAM;
    }

    private static String normalizeType(String type) {
        if (type == null) return "";
        int parameters = type.indexOf(';');
        if (parameters >= 0) type = type.substring(0, parameters);
        return type.trim().toLowerCase(Locale.ROOT);
    }

    private static boolean isImageType(String type) {
        return type.length() <= 127 && IMAGE_TYPE.matcher(type).matches();
    }

    private static String fallbackName(int index, String type) {
        String name = "照片-" + (index + 1);
        if ("image/heic".equals(type)) return name + ".heic";
        if ("image/heif".equals(type)) return name + ".heif";
        String extension = MimeTypeMap.getSingleton().getExtensionFromMimeType(type);
        return extension == null || OCTET_STREAM.equals(type) ? name : name + "." + extension;
    }

    private static long copy(ContentResolver resolver, Uri uri, File target, byte[] buffer, long remaining)
            throws ImportError, IOException {
        InputStream source;
        try {
            source = resolver.openInputStream(uri);
        } catch (FileNotFoundException error) {
            throw new ImportError("无法打开分享的照片，请从相册重新分享。");
        }
        if (source == null) throw new ImportError("无法打开分享的照片，请从相册重新分享。");
        try (InputStream input = source; FileOutputStream output = new FileOutputStream(target)) {
            long size = 0;
            int read;
            while ((read = input.read(buffer)) != -1) {
                size += read;
                if (size > MAX_BYTES) throw new ImportError("单张照片不能超过 256 MiB。");
                if (size > remaining) throw new ImportError("本次分享超过 8 GiB，请分批分享。");
                output.write(buffer, 0, read);
            }
            if (size == 0) throw new ImportError("分享内容中包含空文件。");
            output.getFD().sync();
            return size;
        }
    }

    WebResourceResponse intercept(WebResourceRequest request) {
        String path = request.getUrl().getEncodedPath();
        if (path == null || request.isForMainFrame() || request.getUrl().getEncodedQuery() != null) return notFound();

        String method = request.getMethod();
        try {
            if (ROUTE.equals(path)) {
                if (!"GET".equals(method)) return methodNotAllowed("GET");
                return listBatches();
            }
            Matcher route = BATCH_ROUTE.matcher(path);
            if (!route.matches()) return notFound();
            String id = route.group(1);
            String operation = route.group(2);
            if ("complete".equals(operation)) {
                if (!"POST".equals(method)) return methodNotAllowed("POST");
                return complete(id);
            }
            if (!"GET".equals(method)) return methodNotAllowed("GET");
            return openFile(id, Integer.parseInt(operation));
        } catch (IOException | JSONException error) {
            return json(500, "Internal Server Error", "{\"error\":\"无法读取手机上的分享暂存。\"}");
        }
    }

    private WebResourceResponse listBatches() throws JSONException, IOException {
        JSONArray result = new JSONArray();
        synchronized (STORAGE) {
            File[] batches = directory.listFiles(file -> file.isDirectory() && BATCH_ID.matcher(file.getName()).matches());
            if (batches == null && directory.exists()) throw new IOException("Could not list share inbox");
            if (batches != null) {
                Arrays.sort(batches, Comparator.comparingLong(File::lastModified).thenComparing(File::getName));
                for (File batch : batches) result.put(readManifest(batch));
            }
        }
        return json(200, "OK", new JSONObject().put("batches", result).toString());
    }

    private WebResourceResponse openFile(String id, int index) throws IOException {
        synchronized (STORAGE) {
            File file = fileAt(new File(directory, id), index);
            if (!file.isFile()) return notFound();
            Map<String, String> headers = headers();
            headers.put("Content-Length", Long.toString(file.length()));
            headers.put("Content-Disposition", "attachment");
            return new WebResourceResponse(OCTET_STREAM, null, 200, "OK", headers, new FileInputStream(file));
        }
    }

    private WebResourceResponse complete(String id) throws IOException {
        File completed = new File(directory, COMPLETED + id);
        synchronized (STORAGE) {
            File batch = new File(directory, id);
            // Hide the whole batch before unlinking files so an interrupted cleanup can be retried.
            if (batch.exists() && !batch.renameTo(completed)) {
                throw new IOException("Could not acknowledge share batch");
            }
        }
        deleteBatch(completed);
        return json(200, "OK", "{\"ok\":true}");
    }

    private static File fileAt(File batch, int index) {
        return new File(batch, Integer.toString(index) + ".photo");
    }

    private static JSONObject readManifest(File batch) throws IOException, JSONException {
        try (InputStream input = new FileInputStream(new File(batch, MANIFEST))) {
            ByteArrayOutputStream content = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            int read;
            while ((read = input.read(buffer)) != -1) {
                if (content.size() + read > MAX_MANIFEST_BYTES) throw new IOException("Share manifest too large");
                content.write(buffer, 0, read);
            }
            return new JSONObject(new String(content.toByteArray(), StandardCharsets.UTF_8));
        }
    }

    private void cleanIncompleteBatches() {
        File[] leftovers = directory.listFiles();
        if (leftovers == null) return;
        for (File batch : leftovers) {
            String name = batch.getName();
            if ((name.startsWith(INCOMING) && BATCH_ID.matcher(name.substring(INCOMING.length())).matches())
                    || (name.startsWith(COMPLETED) && BATCH_ID.matcher(name.substring(COMPLETED.length())).matches())) {
                deleteBatch(batch);
            }
        }
    }

    private static void deleteBatch(File batch) {
        File[] files = batch.listFiles();
        if (files != null) {
            for (File file : files) file.delete();
        }
        batch.delete();
    }

    private static Map<String, String> headers() {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("X-Content-Type-Options", "nosniff");
        headers.put("Cross-Origin-Resource-Policy", "same-origin");
        return headers;
    }

    private static WebResourceResponse json(int status, String reason, String body) {
        return json(status, reason, body, headers());
    }

    private static WebResourceResponse json(int status, String reason, String body, Map<String, String> headers) {
        InputStream data = new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8));
        return new WebResourceResponse("application/json", "UTF-8", status, reason, headers, data);
    }

    private static WebResourceResponse notFound() {
        return json(404, "Not Found", "{}");
    }

    private static WebResourceResponse methodNotAllowed(String allowed) {
        Map<String, String> headers = headers();
        headers.put("Allow", allowed);
        return json(405, "Method Not Allowed", "{}", headers);
    }

    private static final class ImportError extends Exception {
        ImportError(String message) {
            super(message);
        }
    }
}
