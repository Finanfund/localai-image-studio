package app.localai.android;

import org.json.JSONArray;

import java.io.BufferedInputStream;
import java.io.DataInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;

/** Ordered thumbnails. Only cloud batches may also carry embedded camera JPEGs. */
final class ThumbnailPack {
    static final int MAX_ITEMS = 32;
    static final int MAX_IMAGE = 256 * 1024;
    static final int MAX_BYTES = 4 * 1024 * 1024;
    static final String MIME = "application/octet-stream";

    private ThumbnailPack() {}

    static String imageType(byte[] data, boolean cloud) {
        if (data == null) return null;
        if (data.length >= 12
                && data[0] == 'R' && data[1] == 'I' && data[2] == 'F' && data[3] == 'F'
                && data[8] == 'W' && data[9] == 'E' && data[10] == 'B' && data[11] == 'P') return "image/webp";
        if (cloud && data.length >= 5 && data[0] == (byte) 0xff && data[1] == (byte) 0xd8 && data[2] == (byte) 0xff
                && data[data.length - 2] == (byte) 0xff && data[data.length - 1] == (byte) 0xd9) return "image/jpeg";
        return null;
    }

    static boolean cloudFrame(byte[] data) {
        return data != null && data.length <= MAX_IMAGE && imageType(data, true) != null;
    }

    // Cached hits and a fresh server response together may exceed the pack
    // limit. Preserve all positions with a zero length for unavailable slots.
    static byte[] encode(byte[][] frames) {
        if (frames.length < 1 || frames.length > MAX_ITEMS) throw new IllegalArgumentException("Invalid thumbnail count");
        int total = 4 * frames.length;
        int[] lengths = new int[frames.length];
        for (int i = 0; i < frames.length; i++) {
            byte[] frame = frames[i];
            if (cloudFrame(frame) && frame.length <= MAX_BYTES - total) {
                lengths[i] = frame.length;
                total += frame.length;
            }
        }
        ByteBuffer body = ByteBuffer.allocate(total);
        for (int i = 0; i < frames.length; i++) {
            body.putInt(lengths[i]);
            if (lengths[i] != 0) body.put(frames[i]);
        }
        return body.array();
    }

    static List<byte[]> read(String token, Collection<String> paths, boolean cloud) throws IOException {
        if (paths.isEmpty() || paths.size() > MAX_ITEMS) throw new IOException("Invalid thumbnail count");
        byte[] body = ("{\"paths\":" + new JSONArray(paths) + "}").getBytes(StandardCharsets.UTF_8);
        String endpoint = cloud ? "api/cloud/thumbs" : "api/library/thumbs";
        HttpURLConnection connection = LoopbackTransport.openConnection(LoopbackTransport.SERVER_URL + endpoint,
                "local_ai_session=" + token);
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(2500);
            connection.setReadTimeout(4000);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Accept-Encoding", "identity");
            connection.setDoOutput(true);
            connection.setFixedLengthStreamingMode(body.length);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(body);
            }
            long remaining = connection.getContentLengthLong();
            if (connection.getResponseCode() != 200 || remaining > MAX_BYTES || remaining < paths.size() * 4L
                    || !MIME.equals(connection.getContentType())) throw new IOException("Thumbnail pack unavailable");
            List<byte[]> results = new ArrayList<>(paths.size());
            try (DataInputStream input = new DataInputStream(new BufferedInputStream(connection.getInputStream()))) {
                for (int i = 0; i < paths.size(); i++) {
                    int size = input.readInt();
                    remaining -= 4L + size;
                    if (size < 0 || size > MAX_IMAGE || remaining < 0) throw new IOException("Invalid thumbnail length");
                    if (size == 0) { results.add(null); continue; }
                    byte[] data = new byte[size];
                    input.readFully(data);
                    if (imageType(data, cloud) == null) throw new IOException("Invalid thumbnail type");
                    results.add(data);
                }
            }
            if (remaining != 0) throw new IOException("Unexpected thumbnail data");
            return results;
        } finally { connection.disconnect(); }
    }
}
