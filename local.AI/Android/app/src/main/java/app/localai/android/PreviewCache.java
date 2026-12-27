package app.localai.android;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.file.Files;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

/** Stores original response bytes. Partially read responses never become cache entries. */
final class PreviewCache {
    record Image(String mime, long length, InputStream stream, FileInputStream file) {
        Image(String mime, long length, InputStream stream) {
            this(mime, length, stream, null);
        }
    }
    private record Entry(File file, long size, long touchedAt) {}
    private record Pending(String key, File file, long size, DataOutputStream output) {}

    private static final String ENTRY = ".preview";
    private static final String PART = ".part";
    private static final String SCRATCH = ".decode";
    private static final long TOUCH_INTERVAL_MS = 60 * 60 * 1000L;
    private final File directory;
    private long limit;
    private final Map<String, Entry> entries = new LinkedHashMap<>(16, 0.75f, true);
    private final Map<String, Pending> writing = new LinkedHashMap<>();
    // Deleted URLs are immutable. Only those keys lose the right to publish late responses.
    private final Set<String> retired = new HashSet<>();
    private long used;
    private volatile long generation;
    private boolean initialized;
    private boolean recoveredScratch;

    PreviewCache(File directory, long limit) {
        this.directory = directory;
        this.limit = capacity(limit);
    }

    private static long capacity(long limit) {
        if (limit < 0) throw new IllegalArgumentException("Invalid image cache limit");
        return limit == 0 ? Long.MAX_VALUE : limit;
    }

    synchronized Image open(String key) {
        if (retired.contains(key)) return null;
        initialize();
        Entry entry = entries.get(key);
        if (entry == null) return null;
        File file = entry.file();
        DataInputStream input = null;
        try {
            FileInputStream raw = new FileInputStream(file);
            input = new DataInputStream(new BufferedInputStream(raw));
            String mime = input.readUTF();
            long length = input.readLong();
            if (length <= 0 || length != file.length() - headerSize(mime) || !mime.startsWith("image/")) {
                throw new IOException("Invalid cache entry");
            }
            // The access-ordered map tracks every hit. Only restart recovery needs disk timestamps.
            long now = System.currentTimeMillis();
            if (now < entry.touchedAt() || now - entry.touchedAt() >= TOUCH_INTERVAL_MS) {
                file.setLastModified(now);
                entries.put(key, new Entry(file, entry.size(), now));
            }
            return new Image(mime, length, input, raw);
        } catch (IOException error) {
            try {
                if (input != null) input.close();
            } catch (IOException ignored) {
            }
            forget(key, entry);
            return null;
        }
    }

    long generation() {
        return generation;
    }

    synchronized boolean retired(String key) {
        return retired.contains(key);
    }

    synchronized boolean missing(String key) {
        initialize();
        return !retired.contains(key) && !entries.containsKey(key) && !writing.containsKey(key);
    }

    synchronized boolean contains(String key) {
        initialize();
        return !retired.contains(key) && entries.containsKey(key);
    }

    synchronized boolean evict(String key) {
        initialize();
        retired.add(key);
        Pending pending = writing.get(key);
        if (pending != null) finish(pending, false);
        Entry entry = entries.get(key);
        return entry == null || forget(key, entry);
    }

    synchronized long bytes() throws IOException {
        initialize();
        return bytesOnDisk();
    }

    synchronized long limit() {
        return limit == Long.MAX_VALUE ? 0 : limit;
    }

    synchronized long resize(long newLimit) throws IOException {
        if (newLimit == limit()) return bytes();
        long previous = limit;
        limit = capacity(newLimit);
        try {
            initialize();
            // Reservations count at their final size. Drop oversized or excess
            // copies without interrupting delivery of the source streams.
            long reserved = 0;
            for (Pending pending : new ArrayList<>(writing.values())) {
                if (pending.size() > limit - reserved) finish(pending, false);
                else reserved += pending.size();
            }
            if (!makeRoom(0)) throw new IOException("Could not trim image cache");
            long bytes = bytesOnDisk();
            if (bytes > limit) throw new IOException("Image cache remains over limit");
            return bytes;
        } catch (IOException error) {
            limit = previous;
            throw error;
        }
    }

