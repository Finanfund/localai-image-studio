package app.localai.android;

import android.content.Context;
import android.media.AudioAttributes;
import android.os.Build;
import android.os.VibrationAttributes;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.provider.Settings;
import android.view.HapticFeedbackConstants;
import android.view.View;

/** Use system touch feedback. Never substitute a timed buzz or ignore the user setting. */
final class FilmstripFeedback {
    private final Vibrator vibrator;
    private final VibrationEffect light;
    private final VibrationEffect strong;

    static boolean valid(int level) {
        return level >= 1 && level <= 9;
    }

    @SuppressWarnings("deprecation")
    FilmstripFeedback(Context context) {
        if (Build.VERSION.SDK_INT >= 31) {
            VibratorManager manager = context.getSystemService(VibratorManager.class);
            vibrator = manager == null ? null : manager.getDefaultVibrator();
        } else {
            vibrator = context.getSystemService(Vibrator.class);
        }
        light = supportedPreset(VibrationEffect.EFFECT_TICK);
        strong = supportedPreset(VibrationEffect.EFFECT_HEAVY_CLICK);
    }

    private VibrationEffect supportedPreset(int id) {
        if (Build.VERSION.SDK_INT < 30 || vibrator == null) return null;
        try {
            if (vibrator.areEffectsSupported(id)[0] == Vibrator.VIBRATION_EFFECT_SUPPORT_YES) {
                return VibrationEffect.createPredefined(id);
            }
        } catch (RuntimeException unavailable) {
            // An unsupported preset can still use the device's keyboard feedback.
        }
        return null;
    }

    // The filmstrip already detects changes of selection. Pass each one to
    // Android immediately, including consecutive changes in the same frame.
    @SuppressWarnings("deprecation")
    void tick(View owner, int level) {
        if (!valid(level) || !owner.isHapticFeedbackEnabled() ||
                !owner.isShown() || !owner.hasWindowFocus()) return;
        try {
            if (Settings.System.getInt(owner.getContext().getContentResolver(),
                    Settings.System.HAPTIC_FEEDBACK_ENABLED, 0) == 0) return;
            MiFilmstripPulse mi = MiFilmstripPulse.available();
            if (mi != null) {
                if (level <= 7 && mi.play(level)) return;
                mi.finish();
            }
            // On the calibrated Xiaomi handset KEYBOARD_TAP is stronger than HEAVY_CLICK.
            VibrationEffect effect = mi != null ? (level == 8 ? strong : null)
                    : level <= 3 ? light : level >= 7 ? strong : null;
            if (effect == null) {
                owner.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP);
                return;
            }
            if (Build.VERSION.SDK_INT >= 33) {
                vibrator.vibrate(effect, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_TOUCH));
            } else {
                vibrator.vibrate(effect, new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
            }
        } catch (RuntimeException unavailable) {
            owner.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP);
        }
    }
}
