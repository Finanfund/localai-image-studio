package app.localai.android;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.ColorMatrixColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Rect;
import android.graphics.RectF;
import android.os.Handler;
import android.os.Looper;
import android.util.LruCache;
import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.View;
import android.view.ViewConfiguration;
import android.widget.OverScroller;

import java.util.BitSet;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import java.util.function.IntConsumer;

/** A centered thumbnail strip, independent of the full-size decoder. */
final class PreviewFilmstrip extends View {
    private static final int PREFETCH_LIMIT = 12;
    private final List<NativePreviewDialog.Item> items;
    private final NativePreviewDialog.Loader loader;
    private final BiConsumer<Integer, Bitmap> scrub;
    private final IntConsumer jump;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ThreadPoolExecutor workers = new ThreadPoolExecutor(2, 2, 5, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(PREFETCH_LIMIT + 1), runnable -> new Thread(runnable, "LocalAI thumbnail"));
    private final Map<Integer, Thumbnail> pending = new HashMap<>();
    private final BitSet failed = new BitSet();
    // Each bitmap is downsampled to at most 160 x 160.
    private final LruCache<Integer, Bitmap> images = new LruCache<>(64);
    private final Integer[] keys;
    private final String[] labels;
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
    private final Paint excludedPaint = new Paint(paint);
    private int referenceGray;
    private final Rect source = new Rect();
    private final RectF tile = new RectF();
    private final Path clip = new Path();
    private final OverScroller scroller;
    private final FilmstripLayout layout;
    private final int slop, minSpeed, maxSpeed, accent;
    private final boolean animate;
    private final FilmstripFeedback feedback;
    private final int hapticLevel;
    private int selected, visibleRadius;
    private float offset, downX, downOffset;
    private VelocityTracker velocity;
    private boolean dragging, flinging, active = true;
    private int requestedFrame = -1;
    private Consumer<Bitmap> frameReady;

    PreviewFilmstrip(Context context, List<NativePreviewDialog.Item> items, NativePreviewDialog.Loader loader,
                     int index, int accent, boolean animate, int hapticLevel,
                     FilmstripLayout layout, BiConsumer<Integer, Bitmap> scrub, IntConsumer jump) {
        super(context);
        this.items = items;
        this.hapticLevel = hapticLevel;
        feedback = hapticLevel > 0 ? new FilmstripFeedback(context) : null;
        this.loader = loader;
        this.accent = accent;
        this.animate = animate;
        this.scrub = scrub;
        this.jump = jump;
        workers.allowCoreThreadTimeOut(true);
        this.layout = layout;
        keys = new Integer[items.size()];
        labels = new String[items.size()];
        selected = index;
        offset = index * layout.step;
        scroller = new OverScroller(context);
        ViewConfiguration config = ViewConfiguration.get(context);
        slop = config.getScaledTouchSlop();
        minSpeed = config.getScaledMinimumFlingVelocity();
        maxSpeed = Math.min(config.getScaledMaximumFlingVelocity(), dp(4200));
        paint.setTextAlign(Paint.Align.CENTER);
        paint.setTextSize(dp(12));
        setContentDescription("横向滑动或点按缩略图切换图片");
    }

    private int dp(int size) {
        return Math.round(size * getResources().getDisplayMetrics().density);
    }

    void setReferenceGray(int percent) {
        percent = Math.max(0, Math.min(100, percent));
        if (referenceGray == percent) return;
        referenceGray = percent;
        // Match CSS grayscale(amount) brightness(1 - .52 * amount), leaving alpha intact.
        float amount = percent / 100f, brightness = 1f - .52f * amount;
        float color = (1f - amount) * brightness, gray = amount * brightness;
        float r = .2126f * gray, g = .7152f * gray, b = .0722f * gray;
        excludedPaint.setColorFilter(percent == 0 ? null : new ColorMatrixColorFilter(new float[]{
                color + r, g, b, 0, 0,
                r, color + g, b, 0, 0,
                r, g, color + b, 0, 0,
                0, 0, 0, 1, 0
        }));
        invalidate();
    }

    private int nearest() {
        return Math.round(offset / layout.step);
    }

    void center(int index) {
        center(index, true);
    }

    void center(int index, boolean smooth) {
        stop();
        selected = index;
        int delta = Math.round(index * layout.step) - Math.round(offset);
        if (smooth && active && animate && android.animation.ValueAnimator.areAnimatorsEnabled()
                && delta != 0 && Math.abs(delta) <= getWidth()) {
            scroller.startScroll(Math.round(offset), 0, delta, 0, 155);
        } else {
            offset = index * layout.step;
        }
        refresh();
    }