    synchronized long clear() throws IOException {
        // Requests already in flight may finish displaying, but must not republish bytes.
        generation++;
        for (Pending pending : writing.values()) closeOutput(pending);
        writing.clear();
        entries.clear();
        used = 0;
        initialized = false;
        for (File file : cacheFiles()) file.delete();
        return bytesOnDisk();
    }

    private long bytesOnDisk() throws IOException {
        long size = 0;
        for (File file : cacheFiles()) size += file.length();
        return size;
    }

    private File[] cacheFiles() throws IOException {
        File[] files = directory.listFiles(file -> (file.getName().endsWith(ENTRY)
                || file.getName().endsWith(PART)) && file.isFile());
        if (files != null) return files;
        if (!directory.exists()) return new File[0];
        throw new IOException("Could not list the image cache");
    }

    InputStream copyWhileReading(long generation, String key, String mime, long length, InputStream source) {
        Pending pending = reserve(generation, key, mime, length);
        return pending == null ? source : new CacheStream(source, pending, length);
    }

    // Keep large camera files out of the Java heap. A hot disk entry can
    // be mapped directly, excluding the cache header. A cold transfer uses
    // one reserved cache file, or temporary space if the limit is too small.
    ByteBuffer mapJpeg(long generation, String key, Image image) throws IOException {
        try (InputStream source = image.stream()) {
            if (!"image/jpeg".equals(image.mime()) || image.length() <= 0 || image.length() > (128L << 20))
                throw new IOException("Invalid camera JPEG");
            long header = headerSize(image.mime());
            if (image.file() != null) {
                return image.file().getChannel().map(FileChannel.MapMode.READ_ONLY, header, image.length());
            }
            Pending pending = reserve(generation, key, image.mime(), image.length());
            File scratch = null;
            try {
                if (pending == null) {
                    scratch = scratchFile();
                }
                File file = pending != null ? pending.file() : scratch;
                try (var output = pending != null ? pending.output() : new FileOutputStream(file)) {
                    byte[] buffer = new byte[128 * 1024];
                    for (long remaining = image.length(); remaining > 0;) {
                        if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
                        int n = source.read(buffer, 0, (int) Math.min(buffer.length, remaining));
                        if (n <= 0) throw new IOException("Incomplete camera JPEG");
                        output.write(buffer, 0, n);
                        remaining -= n;
                    }
                }
                try (FileInputStream raw = pending == null ? new FileInputStream(file) : publishForDecode(pending)) {
                    return raw.getChannel().map(FileChannel.MapMode.READ_ONLY, pending != null ? header : 0, image.length());
                }
            } finally {
                if (pending != null) finish(pending, false);
                // Android keeps an existing mapping valid after unlink.
                if (scratch != null) scratch.delete();
            }
        }
    }

    private synchronized FileInputStream publishForDecode(Pending pending) throws IOException {
        if (writing.get(pending.key()) != pending) throw new IOException("Preview reservation expired");
        finish(pending, true);
        Entry entry = entries.get(pending.key());
        if (entry == null) throw new IOException("Could not persist camera preview");
        return new FileInputStream(entry.file());
    }

    private synchronized File scratchFile() throws IOException {
        initialize();
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("No preview directory");
        return File.createTempFile("image-", SCRATCH, directory);
    }

    void store(long generation, String key, String mime, byte[] bytes) {
        Pending pending = reserve(generation, key, mime, bytes.length);
        if (pending == null) return;
        boolean complete = false;
        try {
            pending.output().write(bytes);
            complete = true;
        } catch (IOException ignored) {
        } finally {
            finish(pending, complete);
        }
    }

    private void initialize() {
        if (initialized) return;
        initialized = true;
        // A process death can leave a temporary decoder file. Reclaim those
        // only at startup, never a live reader after a cache clear.
        boolean recover = !recoveredScratch;
        recoveredScratch = true;
        File[] files = directory.listFiles();
        if (files == null) return;
        // Snapshot metadata once per file. Sorting must not perform filesystem calls.
        ArrayList<Entry> recovered = new ArrayList<>(files.length);
        for (File file : files) {
            String name = file.getName();
            if (name.endsWith(ENTRY)) {
                try {
                    BasicFileAttributes attrs = Files.readAttributes(file.toPath(), BasicFileAttributes.class);
                    if (attrs.isRegularFile()) {
                        recovered.add(new Entry(file, attrs.size(), attrs.lastModifiedTime().toMillis()));
                    }
                } catch (IOException ignored) {
                    // Android may purge cache files while the directory is being scanned.
                }
            } else if ((name.endsWith(PART) || recover && name.endsWith(SCRATCH)) && file.isFile()) {
                file.delete();
            }
        }
        recovered.sort(Comparator.comparingLong(Entry::touchedAt));
        for (Entry entry : recovered) {
            String name = entry.file().getName();
            entries.put(name.substring(0, name.length() - ENTRY.length()), entry);
            used += entry.size();
        }
        makeRoom(0);
    }

