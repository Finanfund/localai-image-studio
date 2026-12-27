package app.localai.android;

/** Horizontal momentum of a single finger, independent of pinch and pull-to-dismiss. */
final class PhotoPanVelocity {
    private static final int CAPACITY = 32;
    private static final int WINDOW_MS = 72;
    private final float[] positions = new float[CAPACITY];
    private final long[] times = new long[CAPACITY];
    private int next, count;
    private float origin, travel;

    void reset(long time, float x) {
        next = count = 0;
        origin = x;
        travel = 0;
        sample(time, x);
    }

    void sample(long time, float x) {
        int last = (next + CAPACITY - 1) % CAPACITY;
        if (count > 0 && time < times[last]) return;
        travel = Math.max(travel, Math.abs(x - origin));
        if (count > 0 && time == times[last]) {
            positions[last] = x;
            return;
        }
        positions[next] = x;
        times[next] = time;
        next = (next + 1) % CAPACITY;
        count = Math.min(CAPACITY, count + 1);
    }

    float release(long time, float x, int slop, int maxSpeed) {
        if (count < 2 || travel <= slop) return 0;
        // A last, almost stationary sample should not erase a flick. Conversely
        // a deliberate pause must leave the photo exactly where it was held.
        float start = x;
        long duration = 0;
        for (int i = 1; i <= count; i++) {
            int index = (next + CAPACITY - i) % CAPACITY;
            long age = time - times[index];
            if (age < 0) continue;
            if (age > WINDOW_MS) {
                if (duration == 0 || age - duration > WINDOW_MS) break;
                start += (positions[index] - start) * (WINDOW_MS - duration) / (age - duration);
                duration = WINDOW_MS;
                break;
            }
            duration = age;
            start = positions[index];
        }
        if (duration <= 0 || Math.abs(x - start) <= slop * .25f) return 0;
        float speed = (x - start) * 1000f / duration;
        return Math.max(-maxSpeed, Math.min(speed, maxSpeed));
    }
}
