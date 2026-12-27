package app.localai.android;

import android.Manifest;
import android.app.Activity;
import android.app.ActivityManager;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Process;
import android.os.ext.SdkExtensions;
import android.provider.MediaStore;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;
import android.window.BackEvent;
import android.window.OnBackAnimationCallback;
import android.window.OnBackInvokedDispatcher;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Set;

public final class MainActivity extends Activity {
    private static final String SHARE_PATH = "/_android/share";
    private static final String DEBUG_WEBVIEW = "app.localai.android.enableWebViewDebugging";
    private static final int PICK_FILES = 1;
    private static final int WRITE_MEDIA = 2;
    private static final int READ_PHOTOS = 3;
    private static final String PHONE_PATH = "/_android/phone/";
    private static final String WEB_VIEW_STATE = "localai.webViewState";
    private static final long CONNECTION_TIMEOUT_MS = 15_000;
    private static PreviewMedia previewMedia;

    private FrameLayout root;
    private View connectionError;
    private TextView connectionHint;
    private WebView webView;
    private volatile WebView previewCachePage;
    private volatile WebView phonePage;
    private PhonePhotos phonePhotos;
    private boolean requestingPhotos;
    private String lastPhotoAccess;
    private NativePreviewBridge nativePreview;
    private ShareInbox shareInbox;
    private WorkbenchAssets workbenchAssets;
    private ValueCallback<Uri[]> fileCallback;
    private boolean allowMultipleFiles;
    private boolean handlingBack;
    private WebView backProgressPage;
    private boolean debugWebView;
    private boolean keyboardVisible;
    private Bundle pendingServerState;
    private Runnable pendingLegacyDownload;
    private final Runnable connectionTimeout = () -> {
        if (webView != null) {
            webView.stopLoading();
            showServerLoadError();
        }
    };

