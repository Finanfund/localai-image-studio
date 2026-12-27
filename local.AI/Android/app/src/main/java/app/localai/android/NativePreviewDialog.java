package app.localai.android;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Insets;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.RectF;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.SparseArray;
import android.text.TextUtils;
import android.view.GestureDetector;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.view.VelocityTracker;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.animation.DecelerateInterpolator;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.OverScroller;
import android.widget.ProgressBar;
import android.widget.Switch;
import android.widget.TextView;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.FutureTask;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import java.util.function.IntConsumer;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

final class NativePreviewDialog {
    // Keep the photograph on the same dark stage for every toolbar palette.
    record Palette(int background, int surface, int accent, int track) {
        static final Palette TIDE = new Palette(0xff07101d, 0xff142b43, 0xff66b5ff, 0xff275981);

        static Palette from(String id) {
            return switch (id) {
                case "pine" -> new Palette(0xff0d1e1c, 0xff182e2a, 0xff83e4be, 0xff316452);
                case "copper" -> new Palette(0xff101927, 0xff1d2c40, 0xffffad77, 0xff754932);
                case "graphite" -> new Palette(0xff17191d, 0xff25282f, 0xff73dfcf, 0xff305f59);
                case "wine" -> new Palette(0xff24161e, 0xff39232b, 0xffff9dba, 0xff783851);
                default -> TIDE;
            };
        }
    }

    record Reference(boolean enabled, boolean primary) {}
    record Generation(boolean enabled, String label, String status) {}
    record Item(String metadata, List<String> urls, Reference reference, String thumb, String name, String downloadUrl,
                String tool, String archivePrimary, boolean snapshot, boolean branch, String phoneId) {
        Item(String metadata, List<String> urls, Reference reference, String thumb, String name, String downloadUrl,
             String tool, String archivePrimary, boolean snapshot) {
            this(metadata, urls, reference, thumb, name, downloadUrl, tool, archivePrimary, snapshot, false, null);
        }

        boolean available() {
            return phoneId != null || !urls.isEmpty();
        }

        boolean acceptsPrimary(String url) {
            if (urls.isEmpty()) return false;
            // Both endpoints passed PreviewMedia.nativeUrl. Recycled outputs can
            // name a separate archive entry or an input still in the live project.
            String output = urls.get(0);
            if (PreviewMedia.archived(output)) {
                if (archivePrimary == null) return false;
                if (PreviewMedia.archived(archivePrimary)) return url.equals(archivePrimary);
                if (!archivePrimary.contains("/assets/") || !archivePrimary.endsWith("/image")) return false;
                return url.equals(archivePrimary) || url.equals(archivePrimary.substring(0, archivePrimary.length() - 6) + "/heic");
            }
            int split = output.indexOf("/versions/");
            return split >= 0 && url.startsWith(output.substring(0, split) + "/assets/");
        }
    }

    interface Loader {
        Bitmap cached(Item item);
        Bitmap load(Item item, boolean original) throws IOException;
        Bitmap thumbnail(String path) throws IOException;
        boolean canPrefetch(Bitmap bitmap);
    }

    private static final int STAGE_COLOR = 0xff090a0d;
    private static final float MAX_ZOOM = 8f;
    private static final ThreadPoolExecutor DECODER = new ThreadPoolExecutor(1, 1, 0, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(1), runnable -> {
                Thread thread = new Thread(runnable, "LocalAI photo preview");
                thread.setDaemon(true);
                return thread;
            });
    // A slow reference must never block a swipe to the next output.
    private static final ThreadPoolExecutor REFERENCES = new ThreadPoolExecutor(0, 1, 12, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(1), runnable -> {
                Thread thread = new Thread(runnable, "LocalAI compare");
                thread.setDaemon(true);
                return thread;
            });

    private final Activity activity;
    private final List<Item> items;
    private final boolean animate;
    private final boolean longPressCompare;
    private final int compareLevel;
    private final FilmstripFeedback compareFeedback;
    private final boolean showPreviewArrows;
    private final Palette palette;
    private final Loader loader;
    private final IntConsumer finished;
    private final IntConsumer displayed;
    private final BiConsumer<String, Integer> sendAction;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Dialog dialog;
    private final LinearLayout root;
    private final LinearLayout header;
    private final TextView generationStatus;
    private final Button generate;
    private Generation generation;
    private final PreviewView preview;
    private final PreviewTransition transition;
    private final SparseArray<PreviewTransition.Source> sources = new SparseArray<>();
    private int capturedIndex = -1;
    private int followIndex = -1;
    private boolean followPosted, following, waitingForTarget;
    private final Runnable followFrame = this::followFrame;
    private final Runnable finishReturn = this::finishReturn;
    private boolean awaitingOpen;
    private boolean closing;
    private final Runnable showLoading = this::showLoading;
    private final PreviewFilmstrip filmstrip;
    private final FilmstripLayout stripLayout;
    private boolean showFilmstrip;
    private float chrome = 1f;
    private int safeLeft, safeTop, safeRight, safeBottom;
    private ValueAnimator chromeMotion;
    private final TextView metadata;
    private final ProgressBar progress;
    private final Button previousArrow;
    private final Button nextArrow;
    private final Button headerDelete;
    private final Button pickToggle, pickConfirm;
    private int pickerIndex = -1;
    private boolean canConfirmPick;
    private final Button download;
    private final Button snapshot;
    private final PreviewButton branch;
    private int deletableIndex = -1;
    private AlertDialog deletePrompt;
    private boolean deleting;
    private int replacementDirection;
    record CompareLayout(double x, double y) {}
    private final CompareLayout compareLayout;
    private final PreviewButton compare;
    private final Button trace;
    private final LinearLayout referenceBar;
    private final Button referenceSettings;
    private final Switch includeReference;
    private final LinearLayout errorControls;
    private final TextView error;

    private int selectedIndex;
    private int displayedIndex = -1;
    private boolean loadingOriginal;
    private boolean showingOriginal;
    private boolean openingPage = true;
    private int prefetchStep = 1;
    // A phone album has no shared bitmap cache. Keep just its next fit frame
    // while the dialog is open so the swipe can start on a sharp image.
    private Item phoneNeighbor;
    private Bitmap phoneFrame;
    private boolean closed;
    private boolean immersive;
    private boolean scrubbing;
    private Bitmap scratchImage;
    private int scratchIndex = -1;
    private int sharpScrub = -1;
    private final Runnable sharpenScrub = this::loadScrubFrame;
    private boolean settingsVisible;
    private Runnable traceBack;
    private boolean returningFromTrace;
    private boolean bindingReference;
    private volatile int selectionVersion;
    private int decodingIndex = -1;
    private FutureTask<Void> decodeTask;
    private FutureTask<Void> referenceTask;
    private int referenceGeneration;
    private Bitmap primary;
    private boolean primaryResolved;
    private boolean comparing;

