package app.localai.android;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.webkit.URLUtil;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class MediaDownload {
    private static final ExecutorService DOWNLOADS = Executors.newSingleThreadExecutor();
    private static final String ALBUM = "LocalAI";

    private MediaDownload() {
    }

    static void enqueue(Context context, String url, String userAgent, String cookie, String disposition) {
        DOWNLOADS.execute(() -> {
            int result;
            try {
                result = save(context, url, userAgent, cookie, disposition);
            } catch (IOException | RuntimeException e) {
                result = R.string.download_error;
            }
            int message = result;
            new Handler(Looper.getMainLooper()).post(
                    () -> Toast.makeText(context, message, Toast.LENGTH_SHORT).show());
        });
    }

    private static int save(Context context, String url, String userAgent, String cookie, String disposition)
            throws IOException {
        HttpURLConnection connection = LoopbackTransport.openConnection(url, cookie);
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(12_000);
            connection.setReadTimeout(30_000);
            if (userAgent != null && !userAgent.isEmpty()) {
                connection.setRequestProperty("User-Agent", userAgent);
            }
            if (connection.getResponseCode() != HttpURLConnection.HTTP_OK) {
                throw new IOException("Media request failed");
            }

            String contentType = connection.getContentType();
            String mime = contentType == null ? "" : contentType.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
            boolean video = mime.startsWith("video/");
            if (!video && !mime.startsWith("image/")) {
                throw new IOException("Media request returned a non-media response");
            }
            String serverDisposition = connection.getHeaderField("Content-Disposition");
            // The cloud response advertises an opaque ID. The native viewer
            // already supplied the sanitized camera filename from the index.
            if (PreviewMedia.cloud(url) && disposition != null && !disposition.isEmpty()) serverDisposition = disposition;
            String name = URLUtil.guessFileName(url, serverDisposition == null ? disposition : serverDisposition, mime)
                    .replaceAll("[\\\\/\\p{Cntrl}]", "_");
            String directory = video ? Environment.DIRECTORY_MOVIES : Environment.DIRECTORY_PICTURES;
            try (InputStream source = connection.getInputStream()) {
                if (Build.VERSION.SDK_INT >= 29) {
                    Uri collection = video
                            ? MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                            : MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
                    saveInMediaStore(context.getContentResolver(), source, collection, directory, name, mime);
                } else {
                    saveInLegacyAlbum(context, source, directory, name, mime);
                }
            }
            return video ? R.string.video_saved : R.string.image_saved;
        } finally {
            connection.disconnect();
        }
    }

    private static void saveInMediaStore(ContentResolver resolver, InputStream source, Uri collection,
            String directory, String name, String mime) throws IOException {
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, directory + "/" + ALBUM);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri item = resolver.insert(collection, values);
        if (item == null) {
            throw new IOException("Could not create media entry");
        }
        boolean saved = false;
        try {
            try (OutputStream destination = resolver.openOutputStream(item)) {
                copy(source, destination);
            }
            values.clear();
            values.put(MediaStore.MediaColumns.IS_PENDING, 0);
            if (resolver.update(item, values, null, null) != 1) {
                throw new IOException("Could not publish media entry");
            }
            saved = true;
        } finally {
            if (!saved) {
                resolver.delete(item, null, null);
            }
        }
    }

    private static void saveInLegacyAlbum(Context context, InputStream source, String directory, String name,
            String mime) throws IOException {
        File album = new File(Environment.getExternalStoragePublicDirectory(directory), ALBUM);
        if (!album.isDirectory() && !album.mkdirs()) {
            throw new IOException("Could not create LocalAI album");
        }
        int extensionStart = name.lastIndexOf('.');
        String base = extensionStart > 0 ? name.substring(0, extensionStart) : name;
        String extension = extensionStart > 0 ? name.substring(extensionStart) : "";
        File file = new File(album, name);
        for (int copy = 1; !file.createNewFile(); copy++) {
            file = new File(album, base + " (" + copy + ")" + extension);
        }
        boolean saved = false;
        try {
            try (OutputStream destination = new FileOutputStream(file)) {
                copy(source, destination);
            }
            saved = true;
        } finally {
            if (!saved) {
                file.delete();
            }
        }
        MediaScannerConnection.scanFile(context, new String[]{file.getAbsolutePath()}, new String[]{mime}, null);
    }

    private static void copy(InputStream source, OutputStream destination) throws IOException {
        if (destination == null) {
            throw new IOException("Could not open media destination");
        }
        byte[] buffer = new byte[32 * 1024];
        int count = source.read(buffer);
        if (count == -1) {
            throw new IOException("Empty media response");
        }
        while (count != -1) {
            destination.write(buffer, 0, count);
            count = source.read(buffer);
        }
    }
}