    @Override
    protected void onCreate(Bundle savedState) {
        super.onCreate(savedState);
        setContentView(R.layout.activity_main);
        root = findViewById(R.id.main);
        connectionError = findViewById(R.id.connection_error);
        connectionHint = findViewById(R.id.connection_hint);
        findViewById(R.id.retry).setOnClickListener(view -> openServer());
        shareInbox = new ShareInbox(this);
        phonePhotos = new PhonePhotos(getApplicationContext());
        workbenchAssets = new WorkbenchAssets(getAssets());
        if (previewMedia == null) {
            var memory = new ActivityManager.MemoryInfo();
            getSystemService(ActivityManager.class).getMemoryInfo(memory);
            previewMedia = new PreviewMedia(new File(getCacheDir(), "image-previews"), new File(getCacheDir(), "cloud-previews"),
                    getSharedPreferences("image-previews", MODE_PRIVATE), memory.totalMem);
        }
        Intent launchIntent = getIntent();
        debugWebView = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0
                && launchIntent != null && launchIntent.getBooleanExtra(DEBUG_WEBVIEW, false);

        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, windowInsets) -> {
                int types = WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime();
                Insets insets = windowInsets.getInsets(types);
                view.setPadding(insets.left, insets.top, insets.right, insets.bottom);
                boolean visible = windowInsets.isVisible(WindowInsets.Type.ime());
                if (keyboardVisible != visible) {
                    keyboardVisible = visible;
                    if (isCurrentServerPage()) {
                        webView.evaluateJavascript("document.documentElement.classList.toggle('ime-open'," + visible + ")", null);
                    }
                }
                return new WindowInsets.Builder(windowInsets).setInsets(types, Insets.NONE).build();
            });
            root.requestApplyInsets();
        }
        if (Build.VERSION.SDK_INT >= 34) {
            registerPredictiveBack();
        } else if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }

        createWebView();
        if (savedState != null) {
            pendingServerState = savedState.containsKey(WEB_VIEW_STATE) ? savedState.getBundle(WEB_VIEW_STATE) : savedState;
        }
        if (savedState == null) {
            shareInbox.receive(launchIntent, this::notifyWebOfShare);
        }
        setIntent(new Intent(Intent.ACTION_MAIN));
        openServer();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        shareInbox.receive(intent, this::notifyWebOfShare);
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (pendingServerState != null) {
            outState.putBundle(WEB_VIEW_STATE, pendingServerState);
        } else if (webView != null && connectionError.getVisibility() != View.VISIBLE) {
            Bundle webState = new Bundle();
            if (webView.saveState(webState) != null) outState.putBundle(WEB_VIEW_STATE, webState);
        }
    }

    private void createWebView() {
        webView = new WebView(this);
        // Android stretch affects the entire WebView, including fixed controls.
        // Only the active content pane should follow an edge pull.
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setBackgroundColor(getColor(R.color.surface));
        root.addView(webView, 0, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        WebView.setWebContentsDebuggingEnabled(debugWebView);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUserAgentString(settings.getUserAgentString() + " LocalAIAndroid/" + BuildConfig.VERSION_NAME);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);
        nativePreview = new NativePreviewBridge(this, previewMedia, this::isCurrentServerPage,
                (url, name) -> downloadMedia(url, webView.getSettings().getUserAgentString(),
                        "attachment; filename=\"" + name.replaceAll("[\\\"/\\\\\\p{Cntrl}]", "_") + "\""), phonePhotos);
        nativePreview.attach(webView);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                view.setVerticalScrollBarEnabled(true);
                if (view == webView && nativePreview != null) nativePreview.dismiss();
                previewCachePage = view == webView && isServer(Uri.parse(url)) ? view : null;
                // Only the APK's bundled root document may use the local album.
                phonePage = null;
                phonePhotos.clear();
                if (view == previewCachePage && "/".equals(Uri.parse(url).getEncodedPath())) phonePage = view;
                root.removeCallbacks(connectionTimeout);
                root.postDelayed(connectionTimeout, CONNECTION_TIMEOUT_MS);
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) {
                root.removeCallbacks(connectionTimeout);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                return !isServer(uri) || (request.isForMainFrame() && !"/".equals(uri.getEncodedPath()))
                        || isSharePath(uri)
                        || isPhonePath(uri)
                        || PreviewMedia.CACHE_PATH.equals(uri.getEncodedPath())
                        || PreviewMedia.CLOUD_THUMBNAILS.equals(uri.getEncodedPath());
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (isServer(uri)) {
                    if (isPhonePath(uri)) {
                        if ((PHONE_PATH + "access").equals(uri.getEncodedPath())) return requestPhotos(view, request);
                        return phonePhotos.intercept(request, () -> phonePage == view);
                    }
                    if (PreviewMedia.CLOUD_THUMBNAILS.equals(uri.getEncodedPath())) {
                        return previewMedia.interceptCloudThumbnails(request, () -> previewCachePage == view);
                    }
                    if (PreviewMedia.CACHE_PATH.equals(uri.getEncodedPath())) {
                        return previewMedia.interceptCacheControl(request, previewCachePage == view);
                    }
                    if (!isSharePath(uri)) {
                        WebResourceResponse bundled = workbenchAssets.intercept(request);
                        if (bundled != null) return bundled;
                        if (!request.isForMainFrame()) return previewMedia.intercept(request);
                    }
                    if (!request.isForMainFrame()) {
                        return shareInbox.intercept(request);
                    }
                } else if (!request.isForMainFrame()
                        && ("data".equals(uri.getScheme()) || "blob".equals(uri.getScheme()))) {
                    return null;
                }
                return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden",
                        Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (view == webView && request.isForMainFrame()) {
                    showServerLoadError();
                }
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (view == webView && request.isForMainFrame()) {
                    showServerLoadError();
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                handlingBack = false;
                finishFilePicker(null);
                destroyWebView();
                showConnectionError(R.string.renderer_error);
                return true;
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                    FileChooserParams params) {
                finishFilePicker(null);
                if (!isCurrentServerPage()) {
                    callback.onReceiveValue(null);
                    return true;
                }
                fileCallback = callback;
                allowMultipleFiles = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;

                String accept = String.join(",", params.getAcceptTypes()).toLowerCase(Locale.ROOT);
                if (accept.contains("image/*")) {
                    if (startPhotoPicker("image/*")) {
                        return true;
                    }
                    Intent documents = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                            .addCategory(Intent.CATEGORY_OPENABLE)
                            .setType("image/*")
                            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultipleFiles)
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    if (launchFilePicker(documents)) {
                        return true;
                    }
                }
                if (!launchFilePicker(params.createIntent())) {
                    finishFilePicker(null);
                    Toast.makeText(MainActivity.this, R.string.picker_error, Toast.LENGTH_SHORT).show();
                }
                return true;
            }
        });
        webView.setDownloadListener((url, userAgent, disposition, mimeType, contentLength) -> {
            if (isCurrentServerPage() && isServer(Uri.parse(url))) {
                downloadMedia(url, userAgent, disposition);
            }
        });
    }

    private static boolean isServer(Uri uri) {
        return LoopbackTransport.isServer(uri);
    }

    private static boolean isSharePath(Uri uri) {
        String path = uri.getPath();
        return path != null && (path.equals(SHARE_PATH) || path.startsWith(SHARE_PATH + "/"));
    }

    private static boolean isPhonePath(Uri uri) {
        String path = uri.getPath();
        return path != null && path.startsWith(PHONE_PATH);
    }

    private WebResourceResponse requestPhotos(WebView view, WebResourceRequest request) {
        String action = request.getRequestHeaders().entrySet().stream()
                .filter(header -> "X-LocalAI-Android-Action".equalsIgnoreCase(header.getKey()))
                .map(java.util.Map.Entry::getValue).findFirst().orElse("");
        if (phonePage != view || request.isForMainFrame() || !"POST".equals(request.getMethod())
                || request.getUrl().getEncodedQuery() != null || request.getUrl().getEncodedFragment() != null
                || !("phone-access".equals(action) || "phone-settings".equals(action))
                || PreviewMedia.sessionToken(LoopbackTransport.SERVER_URL) == null) {
            return jsonResponse(403, "Forbidden", "{}");
        }
        runOnUiThread(() -> {
            if (view != phonePage || !isCurrentServerPage() || requestingPhotos || isFinishing() || isDestroyed()) return;
            if ("phone-settings".equals(action)) {
                try {
                    startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.fromParts("package", getPackageName(), null)));
                } catch (ActivityNotFoundException unavailable) {
                    Toast.makeText(this, "请在系统设置中允许 LocalAI 访问照片。", Toast.LENGTH_SHORT).show();
                }
                return;
            }
            requestingPhotos = true;
            String[] permissions = Build.VERSION.SDK_INT >= 34
                    ? new String[]{Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED}
                    : new String[]{Build.VERSION.SDK_INT >= 33
                            ? Manifest.permission.READ_MEDIA_IMAGES : Manifest.permission.READ_EXTERNAL_STORAGE};
            requestPermissions(permissions, READ_PHOTOS);
        });
        return jsonResponse(200, "OK", "{\"ok\":true}");
    }

    private void photoAccessChanged() {
        lastPhotoAccess = phonePhotos.access();
        phonePhotos.clear();
        if (nativePreview != null) nativePreview.dismissPhonePreview();
        if (phonePage != null && phonePage == webView && isCurrentServerPage()) {
            webView.evaluateJavascript("window.dispatchEvent(new Event('localai:photo-access'))", null);
        }
    }

    private boolean isCurrentServerPage() {
        if (webView == null || connectionError.getVisibility() == View.VISIBLE) {
            return false;
        }
        String url = webView.getUrl();
        return url != null && isServer(Uri.parse(url));
    }

    private void openServer() {
        if (webView == null) {
            createWebView();
        }
        Bundle savedState = pendingServerState;
        pendingServerState = null;
        connectionError.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
        if (savedState == null || webView.restoreState(savedState) == null) {
            webView.loadUrl(LoopbackTransport.SERVER_URL);
        }
    }

    private void showServerLoadError() {
        showConnectionError(R.string.connection_hint);
    }

    private void showConnectionError(int hint) {
        root.removeCallbacks(connectionTimeout);
        if (webView != null) {
            webView.setVisibility(View.INVISIBLE);
        }
        connectionHint.setText(hint);
        connectionError.setVisibility(View.VISIBLE);
    }

    private static WebResourceResponse jsonResponse(int status, String reason, String json) {
        return new WebResourceResponse("application/json", "UTF-8", status, reason,
                Collections.singletonMap("Cache-Control", "no-store"),
                new ByteArrayInputStream(json.getBytes(StandardCharsets.UTF_8)));
    }

    private void notifyWebOfShare() {
        if (isCurrentServerPage()) {
            webView.evaluateJavascript("window.dispatchEvent(new Event('localai:androidshare'))", null);
        }
    }

    private boolean startPhotoPicker(String mimeType) {
        if (Build.VERSION.SDK_INT < 33 && (Build.VERSION.SDK_INT < 30
                || SdkExtensions.getExtensionVersion(Build.VERSION_CODES.R) < 2)) {
            return false;
        }
        Intent pick = new Intent(MediaStore.ACTION_PICK_IMAGES).setType(mimeType);
        if (allowMultipleFiles) {
            pick.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, MediaStore.getPickImagesMaxLimit());
        }
        return launchFilePicker(pick);
    }

    private boolean launchFilePicker(Intent intent) {
        try {
            startActivityForResult(intent, PICK_FILES);
            return true;
        } catch (ActivityNotFoundException | SecurityException ignored) {
            return false;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != PICK_FILES || fileCallback == null) {
            return;
        }
        if (resultCode != RESULT_OK || data == null || !isCurrentServerPage()) {
            finishFilePicker(null);
            return;
        }
        Set<Uri> files = new LinkedHashSet<>();
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                collectPickerUri(files, clip.getItemAt(i).getUri());
                if (!allowMultipleFiles && !files.isEmpty()) {
                    break;
                }
            }
        }
        if (allowMultipleFiles || files.isEmpty()) {
            collectPickerUri(files, data.getData());
        }
        if (files.isEmpty()) {
            Toast.makeText(this, R.string.picker_unreadable, Toast.LENGTH_SHORT).show();
        }
        finishFilePicker(files.isEmpty() ? null : files.toArray(new Uri[0]));
    }

    private void collectPickerUri(Set<Uri> files, Uri uri) {
        if (uri == null || !"content".equals(uri.getScheme())) {
            return;
        }
        String authority = uri.getAuthority();
        if (authority != null && !authority.equals(getPackageName())
                && !authority.startsWith(getPackageName() + ".")
                && checkUriPermission(uri, Process.myPid(), Process.myUid(),
                    Intent.FLAG_GRANT_READ_URI_PERMISSION) == PackageManager.PERMISSION_GRANTED) {
            files.add(uri);
        }
    }

    private void finishFilePicker(Uri[] files) {
        ValueCallback<Uri[]> callback = fileCallback;
        fileCallback = null;
        if (callback != null) {
            callback.onReceiveValue(files);
        }
    }

    private void downloadMedia(String url, String userAgent, String disposition) {
        String cookie = CookieManager.getInstance().getCookie(url);
        Runnable save = () -> MediaDownload.enqueue(getApplicationContext(), url, userAgent, cookie, disposition);
        if (Build.VERSION.SDK_INT < 29
                && checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            pendingLegacyDownload = save;
            requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, WRITE_MEDIA);
        } else {
            save.run();
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == READ_PHOTOS) {
            requestingPhotos = false;
            photoAccessChanged();
            return;
        }
        if (requestCode != WRITE_MEDIA) {
            return;
        }
        Runnable save = pendingLegacyDownload;
        pendingLegacyDownload = null;
        if (save != null && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            save.run();
        } else {
            Toast.makeText(this, R.string.download_permission, Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    public void onBackPressed() {
        handleBack();
    }

    @android.annotation.TargetApi(34)
    private void registerPredictiveBack() {
        getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT, new OnBackAnimationCallback() {
                    @Override
                    public void onBackStarted(BackEvent event) {
                        showBackProgress(event);
                    }

                    @Override
                    public void onBackProgressed(BackEvent event) {
                        showBackProgress(event);
                    }

                    @Override
                    public void onBackCancelled() {
                        if (isCurrentServerPage()) {
                            webView.evaluateJavascript(
                                    "window.dispatchEvent(new CustomEvent('localai:back-progress'))", null);
                        }
                    }

                    @Override
                    public void onBackInvoked() {
                        handleBack();
                    }
                });
    }

    @android.annotation.TargetApi(34)
    private void showBackProgress(BackEvent event) {
        if (!isCurrentServerPage() || handlingBack || webView == backProgressPage) {
            return;
        }
        // Keep at most one progress update queued in the WebView renderer.
        WebView page = webView;
        backProgressPage = page;
        page.evaluateJavascript("window.dispatchEvent(new CustomEvent('localai:back-progress', {detail: {"
                + "progress: " + event.getProgress() + ", rightEdge: " + (event.getSwipeEdge() == BackEvent.EDGE_RIGHT)
                + "}}))", ignored -> {
            if (page == backProgressPage) {
                backProgressPage = null;
            }
        });
    }

    private void handleBack() {
        if (!isCurrentServerPage()) {
            moveTaskToBack(true);
            return;
        }
        if (handlingBack) {
            return;
        }
        WebView page = webView;
        handlingBack = true;
        page.evaluateJavascript(
                "(() => { if (!window.dispatchEvent(new Event('localai:back', {cancelable: true}))) return true;"
                + "const dialogs = document.querySelectorAll('dialog[open]');"
                + "const dialog = dialogs[dialogs.length - 1]; if (!dialog) return false;"
                + "if (dialog.requestClose) dialog.requestClose();"
                + "else if (dialog.dispatchEvent(new Event('cancel', {cancelable: true}))) dialog.close();"
                + "return true; })()",
                closed -> {
                    if (page != webView) {
                        return;
                    }
                    handlingBack = false;
                    if ("true".equals(closed)) {
                        return;
                    }
                    if (page.canGoBack()) {
                        page.goBack();
                    } else {
                        moveTaskToBack(true);
                    }
                });
    }

    private void destroyWebView() {
        phonePage = null;
        phonePhotos.clear();
        previewCachePage = null;
        if (nativePreview != null) {
            nativePreview.dismiss();
            nativePreview = null;
        }
        if (webView != null) {
            backProgressPage = null;
            handlingBack = false;
            root.removeView(webView);
            webView.destroy();
            webView = null;
        }
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (previewMedia != null && (level >= TRIM_MEMORY_BACKGROUND
                || level == TRIM_MEMORY_RUNNING_LOW || level == TRIM_MEMORY_RUNNING_CRITICAL)) {
            previewMedia.clearDecoded();
            phonePhotos.trim();
        }
    }

    @Override
    protected void onStart() {
        super.onStart();
        String access = phonePhotos.access();
        if (!requestingPhotos && lastPhotoAccess != null && (!access.equals(lastPhotoAccess) || "limited".equals(access))) {
            photoAccessChanged();
        }
        lastPhotoAccess = access;
    }

    @Override
    protected void onStop() {
        if (nativePreview != null) nativePreview.dismissPhonePreview();
        if ("limited".equals(lastPhotoAccess)) phonePhotos.clear();
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        root.removeCallbacks(connectionTimeout);
        finishFilePicker(null);
        destroyWebView();
        super.onDestroy();
    }
}
