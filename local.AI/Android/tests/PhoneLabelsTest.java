package app.localai.android;

import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

public class PhoneLabelsTest {
    public static void main(String[] args) throws Exception {
        var dir = Files.createTempDirectory("labels-fixture");
        var file = dir.resolve("test.bin");
        try {
            var bytes = new ByteArrayOutputStream();
            var hash = PhoneLabels.digester();
            var key = PhoneLabels.key(hash, "QA-测试.HEIC", 1234);
            var label = "示例城市".getBytes(StandardCharsets.UTF_8);
            try (var out = new DataOutputStream(bytes)) {
                out.writeBytes("LPM1"); out.writeInt(1); out.writeShort(1);
                out.writeShort(label.length); out.write(label);
                out.write(key, 0, 16); out.writeShort(0);
            }
            Files.write(file, bytes.toByteArray());
            var labels = PhoneLabels.open(file.toFile());
            if (!"示例城市".equals(labels.get(PhoneLabels.key(hash, "qa-测试.heic", 1234)))) throw new AssertionError();
            if (labels.get(PhoneLabels.key(hash, "qa-测试.heic", 1235)) != null) throw new AssertionError();
            bytes.write(1);
            Files.write(file, bytes.toByteArray());
            if (!PhoneLabels.open(file.toFile()).empty()) throw new AssertionError();
            Files.write(file, new byte[]{1,2});
            if (!PhoneLabels.open(file.toFile()).empty()) throw new AssertionError();
        } finally {
            Files.deleteIfExists(file);
            Files.deleteIfExists(dir);
        }
    }
}
