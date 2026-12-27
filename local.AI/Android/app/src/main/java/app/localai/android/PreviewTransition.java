package app.localai.android;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.TimeInterpolator;
import android.animation.ValueAnimator;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.view.View;
import android.view.animation.OvershootInterpolator;
import android.view.animation.PathInterpolator;

/** Draws the moving photo outside the stage, over the actual gallery behind the transparent window. */
final class PreviewTransition extends View {
    record Source(RectF screen, boolean cover) {}

    private final View backdrop;
    private final View stage;
    private final RectF full = new RectF(), fullClip = new RectF(), tile = new RectF(), tileClip = new RectF();
    private final RectF frame = new RectF(), crop = new RectF(), draw = new RectF(), clip = new RectF();
    private final Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG | Paint.ANTI_ALIAS_FLAG);
    private final Path path = new Path();
    private final int[] location = new int[2];
    private final float radius;
    private Bitmap image;
    private ValueAnimator animator;
    private float visibility, pull, offsetX, offsetY;
    private boolean hasTile;

    PreviewTransition(View backdrop, View stage) {
        super(stage.getContext());
        this.backdrop = backdrop;
        this.stage = stage;
        radius = 12 * getResources().getDisplayMetrics().density;
        setVisibility(GONE);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
    }

    boolean active() { return image != null; }

    void capture(Bitmap photo, RectF bounds, Source source) {
        image = photo;
        setVisibility(VISIBLE);
        stage.getLocationOnScreen(location);
        int x = location[0], y = location[1];
        backdrop.getLocationOnScreen(location);
        x -= location[0];
        y -= location[1];
        full.set(bounds);
        full.offset(x, y);
        fullClip.set(full);
        fullClip.intersect(x, y, x + stage.getWidth(), y + stage.getHeight());
        setDestination(source);
        visibility = 1;
        pull = offsetX = offsetY = 0;
        stage.setAlpha(0);
    }

    private void setDestination(Source source) {
        hasTile = source != null && !source.screen().isEmpty();
        if (hasTile) {
            backdrop.getLocationOnScreen(location);
            tileClip.set(source.screen());
            tileClip.offset(-location[0], -location[1]);
            float width = tileClip.width() / image.getWidth(), height = tileClip.height() / image.getHeight();
            float scale = source.cover() ? Math.max(width, height) : Math.min(width, height);
            float dx = image.getWidth() * scale / 2, dy = image.getHeight() * scale / 2;
            tile.set(tileClip.centerX() - dx, tileClip.centerY() - dy, tileClip.centerX() + dx, tileClip.centerY() + dy);
            if (!source.cover()) tileClip.set(tile);
        } else {
            tile.set(full);
            tile.inset(full.width() * .055f, full.height() * .055f);
            tile.offset(0, stage.getHeight() * .055f);
            tileClip.set(tile);
            tileClip.intersect(fullClip);
        }
    }

    void open() {
        visibility = 0;
        render();
        animateTo(1, 270, this::clear);
    }

    void drag(float dx, float dy) {
        offsetX = dx * .52f;
        offsetY = Math.max(0, dy);
        pull = Math.min(1, offsetY / Math.max(1, stage.getHeight() * .48f));
        render();
    }

    void restore(boolean animate) {
        if (!animate) { clear(); return; }
        float x = offsetX, y = offsetY, amount = pull;
        run(260, new OvershootInterpolator(.85f), t -> {
            offsetX = x * (1 - t);
            offsetY = y * (1 - t);
            pull = amount * Math.max(0, 1 - t);
            render();
        }, this::clear);
    }

    void close(Source destination, Runnable done) {
        // The gallery may have refreshed its coordinates while the finger was down.
        // Only replace the endpoint, preserving the current drag and crop.
        setDestination(destination);
        if (!hasTile) {
            tile.offset(offsetX, offsetY + stage.getHeight() * .08f);
            tileClip.offset(offsetX, offsetY + stage.getHeight() * .08f);
        }
        animateTo(0, Math.max(100, Math.round(218 * visibility)), done);
    }

    private void animateTo(float target, int duration, Runnable done) {
        float from = visibility;
        TimeInterpolator ease = target > 0 ? new PathInterpolator(.18f, .78f, .22f, 1)
                : new PathInterpolator(.27f, .05f, .24f, 1);
        run(duration, ease, t -> {
            visibility = from + (target - from) * t;
            render();
        }, done);
    }

    private interface Frame { void apply(float t); }

    private void run(int duration, TimeInterpolator ease, Frame step, Runnable done) {
        stop();
        ValueAnimator motion = ValueAnimator.ofFloat(0, 1);
        animator = motion;
        motion.setDuration(duration);
        motion.setInterpolator(ease);
        motion.addUpdateListener(a -> step.apply(a.getAnimatedFraction()));
        motion.addListener(new AnimatorListenerAdapter() {
            @Override public void onAnimationEnd(Animator ended) {
                if (animator != ended) return;
                animator = null;
                done.run();
            }
        });
        motion.start();
    }

    private void stop() {
        ValueAnimator previous = animator;
        animator = null;
        if (previous != null) previous.cancel();
    }

    void clear() {
        stop();
        image = null;
        stage.setAlpha(1);
        backdrop.setAlpha(1);
        setVisibility(GONE);
    }

    private void render() {
        float inset = .13f * pull;
        frame.set(full);
        frame.inset(frame.width() * inset, frame.height() * inset);
        // Shrink the visible crop around its center, including an off-center zoom.
        frame.offset(offsetX + (fullClip.centerX() - full.centerX()) * 2 * inset,
                offsetY + (fullClip.centerY() - full.centerY()) * 2 * inset);
        crop.set(fullClip);
        crop.inset(crop.width() * inset, crop.height() * inset);
        crop.offset(offsetX, offsetY);
        backdrop.setAlpha(visibility * (1 - pull * .86f));
        invalidate();
    }

    private void blend(RectF a, RectF b, RectF out) {
        float t = visibility, s = 1 - t;
        out.set(s * a.left + t * b.left, s * a.top + t * b.top,
                s * a.right + t * b.right, s * a.bottom + t * b.bottom);
    }

    @Override protected void onDraw(Canvas canvas) {
        if (image == null) return;
        blend(tile, frame, draw);
        blend(tileClip, crop, clip);
        float corner = radius * (1 - visibility + pull * visibility);
        path.rewind();
        path.addRoundRect(clip, corner, corner, Path.Direction.CW);
        canvas.clipPath(path);
        paint.setAlpha(Math.round(255 * (hasTile ? 1 : visibility)));
        canvas.drawBitmap(image, null, draw, paint);
    }
}