    void setActive(boolean enabled) {
        if (active == enabled) return;
        active = enabled;
        stop();
        offset = selected * layout.step;
        refresh();
    }

    void close() {
        clearFrame();
        setActive(false);
        workers.shutdownNow();
        images.evictAll();
    }

    void retain(int[] positions, int index, boolean enabled) {
        // Drop old requests even if an index survives. Their completion checks
        // pending.remove(index, this), so queued callbacks cannot overwrite a new tile.
        clearFrame();
        setActive(false);
        Map<Integer, Bitmap> old = images.snapshot();
        images.evictAll();
        failed.clear();
        for (int i = 0; i < positions.length; i++) {
            Bitmap image = old.get(positions[i]);
            if (image != null) images.put(i, image);
        }
        center(index);
        setActive(enabled);
    }

    Bitmap cachedFrame(int index) {
        return images.get(index);
    }

    private void clearFrame() {
        if (requestedFrame >= 0 && (!active || pending.size() > PREFETCH_LIMIT
                || Math.abs(requestedFrame - nearest()) > visibleRadius + 1)) {
            Thumbnail previous = pending.remove(requestedFrame);
            if (previous != null) {
                previous.cancel(true);
                workers.remove(previous);
            }
        }
        requestedFrame = -1;
        frameReady = null;
    }

    // Share an in-flight tile decode with the pager, even with the strip hidden.
    void prepareFrame(int index, Consumer<Bitmap> ready) {
        if (requestedFrame != index) clearFrame();
        Bitmap cached = images.get(index);
        if (cached != null) {
            ready.accept(cached);
            return;
        }
        requestedFrame = index;
        frameReady = ready;
        request(index);
    }

    private void stop() {
        scroller.forceFinished(true);
        dragging = flinging = false;
        if (velocity != null) velocity.recycle();
        velocity = null;
    }

    @Override protected void onSizeChanged(int w, int h, int oldW, int oldH) {
        visibleRadius = layout.visibleRadius(w);
        // A wide, densely stacked rail can show more than 64 tiles at once.
        images.resize(Math.max(64, Math.min(items.size(), 2 * visibleRadius + 4)));
        refresh();
    }

    private void refresh() {
        invalidate();
        int center = nearest();
        int radius = active && getWidth() > 0 ? visibleRadius + 1 : -1;
        pending.entrySet().removeIf(entry -> {
            if (entry.getKey() == requestedFrame || Math.abs(entry.getKey() - center) <= radius) return false;
            Thumbnail task = entry.getValue();
            task.cancel(true);
            workers.remove(task);
            return true;
        });
        fillWindow(center, radius);
    }

    private void fillWindow(int center, int radius) {
        for (int rank = 0; rank <= 2 * radius && pending.size() < PREFETCH_LIMIT; rank++)
            request(FilmstripLayout.indexAt(center, rank));
    }

    private Integer key(int index) {
        if (keys[index] == null) keys[index] = index;
        return keys[index];
    }

    private void request(int index) {
        if (index < 0 || index >= items.size() || images.get(key(index)) != null || pending.containsKey(key(index))
                || failed.get(index) || items.get(index).thumb().isEmpty()) return;
        Thumbnail task = new Thumbnail(index, items.get(index).thumb());
        pending.put(index, task);
        workers.execute(task);
    }

    private final class Thumbnail extends FutureTask<Bitmap> {
        private final int index;

        Thumbnail(int index, String path) {
            super(() -> PreviewFilmstrip.this.loader.thumbnail(path));
            this.index = index;
        }

        @Override protected void done() {
            if (isCancelled()) return;
            main.post(() -> {
                if (!pending.remove(index, this) || (!active && index != requestedFrame)) return;
                Bitmap image = null;
                try {
                    image = get();
                } catch (InterruptedException | ExecutionException ignored) {
                    // A missing thumbnail leaves the numbered tile usable.
                }
                if (image == null) failed.set(index);
                else images.put(index, image);
                if (index == requestedFrame) {
                    Consumer<Bitmap> ready = frameReady;
                    clearFrame();
                    if (image != null && ready != null) ready.accept(image);
                }
                if (index == selected && (dragging || flinging)) scrub.accept(index, image);
                if (active && getWidth() > 0) fillWindow(nearest(), visibleRadius + 1);
                invalidate();
            });
        }
    }

