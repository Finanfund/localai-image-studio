package app.localai.android;

import android.annotation.TargetApi;
import android.graphics.Bitmap;
import android.graphics.ColorSpace;
import android.graphics.ImageDecoder;
import android.util.Size;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.function.LongConsumer;

@TargetApi(28)
final class PreviewBitmap {
    private static final int MAX_SIDE = 16384;

    private PreviewBitmap() {}

    // ImageDecoder applies EXIF orientation itself. Sample only large camera
    // originals, in powers of two so JPEG can scale during decoding.
    static int sampleSize(int width, int height, long maxPixels, boolean camera) {
        if (width <= 0 || height <= 0 || maxPixels < 1) throw new IllegalArgumentException("Invalid preview size");
        if (!camera) {
            if (width > MAX_SIDE || height > MAX_SIDE || (long) width * height > maxPixels)
                throw new IllegalArgumentException("Preview is too large");
            return 1;
        }
        if (width > 65535 || height > 65535) throw new IllegalArgumentException("Invalid camera image size");
        // Keep even a software-canvas frame below 100 MiB.
        long limit = Math.min(24L << 20, maxPixels);
        int sample = 1;
        while (width > 8192 || height > 8192 || (long) width * height > limit) {
            sample *= 2;
            width = (width + 1) / 2;
            height = (height + 1) / 2;
        }
        return sample;
    }

    static Bitmap decode(ByteBuffer encoded, long maxPixels, boolean hardwareCanvas, boolean camera,
                         LongConsumer reserveBytes) throws IOException {
        return decode(ImageDecoder.createSource(encoded), maxPixels, hardwareCanvas, camera, camera, reserveBytes);
    }

    static Bitmap decodePhone(ImageDecoder.Source source, long maxPixels, boolean hardwareCanvas, boolean original,
                              LongConsumer reserveBytes) throws IOException {
        // Keep the fit frame and its neighbor inexpensive. Zoom reopens the
        // local image with the same RAM/side caps as a large camera original.
        return decode(source, original ? maxPixels : Math.min(6L << 20, maxPixels),
                hardwareCanvas, true, false, reserveBytes);
    }

    private static Bitmap decode(ImageDecoder.Source input, long maxPixels, boolean hardwareCanvas, boolean camera,
                                 boolean requireJpeg, LongConsumer reserveBytes) throws IOException {
        return ImageDecoder.decodeBitmap(input,
                (decoder, info, source) -> {
                    Size size = info.getSize();
                    int width = size.getWidth();
                    int height = size.getHeight();
                    if (requireJpeg && !"image/jpeg".equals(info.getMimeType())) throw new IllegalArgumentException("Expected JPEG");
                    int sample = sampleSize(width, height, maxPixels, camera);
                    if (sample > 1) {
                        decoder.setTargetSampleSize(sample);
                        width = (width + sample - 1) / sample;
                        height = (height + sample - 1) / sample;
                    }
                    if (!hardwareCanvas) decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                    decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB));
                    // Reserve sRGB RGBA storage for the displayed frame.
                    reserveBytes.accept(4L * width * height);
                });
    }
}
