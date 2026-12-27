package app.localai.android;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;

// Pure JVM test. All files belong to a fresh temporary directory.
public final class PreviewCacheIsolationTest {
    private static void check(boolean condition, String name) {
        if (!condition) throw new AssertionError(name);
    }

    private static byte[] read(PreviewCache store, String key) throws Exception {
        var image = store.open(key);
        if (image == null) return null;
        try (InputStream stream = image.stream()) {
            return stream.readAllBytes();
        }
    }

    public static void main(String[] args) throws Exception {
        Path root = Files.createTempDirectory("localai-cache-test-").toRealPath();
        Path projectDir = root.resolve("image-previews"), cloudDir = root.resolve("cloud-previews");
        PreviewCache project = new PreviewCache(projectDir.toFile(), 1024);
        PreviewCache cloud = new PreviewCache(cloudDir.toFile(), 1L << 30);
        String key = "a".repeat(64), second = "b".repeat(64), mime = "image/webp";
        byte[] original = new byte[80], photo = new byte[120];
        try {
            Files.createDirectories(cloudDir);
            Path orphan = Files.write(cloudDir.resolve("image-fixture.decode"), photo);
            check(cloud.bytes() == 0 && !Files.exists(orphan), "recover abandoned temporary file");
            try {
                cloud.mapJpeg(0, key, new PreviewCache.Image("image/jpeg", 119197039, new ByteArrayInputStream(photo)));
                throw new AssertionError("truncated JPEG accepted");
            } catch (IOException expected) {
                check(cloud.bytes() == 0 && cloud.missing(key), "truncated original not cached");
            }
            try {
                Thread.currentThread().interrupt();
                cloud.mapJpeg(0, key, new PreviewCache.Image("image/jpeg", 119197039, new ByteArrayInputStream(photo)));
                throw new AssertionError("interrupted transfer accepted");
            } catch (InterruptedIOException expected) {
                check(Thread.interrupted() && cloud.bytes() == 0 && cloud.missing(key), "canceled transfer released");
            }
            project.store(0, key, mime, original);
            check(cloud.open(key) == null, "never reuse the legacy mixed directory for cloud");
            cloud.store(0, key, mime, photo);
            check(Arrays.equals(original, read(project, key)) && Arrays.equals(photo, read(cloud, key)), "key isolation");
            long projectBytes = project.bytes();
            check(cloud.resize(100) == 0 && project.bytes() == projectBytes && project.limit() == 1024, "cloud trim");
            cloud.resize(0);
            check(cloud.limit() == 0, "unlimited");
            long beforeClear = cloud.generation();
            try (InputStream stream = cloud.copyWhileReading(beforeClear, key, mime, photo.length, new ByteArrayInputStream(photo))) {
                check(stream.readNBytes(4).length == 4, "partial transfer");
                check(cloud.clear() == 0, "cloud clear");
                check(stream.readAllBytes().length == photo.length - 4, "reader survives clear");
            }
            cloud.store(beforeClear, key, mime, original);
            check(cloud.bytes() == 0 && project.bytes() == projectBytes, "late cloud write rejected");
            cloud.store(cloud.generation(), key, mime, photo);
            long cloudBytes = cloud.bytes();
            check(project.evict(key) && cloud.bytes() == cloudBytes && !cloud.retired(key), "retirement isolation");
            project.store(0, second, mime, original);
            check(project.clear() == 0 && cloud.bytes() == cloudBytes, "project clear");
            project.store(0, second, mime, original);
            check(project.bytes() == 0, "late project write rejected");
            check(Arrays.equals(photo, read(new PreviewCache(cloudDir.toFile(), 0), key)), "cloud survives restart");
            System.out.println("Preview cache isolation, trim, generation and restart checks passed");
        } finally {
            project.clear();
            cloud.clear();
            Files.deleteIfExists(projectDir);
            Files.deleteIfExists(cloudDir);
            Files.delete(root);
        }
    }
}
