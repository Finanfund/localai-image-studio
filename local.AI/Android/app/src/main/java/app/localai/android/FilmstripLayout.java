package app.localai.android;

/** Geometry shared by painting, hit testing and the thumbnail request window. */
final class FilmstripLayout {
    final int height, bottom;
    final float step, corner, outline;
    private final float base, extra, clearance;
    private final boolean stacked;

    FilmstripLayout(float density, double size, double gap, double zoom, boolean stacked, double bottom) {
        int side = setting(size, 28, 72, 38);
        int spacing = setting(gap, 0, 24, 12);
        int percent = setting(zoom, 100, 160, 110);
        int heightDp = (side * percent + 99) / 100 + 12;
        height = Math.round(heightDp * density);
        this.bottom = Math.round((Double.isFinite(bottom) ? setting(bottom, 0, 120, 0) : heightDp / 2f) * density);
        this.stacked = stacked;
        step = (side + spacing) * density;
        corner = 6 * density;
        outline = 2 * density;
        base = side * density / 2;
        extra = base * (percent - 100) / 100;
        clearance = Math.max(0, extra + (3 - spacing) * density);
    }

    private static int setting(double value, int min, int max, int fallback) {
        return Double.isFinite(value) ? (int) Math.round(Math.max(min, Math.min(max, value))) : fallback;
    }

    float radius(float distance) {
        return base + extra * Math.max(0, 1 - distance);
    }

    float x(float delta) {
        float distance = Math.abs(delta);
        float t = Math.max(0, distance - 1);
        float tail = stacked ? t * (.25f + .75f / (1 + .48f * t)) : t;
        return Math.copySign((step + clearance) * Math.min(1, distance) + step * tail, delta);
    }

    // Allow half a step of travel on either side of the current nearest index.
    int visibleRadius(int width) {
        int count = 0;
        while (x(count + .5f) - radius(count + .5f) <= width / 2f + outline * 1.5f) count++;
        return count;
    }

    // Front to back. Opposite sides never overlap, so ties can favor either side.
    static int indexAt(int center, int rank) {
        return center + ((rank & 1) == 0 ? -rank / 2 : (rank + 1) / 2);
    }

    int hit(float px, float py, int width, int count, float position, int selected) {
        float dx = px - width / 2f, dy = Math.abs(py - height / 2f);
        int center = Math.round(position), last = visibleRadius(width) * 2;
        int nearest = selected;
        float best = Float.POSITIVE_INFINITY;
        // The selected tile is painted on top even while a programmatic scroll settles.
        for (int rank = -1; rank <= last; rank++) {
            int i = rank < 0 ? selected : indexAt(center, rank);
            if (i < 0 || i >= count || (rank >= 0 && i == selected)) continue;
            float mid = x(i - position), r = radius(Math.abs(i - position));
            if (Math.abs(mid) - r >= width / 2f) continue;
            float distance = Math.abs(dx - mid);
            float cx = Math.max(0, distance - r + corner), cy = Math.max(0, dy - r + corner);
            if (cx * cx + cy * cy <= corner * corner) return i;
            // Gaps and vertical padding belong to the nearest visible tile.
            if (distance < best && distance <= Math.max(step / 2, r + outline * 1.5f)) {
                best = distance;
                nearest = i;
            }
        }
        return nearest;
    }
}