    @Override protected void onDraw(Canvas canvas) {
        int middle = nearest();
        float position = offset / layout.step;
        float y = getHeight() / 2f;
        for (int rank = 2 * visibleRadius; rank >= -1; rank--) {
            int i = rank < 0 ? selected : FilmstripLayout.indexAt(middle, rank);
            if (i < 0 || i >= items.size() || (rank >= 0 && i == selected)) continue;
            float x = getWidth() / 2f + layout.x(i - position);
            float radius = layout.radius(Math.abs(i - position));
            if (x + radius <= 0 || x - radius >= getWidth()) continue;
            tile.set(x - radius, y - radius, x + radius, y + radius);
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(0xff252831);
            // Always paint an opaque backing before dimming or compositing a translucent image.
            canvas.drawRoundRect(tile, layout.corner, layout.corner, paint);
            Bitmap image = images.get(key(i));
            clip.rewind();
            clip.addRoundRect(tile, layout.corner, layout.corner, Path.Direction.CW);
            int state = canvas.save();
            canvas.clipPath(clip);
            if (image == null) {
                paint.setColor(0xffbfc5cf);
                if (labels[i] == null) labels[i] = String.valueOf(i + 1);
                canvas.drawText(labels[i], x, y - (paint.ascent() + paint.descent()) / 2, paint);
            } else {
                int w = image.getWidth(), h = image.getHeight(), side = Math.min(w, h);
                source.set((w - side) / 2, (h - side) / 2, (w + side) / 2, (h + side) / 2);
                NativePreviewDialog.Reference reference = items.get(i).reference();
                Paint imagePaint = reference != null && !reference.enabled() ? excludedPaint : paint;
                imagePaint.setAlpha(reference != null || i == selected ? 255 : 188);
                canvas.drawBitmap(image, source, tile, imagePaint);
            }
            canvas.restoreToCount(state);
            paint.setStyle(Paint.Style.STROKE);
            if (i == selected) {
                tile.inset(-layout.outline, -layout.outline);
                paint.setStrokeWidth(layout.outline);
                paint.setColor(accent);
                float corner = layout.corner + layout.outline;
                canvas.drawRoundRect(tile, corner, corner, paint);
            } else {
                float inset = layout.outline / 4;
                tile.inset(inset, inset);
                paint.setStrokeWidth(inset * 2);
                paint.setColor(0x50000000);
                canvas.drawRoundRect(tile, layout.corner - inset, layout.corner - inset, paint);
            }
        }
    }

    private void move(float x) {
        int previous = nearest();
        offset = Math.max(0, Math.min((items.size() - 1) * layout.step, x));
        int next = nearest();
        if (next != previous) refresh();
        else invalidate();
        // Only a scrub and its inertial tail tick. Taps and page changes just recenter.
        if ((dragging || flinging) && selected != next) {
            selected = next;
            if (feedback != null) feedback.tick(this, hapticLevel);
            scrub.accept(selected, images.get(selected));
        }
    }

    @Override public void computeScroll() {
        if (!scroller.computeScrollOffset()) return;
        move(!flinging && scroller.isFinished() ? selected * layout.step : scroller.getCurrX());
        if (flinging && scroller.isFinished()) jump.accept(selected);
        if (!scroller.isFinished()) postInvalidateOnAnimation();
    }

    @Override public boolean onTouchEvent(MotionEvent event) {
        if (!active) return false;
        if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
            boolean interrupt = flinging;
            stop();
            dragging = interrupt;
            downX = event.getX();
            downOffset = offset;
            velocity = VelocityTracker.obtain();
        }
        if (velocity == null) return true;
        velocity.addMovement(event);
        float dx = downX - event.getX();
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_MOVE -> {
                if (Math.abs(dx) > slop) dragging = true;
                if (dragging) move(downOffset + dx);
            }
            case MotionEvent.ACTION_UP -> {
                if (Math.abs(dx) > slop) dragging = true;
                if (dragging) move(downOffset + dx);
                velocity.computeCurrentVelocity(1000, maxSpeed);
                int speed = Math.round(-velocity.getXVelocity());
                velocity.recycle();
                velocity = null;
                if (dragging && Math.abs(speed) > minSpeed && Math.abs(dx) > slop) {
                    flinging = true;
                    dragging = false;
                    scroller.fling(Math.round(offset), 0, speed, 0, 0, Math.round((items.size() - 1) * layout.step), 0, 0);
                    postInvalidateOnAnimation();
                } else {
                    int target = dragging ? nearest() : layout.hit(event.getX(), event.getY(), getWidth(),
                            items.size(), offset / layout.step, selected);
                    jump.accept(target);
                }
            }
            case MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> jump.accept(selected);
            default -> { }
        }
        return true;
    }
}
