package app.localai.android;

import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import java.lang.reflect.Method;

/** Xiaomi's public MiHaptic transient API is optional. All calls are on the UI thread. */
final class MiFilmstripPulse {
    private static final int[] INTENSITY = {20, 33, 46, 59, 72, 85, 98};
    private static final MiFilmstripPulse INSTANCE = create();

    private final Object[] players = new Object[INTENSITY.length];
    private final Method start, stop;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable release = this::finish;
    private Object active;
    private boolean failed;

    private static MiFilmstripPulse create() {
        if (!"Xiaomi".equalsIgnoreCase(Build.MANUFACTURER)) return null;
        try {
            Class<?> player = Class.forName("miui.os.HapticPlayer");
            return Boolean.TRUE.equals(player.getMethod("isAvailable").invoke(null))
                    ? new MiFilmstripPulse(player) : null;
        } catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) {
            return null;
        }
    }

    private MiFilmstripPulse(Class<?> player) throws ReflectiveOperationException {
        Class<?> effect = Class.forName("miui.os.DynamicEffect");
        Method compose = effect.getMethod("startCompose");
        Method transientEffect = effect.getMethod("createTransient", float.class, float.class);
        Method add = effect.getMethod("addPrimitive", float.class,
                Class.forName("miui.os.DynamicEffect$PrimitiveEffect"));
        start = player.getMethod("start");
        stop = player.getMethod("stop");
        var constructor = player.getConstructor(effect);
        for (int i = 0; i < players.length; i++) {
            Object pattern = compose.invoke(null);
            Object pulse = transientEffect.invoke(null, INTENSITY[i] * .01f, .65f);
            add.invoke(pattern, 0f, pulse);
            players[i] = constructor.newInstance(pattern);
        }
    }

    static MiFilmstripPulse available() {
        return INSTANCE != null && !INSTANCE.failed ? INSTANCE : null;
    }

    boolean play(int level) {
        Object next = players[level - 1];
        if (active != next) finish();
        if (failed) return false;
        try {
            active = next;
            start.invoke(next);
            // A completed DynamicEffect can still block subsequent system touch effects.
            // Only release is deferred. Every selection starts its pulse immediately.
            main.removeCallbacks(release);
            main.postDelayed(release, 85);
            return true;
        } catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) {
            failed = true;
            finish();
            return false;
        }
    }

    void finish() {
        if (active == null) return;
        main.removeCallbacks(release);
        try {
            stop.invoke(active);
        } catch (ReflectiveOperationException | RuntimeException | LinkageError unavailable) {
            failed = true;
        } finally {
            active = null;
        }
    }
}