    // MIME values are ASCII image media types, so writeUTF uses one byte per character.
    private static long headerSize(String mime) {
        return 2L + mime.length() + Long.BYTES;
    }

    private synchronized Pending reserve(long generation, String key, String mime, long length) {
        if (generation != this.generation || retired.contains(key) || length <= 0 || length > limit - headerSize(mime)) return null;
        long size = length + headerSize(mime);
        initialize();
        if (entries.containsKey(key) || writing.containsKey(key) || !makeRoom(size)) return null;
        if (!directory.isDirectory() && !directory.mkdirs()) return null;
        File temp = null;
        DataOutputStream output = null;
        try {
            temp = File.createTempFile("image-", PART, directory);
            output = new DataOutputStream(new BufferedOutputStream(new FileOutputStream(temp)));
            output.writeUTF(mime);
            output.writeLong(length);
            used += size;
            Pending pending = new Pending(key, temp, size, output);
            writing.put(key, pending);
            return pending;
        } catch (IOException error) {
            try {
                if (output != null) output.close();
            } catch (IOException ignored) {
            }
            if (temp != null) temp.delete();
            return null;
        }
    }

    private boolean makeRoom(long size) {
        while (used > limit - size && !entries.isEmpty()) {
            var oldest = entries.entrySet().iterator().next();
            if (!forget(oldest.getKey(), oldest.getValue())) return false;
        }
        return used <= limit - size;
    }

    private boolean forget(String key, Entry entry) {
        File file = entry.file();
        if (file.exists() && !file.delete()) return false;
        entries.remove(key);
        used -= entry.size();
        return true;
    }

    private synchronized void finish(Pending pending, boolean complete) {
        if (writing.get(pending.key()) != pending) return;
        boolean closed = closeOutput(pending);
        writing.remove(pending.key());
        File target = new File(directory, pending.key() + ENTRY);
        if (complete && closed && pending.file().length() == pending.size() && pending.file().renameTo(target)) {
            // The final write already supplied an mtime, which rename preserves.
            entries.put(pending.key(), new Entry(target, pending.size(), System.currentTimeMillis()));
        } else {
            pending.file().delete();
            used -= pending.size();
        }
    }

    private static boolean closeOutput(Pending pending) {
        try {
            pending.output().close();
            return true;
        } catch (IOException error) {
            return false;
        }
    }

    private final class CacheStream extends InputStream {
        private final InputStream source;
        private Pending pending;
        private long remaining;

        CacheStream(InputStream source, Pending pending, long length) {
            this.source = source;
            this.pending = pending;
            remaining = length;
        }

        @Override
        public int read() throws IOException {
            byte[] one = new byte[1];
            return read(one, 0, 1) < 0 ? -1 : one[0] & 0xff;
        }

        @Override
        public int read(byte[] buffer, int offset, int length) throws IOException {
            try {
                int count = source.read(buffer, offset, length);
                if (pending != null) {
                    if (count < 0 || count > remaining) {
                        publish(false);
                    } else {
                        try {
                            pending.output().write(buffer, offset, count);
                            remaining -= count;
                            if (remaining == 0) publish(true);
                        } catch (IOException error) {
                            publish(false);
                        }
                    }
                }
                return count;
            } catch (IOException error) {
                publish(false);
                throw error;
            }
        }

        private void publish(boolean complete) {
            if (pending == null) return;
            finish(pending, complete);
            pending = null;
        }

        @Override
        public int available() throws IOException {
            return source.available();
        }

        @Override
        public void close() throws IOException {
            try {
                source.close();
            } finally {
                publish(false);
            }
        }
    }
}
