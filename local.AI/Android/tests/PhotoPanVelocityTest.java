package app.localai.android;

// Pure JVM regression checks. Compile together with PhotoPanVelocity.java.
public final class PhotoPanVelocityTest {
    private static final int SLOP = 24;
    private static final int MAX = 24000;

    private static void check(boolean condition, String name) {
        if (!condition) throw new AssertionError(name);
    }

    public static void main(String[] args) {
        PhotoPanVelocity pan = new PhotoPanVelocity();
        for (int interval : new int[] {4, 8, 16, 32}) {
            pan.reset(0, 0);
            for (int t = interval; t <= 160; t += interval) pan.sample(t, -2 * t);
            check(pan.release(160, -320, SLOP, MAX) == -2000, "rate " + interval);
            check(pan.release(172, -320, SLOP, MAX) < -1400, "slight end slowdown");
            check(pan.release(245, -320, SLOP, MAX) == 0, "deliberate stop");
        }
        pan.reset(1000, 250);
        check(pan.release(1001, 250, SLOP, MAX) == 0, "pinch alone");
        pan.sample(1010, 258);
        check(pan.release(1015, 259, SLOP, MAX) == 0, "small drift");
        pan.sample(1020, 285);
        pan.sample(1020, 290);
        check(pan.release(1024, 290, SLOP, MAX) > 1000, "new finger");
        pan.reset(2000, 400);
        pan.sample(2020, 520);
        pan.sample(2060, 500);
        pan.sample(2100, 400);
        check(pan.release(2101, 400, SLOP, MAX) < 0, "flick back through origin");
        pan.reset(3000, 20);
        pan.sample(3001, 120);
        check(pan.release(3001, 120, SLOP, MAX) == MAX, "max velocity");
        System.out.println("PhotoPanVelocity regression checks passed");
    }
}
