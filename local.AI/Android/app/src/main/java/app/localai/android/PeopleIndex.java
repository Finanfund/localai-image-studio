package app.localai.android;

import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

/** Optional owner-provisioned LFP1 file. Only the catalog supplies phone handles. */
final class PeopleIndex {
    private static final int HEADER = 28, ROW = 30, LIMIT = 250_000;
    private static final PeopleIndex EMPTY = new PeopleIndex("", ByteBuffer.allocate(0), 0, false);
    final boolean partial;
    final String revision;
    private final ByteBuffer rows;
    private final int phoneStart;

    private PeopleIndex(String revision, ByteBuffer rows, int phoneStart, boolean partial) {
        this.partial = partial;
        this.revision = revision;
        this.rows = rows;
        this.phoneStart = phoneStart;
    }

    static PeopleIndex open(File file) {
        if (file == null) return EMPTY;
        try (FileInputStream input = new FileInputStream(file);
             DataInputStream in = new DataInputStream(input)) {
            int magic = in.readInt();
            if (magic != 0x4c465031 && magic != 0x4c465050) return EMPTY;
            byte[] revision = new byte[16];
            in.readFully(revision);
            int cloud = in.readInt(), phone = in.readInt();
            if (cloud < 0 || phone < 0 || cloud > LIMIT || phone > LIMIT) return EMPTY;
            int length = (cloud + phone) * ROW;
            if (input.getChannel().size() != HEADER + length) return EMPTY;
            byte[] bytes = new byte[length];
            in.readFully(bytes);
            if (in.read() != -1) return EMPTY;
            ByteBuffer rows = ByteBuffer.wrap(bytes);
            for (int i = 0; i < length; i += ROW) {
                if (rows.getInt(i + 16) <= 0 || u16(rows, i + 20) >= u16(rows, i + 24)
                        || u16(rows, i + 22) >= u16(rows, i + 26)) return EMPTY;
                if (i > 0 && i != cloud * ROW && compare(bytes, i - ROW, bytes, i) > 0) return EMPTY;
            }
            return new PeopleIndex(hex(revision, 0), rows, cloud * ROW, magic == 0x4c465050);
        } catch (IOException | SecurityException unavailable) {
            return EMPTY;
        }
    }

    private static int compare(byte[] a, int i, byte[] b, int j) {
        for (int k = 0; k < 16; k++) {
            int delta = (a[i + k] & 255) - (b[j + k] & 255);
            if (delta != 0) return delta;
        }
        return 0;
    }

    private static String hex(byte[] bytes, int offset) {
        char[] result = new char[32];
        for (int i = 0; i < 16; i++) {
            int value = bytes[offset + i] & 255;
            result[i * 2] = Character.forDigit(value >>> 4, 16);
            result[i * 2 + 1] = Character.forDigit(value & 15, 16);
        }
        return new String(result);
    }

    private static int u16(ByteBuffer rows, int i) { return rows.getShort(i) & 65535; }

    // One contiguous run per photo, without allocating a tree of faces for the whole library.
    interface Photos { void accept(String id, int start, int end) throws IOException; }

    int person(int row) { return rows.getInt(row * ROW + 16); }
    float value(int row, int field) { return u16(rows, row * ROW + 20 + field * 2) / 65535f; }

    private int emit(String id, int start, int limit, Photos photos) throws IOException {
        int end = start + ROW;
        while (end < limit && compare(rows.array(), start, rows.array(), end) == 0) end += ROW;
        photos.accept(id, start / ROW, end / ROW);
        return end;
    }

    void cloud(Photos photos) throws IOException {
        for (int i = 0; i < phoneStart; ) i = emit(hex(rows.array(), i), i, phoneStart, photos);
    }

    boolean hasPhone() { return phoneStart < rows.capacity(); }

    void phone(MessageDigest hash, String handle, long mediaId, long size, long modified, Photos photos)
            throws IOException {
        byte[] key = hash.digest((mediaId + "\n" + size + "\n" + modified).getBytes(StandardCharsets.US_ASCII));
        int lo = phoneStart / ROW, hi = rows.capacity() / ROW;
        while (lo < hi) {
            int mid = (lo + hi) >>> 1;
            if (compare(rows.array(), mid * ROW, key, 0) < 0) lo = mid + 1;
            else hi = mid;
        }
        int start = lo * ROW;
        if (start < rows.capacity() && compare(rows.array(), start, key, 0) == 0)
            emit(handle, start, rows.capacity(), photos);
    }
}
