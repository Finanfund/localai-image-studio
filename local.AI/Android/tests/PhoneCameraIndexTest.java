package app.localai.android;

// Host-side label checks with the app classes and SDK android.jar on the classpath.
public final class PhoneCameraIndexTest {
    private static void label(String make, String model, String expected) {
        String actual = PhoneCameraIndex.cameraName(make, model);
        if (!expected.equals(actual)) throw new AssertionError(expected + " != " + actual);
    }

    public static void main(String[] args) {
        label(null, null, "");
        label("Apple", " \n\0", "");
        label(null, "Test Camera", "Test Camera");
        label(" Apple ", " iPhone  16\0", "Apple iPhone 16");
        label("SAMSUNG", "Samsung SM-123", "Samsung SM-123");
        label("Canon", "Canon EOS R", "Canon EOS R");
        label("SONY", "ILCE-7M3", "Sony α7 III");
        label("SONY", "ILCE-7R", "Sony α7R");
        label("SAMSUNG", "Digimax L50 / KENOX X1", "Samsung Digimax L50");
        label("NIKON CORPORATION", "NIKON D800", "Nikon D800");
        label("OLYMPUS CORPORATION", "E-M1", "Olympus E-M1");
        label("Test", "X".repeat(129), "");
        label("2605EPN8EC (byron)", "Xiaomi", "Xiaomi 17 Max");
        label("Xiaomi", "Xiaomi 17 Max/2605EPN8EC", "Xiaomi 17 Max");
        label("Xiaomi", "2605EPN8EC", "Xiaomi 17 Max");
        label("Xiaomi", "Xiaomi 17 Pro", "Xiaomi 17 Pro");
        label("Xiaomi", "Xiaomi", "Xiaomi");
    }
}
