package app.localai.android;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.RectF;
import android.os.Build;
import android.webkit.WebView;

import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.function.BiConsumer;
import java.util.regex.Pattern;

/** Connects the first-party workbench to the Android bitmap viewer. */
final class NativePreviewBridge {
    private static final String NAME = "localaiNativePreview";
    private static final int MAX_ITEMS = 4096;
    private static final Pattern PHONE_ID = Pattern.compile("[a-f0-9]{32}");
    private static final ThreadPoolExecutor ALBUMS = new ThreadPoolExecutor(0, 1, 8, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(1), r -> new Thread(r, "LocalAI preview list"),
            new ThreadPoolExecutor.DiscardOldestPolicy());
    private int albumGeneration;
    private int phoneGeneration;
    private final Activity activity;
    private final PreviewMedia media;
    private final PhonePhotos phonePhotos;
    private final BooleanSupplier trustedPage;
    private final BiConsumer<String, String> download;
    private NativePreviewDialog dialog;
    // An output opened from 溯源 has its own request, callbacks and lifetime.
    // The original dialog stays attached and hidden, retaining its exact zoom.
    private NativePreviewBridge traceViewer;
    private int traceIndex = -1;
    private WebView webView;
    private String requestId;
    private String session;
    private NativePreviewDialog.Palette palette = NativePreviewDialog.Palette.TIDE;
    private FilmstripFeedback sampleFeedback;

    NativePreviewBridge(Activity activity, PreviewMedia media, BooleanSupplier trustedPage,
                        BiConsumer<String, String> download, PhonePhotos phonePhotos) {
        this.activity = activity;
        this.media = media;
        this.trustedPage = trustedPage;
        this.download = download;
        this.phonePhotos = phonePhotos;
    }