    NativePreviewDialog(Activity activity, List<Item> items, int index, boolean animate, Palette palette,
                        boolean filmstripEnabled, FilmstripLayout stripLayout, int hapticLevel, int compareLevel,
                        boolean longPressCompare, boolean showPreviewArrows, CompareLayout compareLayout,
                        boolean picking, boolean scrollLongText, IntConsumer displayed,
                        BiConsumer<String, Integer> referenceAction, Loader loader,
                        Consumer<Item> save, IntConsumer finished) {
        this.activity = activity;
        this.items = new ArrayList<>(items);
        this.selectedIndex = index;
        this.animate = animate;
        this.longPressCompare = longPressCompare;
        this.compareLayout = compareLayout;
        this.compareLevel = compareLevel;
        this.compareFeedback = longPressCompare && FilmstripFeedback.valid(compareLevel) ? new FilmstripFeedback(activity) : null;
        this.showPreviewArrows = showPreviewArrows && items.size() > 1;
        this.palette = palette;
        this.showFilmstrip = filmstripEnabled && items.size() > 1;
        this.loader = loader;
        this.finished = finished;
        this.displayed = displayed;
        this.sendAction = referenceAction;

        dialog = new Dialog(activity, R.style.Theme_LocalAI) {
            @Override public void cancel() {
                if (traceBack != null) {
                    if (!returningFromTrace) traceBack.run();
                } else requestClose();
            }
            @Override public boolean dispatchTouchEvent(MotionEvent event) {
                return traceBack != null || super.dispatchTouchEvent(event);
            }
        };
        dialog.setOwnerActivity(activity);
        dialog.setCanceledOnTouchOutside(false);
        dialog.setOnDismissListener(ignored -> complete(-1));

        root = new LinearLayout(activity);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setMotionEventSplittingEnabled(false);
        root.setBackgroundColor(palette.background());
        FrameLayout scene = new FrameLayout(activity);
        scene.addView(root, MATCH_PARENT, MATCH_PARENT);
        dialog.setContentView(scene);
        Window window = dialog.getWindow();
        if (activity.getWindow().getDecorView().isHardwareAccelerated()) {
            window.addFlags(WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED);
        }
        window.setBackgroundDrawable(new ColorDrawable(android.graphics.Color.TRANSPARENT));
        window.setFormat(PixelFormat.TRANSLUCENT);
        window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        window.setWindowAnimations(0);
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets safe = insets.getInsetsIgnoringVisibility(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                safeLeft = safe.left;
                safeTop = safe.top;
                safeRight = safe.right;
                safeBottom = safe.bottom;
                applyInsets();
                return WindowInsets.CONSUMED;
            });
        }

        header = toolbar();
        root.addView(header, MATCH_PARENT, dp(44));
        int accent = palette.accent();
        View.OnClickListener requestDelete = view -> {
            if (deleteReady()) confirmDeletion(referenceAction);
        };
        headerDelete = new PreviewButton(activity, PreviewButton.Icon.DELETE, "删除当前图片", accent, requestDelete);
        headerDelete.setVisibility(View.INVISIBLE);
        if (picking) {
            pickToggle = button("多选", "多选并选中此图", 14, view -> pick("togglePick", referenceAction));
            pickConfirm = button("添加此图", "添加此图", 14, view -> pick("addPicked", referenceAction));
            pickToggle.setSingleLine();
            pickToggle.setAutoSizeTextTypeUniformWithConfiguration(10, 14, 1, android.util.TypedValue.COMPLEX_UNIT_SP);
            pickToggle.setTextColor(new ColorStateList(new int[][]{{android.R.attr.state_selected}, {}},
                    new int[]{accent, activity.getColor(R.color.text_primary)}));
            header.addView(pickToggle, dp(66), dp(44));
        } else {
            pickToggle = pickConfirm = null;
            if (!isPhonePreview()) header.addView(headerDelete, dp(44), dp(44));
        }
        referenceBar = new LinearLayout(activity);
        referenceBar.setGravity(Gravity.CENTER_VERTICAL);
        referenceBar.setVisibility(View.GONE);
        header.addView(referenceBar, WRAP_CONTENT, MATCH_PARENT);
        metadata = label(13, R.color.text_secondary);
        metadata.setGravity(Gravity.CENTER);
        metadata.setIncludeFontPadding(false);
        if (scrollLongText) {
            metadata.setSingleLine();
            metadata.setEllipsize(TextUtils.TruncateAt.MARQUEE);
            metadata.setMarqueeRepeatLimit(-1);
            metadata.setSelected(true);
        } else {
            metadata.setMaxLines(2);
            metadata.setAutoSizeTextTypeUniformWithConfiguration(9, 12, 1, android.util.TypedValue.COMPLEX_UNIT_SP);
            metadata.setEllipsize(TextUtils.TruncateAt.END);
        }
        header.addView(metadata, new LinearLayout.LayoutParams(0, MATCH_PARENT, 1));
        progress = new ProgressBar(activity, null, android.R.attr.progressBarStyleSmall);
        progress.setContentDescription("正在载入图片");
        progress.setIndeterminateTintList(ColorStateList.valueOf(accent));
        LinearLayout.LayoutParams progressParams = new LinearLayout.LayoutParams(dp(18), dp(18));
        progressParams.setMargins(dp(8), 0, dp(8), 0);
        header.addView(progress, progressParams);

        FrameLayout stage = new FrameLayout(activity);
        stage.setMotionEventSplittingEnabled(false);
        stage.setBackgroundColor(STAGE_COLOR);
        root.addView(stage, new LinearLayout.LayoutParams(MATCH_PARENT, 0, 1));
        preview = new PreviewView();
        stage.addView(preview, MATCH_PARENT, MATCH_PARENT);
        previousArrow = new PreviewButton(activity, PreviewButton.Icon.PREVIOUS, "上一张", accent, view -> navigate(-1));
        nextArrow = new PreviewButton(activity, PreviewButton.Icon.NEXT, "下一张", accent, view -> navigate(1));
        if (this.showPreviewArrows) {
            FrameLayout.LayoutParams back = new FrameLayout.LayoutParams(dp(44), dp(44), Gravity.LEFT | Gravity.CENTER_VERTICAL);
            FrameLayout.LayoutParams forward = new FrameLayout.LayoutParams(dp(44), dp(44), Gravity.RIGHT | Gravity.CENTER_VERTICAL);
            back.leftMargin = forward.rightMargin = dp(6);
            stage.addView(previousArrow, back);
            stage.addView(nextArrow, forward);
        }
        transition = new PreviewTransition(root, preview);
        scene.addView(transition, MATCH_PARENT, MATCH_PARENT);
        dialog.setOnKeyListener((ignored, key, event) -> {
            if (key != KeyEvent.KEYCODE_DPAD_LEFT && key != KeyEvent.KEYCODE_DPAD_RIGHT) return false;
            if (event.getAction() == KeyEvent.ACTION_DOWN) navigate(key == KeyEvent.KEYCODE_DPAD_LEFT ? -1 : 1);
            return true;
        });
        includeReference = new Switch(activity);
        includeReference.setContentDescription("参与生成");
        includeReference.setSwitchMinWidth(dp(40));
        includeReference.setThumbTintList(new ColorStateList(new int[][]{{android.R.attr.state_checked}, {}},
                new int[]{accent, activity.getColor(R.color.text_secondary)}));
        includeReference.setTrackTintList(new ColorStateList(new int[][]{{android.R.attr.state_checked}, {}},
                new int[]{palette.track(), 0xff414550}));
        includeReference.setOnCheckedChangeListener((button, checked) -> {
            if (!bindingReference && referenceReady() && !settingsVisible) {
                referenceAction.accept("toggleReference", displayedIndex);
            }
        });
        referenceBar.addView(includeReference, WRAP_CONTENT, MATCH_PARENT);
        referenceSettings = new PreviewButton(activity, PreviewButton.Icon.SETTINGS, "输入设置", accent, view -> {
            if (referenceReady() && !settingsVisible) referenceAction.accept("referenceSettings", displayedIndex);
        });
        header.addView(referenceSettings, dp(44), dp(44));

        this.stripLayout = stripLayout;
        filmstrip = new PreviewFilmstrip(activity, this.items, loader, index, accent, animate, showFilmstrip ? hapticLevel : 0,
                stripLayout, this::scrub, this::jump);
        LinearLayout.LayoutParams strip = new LinearLayout.LayoutParams(MATCH_PARENT, stripLayout.height);
        strip.bottomMargin = stripLayout.bottom;
        root.addView(filmstrip, strip);
        filmstrip.setVisibility(showFilmstrip ? View.VISIBLE : View.GONE);
        filmstrip.setActive(showFilmstrip);
        download = new PreviewButton(activity, PreviewButton.Icon.DOWNLOAD, "下载原图", accent, view -> {
            if (downloadReady()) save.accept(this.items.get(displayedIndex));
        });
        snapshot = new PreviewButton(activity, PreviewButton.Icon.SETTINGS, "生成快照", accent, view -> {
            if (snapshotReady()) referenceAction.accept("snapshot", displayedIndex);
        });
        snapshot.setVisibility(View.GONE);
        branch = new PreviewButton(activity, PreviewButton.Icon.BRANCH, "新建分支", accent, view -> {
            if (branchReady()) referenceAction.accept("branch", displayedIndex);
        });
        branch.setVisibility(View.GONE);
        compare = new PreviewButton(activity, PreviewButton.Icon.COMPARE, "按住查看输入主图，松开恢复输出",
                accent, view -> setComparing(!comparing));
        compare.setVisibility(View.GONE);
        compare.setOnKeyListener((view, key, event) -> {
            if (key != KeyEvent.KEYCODE_ENTER && key != KeyEvent.KEYCODE_SPACE && key != KeyEvent.KEYCODE_DPAD_CENTER) return false;
            setComparing(event.getAction() == KeyEvent.ACTION_DOWN);
            return true;
        });
        // Compare owns its touch stream, so View.onTouchEvent never schedules
        // the framework tooltip. Keep comparison immediate and release-only.
        Runnable compareHint = () -> {
            if (comparing && compare.isShown() && compare.isPressed()) compare.performLongClick();
        };
        compare.setOnTouchListener((view, event) -> {
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN -> {
                    setComparing(true);
                    if (comparing) view.postDelayed(compareHint, ViewConfiguration.getLongPressTimeout());
                }
                case MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_OUTSIDE,
                        MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_POINTER_UP -> setComparing(false);
                case MotionEvent.ACTION_MOVE -> {
                    int slop = ViewConfiguration.get(activity).getScaledTouchSlop();
                    if (event.getX() < -slop || event.getX() > view.getWidth() + slop
                            || event.getY() < -slop || event.getY() > view.getHeight() + slop) setComparing(false);
                }
                default -> { }
            }
            if (!comparing) view.removeCallbacks(compareHint);
            return true;
        });
        errorControls = toolbar();
        errorControls.setBackgroundColor(0xeb111216);
        stage.addView(errorControls, new FrameLayout.LayoutParams(MATCH_PARENT, dp(48), Gravity.BOTTOM));
        error = label(13, R.color.text_primary);
        error.setTextColor(0xffffabae);
        error.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        errorControls.addView(error, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        errorControls.addView(button("重试", "重新载入图片", 14, view -> select(selectedIndex)), dp(58), dp(44));
        errorControls.addView(button("网页预览", "在网页中预览", 14, view -> complete(selectedIndex)), dp(88), dp(44));
        errorControls.setVisibility(View.GONE);

        generationStatus = label(12, R.color.text_primary);
        generationStatus.setMaxLines(2);
        generationStatus.setEllipsize(TextUtils.TruncateAt.END);
        generationStatus.setPadding(dp(10), dp(5), dp(10), dp(5));
        GradientDrawable statusBackground = new GradientDrawable();
        statusBackground.setColor(0xc2111216);
        statusBackground.setCornerRadius(dp(12));
        generationStatus.setBackground(statusBackground);
        generationStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        FrameLayout.LayoutParams statusLayout = new FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT,
                Gravity.TOP | Gravity.CENTER_HORIZONTAL);
        statusLayout.setMargins(dp(38), dp(8), dp(38), 0);
        stage.addView(generationStatus, statusLayout);
        generate = button("生成图片", "生成图片", 14, view -> {
            if (!canGenerate()) return;
            view.setEnabled(false);
            referenceAction.accept("generate", displayedIndex);
        });
        Button primaryAction = picking ? pickConfirm : generate;
        primaryAction.setSingleLine();
        primaryAction.setAutoSizeTextTypeUniformWithConfiguration(10, 14, 1, android.util.TypedValue.COMPLEX_UNIT_SP);
        primaryAction.setTextColor(new ColorStateList(new int[][]{{-android.R.attr.state_enabled}, {}},
                new int[]{activity.getColor(R.color.text_secondary), accent}));
        GradientDrawable pill = new GradientDrawable();
        pill.setColor(palette.surface());
        pill.setCornerRadius(dp(20));
        primaryAction.setBackground(new RippleDrawable(ColorStateList.valueOf(0x33ffffff),
                new android.graphics.drawable.InsetDrawable(pill, 0, dp(3), 0, dp(3)), null));
        header.addView(primaryAction, dp(picking ? 86 : 64), dp(44));
        if (!isPhonePreview()) header.addView(download, dp(44), dp(44));
        header.addView(snapshot, dp(44), dp(44));
        header.addView(branch, dp(44), dp(44));
        if (compareLayout == null) {
            header.addView(compare, dp(44), dp(44));
        } else {
            compare.setFloating();
            stage.addView(compare, new FrameLayout.LayoutParams(dp(48), dp(48), Gravity.TOP | Gravity.LEFT));
            stage.addOnLayoutChangeListener((view, left, top, right, bottom, ol, ot, or, ob) ->
                    positionCompare(right - left, bottom - top));
        }
        trace = new PreviewButton(activity, PreviewButton.Icon.TRACE, "溯源", accent, view -> {
            if (itemReady() && !settingsVisible && !immersive && "trace".equals(this.items.get(displayedIndex).tool())) {
                referenceAction.accept("trace", displayedIndex);
            }
        });
        trace.setVisibility(View.GONE);
        header.addView(trace, dp(44), dp(44));
    }

    boolean isPhonePreview() {
        return !items.isEmpty() && items.get(0).phoneId() != null;
    }

    private Bitmap cached(Item item) {
        return item == phoneNeighbor ? phoneFrame : loader.cached(item);
    }

    public void show() {
        if (closed || dialog.isShowing()) return;
        if (activity.isFinishing() || activity.isDestroyed() || selectedIndex < 0 || selectedIndex >= items.size()) {
            complete(-1);
            return;
        }
        if (!items.get(selectedIndex).available()) {
            complete(selectedIndex);
            return;
        }
        awaitingOpen = ValueAnimator.areAnimatorsEnabled();
        if (awaitingOpen) root.setAlpha(0);
        dialog.show();
        dialog.getWindow().setLayout(MATCH_PARENT, MATCH_PARENT);
        select(selectedIndex);
        if (awaitingOpen) main.postDelayed(showLoading, 165);
    }

    void clearSources() {
        sources.clear();
    }

    void setSource(int index, PreviewTransition.Source target) {
        if (closed || (closing && !waitingForTarget) || index < 0 || index >= items.size()) return;
        if (target == null) sources.remove(index);
        else sources.put(index, target);
    }

    private void follow(int index) {
        if (index < 0 || index == followIndex) return;
        followIndex = index;
        following = true;
        sendAction.accept("follow", index);
    }

    private void followFrame() {
        followPosted = false;
        if (!closed && !closing && scrubbing) follow(selectedIndex);
    }

    void sourcesReady(int index) {
        if (index < 0 || index != followIndex || closed) return;
        following = false;
        if (waitingForTarget && index == capturedIndex) finishReturn();
    }

    private void showLoading() {
        if (!awaitingOpen || closed) return;
        awaitingOpen = false;
        root.animate().alpha(1).setDuration(130).start();
    }

    private boolean capturePhoto() {
        Bitmap photo = scratchImage != null ? scratchImage : preview.bitmap;
        if (photo == null || preview.getWidth() <= 0 || preview.getHeight() <= 0) return false;
        preview.endTransition();
        preview.imageBounds(photo);
        // During a fast fling the selected cell can be ahead of the frame on screen.
        capturedIndex = scratchImage != null ? scratchIndex : displayedIndex >= 0 ? displayedIndex : selectedIndex;
        transition.capture(photo, preview.bounds, sources.get(capturedIndex));
        return true;
    }

    private void startOpening() {
        if (!awaitingOpen || closed || closing) return;
        if (!preview.isLaidOut()) {
            preview.postOnAnimation(this::startOpening);
            return;
        }
        if (!capturePhoto()) return;
        main.removeCallbacks(showLoading);
        awaitingOpen = false;
        transition.open();
    }

    private void requestClose() {
        if (closed || closing) return;
        setComparing(false);
        main.removeCallbacks(followFrame);
        closing = true;
        if (chromeMotion != null) chromeMotion.cancel();
        filmstrip.setActive(false);
        if (!ValueAnimator.areAnimatorsEnabled() || settingsVisible || (!transition.active() && !capturePhoto())) {
            complete(-1);
            return;
        }
        root.animate().cancel();
        transition.setClickable(true);
        // A fling may still be ahead of the thumbnail actually on screen.
        // Reconcile that last frame before returning, without waiting for decode.
        if (sources.get(capturedIndex) == null || following || scrubbing) follow(capturedIndex);
        if (following) {
            waitingForTarget = true;
            main.postDelayed(finishReturn, 100);
        } else finishReturn();
    }

    private void finishReturn() {
        if (closed) return;
        waitingForTarget = false;
        main.removeCallbacks(finishReturn);
        // A pull already captured the bitmap. Keep its current position and
        // scale as the starting frame for the same return animation as Back.
        transition.close(sources.get(capturedIndex), () -> complete(-1));
    }

    public void dismiss() {
        complete(-1);
    }

    private void applyInsets() {
        root.setPadding(Math.round(safeLeft * chrome), Math.round(safeTop * chrome),
                Math.round(safeRight * chrome), Math.round(safeBottom * chrome));
    }

    private void setChrome(float amount) {
        chrome = amount;
        float hidden = 1f - amount;
        // The bars slide outside the viewport. The same motion gives the image
        // the freed space gradually, without re-decoding or resetting its zoom.
        LinearLayout.LayoutParams top = (LinearLayout.LayoutParams) header.getLayoutParams();
        top.topMargin = -Math.round(dp(44) * hidden);
        if (showFilmstrip) {
            LinearLayout.LayoutParams strip = (LinearLayout.LayoutParams) filmstrip.getLayoutParams();
            strip.bottomMargin = stripLayout.bottom - Math.round((stripLayout.height + stripLayout.bottom) * hidden);
        }
        int visibility = amount > 0 ? View.VISIBLE : View.INVISIBLE;
        header.setVisibility(visibility);
        if (showFilmstrip) filmstrip.setVisibility(visibility);
        header.setAlpha(amount);
        generationStatus.setAlpha(amount);
        errorControls.setAlpha(amount);
        filmstrip.setAlpha(amount);
        updateArrows();
        updateCompareIcon();
        applyInsets();
        root.requestLayout();
    }

    private void animateChrome() {
        if (chromeMotion != null) chromeMotion.cancel();
        float target = immersive ? 0f : 1f;
        filmstrip.setActive(showFilmstrip && !immersive);
        if (!ValueAnimator.areAnimatorsEnabled() || chrome == target) {
            setChrome(target);
            return;
        }
        ValueAnimator animator = ValueAnimator.ofFloat(chrome, target);
        chromeMotion = animator;
        animator.setInterpolator(new DecelerateInterpolator(1.35f));
        animator.setDuration(Math.round(210f * Math.abs(chrome - target)));
        animator.addUpdateListener(frame -> setChrome((float) frame.getAnimatedValue()));
        animator.addListener(new AnimatorListenerAdapter() {
            @Override public void onAnimationEnd(Animator animation) {
                if (chromeMotion == animation) chromeMotion = null;
            }
        });
        animator.start();
    }

    @SuppressWarnings("deprecation")
    private void toggleImmersive() {
        if (closed || closing || settingsVisible || comparing || transition.active()) return;
        if (scrubbing) jump(selectedIndex);
        if (closed) return;
        immersive = !immersive;
        generate.setEnabled(canGenerate());
        updateActions();
        animateChrome();
        Window window = dialog.getWindow();
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController bars = window.getInsetsController();
            if (bars != null) {
                bars.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                if (immersive) bars.hide(WindowInsets.Type.systemBars());
                else bars.show(WindowInsets.Type.systemBars());
            }
            root.requestApplyInsets();
        } else {
            window.getDecorView().setSystemUiVisibility(immersive
                    ? View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    : View.SYSTEM_UI_FLAG_VISIBLE);
        }
    }

    private void loadScrubFrame() {
        if (closed || closing || !scrubbing || selectedIndex < 0 || selectedIndex >= items.size()
                || sharpScrub == selectedIndex || decodingIndex == selectedIndex) return;
        if (items.get(selectedIndex).available()) startDecode(selectedIndex);
    }

    private void scrub(int index, Bitmap thumbnail) {
        if (closed || closing || comparing || settingsVisible) return;
        if (transition.active()) transition.clear();
        boolean changed = !scrubbing || selectedIndex != index;
        if (changed) {
            main.removeCallbacks(sharpenScrub);
            sharpScrub = -1;
            if (decodingIndex != index || loadingOriginal) cancelDecode();
        }
        if (!scrubbing) {
            openingPage = false;
            scrubbing = true;
            clearPrimary();
            preview.endTransition();
            setFailure(false);
        }
        selectedIndex = index;
        if (changed && !followPosted) {
            followPosted = true;
            main.postDelayed(followFrame, 75);
        }
        // A delayed thumbnail must never replace a sharp frame. The dwell
        // timer follows the selected item, not pointer move events.
        if (sharpScrub == index) return;
        Bitmap cached = index == displayedIndex ? preview.bitmap : cached(items.get(index));
        if (cached != null) sharpScrub = index;
        else if (changed && decodingIndex != index) main.postDelayed(sharpenScrub, 100);
        // A fast fling may outrun thumbnail decoding. Keep the last preview
        // until the selected frame is ready rather than flashing the start image.
        if (cached != null || thumbnail != null) {
            scratchIndex = index;
            scratchImage = cached != null ? cached : thumbnail;
        }
        preview.invalidate();
        updateControls(false);
    }

    private void jump(int index) {
        if (closed) return;
        if (settingsVisible || comparing || (!scrubbing && index == selectedIndex && index == displayedIndex)) {
            filmstrip.center(selectedIndex, false);
            return;
        }
        select(index, !scrubbing);
    }

    private void navigate(int step) {
        if (settingsVisible || closing || closed) return;
        setComparing(false);
        if (hasNeighbor(step)) select(selectedIndex + step);
    }

    private boolean hasNeighbor(int step) {
        int target = selectedIndex + step;
        return target >= 0 && target < items.size();
    }

    private void select(int index) {
        select(index, false);
    }

    private void select(int index, boolean stripTap) {
        if (closed || closing) return;
        main.removeCallbacks(sharpenScrub);
        main.removeCallbacks(followFrame);
        followPosted = false;
        if (index != selectedIndex || scrubbing || replacementDirection != 0) follow(index);
        int direction = replacementDirection != 0 ? replacementDirection : Integer.compare(index, selectedIndex);
        if (direction != 0) {
            prefetchStep = direction;
            openingPage = false;
            showLoading();
        }
        // A direct strip selection is a cut, even halfway through a prior swipe.
        // Keep the new prefetch direction, but animate neither the image nor the rail.
        if (stripTap) {
            preview.endTransition();
            direction = 0;
        }
        Bitmap held = scrubbing && sharpScrub == index ? scratchImage : null;
        Bitmap heldThumb = scrubbing && scratchIndex == index ? scratchImage : null;
        sharpScrub = -1;
        if (transition.active()) transition.clear();
        if (!scrubbing || selectedIndex != index || displayedIndex == index) scratchImage = null;
        scrubbing = false;
        filmstrip.center(index, !stripTap);
        preview.invalidate();
        clearPrimary();
        selectedIndex = index;
        Item item = items.get(index);
        if (!item.available()) {
            complete(index);
            return;
        }

        setFailure(false);
        if (index == displayedIndex) {
            preview.settleDrag();
            updateControls(false);
            requestPrimary();
            requestPhotoDetail();
            return;
        }
        if (loadingOriginal) cancelDecode();
        showingOriginal = false;
        Bitmap cached = held != null ? held : cached(item);
        phoneNeighbor = null;
        phoneFrame = null;
        if (cached != null) {
            showBitmap(index, cached, direction);
            return;
        }

        // Commit the new page immediately. A thumbnail or a blank page can
        // move under the next gesture, but neither enables full-image actions.
        displayedIndex = deletableIndex = pickerIndex = -1;
        if (replacementDirection != 0) preview.bitmap = null;
        replacementDirection = 0;
        scratchImage = null;
        Bitmap tile = heldThumb != null ? heldThumb : filmstrip.cachedFrame(index);
        preview.showBitmap(tile, direction);
        preview.setContentDescription(item.metadata());
        updateControls(true);
        if (tile == null) {
            filmstrip.prepareFrame(index, thumbnail -> {
                if (closed || closing || scrubbing || selectedIndex != index || displayedIndex >= 0 || preview.bitmap != null) return;
                preview.showBitmap(thumbnail, 0);
                startOpening();
            });
        } else startOpening();
        // Keep a prefetch already decoding this exact page.
        if (decodingIndex != index) startDecode(index);
    }

    private void startDecode(int index) {
        startDecode(index, false);
    }

    private void startDecode(int index, boolean original) {
        cancelDecode();
        loadingOriginal = original;
        int version = ++selectionVersion;
        Item item = items.get(index);
        FutureTask<Void> task = new FutureTask<>(() -> {
            decode(index, version, item, original);
            return null;
        });
        decodeTask = task;
        decodingIndex = index;
        try {
            DECODER.execute(task);
        } catch (RejectedExecutionException ignored) {
            onDecoded(index, version, null, false);
        }
    }

    private void decode(int index, int version, Item item, boolean original) {
        Bitmap decoded;
        boolean missing = false;
        try {
            decoded = loader.load(item, original);
        } catch (PreviewMedia.MissingCloudPreview legacy) {
            missing = true;
            decoded = null;
        } catch (IOException | RuntimeException | OutOfMemoryError ignored) {
            decoded = null;
        }
        Bitmap result = decoded;
        boolean legacy = missing;
        if (version == selectionVersion && !Thread.currentThread().isInterrupted()) {
            main.post(() -> onDecoded(index, version, result, legacy));
        }
    }

    private void onDecoded(int index, int version, Bitmap bitmap, boolean legacy) {
        if (closed || closing || version != selectionVersion) return;
        boolean original = loadingOriginal;
        loadingOriginal = false;
        decodeTask = null;
        decodingIndex = -1;
        if (original && index == displayedIndex && index == selectedIndex && !scrubbing) {
            // Keep the existing frame and its normalized pan/zoom even on failure.
            if (bitmap != null) {
                showingOriginal = true;
                preview.showBitmap(bitmap, 0);
            }
            return;
        }
        if (index != selectedIndex || index == displayedIndex) {
            if (bitmap != null && !scrubbing && selectedIndex == displayedIndex) {
                if (isPhonePreview() && index != selectedIndex) {
                    phoneNeighbor = items.get(index);
                    phoneFrame = bitmap;
                }
                preview.acceptAdjacent(index, bitmap);
            }
            return;
        }
        if (scrubbing) {
            if (bitmap != null) {
                sharpScrub = index;
                scratchIndex = index;
                scratchImage = bitmap;
                preview.invalidate();
            }
            return;
        }
        if (legacy) {
            // Old servers lack /preview. Only the committed page may fall back.
            startDecode(index, true);
        } else if (bitmap != null) {
            showingOriginal = original;
            showBitmap(index, bitmap, 0);
        } else if (openingPage) {
            complete(index);
        } else {
            scratchImage = null;
            preview.invalidate();
            if (immersive) toggleImmersive();
            setFailure(true);
            updateControls(false);
        }
    }

    private void requestPhotoDetail() {
        if (closed || closing || scrubbing || displayedIndex < 0 || displayedIndex != selectedIndex
                || showingOriginal || loadingOriginal || preview.zoom <= 1f) return;
        Item item = items.get(displayedIndex);
        if (item.phoneId() != null || PreviewMedia.cameraOriginal(item.urls().get(0)) != null)
            startDecode(displayedIndex, true);
    }

    private void showBitmap(int index, Bitmap bitmap, int direction) {
        openingPage = false;
        replacementDirection = 0;
        displayedIndex = index;
        preview.showBitmap(bitmap, direction);
        scratchImage = null;
        preview.setContentDescription(items.get(index).metadata());
        updateControls(false);
        startOpening();
        requestPrimary();
        requestPhotoDetail();
        prefetch(index, prefetchStep, bitmap);
    }

    private void requestPrimary() {
        displayed.accept(displayedIndex);
    }

    void preparePrimary(int index, List<String> urls) {
        if (closed || scrubbing || index < 0 || index != selectedIndex || index != displayedIndex) return;
        Item item = items.get(index);
        if (!"compare".equals(item.tool())) return;
        if (urls.isEmpty() || !urls.stream().allMatch(item::acceptsPrimary)) {
            clearPrimary();
            readyPrimary(null);
            return;
        }
        Item source = new Item("输入主图", urls, null, "", "", null, "", null, false);
        Bitmap cached = loader.cached(source);
        if (cached != null) {
            readyPrimary(cached);
            return;
        }
        int version = ++referenceGeneration;
        referenceTask = new FutureTask<>(() -> {
            Bitmap loaded;
            try {
                loaded = loader.load(source, false);
            } catch (IOException | RuntimeException | OutOfMemoryError unavailable) {
                loaded = null;
            }
            Bitmap result = loaded;
            main.post(() -> {
                if (closed || version != referenceGeneration || index != displayedIndex) return;
                referenceTask = null;
                readyPrimary(result);
            });
            return null;
        });
        try {
            REFERENCES.execute(referenceTask);
        } catch (RejectedExecutionException unavailable) {
            clearPrimary();
            readyPrimary(null);
        }
    }

    private void readyPrimary(Bitmap bitmap) {
        primaryResolved = true;
        primary = bitmap;
        updateCompareIcon();
    }

    private void positionCompare(int width, int height) {
        float density = activity.getResources().getDisplayMetrics().density;
        float w = width / density;
        float h = height / density;
        float left = 6 + clamp((float) compareLayout.x(), 0, 1) * (w - 60);
        float top = 6 + clamp((float) compareLayout.y(), 0, 1) * (h - 60);
        if (showPreviewArrows && Math.abs(top + 24 - h / 2) < 48) {
            left = w < 152 ? (w - 48) / 2 : clamp(left, 52, w - 100);
        }
        compare.setTranslationX(clamp(left * density, 0, Math.max(0, width - dp(48))));
        compare.setTranslationY(clamp(top * density, 0, Math.max(0, height - dp(48))));
    }

    private void updateCompareIcon() {
        String tool = itemReady() ? items.get(displayedIndex).tool() : "";
        boolean canTrace = "trace".equals(tool);
        trace.setVisibility(canTrace ? View.VISIBLE : View.GONE);
        trace.setEnabled(!immersive && !settingsVisible);
        boolean enabled = primary != null && !immersive && !settingsVisible;
        if (compareLayout != null) {
            boolean visible = "compare".equals(tool) && primary != null && !settingsVisible && chrome > 0;
            compare.setVisibility(visible ? View.VISIBLE : View.INVISIBLE);
            compare.setClickable(enabled);
            compare.setAlpha(chrome);
        } else {
            compare.setVisibility(canTrace ? View.GONE : "compare".equals(tool) ? View.VISIBLE : View.INVISIBLE);
            compare.setAlpha(primary == null ? .42f : 1f);
        }
        compare.setEnabled(enabled);
        compare.setContentDescription(primary != null ? "按住查看输入主图，松开恢复输出"
                : primaryResolved ? "输入主图不可用" : "正在加载输入主图");
    }

    private void clearPrimary() {
        setComparing(false);
        ++referenceGeneration;
        if (referenceTask != null) {
            referenceTask.cancel(true);
            REFERENCES.remove(referenceTask);
            referenceTask = null;
        }
        primary = null;
        primaryResolved = false;
        updateCompareIcon();
    }

    private void setComparing(boolean held) {
        if (comparing == held || (held && (!itemReady() || primary == null || settingsVisible))) return;
        comparing = held;
        if (held) {
            if (transition.active()) transition.clear();
            preview.endTransition();
        }
        compare.setPressed(held);
        compare.setSelected(held);
        preview.setContentDescription(held ? "输入主图" : items.get(displayedIndex).metadata());
        updateActions();
        updateArrows();
        preview.invalidate();
    }

    private void prefetch(int index, int direction, Bitmap bitmap) {
        if (decodeTask != null || !loader.canPrefetch(bitmap)) return;
        if (!prefetchNeighbor(index + direction)) prefetchNeighbor(index - direction);
    }

    private boolean prefetchNeighbor(int index) {
        if (index < 0 || index >= items.size()) return false;
        Item item = items.get(index);
        if (!item.available() || (item.phoneId() == null && PreviewMedia.archived(item.urls().get(0)))
                || cached(item) != null) return false;
        startDecode(index);
        return true;
    }

    private void cancelDecode() {
        if (decodeTask == null) return;
        ++selectionVersion;
        decodeTask.cancel(true);
        loadingOriginal = false;
        DECODER.remove(decodeTask);
        decodeTask = null;
        decodingIndex = -1;
    }

    private void complete(int webIndex) {
        main.removeCallbacks(followFrame);
        main.removeCallbacks(finishReturn);
        if (closed) return;
        main.removeCallbacks(sharpenScrub);
        closed = true;
        dismissDeletePrompt();
        awaitingOpen = false;
        main.removeCallbacks(showLoading);
        root.animate().cancel();
        transition.clear();
        preview.releaseVelocity();
        if (chromeMotion != null) chromeMotion.cancel();
        filmstrip.close();
        phoneNeighbor = null;
        phoneFrame = null;
        scratchImage = null;
        ++selectionVersion;
        cancelDecode();
        clearPrimary();
        preview.endTransition();
        preview.bitmap = null;
        // A hidden dialog still owns its window while the web settings sheet is open.
        dialog.dismiss();
        finished.accept(webIndex);
    }

    private boolean itemReady() {
        return !closed && !closing && !scrubbing && displayedIndex >= 0 && selectedIndex == displayedIndex
                && preview.bitmap != null;
    }

    private boolean referenceReady() {
        return itemReady() && items.get(displayedIndex).reference() != null;
    }

    private boolean deleteReady() {
        return pickToggle == null && itemReady() && deletableIndex == displayedIndex && !comparing && !settingsVisible && !immersive
                && !isPhonePreview()
                && !PreviewMedia.archived(items.get(displayedIndex).urls().get(0))
                && !PreviewMedia.cloud(items.get(displayedIndex).urls().get(0));
    }

    private void confirmDeletion(BiConsumer<String, Integer> action) {
        if (deletePrompt != null || activity.isFinishing() || activity.isDestroyed()) return;
        int target = displayedIndex;
        Item item = items.get(target);
        boolean reference = item.reference() != null;
        String message = reference ? "只从当前项目移除，图库原图和已提交的任务会保留。"
                : item.urls().get(0).contains("/outputs/") ? "只删除这一张生成图，保留其余图片和生成记录。可在设置中恢复。"
                : "可在设置中恢复。仍有项目或历史版本使用的图片不能删除。";
        // Leave the full-screen window attached, with its exact pan and zoom.
        AlertDialog prompt = new AlertDialog.Builder(activity)
                .setTitle(reference ? "移除这张参考图？" : "将这张图片移入回收站？")
                .setMessage(message)
                .setNegativeButton("取消", null)
                .setPositiveButton(reference ? "确认移除" : "移入回收站", null)
                .create();
        deletePrompt = prompt;
        prompt.setOnDismissListener(ignored -> {
            if (deletePrompt == prompt) deletePrompt = null;
        });
        prompt.show();
        Button confirm = prompt.getButton(AlertDialog.BUTTON_POSITIVE);
        confirm.setTextColor(0xffff9a9f);
        confirm.setOnClickListener(view -> {
            if (deletePrompt != prompt || deleting) return;
            if (!deleteReady() || target != displayedIndex) {
                prompt.dismiss();
                return;
            }
            deleting = true;
            prompt.setCancelable(false);
            prompt.setCanceledOnTouchOutside(false);
            prompt.getButton(AlertDialog.BUTTON_NEGATIVE).setEnabled(false);
            confirm.setEnabled(false);
            confirm.setText("正在处理…");
            action.accept("confirmDelete", target);
        });
    }

    private void dismissDeletePrompt() {
        deleting = false;
        if (deletePrompt != null) {
            deletePrompt.dismiss();
            deletePrompt = null;
        }
    }

    void deleteFailed(int target, String message) {
        if (closed || !deleting || deletePrompt == null || target != displayedIndex) return;
        deleting = false;
        deletePrompt.setMessage(message);
        deletePrompt.setCancelable(true);
        deletePrompt.setCanceledOnTouchOutside(true);
        deletePrompt.getButton(AlertDialog.BUTTON_NEGATIVE).setEnabled(true);
        Button confirm = deletePrompt.getButton(AlertDialog.BUTTON_POSITIVE);
        confirm.setEnabled(deleteReady());
        confirm.setText(items.get(target).reference() != null ? "确认移除" : "移入回收站");
    }

    void applyDeletion(int target, int[] positions, int index, PreviewTransition.Source nextSource, boolean retain) {
        if (closed || closing || target != displayedIndex) return;
        if (retain) {
            if (!itemReady() || deleting || !"trace".equals(items.get(target).tool())
                    || index < 0 || index >= positions.length || positions[index] != target) return;
        } else if (!deleting) return;
        if (positions.length == 0) {
            complete(-1);
            return;
        }
        if (index < 0 || index >= positions.length) return;
        List<Item> survivors = new ArrayList<>(positions.length);
        int previous = -1;
        for (int position : positions) {
            if (position <= previous || position >= items.size() || (!retain && position == target)) return;
            survivors.add(items.get(position));
            previous = position;
        }
        cancelDecode();
        clearPrimary();
        preview.endTransition();
        replacementDirection = retain ? 0 : positions[index] > target ? 1 : -1;
        displayedIndex = deletableIndex = -1;
        selectedIndex = index;
        items.clear();
        items.addAll(survivors);
        followIndex = -1;
        following = false;
        clearSources();
        setSource(index, nextSource);
        showFilmstrip = showFilmstrip && items.size() > 1;
        if (!showFilmstrip) filmstrip.setVisibility(View.GONE);
        filmstrip.retain(positions, index, showFilmstrip && !immersive && !settingsVisible);
        if (retain) {
            // The displayed bitmap and pan/zoom belong to the surviving input.
            displayedIndex = index;
            updateControls(false);
            requestPrimary();
            return;
        }
        select(index);
        dismissDeletePrompt();
    }

    private boolean downloadReady() {
        return itemReady() && !comparing && !settingsVisible && !immersive
                && items.get(displayedIndex).downloadUrl() != null;
    }

    private boolean hasSnapshot() {
        return pickToggle == null && itemReady() && items.get(displayedIndex).snapshot();
    }

    boolean canOpenSnapshot(int target) {
        return !closed && !closing && target == displayedIndex && snapshotReady();
    }

    private boolean snapshotReady() {
        return hasSnapshot() && !comparing && !settingsVisible && !immersive && !deleting;
    }

    private boolean hasBranch() {
        return pickToggle == null && itemReady() && items.get(displayedIndex).branch();
    }

    private boolean branchReady() {
        return hasBranch() && !comparing && !settingsVisible && !immersive && !deleting && deletePrompt == null;
    }

    private void updateActions() {
        headerDelete.setVisibility(deleteReady() ? View.VISIBLE : View.INVISIBLE);
        download.setVisibility(downloadReady() ? View.VISIBLE : View.INVISIBLE);
        // Keep the compare button under the finger during a hold.
        snapshot.setVisibility(snapshotReady() ? View.VISIBLE : hasSnapshot() ? View.INVISIBLE : View.GONE);
        branch.setVisibility(branchReady() ? View.VISIBLE : hasBranch() ? View.INVISIBLE : View.GONE);
        if (pickToggle == null) return;
        boolean ready = itemReady() && pickerIndex == displayedIndex && !comparing && !immersive;
        pickToggle.setVisibility(ready ? View.VISIBLE : View.INVISIBLE);
        pickConfirm.setEnabled(ready && canConfirmPick);
    }

    private void pick(String action, BiConsumer<String, Integer> send) {
        if (!itemReady() || comparing || immersive || pickerIndex != displayedIndex) return;
        // Wait for the grid's updated order before accepting another action.
        pickerIndex = -1;
        updateActions();
        send.accept(action, displayedIndex);
    }

    void updatePicker(int index, boolean multiple, int count, int rank) {
        if (pickToggle == null || closed || index < 0 || index != displayedIndex || rank < 0 || rank > count) return;
        pickerIndex = index;
        canConfirmPick = !multiple || count > 0;
        pickToggle.setSelected(rank > 0);
        pickToggle.setText(rank > 0 ? "✓ " + rank : multiple ? "选择此图" : "多选");
        pickToggle.setContentDescription(rank > 0 ? "取消选择第 " + rank + " 张" : multiple ? "选择此图" : "多选并选中此图");
        pickConfirm.setText(multiple ? "添加 " + count + " 张" : "添加此图");
        pickConfirm.setContentDescription(pickConfirm.getText());
        updateActions();
    }

    void setDeleteAllowed(int index, boolean allowed) {
        if (closed || index < 0 || index != displayedIndex) return;
        deletableIndex = allowed ? index : -1;
        updateActions();
    }

    private boolean canGenerate() {
        return generation != null && generation.enabled() && !immersive && !settingsVisible && referenceReady();
    }

    void updateGeneration(Generation state) {
        if (closed) return;
        generation = state;
        if (state != null) {
            generate.setText("生成图片".equals(state.label()) ? "生成" : state.label());
            generate.setContentDescription(state.label());
            generationStatus.setText(state.status());
        }
        updateGenerationBar();
    }

    private void updateGenerationBar() {
        boolean visible = generation != null && referenceReady();
        boolean hasStatus = visible && !generation.status().isEmpty() && !"按当前设置生成".equals(generation.status())
                && !generation.status().startsWith("已生成 ");
        generationStatus.setVisibility(hasStatus ? View.VISIBLE : View.GONE);
        generate.setVisibility(visible ? View.VISIBLE : View.GONE);
        generate.setEnabled(canGenerate());
    }

    void setReferenceGray(int percent) {
        if (showFilmstrip) filmstrip.setReferenceGray(percent);
    }

    void updateReference(int index, Reference reference) {
        if (closed || index < 0 || index >= items.size()) return;
        Item item = items.get(index);
        if (item.reference() == null) return;
        if (!reference.equals(item.reference())) {
            items.set(index, new Item(item.metadata(), item.urls(), reference, item.thumb(), item.name(), item.downloadUrl(),
                    item.tool(), item.archivePrimary(), item.snapshot(), item.branch(), item.phoneId()));
            if (showFilmstrip && item.reference().enabled() != reference.enabled()) filmstrip.invalidate();
        }
        if (index == visibleIndex()) updateReferenceBar();
    }

    // Keep the source window and its exact transform until the WebView has
    // drawn its full-screen gallery. Only one layer fades at a time.
    void holdForTrace(Runnable back) {
        traceBack = back;
        returningFromTrace = false;
        settingsVisible = true;
        setComparing(false);
        if (transition.active()) transition.clear();
        preview.endTransition();
        root.animate().cancel();
        root.setAlpha(1f);
    }

    void revealTrace() {
        if (closed || traceBack == null || returningFromTrace) return;
        root.animate().alpha(0f).setDuration(animate && ValueAnimator.areAnimatorsEnabled() ? 155 : 0)
                .withEndAction(() -> {
                    if (!closed && traceBack != null && !returningFromTrace) {
                        dialog.hide();
                        filmstrip.setActive(false);
                    }
                }).start();
    }

    void returnFromTrace(Runnable ready) {
        if (closed || traceBack == null || returningFromTrace) return;
        returningFromTrace = true;
        root.animate().cancel();
        if (activity.isFinishing() || activity.isDestroyed()) { dismiss(); return; }
        filmstrip.setActive(showFilmstrip && !immersive);
        dialog.show();
        root.animate().alpha(1f).setDuration(animate && ValueAnimator.areAnimatorsEnabled() ? 155 : 0)
                .withEndAction(() -> root.postOnAnimation(() -> {
                    if (!closed && returningFromTrace) ready.run();
                })).start();
    }

    void finishTrace() {
        if (closed || traceBack == null) return;
        traceBack = null;
        returningFromTrace = false;
        root.animate().cancel();
        root.setAlpha(1f);
        setSettingsVisible(displayedIndex, false);
    }

    void setSettingsVisible(int index, boolean visible) {
        if (settingsVisible == visible || index != displayedIndex || !itemReady()) return;
        if (visible && !dialog.isShowing()) return;
        if (activity.isFinishing() || activity.isDestroyed()) {
            dismiss();
            return;
        }
        settingsVisible = visible;
        if (visible) setComparing(false);
        updateCompareIcon();
        generate.setEnabled(canGenerate());
        updateActions();
        filmstrip.setActive(showFilmstrip && !visible && !immersive);
        // Reuse the attached window. Calling this viewer's show() would select the image again.
        if (visible) dialog.hide();
        else dialog.show();
    }

    private void updateReferenceBar() {
        updateGenerationBar();
        Reference reference = referenceReady() ? items.get(displayedIndex).reference() : null;
        referenceBar.setVisibility(reference == null ? View.GONE : View.VISIBLE);
        referenceSettings.setVisibility(reference == null ? View.GONE : View.VISIBLE);
        String description = items.get(visibleIndex()).metadata();
        if (reference != null) {
            int split = description.indexOf(" · ");
            String role = reference.primary() ? "主图" : "";
            if (split >= 0) {
                String ratio = description.substring(split + " · ".length());
                description = description.substring(0, split) + "\n" + (role.isEmpty() ? "" : "主图 · ") + ratio;
            } else if (!role.isEmpty()) {
                description = description.isEmpty() ? role : role + "\n" + description;
            }
        }
        metadata.setText(description);
        if (reference == null) return;
        if (includeReference.isChecked() != reference.enabled()) {
            bindingReference = true;
            includeReference.setChecked(reference.enabled());
            bindingReference = false;
        }
    }

    private int visibleIndex() {
        return scrubbing || scratchImage != null || displayedIndex < 0 ? selectedIndex : displayedIndex;
    }

    private void updateArrows() {
        if (!showPreviewArrows) return;
        previousArrow.setAlpha(chrome);
        nextArrow.setAlpha(chrome);
        boolean show = chrome > 0 && !immersive && !scrubbing && !comparing;
        previousArrow.setVisibility(show && hasNeighbor(-1) ? View.VISIBLE : View.INVISIBLE);
        nextArrow.setVisibility(show && hasNeighbor(1) ? View.VISIBLE : View.INVISIBLE);
    }

    private void updateControls(boolean loading) {
        progress.setVisibility(loading ? View.VISIBLE : View.GONE);
        updateArrows();
        updateCompareIcon();
        updateActions();
        updateReferenceBar();
    }

    private void setFailure(boolean failed) {
        errorControls.setVisibility(failed ? View.VISIBLE : View.GONE);
        if (failed) error.setText("图片载入失败");
    }

    private LinearLayout toolbar() {
        LinearLayout row = new LinearLayout(activity);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(10), 0, dp(10), 0);
        return row;
    }

    private TextView label(int size, int color) {
        TextView view = new TextView(activity);
        view.setTextSize(size);
        view.setTextColor(activity.getColor(color));
        return view;
    }

    private Button button(String text, String description, int size, View.OnClickListener click) {
        Button button = new Button(activity);
        button.setText(text);
        button.setTextSize(size);
        button.setContentDescription(description);
        button.setAllCaps(false);
        button.setMinWidth(0);
        button.setMinimumWidth(0);
        button.setPadding(0, 0, 0, 0);
        button.setTextColor(new ColorStateList(new int[][]{{-android.R.attr.state_enabled}, {}},
                new int[]{activity.getColor(R.color.text_secondary), activity.getColor(R.color.text_primary)}));
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(palette == Palette.TIDE ? 0xf11b2a3e : palette.surface());
        shape.setCornerRadius(dp(8));
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(0x35ffffff), shape, null));
        button.setStateListAnimator(null);
        button.setOnClickListener(click);
        return button;
    }

    private int dp(int value) {
        return Math.round(value * activity.getResources().getDisplayMetrics().density);
    }

    private static float clamp(float value, float min, float max) {
        return Math.max(min, Math.min(value, max));
    }

    private final class PreviewView extends View {
        private final Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG);
        private final RectF bounds = new RectF();
        private final ScaleGestureDetector pinch;
        private final GestureDetector taps;
        private final int touchSlop;
        private Bitmap bitmap;
        private Bitmap outgoing;
        private Bitmap adjacent;
        private int adjacentStep;
        private ValueAnimator motion;
        private float transitionProgress;
        private int transitionDirection;
        private float outgoingOffset;
        private float dragOffset;
        private float startOffset;
        private float targetZoom;
        private float zoom = 1f;
        // The requested point at the viewport center in image coordinates, independent of display clamping.
        private float anchorX = .5f;
        private float anchorY = .5f;
        private float downX;
        private float downY;
        private float lastX;
        private float lastY;
        private float edgeX;
        private float edgeY;
        private float focusX;
        private float focusY;
        private boolean swipe;
        private boolean dragging;
        private boolean pulling;
        private boolean heldGesture;
        private int downIndex = -1;
        private VelocityTracker velocity;
        private final OverScroller panFling = new OverScroller(activity);
        private final PhotoPanVelocity panVelocity = new PhotoPanVelocity();
        private final int minFlingSpeed, maxFlingSpeed;
        private boolean interruptedFling;

        PreviewView() {
            super(activity);
            setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_YES);
            ViewConfiguration config = ViewConfiguration.get(activity);
            touchSlop = config.getScaledTouchSlop();
            minFlingSpeed = config.getScaledMinimumFlingVelocity();
            maxFlingSpeed = config.getScaledMaximumFlingVelocity();
            taps = new GestureDetector(activity, new GestureDetector.SimpleOnGestureListener() {
                @Override public boolean onDown(MotionEvent event) {
                    return true;
                }

                @Override public boolean onSingleTapConfirmed(MotionEvent event) {
                    if (hasWindowFocus() && !heldGesture && !interruptedFling) performClick();
                    return true;
                }

                @Override public void onLongPress(MotionEvent event) {
                    if (!longPressCompare || !hasWindowFocus() || !itemReady() || downIndex != displayedIndex
                            || primary == null || dragging || pulling || pinch.isInProgress()) return;
                    imageBounds(bitmap);
                    if (!bounds.contains(downX, downY)) return;
                    setComparing(true);
                    if (!comparing) return;
                    heldGesture = true;
                    if (compareFeedback != null) compareFeedback.tick(PreviewView.this, compareLevel);
                    swipe = false;
                    releaseVelocity();
                }

                @Override public boolean onDoubleTapEvent(MotionEvent event) {
                    downIndex = -1;
                    return true;
                }

                @Override public boolean onDoubleTap(MotionEvent event) {
                    if (bitmap != null && !scrubbing && scratchImage == null) {
                        if (zoom > 1f) animateZoom(1f);
                        else animateZoom(2f, event.getX(), event.getY());
                    }
                    return true;
                }
            });
            taps.setIsLongpressEnabled(longPressCompare);
            pinch = new ScaleGestureDetector(activity, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
                @Override
                public boolean onScaleBegin(ScaleGestureDetector detector) {
                    endTransition();
                    focusX = detector.getFocusX();
                    focusY = detector.getFocusY();
                    return bitmap != null;
                }

                @Override
                public boolean onScale(ScaleGestureDetector detector) {
                    float x = detector.getFocusX();
                    float y = detector.getFocusY();
                    zoomAt(zoom * detector.getScaleFactor(), focusX, focusY, x, y);
                    focusX = x;
                    focusY = y;
                    return true;
                }
            });
            pinch.setQuickScaleEnabled(false);
            pinch.setStylusScaleEnabled(false);
        }

        void showBitmap(Bitmap incoming, int direction) {
            // Refining the same page must not reset a drag, zoom or running slide.
            if (direction == 0) {
                bitmap = incoming;
                invalidate();
                return;
            }
            Bitmap old = bitmap;
            float offset = dragOffset;
            if (outgoing != null && incoming == outgoing && direction == -transitionDirection) {
                offset = (outgoingOffset + transitionDirection * stride()) * (1f - transitionProgress);
            }
            endTransition();
            if (!pulling) swipe = dragging = false;
            bitmap = incoming;
            if (scratchImage == null && old != incoming && motionEnabled()) {
                outgoing = old;
                outgoingOffset = offset;
                transitionDirection = direction;
                transitionProgress = 0f;
                ValueAnimator animator = ValueAnimator.ofFloat(0, 1);
                animator.setInterpolator(new DecelerateInterpolator(1.25f));
                animator.addUpdateListener(animation -> {
                    transitionProgress = (float) animation.getAnimatedValue();
                    invalidate();
                });
                startMotion(animator, Math.round(150 + 90 * (1 - Math.min(1f, Math.abs(offset) / stride()))));
            }
            invalidate();
        }

        private boolean motionEnabled() {
            return animate && ValueAnimator.areAnimatorsEnabled();
        }

        void settleDrag() {
            if (dragOffset == 0f) return;
            if (!motionEnabled()) {
                endTransition();
                return;
            }
            if (motion != null) return;
            ValueAnimator animator = ValueAnimator.ofFloat(dragOffset, 0f);
            animator.setInterpolator(new DecelerateInterpolator(1.5f));
            animator.addUpdateListener(animation -> {
                dragOffset = (float) animation.getAnimatedValue();
                invalidate();
            });
            startMotion(animator, 180);
        }

        private void startMotion(ValueAnimator animator, long duration) {
            motion = animator;
            animator.setDuration(duration);
            animator.addListener(new AnimatorListenerAdapter() {
                @Override
                public void onAnimationEnd(Animator ended) {
                    if (motion != ended) return;
                    motion = null;
                    endTransition();
                }
            });
            animator.start();
        }

        private void stopMotion() {
            ValueAnimator animator = motion;
            motion = null;
            targetZoom = 0;
            if (animator != null) animator.cancel();
        }

        void endTransition() {
            panFling.forceFinished(true);
            stopMotion();
            outgoing = null;
            transitionDirection = 0;
            adjacent = null;
            adjacentStep = 0;
            dragOffset = 0f;
            invalidate();
        }

        private float stride() {
            return getWidth() + dp(10);
        }

        @Override public void onWindowFocusChanged(boolean focused) {
            super.onWindowFocusChanged(focused);
            if (!focused) {
                panFling.forceFinished(true);
                downIndex = -1;
                setComparing(false);
            }
        }

        @Override public void onInitializeAccessibilityNodeInfo(AccessibilityNodeInfo info) {
            super.onInitializeAccessibilityNodeInfo(info);
            info.setScrollable(items.size() > 1);
            if (hasNeighbor(-1)) info.addAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_BACKWARD);
            if (hasNeighbor(1)) info.addAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_FORWARD);
        }

        @Override public boolean performAccessibilityAction(int action, Bundle arguments) {
            int step = action == AccessibilityNodeInfo.ACTION_SCROLL_FORWARD ? 1 :
                    action == AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD ? -1 : 0;
            if (step == 0 || !hasNeighbor(step)) return super.performAccessibilityAction(action, arguments);
            navigate(step);
            return true;
        }

        @Override
        protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            if (scratchImage != null) {
                drawBitmap(canvas, scratchImage, 0);
                return;
            }
            if (comparing && primary != null) {
                drawBitmap(canvas, primary, 0);
                return;
            }
            if (transitionDirection == 0) {
                drawBitmap(canvas, bitmap, dragOffset);
                if (adjacent != null && dragOffset * adjacentStep < 0) {
                    drawBitmap(canvas, adjacent, dragOffset + adjacentStep * stride());
                }
                return;
            }
            float incoming = (outgoingOffset + transitionDirection * stride()) * (1 - transitionProgress);
            drawBitmap(canvas, outgoing, incoming - transitionDirection * stride());
            drawBitmap(canvas, bitmap, incoming);
        }

        private void drawBitmap(Canvas canvas, Bitmap image, float offset) {
            if (image == null) return;
            imageBounds(image);
            bounds.offset(offset, 0);
            int state = canvas.save();
            canvas.clipRect(offset, 0, getWidth() + offset, getHeight());
            canvas.drawBitmap(image, null, bounds, paint);
            canvas.restoreToCount(state);
        }

        private void imageBounds(Bitmap image) {
            float fit = Math.min((float) getWidth() / image.getWidth(), (float) getHeight() / image.getHeight());
            float width = image.getWidth() * fit * zoom;
            float height = image.getHeight() * fit * zoom;
            float left = imageStart(getWidth(), width, anchorX);
            float top = imageStart(getHeight(), height, anchorY);
            bounds.set(left, top, left + width, top + height);
        }

        private float imageStart(float viewSize, float imageSize, float anchor) {
            if (imageSize <= viewSize) return (viewSize - imageSize) / 2;
            return clamp(viewSize / 2 - imageSize * anchor, viewSize - imageSize, 0);
        }

        void animateZoom(float desired) {
            animateZoom(desired, getWidth() / 2f, getHeight() / 2f);
        }

        private void animateZoom(float desired, float x, float y) {
            endTransition();
            float centerX = getWidth() / 2f, centerY = getHeight() / 2f;
            float target = clamp(desired, 1, MAX_ZOOM);
            if (!motionEnabled() || target == zoom) {
                zoomAt(target, x, y, centerX, centerY);
                return;
            }
            targetZoom = target;
            focusX = x;
            focusY = y;
            ValueAnimator animator = ValueAnimator.ofFloat(zoom, target);
            animator.setInterpolator(new DecelerateInterpolator(1.4f));
            animator.addUpdateListener(value -> {
                float fraction = value.getAnimatedFraction();
                float nextX = x + (centerX - x) * fraction;
                float nextY = y + (centerY - y) * fraction;
                zoomAt((float)value.getAnimatedValue(), focusX, focusY, nextX, nextY);
                focusX = nextX;
                focusY = nextY;
            });
            startMotion(animator, 175);
        }

        private void zoomAt(float desired, float oldX, float oldY, float x, float y) {
            if (bitmap == null || getWidth() == 0 || getHeight() == 0) return;
            float adjusted = clamp(desired, 1, MAX_ZOOM);
            if (adjusted == 1) {
                zoom = 1f;
                anchorX = anchorY = .5f;
                invalidate();
                return;
            }
            imageBounds(bitmap);
            float width = bounds.width() * adjusted / zoom;
            float height = bounds.height() * adjusted / zoom;
            if (width > getWidth()) anchorX = zoomAnchor(x, oldX, bounds.left, bounds.width(), width, getWidth());
            if (height > getHeight()) anchorY = zoomAnchor(y, oldY, bounds.top, bounds.height(), height, getHeight());
            boolean startedZoom = zoom == 1f;
            zoom = adjusted;
            if (startedZoom) requestPhotoDetail();
            invalidate();
        }

        private float zoomAnchor(float focus, float oldFocus, float imageStart, float oldSize, float size, float viewSize) {
            float point = (oldFocus - imageStart) / oldSize;
            float start = clamp(focus - point * size, viewSize - size, 0);
            return (viewSize / 2 - start) / size;
        }

        private void flingPan(float speed) {
            if (bitmap == null || zoom <= 1 || targetZoom != 0 || scrubbing || !ValueAnimator.areAnimatorsEnabled()
                    || Math.abs(speed) < minFlingSpeed) return;
            imageBounds(bitmap);
            int limit = Math.round(bounds.width() - getWidth());
            if (limit <= 0) return;
            // Scroll in image coordinates. Neither the pager nor pull-to-dismiss
            // receives any leftover momentum when the photo reaches an edge.
            panFling.fling(Math.round(-bounds.left), 0, -Math.round(speed), 0, 0, limit, 0, 0);
            postInvalidateOnAnimation();
        }

        @Override public void computeScroll() {
            if (panFling.isFinished()) return;
            if (bitmap == null || zoom <= 1 || scrubbing || closing || closed) {
                panFling.forceFinished(true);
                return;
            }
            if (panFling.computeScrollOffset()) {
                imageBounds(bitmap);
                anchorX = (getWidth() / 2f + panFling.getCurrX()) / bounds.width();
                if (!panFling.isFinished()) postInvalidateOnAnimation();
            }
        }

        private void panOrPull(float x, float y) {
            float dx = x - lastX, dy = y - lastY;
            if (pulling) {
                if (y >= edgeY) {
                    followPull(x - edgeX, y - edgeY);
                    return;
                }
                // Reverse through the edge in the same gesture. Only the remainder pans.
                resetPull(false);
                dy = y - edgeY;
            }
            imageBounds(bitmap);
            float room = Math.max(0, -bounds.top);
            if (room <= .5f) dy = Math.min(0, y - edgeY);
            if (room > .5f || y < edgeY) {
                // Rebase at the actual crossing, even if one move spans the edge.
                float excess = Math.max(0, dy - room);
                edgeY = y - excess;
                edgeX = excess > 0 ? x - dx * (excess / dy) : x;
            }
            if (dx != 0 && bounds.width() > getWidth()) {
                float start = clamp(bounds.left + dx, getWidth() - bounds.width(), 0);
                if (start != bounds.left) anchorX = (getWidth() / 2f - start) / bounds.width();
            }
            if (dy != 0 && bounds.height() > getHeight()) {
                float start = clamp(bounds.top + dy, getHeight() - bounds.height(), 0);
                if (start != bounds.top) anchorY = (getHeight() / 2f - start) / bounds.height();
            }
            invalidate();
            float beyond = y - edgeY, sideways = x - edgeX;
            if (beyond > touchSlop && beyond > 1.35f * Math.abs(sideways)) {
                // The pan has already consumed horizontal movement up to capture.
                if (followPull(0, beyond)) edgeX = x;
            } else if (Math.abs(sideways) > touchSlop) {
                edgeX = x;
                edgeY = y;
            }
        }

        private boolean isHorizontal(float dx, float dy) {
            return Math.abs(dx) > 1.4f * Math.abs(dy);
        }

        private void releaseVelocity() {
            if (velocity != null) velocity.recycle();
            velocity = null;
        }

        private void resetPull(boolean smooth) {
            if (!pulling) return;
            pulling = false;
            transition.restore(smooth && ValueAnimator.areAnimatorsEnabled());
        }

        private boolean followPull(float dx, float dy) {
            if (!pulling) {
                if (dragging || scrubbing || selectedIndex != visibleIndex() || dy <= touchSlop
                        || dy <= 1.35f * Math.abs(dx) || !capturePhoto()) return false;
                pulling = true;
            }
            transition.drag(dx, dy - touchSlop);
            return true;
        }

        private void acceptAdjacent(int index, Bitmap image) {
            if (!dragging || !swipe || adjacentStep == 0 || index != selectedIndex + adjacentStep) return;
            adjacent = image;
            invalidate();
        }

        private void followSwipe(float x, float y) {
            float dx = x - downX;
            if (!dragging) {
                if (Math.abs(dx) <= touchSlop || !isHorizontal(dx, y - downY)) return;
                if (transitionDirection != 0) endTransition();
                else stopMotion();
                dragging = true;
            }
            float travel = Math.copySign(Math.max(0, Math.abs(dx) - touchSlop), dx);
            int step = startOffset + travel < 0 ? 1 : -1;
            if (step != adjacentStep) {
                adjacentStep = step;
                int target = selectedIndex + step;
                adjacent = null;
                if (hasNeighbor(step)) {
                    adjacent = cached(items.get(target));
                    if (adjacent == null) adjacent = filmstrip.cachedFrame(target);
                    // Don't cancel the current page's only pending thumbnail while dragging.
                    if (adjacent == null && bitmap != null) filmstrip.prepareFrame(target, thumbnail -> {
                        if (adjacent == null) acceptAdjacent(target, thumbnail);
                    });
                }
            }
            if (hasNeighbor(step)) {
                dragOffset = clamp(startOffset + travel, -stride(), stride());
            } else {
                float limit = dp(18);
                dragOffset = (startOffset + travel) * limit / (Math.abs(travel) + limit);
            }
            invalidate();
        }

        @Override
        public boolean performClick() {
            super.performClick();
            toggleImmersive();
            return true;
        }

        @Override
        public boolean onTouchEvent(MotionEvent event) {
            if (closing || closed || settingsVisible || (comparing && !heldGesture)) return true;
            int action = event.getActionMasked();
            if (action == MotionEvent.ACTION_DOWN) {
                // Catch the strip's inertial tail before starting a pull on the photo.
                if (scrubbing) jump(selectedIndex);
                panVelocity.reset(event.getEventTime(), event.getX());
                interruptedFling = !panFling.isFinished();
                panFling.forceFinished(true);
                openingPage = false;
                showLoading();
                heldGesture = false;
                downIndex = displayedIndex;
                if (transition.active()) transition.clear();
                pulling = false;
                releaseVelocity();
                velocity = VelocityTracker.obtain();
            }
            if (velocity != null) velocity.addMovement(event);
            taps.onTouchEvent(event);
            pinch.onTouchEvent(event);
            // A completed hold owns the rest of this gesture. A second finger can still start a pinch.
            if (heldGesture) {
                if (action == MotionEvent.ACTION_UP && comparing && compareFeedback != null) compareFeedback.tick(this, compareLevel);
                if (action != MotionEvent.ACTION_MOVE ||
                        Math.hypot(event.getX() - downX, event.getY() - downY) > touchSlop) setComparing(false);
                if (action != MotionEvent.ACTION_POINTER_DOWN) return true;
                heldGesture = false;
            }
            switch (action) {
                case MotionEvent.ACTION_DOWN -> {
                    if (zoom > 1 && targetZoom == 0) endTransition();
                    if (transitionDirection == 0 && dragOffset != 0) stopMotion();
                    startOffset = transitionDirection == 0 ? dragOffset : 0;
                    downX = edgeX = lastX = event.getX();
                    downY = edgeY = lastY = event.getY();
                    swipe = zoom == 1 && targetZoom == 0;
                    dragging = false;
                }
                case MotionEvent.ACTION_POINTER_DOWN -> {
                    resetPull(false);
                    releaseVelocity();
                    swipe = dragging = false;
                    settleDrag();
                    invalidate();
                }
                case MotionEvent.ACTION_POINTER_UP -> {
                    int remaining = event.getActionIndex() == 0 ? 1 : 0;
                    downX = edgeX = lastX = event.getX(remaining);
                    downY = edgeY = lastY = event.getY(remaining);
                    // The finger still on the screen now owns a fresh pan.
                    panVelocity.reset(event.getEventTime(), lastX);
                    if (event.getPointerCount() == 2 && zoom > 1) {
                        releaseVelocity();
                        velocity = VelocityTracker.obtain();
                    }
                }
                case MotionEvent.ACTION_MOVE -> {
                    if (event.getPointerCount() == 1 && zoom > 1 && bitmap != null && !scrubbing && targetZoom == 0) {
                        for (int i = 0; i < event.getHistorySize(); i++) {
                            panVelocity.sample(event.getHistoricalEventTime(i), event.getHistoricalX(i));
                        }
                        panVelocity.sample(event.getEventTime(), event.getX());
                        boolean wasPulling = pulling;
                        panOrPull(event.getX(), event.getY());
                        if (wasPulling != pulling) panVelocity.reset(event.getEventTime(), event.getX());
                        if (!wasPulling && pulling && velocity != null) {
                            velocity.clear();
                            velocity.addMovement(event);
                        }
                        lastX = event.getX();
                        lastY = event.getY();
                    } else if (swipe && event.getPointerCount() == 1 && !scrubbing) {
                        if (!followPull(event.getX() - downX, event.getY() - downY)) {
                            followSwipe(event.getX(), event.getY());
                        }
                    }
                }
                case MotionEvent.ACTION_UP -> {
                    float dx = event.getX() - downX;
                    float dy = event.getY() - (zoom > 1 ? edgeY : downY);
                    float speed = 0;
                    if (velocity != null) {
                        velocity.computeCurrentVelocity(1000, maxFlingSpeed);
                        speed = velocity.getYVelocity();
                        releaseVelocity();
                    }
                    if (pulling) {
                        swipe = dragging = false;
                        if (speed > -dp(650) && (dy > clamp(getHeight() * .22f, dp(68), dp(148))
                                || (dy > dp(26) && speed > dp(900)))) {
                            pulling = false;
                            requestClose();
                        } else resetPull(true);
                        return true;
                    }
                    if (zoom > 1) {
                        flingPan(panVelocity.release(event.getEventTime(), event.getX(), touchSlop, maxFlingSpeed));
                    }
                    int step = dx < 0 ? 1 : -1;
                    boolean navigateSwipe = swipe && Math.abs(dx) > dp(50) && isHorizontal(dx, dy) && hasNeighbor(step);
                    swipe = dragging = false;
                    if (navigateSwipe) navigate(step);
                    else settleDrag();
                }
                case MotionEvent.ACTION_CANCEL -> {
                    releaseVelocity();
                    resetPull(true);
                    swipe = dragging = false;
                    settleDrag();
                    invalidate();
                }
                default -> { }
            }
            return true;
        }
    }
}
