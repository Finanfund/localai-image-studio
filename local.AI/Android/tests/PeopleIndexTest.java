package app.localai.android;

import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.List;

public final class PeopleIndexTest {
    private static final String REV = "000102030405060708090a0b0c0d0e0f";
    private static final String CLOUD = "0189abcdef0123456789abcdef012345";
    // Independent SHA-256 fixture for ASCII 9876543210 LF 12345678901 LF 1672200000.
    private static final String PHONE = "ed08c678f18e67ba6a37461594001cbc";
    private static final String HANDLE = "aabbccddeeff11223344556677889900";

    private static void check(boolean ok) { if (!ok) throw new AssertionError(); }

    private static void row(ByteBuffer buffer, String key, int person) {
        buffer.put(HexFormat.of().parseHex(key)).putInt(person)
                .putShort((short) 0).putShort((short) 1).putShort((short) 32768)
                .putShort((short) 65535).putShort((short) 60000);
    }

    private static void reject(Path file, byte[] bytes) throws Exception {
        Files.write(file, bytes);
        PeopleIndex empty = PeopleIndex.open(file.toFile());
        check(empty.revision.isEmpty() && !empty.hasPhone());
        empty.cloud((id, start, end) -> { throw new AssertionError(); });
    }

    public static void main(String[] args) throws Exception {
        Path file = Files.createTempFile("people-fixture", ".bin");
        try {
            ByteBuffer buffer = ByteBuffer.allocate(28 + 5 * 30);
            buffer.putInt(0x4c465031).put(HexFormat.of().parseHex(REV)).putInt(3).putInt(2);
            row(buffer, CLOUD, 1);
            row(buffer, CLOUD, Integer.MAX_VALUE);
            row(buffer, "ff" + CLOUD.substring(2), 3);
            row(buffer, PHONE, 4);
            row(buffer, PHONE, 5);
            byte[] data = buffer.array();
            Files.write(file, data);
            PeopleIndex index = PeopleIndex.open(file.toFile());
            check(REV.equals(index.revision) && index.hasPhone());
            check(!index.partial);
            Files.write(file, ByteBuffer.wrap(data.clone()).putInt(0, 0x4c465050).array());
            check(PeopleIndex.open(file.toFile()).partial);
            List<String> ids = new ArrayList<>();
            PeopleIndex.Photos collect = (id, start, end) -> {
                for (int i = start; i < end; i++) ids.add(id + "/" + index.person(i));
            };
            index.cloud(collect);
            check(ids.equals(List.of(CLOUD + "/1", CLOUD + "/2147483647", "ff" + CLOUD.substring(2) + "/3")));
            check(index.value(0, 0) == 0 && index.value(1, 1) == 1f / 65535
                    && index.value(2, 2) == 32768f / 65535 && index.value(3, 3) == 1
                    && index.value(4, 4) == 60000f / 65535);
            ids.clear();
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long media = 9876543210L, size = 12345678901L, modified = 1672200000;
            index.phone(digest, HANDLE, media + 1, size, modified, collect);
            index.phone(digest, HANDLE, media, size + 1, modified, collect);
            index.phone(digest, HANDLE, media, size, modified + 1, collect);
            check(ids.isEmpty());
            index.phone(digest, HANDLE, media, size, modified, collect);
            check(ids.equals(List.of(HANDLE + "/4", HANDLE + "/5")));

            reject(file, Arrays.copyOf(data, data.length - 1));
            reject(file, Arrays.copyOf(data, data.length + 1));
            reject(file, ByteBuffer.wrap(data.clone()).putInt(0, 0).array());
            reject(file, ByteBuffer.wrap(data.clone()).putInt(20, -1).array());
            reject(file, ByteBuffer.wrap(data.clone()).putInt(24, 250001).array());
            reject(file, ByteBuffer.wrap(data.clone()).putInt(44, 0).array());
            reject(file, ByteBuffer.wrap(data.clone()).putInt(44, -1).array());
            reject(file, ByteBuffer.wrap(data.clone()).putShort(52, (short) 0).array());
            reject(file, ByteBuffer.wrap(data.clone()).put(28, (byte) 0xff).array());
            reject(file, ByteBuffer.wrap(data.clone()).put(148, (byte) 0).array());
            check(PeopleIndex.open(null).revision.isEmpty());
        } finally {
            Files.deleteIfExists(file);
        }
        check(PeopleIndex.open(file.toFile()).revision.isEmpty());
    }
}