    void attach(WebView page) {
        if (Build.VERSION.SDK_INT < 28 || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return;
        webView = page;
        String origin = LoopbackTransport.ORIGIN;
        WebViewCompat.addWebMessageListener(page, NAME, Collections.singleton(origin),
                (view, message, source, main, reply) -> {
                    if (main && LoopbackTransport.isServer(source) && trustedPage.getAsBoolean()) {
                        receive(view, message.getData(), reply);
                    }
                });
    }

    private void receive(WebView page, String data, JavaScriptReplyProxy reply) {
        if (data == null || data.length() > 2 * 1024 * 1024) return;
        if (data.length() > 16384 && data.startsWith("{\"action\":\"open\",")) {
            if (traceViewer != null) {
                traceViewer.receive(page, data, reply);
                return;
            }
            int generation = ++albumGeneration;
            String token = PreviewMedia.sessionToken(LoopbackTransport.SERVER_URL);
            int access = phoneGeneration;
            ALBUMS.execute(() -> prepareAlbum(data, token, generation, access, reply));
            return;
        }
        String id = null;
        int index = -1;
        try {
            JSONObject command = new JSONObject(data);
            if ("albumScroll".equals(command.optString("action"))) {
                page.setVerticalScrollBarEnabled(!command.optBoolean("active"));
                return;
            }
            if ("thumbnailWindow".equals(command.optString("action"))) {
                if (data.length() <= 6144 && page.isShown()) media.primeGrid(command.optJSONArray("paths"));
                return;
            }
            if ("filmstripTick".equals(command.optString("action"))) {
                if ((traceViewer == null ? dialog : traceViewer.dialog) == null
                        && command.opt("level") instanceof Integer level && FilmstripFeedback.valid(level)) {
                    if (sampleFeedback == null) sampleFeedback = new FilmstripFeedback(activity);
                    sampleFeedback.tick(page, level);
                }
                return;
            }
            if ("theme".equals(command.optString("action"))) {
                palette = NativePreviewDialog.Palette.from(command.optString("palette", command.optString("theme")));
                activity.findViewById(R.id.main).setBackgroundColor(palette.background());
                return;
            }
            id = command.optString("id");
            if (!id.matches("[0-9]{1,12}")) return;
            if (traceViewer != null && !id.equals(requestId)) {
                traceViewer.receive(page, data, reply);
                return;
            }
            if ("close".equals(command.optString("action"))) {
                ++albumGeneration;
                if (id.equals(requestId)) dismiss();
                return;
            }
            if ("picker".equals(command.optString("action"))) {
                if (id.equals(requestId) && dialog != null && tokenMatches()) {
                    dialog.updatePicker(command.optInt("index", -1), command.optBoolean("multiple"),
                            command.optInt("count", 0), command.optInt("rank", 0));
                }
                return;
            }
            if ("deleteAllowed".equals(command.optString("action"))) {
                if (id.equals(requestId) && dialog != null && tokenMatches()) {
                    dialog.setDeleteAllowed(command.optInt("index", -1), Boolean.TRUE.equals(command.opt("allowed")));
                }
                return;
            }
            boolean retain = "retained".equals(command.optString("action"));
            if (retain || "deleteFailed".equals(command.optString("action")) || "deleted".equals(command.optString("action"))) {
                if (!id.equals(requestId) || dialog == null) return;
                if (!tokenMatches()) {
                    dismiss();
                    post(reply, id, "closed", -1);
                    return;
                }
                int target = command.optInt("target", -1);
                if ("deleteFailed".equals(command.optString("action"))) {
                    dialog.deleteFailed(target, command.optString("error", "删除失败，请重试。"));
                    return;
                }
                index = command.optInt("index", -1);
                JSONArray keep = command.optJSONArray("keep");
                if (keep == null || keep.length() > MAX_ITEMS) return;
                int[] positions = new int[keep.length()];
                for (int i = 0; i < positions.length; i++) positions[i] = keep.getInt(i);
                dialog.applyDeletion(target, positions, index, source(command), retain);
                return;
            }
            if ("sources".equals(command.optString("action"))) {
                if (!id.equals(requestId) || dialog == null || !tokenMatches()) return;
                JSONArray entries = command.optJSONArray("sources");
                if (entries == null || entries.length() > MAX_ITEMS) return;
                dialog.clearSources();
                for (int i = 0; i < entries.length(); i++) {
                    JSONObject entry = entries.optJSONObject(i);
                    if (entry != null) dialog.setSource(entry.optInt("index", -1), source(entry));
                }
                dialog.sourcesReady(command.optInt("follow", -1));
                return;
            }
            if ("source".equals(command.optString("action"))) {
                if (id.equals(requestId) && dialog != null && tokenMatches()) {
                    dialog.setSource(command.optInt("index", -1), source(command));
                    dialog.sourcesReady(command.optInt("follow", -1));
                }
                return;
            }
            if ("generation".equals(command.optString("action"))) {
                if (id.equals(requestId) && dialog != null && tokenMatches()) {
                    dialog.updateGeneration(generation(command));
                }
                return;
            }
            if ("references".equals(command.optString("action"))) {
                if (!id.equals(requestId) || dialog == null || !tokenMatches()) return;
                JSONArray updates = command.optJSONArray("items");
                if (updates == null || updates.length() > MAX_ITEMS) return;
                dialog.setReferenceGray(command.optInt("referenceGray", 85));
                for (int i = 0; i < updates.length(); i++) {
                    JSONObject update = updates.optJSONObject(i);
                    if (update != null && update.opt("index") instanceof Integer target
                            && update.opt("enabled") instanceof Boolean enabled
                            && update.opt("primary") instanceof Boolean primary) {
                        dialog.updateReference(target, new NativePreviewDialog.Reference(enabled, primary));
                    }
                }
                return;
            }
            String action = command.optString("action");
            // Snapshot loading is cancellable: hold the parent only once the
            // response has arrived and the original photo is still selected.
            if ("snapshotReady".equals(action)) {
                if (!id.equals(requestId) || dialog == null || !tokenMatches()
                        || !(command.opt("index") instanceof Integer target)) return;
                if (traceViewer != null || !dialog.canOpenSnapshot(target)) {
                    post(reply, id, "snapshotStale", target);
                    return;
                }
                holdParent(reply, id, target);
                action = "traceReady";
            }
            if ("traceReady".equals(action) || "traceReturn".equals(action) || "traceClosed".equals(action)) {
                if (!id.equals(requestId) || dialog == null || traceViewer == null
                        || !(command.opt("index") instanceof Integer target) || target != traceIndex) return;
                if (!tokenMatches()) {
                    dismiss();
                    post(reply, id, "closed", -1);
                    return;
                }
                NativePreviewBridge child = traceViewer;
                String parent = requestId;
                if ("traceReady".equals(action)) {
                    // A JS message can arrive before the compositor has the new DOM.
                    page.postVisualStateCallback(0, new WebView.VisualStateCallback() {
                        @Override public void onComplete(long ignored) {
                            page.postOnAnimation(() -> {
                                if (traceViewer == child && dialog != null) dialog.revealTrace();
                            });
                        }
                    });
                } else if ("traceReturn".equals(action)) {
                    dialog.returnFromTrace(() -> {
                        if (traceViewer == child) post(reply, parent, "traceRestored", target);
                    });
                } else {
                    dismissTrace();
                    dialog.finishTrace();
                }
                return;
            }
            if ("settingsVisible".equals(command.optString("action"))) {
                if (id.equals(requestId) && dialog != null && tokenMatches()
                        && command.opt("index") instanceof Integer target
                        && command.opt("visible") instanceof Boolean visible) {
                    dialog.setSettingsVisible(target, visible);
                }
                return;
            }
            if ("primary".equals(command.optString("action"))) {
                if (id.equals(requestId) && dialog != null && tokenMatches()) {
                    dialog.preparePrimary(command.optInt("index", -1), sources(command));
                }
                return;
            }
            if (!"open".equals(command.optString("action"))) return;
            index = command.optInt("index", -1);
            JSONArray list = command.optJSONArray("items");
            String token = PreviewMedia.sessionToken(LoopbackTransport.SERVER_URL);
            if (list == null || list.length() > MAX_ITEMS || index < 0 || index >= list.length() || token == null) {
                post(reply, id, "fallback", index);
                return;
            }
            List<NativePreviewDialog.Item> items = readItems(list);
            if (!items.get(index).available()) {
                post(reply, id, "fallback", index);
                return;
            }
            open(id, index, command, items, token, reply);
        } catch (JSONException | RuntimeException error) {
            if (id != null && id.equals(requestId)) dismiss();
            if (id != null) post(reply, id, "fallback", index);
        }
    }

    // Avoid parsing thousands of thumbnail paths on the UI thread. Only
    // the current page, session and most recent open request may show a dialog.
    private void prepareAlbum(String data, String token, int generation, int access, JavaScriptReplyProxy reply) {
        try {
            JSONObject command = new JSONObject(data);
            String id = command.optString("id");
            int index = command.optInt("index", -1);
            JSONArray list = command.optJSONArray("items");
            if (!"open".equals(command.optString("action")) || !id.matches("[0-9]{1,12}") ||
                    list == null || list.length() > MAX_ITEMS || index < 0 || index >= list.length()) return;
            List<NativePreviewDialog.Item> items = readItems(list);
            activity.runOnUiThread(() -> {
                if (generation != albumGeneration || activity.isFinishing() || activity.isDestroyed()
                        || !trustedPage.getAsBoolean()) return;
                try {
                    if (items.get(index).phoneId() != null && access != phoneGeneration) {
                        post(reply, id, "closed", -1);
                        return;
                    }
                    if (!items.get(index).available() || token == null ||
                            !token.equals(PreviewMedia.sessionToken(LoopbackTransport.SERVER_URL))) {
                        post(reply, id, "fallback", index);
                        return;
                    }
                    open(id, index, command, items, token, reply);
                } catch (RuntimeException error) {
                    if (id.equals(requestId)) dismiss();
                    post(reply, id, "fallback", index);
                }
            });
        } catch (JSONException | RuntimeException invalid) {
            // The web viewer handles an invalid or timed out native request.
        }
    }

    private void open(String id, int index, JSONObject command, List<NativePreviewDialog.Item> items,
                      String token, JavaScriptReplyProxy reply) {
        dismiss();
        requestId = id;
        session = token;
        boolean hardwareCanvas = activity.getWindow().getDecorView().isHardwareAccelerated();
        boolean phone = items.get(index).phoneId() != null;
        var loader = new NativePreviewDialog.Loader() {
            @Override public Bitmap cached(NativePreviewDialog.Item item) {
                return phone ? null : media.cachedNative(item.urls(), token, hardwareCanvas);
            }

            @Override public Bitmap load(NativePreviewDialog.Item item, boolean original) throws IOException {
                if (phone) return media.loadPhone(activity.getContentResolver(), phonePhotos, item.phoneId(),
                        token, hardwareCanvas, original);
                List<String> urls = original
                        ? Collections.singletonList(PreviewMedia.cameraOriginal(item.urls().get(0))) : item.urls();
                return media.loadNative(urls, token, hardwareCanvas);
            }

            @Override public Bitmap thumbnail(String path) throws IOException {
                if (phone) return phoneThumbnail(path, token, hardwareCanvas);
                return media.loadThumbnail(path, token, hardwareCanvas);
            }

            @Override public boolean canPrefetch(Bitmap bitmap) {
                return media.canPrefetch(bitmap);
            }
        };
        dialog = new NativePreviewDialog(activity, items, index, command.optBoolean("animate"), palette,
                command.optBoolean("filmstrip", true), filmstripLayout(command.optJSONObject("filmstripLayout")),
                command.optInt("hapticLevel", 0), command.optInt("compareHaptics", 0),
                Boolean.TRUE.equals(command.opt("longPressCompare")), Boolean.TRUE.equals(command.opt("showPreviewArrows")),
                compareLayout(command.optJSONObject("compareLayout")), Boolean.TRUE.equals(command.opt("picking")),
                command.optBoolean("scrollLongText", true),
                current -> post(reply, id, "displayed", current),
                (action, current) -> {
                    if (!id.equals(requestId) || !token.equals(session)) return;
                    boolean sent = trustedPage.getAsBoolean() && tokenMatches() && post(reply, id, action, current);
                    if (sent && "trace".equals(action) && dialog != null && traceViewer == null) {
                        // Freeze interaction immediately, while keeping the original frame on screen.
                        holdParent(reply, id, current);
                    }
                    if (!sent && "confirmDelete".equals(action) && dialog != null) {
                        dialog.deleteFailed(current, "预览已失效，请重新打开图片。");
                    }
                    if (!sent && ("togglePick".equals(action) || "addPicked".equals(action)) && dialog != null) {
                        dialog.dismiss();
                    }
                },
                loader, item -> {
                    String url = item.downloadUrl();
                    if (url != null && id.equals(requestId) && trustedPage.getAsBoolean()
                            && token.equals(PreviewMedia.sessionToken(url))) download.accept(url, item.name());
                }, next -> {
                    if (!id.equals(requestId)) return;
                    dismissTrace();
                    dialog = null;
                    requestId = null;
                    session = null;
                    post(reply, id, next < 0 ? "closed" : "fallback", next);
                });
        dialog.setReferenceGray(command.optInt("referenceGray", 85));
        dialog.updateGeneration(generation(command));
        dialog.setSource(index, source(command));
        dialog.show();
        post(reply, id, "opened", index);
    }

    private Bitmap phoneThumbnail(String id, String token, boolean hardwareCanvas) throws IOException {
        if (Thread.currentThread().isInterrupted()) return null;
        Bitmap tile = phonePhotos.thumbnail(id, token);
        if (tile == null || Thread.currentThread().isInterrupted()) return null;
        // The grid requests larger tiles than the filmstrip. The provider
        // owns its bitmap and may still be encoding it for the grid.
        int width = tile.getWidth(), height = tile.getHeight();
        float scale = 160f / Math.max(width, height);
        if (scale < 1) tile = Bitmap.createScaledBitmap(tile, Math.max(1, Math.round(width * scale)),
                Math.max(1, Math.round(height * scale)), true);
        if (!hardwareCanvas && tile.getConfig() == Bitmap.Config.HARDWARE)
            tile = tile.copy(Bitmap.Config.ARGB_8888, false);
        return Thread.currentThread().isInterrupted() ? null : tile;
    }

    private static NativePreviewDialog.CompareLayout compareLayout(JSONObject options) {
        if (options == null || !"floating".equals(options.optString("mode"))) return null;
        double x = options.optDouble("x", .92);
        double y = options.optDouble("y", .78);
        return new NativePreviewDialog.CompareLayout(Double.isFinite(x) ? x : .92, Double.isFinite(y) ? y : .78);
    }

    private FilmstripLayout filmstripLayout(JSONObject options) {
        if (options == null) options = new JSONObject();
        return new FilmstripLayout(activity.getResources().getDisplayMetrics().density,
                options.optDouble("size"), options.optDouble("gap"), options.optDouble("zoom"),
                Boolean.TRUE.equals(options.opt("stacked")), options.optDouble("bottom"));
    }

    private void holdParent(JavaScriptReplyProxy reply, String id, int current) {
        dialog.holdForTrace(() -> post(reply, id, "traceBack", current));
        traceIndex = current;
        traceViewer = new NativePreviewBridge(activity, media, trustedPage, download, phonePhotos);
        traceViewer.webView = webView;
        traceViewer.palette = palette;
    }

    private void dismissTrace() {
        traceIndex = -1;
        if (traceViewer != null) {
            traceViewer.dismiss();
            traceViewer = null;
        }
    }

    void dismissPhonePreview() {
        ++phoneGeneration;
        if (traceViewer != null) traceViewer.dismissPhonePreview();
        // Let the dialog's ordinary completion notify the still-mounted picker.
        if (dialog != null && dialog.isPhonePreview()) dialog.dismiss();
    }

    void dismiss() {
        ++albumGeneration;
        dismissTrace();
        NativePreviewDialog previous = dialog;
        dialog = null;
        requestId = null;
        session = null;
        if (previous != null) previous.dismiss();
    }

    private boolean tokenMatches() {
        return session != null && session.equals(PreviewMedia.sessionToken(LoopbackTransport.SERVER_URL));
    }

    private PreviewTransition.Source source(JSONObject command) {
        JSONObject rect = command.optJSONObject("source");
        if (rect == null || webView == null) return null;
        float x = (float) rect.optDouble("left"), y = (float) rect.optDouble("top");
        float w = (float) rect.optDouble("width"), h = (float) rect.optDouble("height");
        if (!(w > 0 && h > 0 && w <= 3 && h <= 3 && x < 1 && y < 1 && x + w > 0 && y + h > 0)) return null;
        int[] origin = new int[2];
        webView.getLocationOnScreen(origin);
        float left = origin[0] + webView.getWidth() * x, top = origin[1] + webView.getHeight() * y;
        return new PreviewTransition.Source(new RectF(left, top,
                left + webView.getWidth() * w, top + webView.getHeight() * h), rect.optBoolean("cover"));
    }

    private static NativePreviewDialog.Generation generation(JSONObject command) {
        JSONObject value = command.optJSONObject("generation");
        if (value == null || !(value.opt("enabled") instanceof Boolean enabled)
                || !(value.opt("label") instanceof String label) || label.length() > 12
                || !(value.opt("status") instanceof String status)) return null;
        return new NativePreviewDialog.Generation(enabled, label, status.substring(0, Math.min(status.length(), 240)));
    }

    private static List<String> sources(JSONObject item) {
        List<String> urls = new ArrayList<>(3);
        JSONArray sources = item.optJSONArray("urls");
        if (sources != null) {
            for (int j = 0; j < Math.min(3, sources.length()); j++) {
                String url = PreviewMedia.nativeUrl(sources.optString(j));
                if (url != null && !urls.contains(url)) urls.add(url);
            }
        }
        return urls;
    }

    private static List<NativePreviewDialog.Item> readItems(JSONArray list) throws JSONException {
        List<NativePreviewDialog.Item> items = new ArrayList<>(list.length());
        boolean phone = list.getJSONObject(0).has("phoneId");
        for (int i = 0; i < list.length(); i++) {
            JSONObject item = list.getJSONObject(i);
            String metadata = item.optString("metadata", "");
            metadata = metadata.substring(0, Math.min(96, metadata.length()));
            // Keep the whole album on one loader. Ignore any supplied paths,
            // actions and references for a phone photo, including its thumbnail.
            if (phone != item.has("phoneId")) throw new JSONException("Mixed phone album");
            if (phone) {
                if (!(item.opt("phoneId") instanceof String photo) || !PHONE_ID.matcher(photo).matches())
                    throw new JSONException("Invalid phone photo ID");
                items.add(new NativePreviewDialog.Item(metadata, Collections.emptyList(),
                        null, photo, "", null, "", null, false, false, photo));
                continue;
            }
            String name = item.optString("name", "图片");
            name = name.substring(0, Math.min(240, name.length()));
            if (item.has("cloudId")) {
                String base = "/api/cloud/" + item.getString("cloudId");
                String original = PreviewMedia.cloudImageUrl(base + "/image");
                if (original == null) throw new JSONException("Invalid cloud photo ID");
                String preview = PreviewMedia.cloudPreviewUrl(base + "/preview");
                items.add(new NativePreviewDialog.Item(metadata, Collections.singletonList(preview),
                        null, base + "/thumb", name, original, "", null, false));
                continue;
            }
            List<String> urls = sources(item);
            NativePreviewDialog.Reference reference = null;
            if (Boolean.TRUE.equals(item.opt("reference")) && !urls.isEmpty()
                    && urls.stream().allMatch(url -> url.contains("/assets/"))
                    && item.opt("enabled") instanceof Boolean enabled && item.opt("primary") instanceof Boolean primary) {
                reference = new NativePreviewDialog.Reference(enabled, primary);
            }
            String tool = item.optString("tool", "");
            if ("trace".equals(tool) && urls.stream().anyMatch(url -> !PreviewMedia.archived(url) && !url.contains("/assets/"))) tool = "";
            if ("compare".equals(tool) && urls.stream().anyMatch(url -> !PreviewMedia.archived(url) && !url.contains("/versions/"))) tool = "";
            String archivePrimary = item.has("archivePrimary") ? PreviewMedia.nativeUrl(item.optString("archivePrimary")) : null;
            boolean liveOutput = "compare".equals(tool) && !urls.isEmpty() && urls.stream().noneMatch(PreviewMedia::archived);
            boolean snapshot = liveOutput && Boolean.TRUE.equals(item.opt("snapshot"));
            boolean branch = liveOutput && Boolean.TRUE.equals(item.opt("branch")) && reference == null
                    && !Boolean.TRUE.equals(item.opt("video"));
            items.add(new NativePreviewDialog.Item(metadata, urls, reference, item.optString("thumb"), name,
                    PreviewMedia.downloadUrl(item.optString("downloadUrl")), tool, archivePrimary, snapshot, branch, null));
        }
        return items;
    }

    private static boolean post(JavaScriptReplyProxy reply, String id, String type, int index) {
        try {
            reply.postMessage(new JSONObject().put("id", id).put("type", type).put("index", index).toString());
            return true;
        } catch (JSONException | IllegalStateException ignored) {
            // A page navigation can invalidate the reply while the dialog is closing.
            return false;
        }
    }
}
