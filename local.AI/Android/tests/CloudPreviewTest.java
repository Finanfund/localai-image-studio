package app.localai.android;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;

// Host-side checks with the fixture classes and SDK android.jar on the classpath.
public final class CloudPreviewTest {
    private static void check(boolean condition, String name) {
        if (!condition) throw new AssertionError(name);
    }

    private static void rejectedSize(int width, int height, boolean camera) {
        try {
            PreviewBitmap.sampleSize(width, height, 16L << 20, camera);
            throw new AssertionError("Unexpected preview size");
        } catch (IllegalArgumentException expected) {
            // Rejected before bitmap allocation.
        }
    }

    private static void thumbnailPacks(String id) {
        String[] ids = new String[32];
        for (int i = 0; i < ids.length; i++) ids[i] = String.format("%032x", i);
        String query = "ids=" + String.join(",", ids);
        List<String> paths = PreviewMedia.cloudThumbnailPaths(query);
        check(paths.size() == 32 && paths.get(31).equals("/api/cloud/" + ids[31] + "/thumb"), "ordered 32");
        check(PreviewMedia.cloudThumbnailPaths("ids=" + id).size() == 1, "singleton");
        for (String invalid : new String[]{null, "", "ids=", query + "," + id, "ids=" + id + "," + id,
                "ids=" + id + ",", "ids=" + id.toUpperCase(), "ids=" + id + "&ids=" + ids[0],
                "ids=../" + id, "ids=" + id + "%2C" + ids[0], "ids=" + id + "/image"}) {
            check(PreviewMedia.cloudThumbnailPaths(invalid) == null, "invalid query " + invalid);
        }
        byte[] sample = "RIFF0123WEBPfoo".getBytes(StandardCharsets.US_ASCII);
        byte[] jpeg = {(byte) 0xff, (byte) 0xd8, (byte) 0xff, (byte) 0xe1, 0, 2, (byte) 0xff, (byte) 0xd9};
        check("image/webp".equals(ThumbnailPack.imageType(sample, false)), "project WebP");
        check(ThumbnailPack.imageType(jpeg, false) == null, "project rejects JPEG");
        check("image/jpeg".equals(ThumbnailPack.imageType(jpeg, true)), "cloud JPEG");
        for (int i : new int[]{0, 1, 2, jpeg.length - 2, jpeg.length - 1}) {
            byte[] bad = jpeg.clone();
            bad[i] = 0;
            check(!ThumbnailPack.cloudFrame(bad), "damaged JPEG signature");
        }
        byte[][] mixed = {null, sample, new byte[16], jpeg};
        ByteBuffer body = ByteBuffer.wrap(ThumbnailPack.encode(mixed));
        for (int i = 0; i < mixed.length; i++) {
            int length = body.getInt();
            if (i % 2 == 0) check(length == 0, "missing or invalid frame");
            else {
                byte[] decoded = new byte[length];
                body.get(decoded);
                check(Arrays.equals(decoded, mixed[i]), "intact thumbnail");
            }
        }
        check(!body.hasRemaining(), "no trailing bytes");
        byte[][] large = new byte[32][];
        Arrays.fill(large, Arrays.copyOf(sample, ThumbnailPack.MAX_IMAGE));
        body = ByteBuffer.wrap(ThumbnailPack.encode(large));
        check(body.remaining() <= ThumbnailPack.MAX_BYTES, "pack limit");
        for (int i = 0; i < large.length; i++) {
            int length = body.getInt();
            check(length == (i < 15 ? ThumbnailPack.MAX_IMAGE : 0), "overflow preserves positions");
            body.position(body.position() + length);
        }
        check(!body.hasRemaining(), "bounded complete frames");
    }

