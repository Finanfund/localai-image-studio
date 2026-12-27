package app.localai.android;

import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;

/** Optional offline labels, installed separately from the APK by the owner.
 * A label never grants access to a photo or establishes pixel identity. */
final class PhoneLabels {
    private static final int RECORD = 18;
    private static final PhoneLabels EMPTY = new PhoneLabels(new byte[0], new String[0]);
    private final byte[] records;
    private final String[] names;

    private PhoneLabels(byte[] records, String[] names) {
        this.records = records;
        this.names = names;
    }

    static long version(File file) {
        return file == null ? 0 : file.lastModified() ^ (file.length() << 32);
    }

    static PhoneLabels open(File file) {
        if (file == null || !file.isFile() || file.length() > (10L << 20)) return EMPTY;
        try (DataInputStream in = new DataInputStream(new java.io.BufferedInputStream(new FileInputStream(file)))) {
            if (in.readInt() != 0x4c504d31) return EMPTY;
            int count = in.readInt(), labels = in.readUnsignedShort();
            if (count <= 0 || count > 500000 || labels == 0 || labels > 8192) return EMPTY;
            String[] names = new String[labels];
            for (int i = 0; i < labels; i++) {
                int size = in.readUnsignedShort();
                if (size == 0 || size > 384) return EMPTY;
                byte[] bytes = new byte[size];
                in.readFully(bytes);
                names[i] = new String(bytes, StandardCharsets.UTF_8);
                if (names[i].length() > 128 || names[i].chars().anyMatch(Character::isISOControl)) return EMPTY;
            }
            byte[] records = new byte[count * RECORD];
            in.readFully(records);
            if (in.read() != -1) return EMPTY;
            for (int off = 0; off < records.length; off += RECORD) {
                if (label(records, off) >= names.length
                        || off > 0 && compare(records, off - RECORD, records, off) >= 0) return EMPTY;
            }
            return new PhoneLabels(records, names);
        } catch (IOException | SecurityException invalid) {
            return EMPTY;
        }
    }

    static MessageDigest digester() {
        try { return MessageDigest.getInstance("SHA-256"); }
        catch (NoSuchAlgorithmException impossible) { throw new AssertionError(impossible); }
    }

    static byte[] key(MessageDigest hash, String name, long size) {
        return hash.digest((name.toLowerCase(Locale.ROOT) + "\n" + size).getBytes(StandardCharsets.UTF_8));
    }

    private static int label(byte[] data, int offset) {
        return (data[offset + 16] & 255) * 256 + (data[offset + 17] & 255);
    }

    private static int compare(byte[] a, int i, byte[] b, int j) {
        for (int k = 0; k < 16; k++) {
            int delta = (a[i + k] & 255) - (b[j + k] & 255);
            if (delta != 0) return delta;
        }
        return 0;
    }

    boolean empty() { return records.length == 0; }

    String get(byte[] key) {
        if (key == null) return null;
        int lo = 0, hi = records.length / RECORD - 1;
        while (lo <= hi) {
            int mid = (lo + hi) >>> 1, offset = mid * RECORD;
            int difference = compare(key, 0, records, offset);
            if (difference == 0) return names[label(records, offset)];
            if (difference < 0) hi = mid - 1;
            else lo = mid + 1;
        }
        return null;
    }
}
