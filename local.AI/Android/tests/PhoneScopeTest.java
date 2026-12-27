package app.localai.android;

public final class PhoneScopeTest {
    private static void check(String path, boolean relative, boolean allowed) {
        if (PhonePhotos.cameraPath(path, relative) != allowed) throw new AssertionError(path);
    }

    public static void main(String[] args) {
        check("DCIM/Camera/", true, true);
        check("DCIM/Camera/进口/", true, true);
        check("DCIM/Screenshots/", true, false);
        check("DCIM/Camera-old/", true, false);
        check("Downloads/DCIM/Camera/", true, false);
        check("DCIM/Camera/../Screenshots/", true, false);
        check("DCIM/Camera/..\\Downloads/", true, false);
        check(null, true, false);
        check("/storage/emulated/0/DCIM/Camera/a.jpg", false, true);
        check("/storage/0123-4567/DCIM/Camera/b.HEIC", false, true);
        check("/storage/emulated/0/backup/DCIM/Camera/a.jpg", false, false);
        check("/sdcard/DCIM/Camera2/a.jpg", false, false);
    }
}
