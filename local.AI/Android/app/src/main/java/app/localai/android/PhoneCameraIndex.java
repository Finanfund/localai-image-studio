package app.localai.android;

import android.content.ContentUris;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteException;
import android.database.sqlite.SQLiteStatement;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.provider.MediaStore;

import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.BooleanSupplier;
import java.util.regex.Pattern;

/** Only external MediaStore row IDs, file versions and camera labels persist across sessions. */
final class PhoneCameraIndex {
    record Source(String id, long mediaId, long size, long modified) {
        Uri uri() {
            return ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, mediaId);
        }
    }

    private static final int MAX_FILES = 128;
    private static final long BATCH_MS = 800;
    private static final Pattern SPACE = Pattern.compile("[\\s\\p{Cntrl}]+");
    private final Context context;

    PhoneCameraIndex(Context context) {
        this.context = context.getApplicationContext();
    }

    private SQLiteDatabase open() {
        return context.openOrCreateDatabase("phone-cameras.db", Context.MODE_PRIVATE, null);
    }

    private static void ensureTable(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE IF NOT EXISTS cameras (media INTEGER PRIMARY KEY, " +
                "size INTEGER NOT NULL, modified INTEGER NOT NULL, camera TEXT NOT NULL)");
    }

    // One cursor over the private index. No file opens or individual queries per photo.
    synchronized Map<String, String> known(List<Source> sources) {
        Map<String, String> result = new HashMap<>();
        if (sources.isEmpty()) return result;
        try (SQLiteDatabase db = open()) {
            ensureTable(db);
            try (Cursor rows = db.rawQuery("SELECT media,size,modified,camera FROM cameras", null)) {
                if (!rows.moveToFirst()) return result;
                Map<Long, Source> current = new HashMap<>();
                for (Source source : sources) current.put(source.mediaId(), source);
                do {
                    Source source = current.get(rows.getLong(0));
                    if (source != null && source.size() == rows.getLong(1) && source.modified() == rows.getLong(2)) {
                        result.put(source.id(), canonical(rows.getString(3)));
                    }
                } while (rows.moveToNext());
            }
        } catch (SQLiteException ignored) {
            // An unavailable cache must not prevent publication of the photo catalog.
        }
        return result;
    }

    Map<String, String> scan(List<Source> pending, BooleanSupplier active) {
        long deadline = SystemClock.elapsedRealtime() + BATCH_MS;
        Map<String, String> result = new LinkedHashMap<>();
        List<Source> readable = new ArrayList<>();
        int count = 0;
        for (Source source : pending) {
            if (count >= MAX_FILES || (count > 0 && SystemClock.elapsedRealtime() >= deadline)) break;
            if (!active.getAsBoolean()) break;
            count++;
            String camera = "";
            try (ParcelFileDescriptor file = context.getContentResolver().openFileDescriptor(source.uri(), "r")) {
                if (file != null) {
                    ExifInterface exif = new ExifInterface(file.getFileDescriptor());
                    camera = cameraName(exif.getAttribute(ExifInterface.TAG_MAKE),
                            exif.getAttribute(ExifInterface.TAG_MODEL));
                    readable.add(source);
                }
            } catch (IOException | RuntimeException ignored) {
                // Advance past unreadable photos this time, but retry on a later catalog refresh.
            }
            result.put(source.id(), camera);
        }
        if (!readable.isEmpty()) save(readable, result);
        return result;
    }

    private synchronized void save(List<Source> readable, Map<String, String> result) {
        try (SQLiteDatabase db = open()) {
            ensureTable(db);
            db.beginTransaction();
            try (SQLiteStatement put = db.compileStatement(
                    "INSERT OR REPLACE INTO cameras(media,size,modified,camera) VALUES(?,?,?,?)")) {
                for (Source source : readable) {
                    put.bindLong(1, source.mediaId());
                    put.bindLong(2, source.size());
                    put.bindLong(3, source.modified());
                    put.bindString(4, result.get(source.id()));
                    put.executeInsert();
                }
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        } catch (SQLiteException ignored) {
            // The caller can still use this batch in memory.
        }
    }

    private static String clean(String value) {
        return value == null || value.length() > 128 ? "" : SPACE.matcher(value).replaceAll(" ").trim();
    }

    // Match the existing cloud album's camera_name in Web/cloud_library.py.
    static String cameraName(String make, String model) {
        make = clean(make);
        model = clean(model);
        if (model.isEmpty()) return "";
        if (model.equals("ILCE-7M3")) return "Sony α7 III";
        if (model.equals("ILCE-7R")) return "Sony α7R";
        if (model.equals("Digimax L50 / KENOX X1")) return "Samsung Digimax L50";
        if (model.startsWith("NIKON ")) return "Nikon " + model.substring(6);
        if (make.startsWith("OLYMPUS")) make = "Olympus";
        return canonical(model.regionMatches(true, 0, make, 0, make.length()) ? model : make + " " + model);
    }

    // Normalize after joining make/model: some exports exchanged those tags.
    // Apply to existing SQLite rows as well, without rereading each original.
    static String canonical(String label) {
        if (label == null) return "";
        return switch (label.trim().toLowerCase(Locale.ROOT)) {
            case "2605epn8ec (byron) xiaomi", "2605epn8ec (byron)", "2605epn8ec", "xiaomi 2605epn8ec",
                    "xiaomi 17 max", "xiaomi 17 max/2605epn8ec", "xiaomi 2605epn8ec (byron)" -> "Xiaomi 17 Max";
            case "samsung galaxy note7", "samsung note7" -> "Samsung Galaxy Note7";
            default -> label.regionMatches(true, 0, "samsung ", 0, 8) ? "Samsung " + label.substring(8) : label;
        };
    }
}