    private static void importedPhoto(String id) throws Exception {
        String project = "1".repeat(32), asset = "2".repeat(32);
        String root = LoopbackTransport.SERVER_URL;
        String base = "/api/projects/" + project + "/assets/" + asset;
        String imported = base + "/cloud/" + id;
        String direct = root + "api/cloud/" + id;
        String other = imported.replace(project, "3".repeat(32)).replace(asset, "4".repeat(32));
        String preview = PreviewMedia.nativeUrl(imported + "/preview");
        String second = PreviewMedia.nativeUrl(other + "/preview");
        check(preview.equals(root + imported.substring(1) + "/preview"), "use project route on miss");
        check(!PreviewMedia.cloud(preview), "project controls remain available");
        check(PreviewMedia.cameraOriginal(preview).equals(root + imported.substring(1) + "/image"), "zoom via project JPEG");
        check(PreviewMedia.cameraOriginal(direct + "/preview").equals(direct + "/image"), "cloud zoom");
        check(PreviewMedia.downloadUrl(base + "/image").equals(root + base.substring(1) + "/image"), "project download");
        check(PreviewMedia.downloadUrl(imported + "/image") == null, "alias is not a download");
        check(PreviewMedia.nativeUrl(imported + "/image") == null, "native entry requires preview");
        String output = PreviewMedia.nativeUrl("/api/projects/" + project + "/versions/" + asset + "/outputs/0");
        var item = new NativePreviewDialog.Item("", List.of(output), null, "", "", null, "compare", null, false);
        check(item.acceptsPrimary(preview) && !item.acceptsPrimary(second), "same-project comparison only");
        var disk = PreviewMedia.class.getDeclaredMethod("key", String.class, String.class);
        var frame = PreviewMedia.class.getDeclaredMethod("bitmapKey", String.class, String.class, boolean.class);
        disk.setAccessible(true);
        frame.setAccessible(true);
        var diskKeys = new java.util.HashSet<>();
        var frameKeys = new java.util.HashSet<>();
        for (String variant : List.of("/preview", "/image", "/thumb")) {
            String url = root + imported.substring(1) + variant;
            String canonical = direct + variant;
            check(PreviewMedia.cacheUrl(url).equals(canonical), "same canonical " + variant);
            check(PreviewMedia.cacheUrl(root + other.substring(1) + variant).equals(canonical), "cross-project reuse");
            for (String token : List.of("first", "second")) {
                Object stored = disk.invoke(null, url, token);
                check(stored.equals(disk.invoke(null, canonical, token)) && diskKeys.add(stored), "disk partition");
                for (boolean hardware : new boolean[]{false, true}) {
                    Object decoded = frame.invoke(null, url, token, hardware);
                    check(decoded.equals(frame.invoke(null, canonical, token, hardware)) && frameKeys.add(decoded),
                            "canvas, variant and login partition");
                }
            }
        }
        for (String invalid : List.of(imported + "/preview?x", imported + "/preview#x", imported + "/preview/",
                imported + "/heic", imported + "/thumb/preview", imported.replace(id, id.toUpperCase()) + "/preview",
                imported.replace(asset, asset.substring(1)) + "/preview", imported.replace(project, project + "0") + "/preview",
                imported.replace("/cloud/", "/cloud%2F") + "/preview", imported.replace(asset, "../" + asset) + "/preview",
                imported.replace("/assets/", "/versions/") + "/preview", "/api/cloud/" + id + "/preview")) {
            check(PreviewMedia.nativeUrl(invalid) == null, "reject native " + invalid);
            String url = root + invalid.substring(1);
            check(PreviewMedia.cacheUrl(url).equals(url), "no alias for " + invalid);
        }
        for (String unrelated : List.of("https://example.invalid" + imported + "/preview", root + base.substring(1) + "/image",
                root + base.substring(1) + "/heic", output, root + "api/recycle-bin/" + project + "/media/1/image")) {
            check(PreviewMedia.cacheUrl(unrelated).equals(unrelated) && PreviewMedia.cameraOriginal(unrelated) == null,
                    "unrelated source unchanged");
        }
    }

    public static void main(String[] args) throws Exception {
        String id = "0123456789abcdef".repeat(2);
        thumbnailPacks(id);
        importedPhoto(id);
        String base = "/api/cloud/" + id;
        String path = base + "/image";
        String url = PreviewMedia.cloudImageUrl(path);
        String preview = PreviewMedia.cloudPreviewUrl(base + "/preview");
        check(preview.equals(LoopbackTransport.SERVER_URL + base.substring(1) + "/preview")
                && PreviewMedia.cloud(preview), "independent preview cache key");
        check(PreviewMedia.cloudImageUrl(base + "/preview") == null, "preview cannot replace original");
        check(PreviewMedia.cloudPreviewUrl(path) == null, "original cannot become preview");
        check(url.equals(LoopbackTransport.SERVER_URL + path.substring(1)) && PreviewMedia.cloud(url), "original");
        check(PreviewMedia.nativeUrl(path) == null, "cloud photos cannot be used as comparison sources");
        for (String invalid : new String[]{base + "/thumb", base + "/heic", base + "/download",
                path + "?id=1", path + "#x", path.replace(id, id.toUpperCase()), path.replace(id, id + "0"),
                path.replace(id, id.substring(1)), path.replace(id, "../" + id), path.replace(id, "%2F" + id),
                "https://invalid.example" + path, "/api/projects/" + id + "/assets/" + id + "/image"}) {
            check(PreviewMedia.cloudImageUrl(invalid) == null, invalid);
            check(PreviewMedia.cloudPreviewUrl(invalid.replace("/image", "/preview")) == null, invalid);
        }
        long low = 16L << 20, high = 48L << 20;
        check(PreviewBitmap.sampleSize(4032, 3024, low, true) == 1, "ordinary camera photo");
        check(PreviewBitmap.sampleSize(6000, 4000, high, true) == 1, "high-memory full frame");
        check(PreviewBitmap.sampleSize(6000, 4000, low, true) == 2, "low-memory sampling");
        check(PreviewBitmap.sampleSize(4000, 6000, low, true) == 2, "rotated JPEG");
        check(PreviewBitmap.sampleSize(24000, 3000, high, true) == 4, "panorama");
        check(PreviewBitmap.sampleSize(17304, 11536, low, true) == 4, "large camera frame");
        check(PreviewBitmap.sampleSize(8193, 8193, low, true) == 4, "round up odd sides");
        check(PreviewBitmap.sampleSize(8192, 4096, high, false) == 1, "project remains full resolution");
        rejectedSize(6000, 4000, false);
        rejectedSize(0, 1000, true);
        rejectedSize(65536, 1000, true);
        System.out.println("Cloud preview paths, import aliases, cache identity, comparison, batch framing and sampling checks passed");
    }
}
