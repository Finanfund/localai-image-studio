package app.localai.android;

// Pure JVM regression checks. Compile together with FilmstripLayout.java.
public final class FilmstripLayoutTest {
    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    private static void close(float actual, double expected) {
        check(Math.abs(actual - expected) < .001, actual + " != " + expected);
    }

    public static void main(String[] args) {
        double absent = Double.NaN;
        FilmstripLayout flat = new FilmstripLayout(1, absent, absent, absent, false, absent);
        check(flat.height == 54 && flat.bottom == 27, "default strip");
        close(flat.step, 50);
        close(flat.radius(0), 20.9);
        close(flat.radius(.5f), 19.95);
        close(flat.radius(1), 19);
        close(flat.x(-2.25f), -112.5);
        check(flat.hit(367, 27, 368, 20, 0, 0) == 4, "partly visible right edge");
        check(flat.hit(1, 27, 368, 20, 4, 4) == 0, "partly visible left edge");
        check(flat.hit(226, 27, 400, 20, 3, 3) == 4, "gap nearest");
        check(flat.hit(387, 27, 400, 5, 3, 3) == 3, "beyond last");
        check(flat.hit(3, 27, 400, 5, 1, 1) == 1, "before first");

        FilmstripLayout stacked = new FilmstripLayout(1, 38, 12, 110, true, 0);
        check(stacked.bottom == 0, "zero bottom");
        close(stacked.x(2), 50 + 50 * (.25 + .75 / 1.48));
        close(stacked.x(-3), -50 - 100 * (.25 + .75 / 1.96));
        check(stacked.hit(305, 27, 400, 40, 10, 10) == 12, "front tile wins overlap");
        check(stacked.hit(305, 45, 400, 40, 10, 10) == 13, "exposed rounded corner");
        check(stacked.hit(95, 27, 400, 40, 10, 10) == 8, "left overlap");
        check(stacked.hit(305, 27, 400, 40, 10, 13) == 13, "selection settles on top");
        check(stacked.hit(345, 27, 346, 40, 10, 10) == 16, "narrow visible edge");

        FilmstripLayout large = new FilmstripLayout(2.5f, 999, -1, 999, true, 999);
        check(large.height == 320 && large.bottom == 300, "upper limits");
        close(large.step, 180);
        close(large.radius(0), 144);
        close(large.x(1) - large.radius(0) - large.radius(1), 7.5);
        FilmstripLayout small = new FilmstripLayout(2, -5, 300, -30, false, -1);
        check(small.height == 80 && small.bottom == 0 && small.step == 104, "lower limits");
        FilmstripLayout odd = new FilmstripLayout(2, 39, 0, 110, true, absent);
        check(odd.height == 110 && odd.bottom == 55, "half-height at fractional dp");

        FilmstripLayout dense = new FilmstripLayout(1, 28, 0, 100, true, 0);
        for (FilmstripLayout layout : new FilmstripLayout[]{flat, stacked, small, large, dense}) {
            for (int width : new int[]{320, 720, 1280}) {
                for (float fraction = -.5f; fraction < .5f; fraction += .125f) {
                    int band = layout.visibleRadius(width);
                    for (int index = -band - 1; index <= band + 1; index++) {
                        float delta = index - fraction;
                        float x = layout.x(delta);
                        check(x < layout.x(delta + .01f), "monotone travel");
                        close(-x, layout.x(-delta));
                        if (Math.abs(x) - layout.radius(Math.abs(delta)) < width / 2f)
                            check(Math.abs(index) <= band, "visible thumbnail omitted");
                    }
                }
            }
        }
        System.out.println("Filmstrip layout checks passed");
    }
}
