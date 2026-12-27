package app.localai.android;

import android.content.res.AssetManager;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Pattern;

final class WorkbenchAssets {
    private static final String ASSET_PREFIX = "/assets/";
    private static final Pattern ASSET_PATH = Pattern.compile("/assets/[A-Za-z0-9_][A-Za-z0-9_.-]*");
    private static final Map<String, String> HEADERS = responseHeaders();
    private final AssetManager assets;

    WorkbenchAssets(AssetManager assets) {
        this.assets = assets;
    }

    WebResourceResponse intercept(WebResourceRequest request) {
        Uri uri = request.getUrl();
        String path = uri.getEncodedPath();
        if (request.isForMainFrame() && "/".equals(path)) {
            if (!"GET".equals(request.getMethod())) {
                return error(405, "Method Not Allowed");
            }
            return open("/index.html", "text/html", "UTF-8", 500, "Internal Server Error");
        }
        String decodedPath = uri.getPath();
        if (decodedPath == null || !decodedPath.startsWith(ASSET_PREFIX)) {
            return null;
        }
        if (!ASSET_PATH.matcher(path).matches() || uri.getEncodedQuery() != null) {
            return error(404, "Not Found");
        }
        if (!"GET".equals(request.getMethod())) {
            return error(405, "Method Not Allowed");
        }
        if (path.endsWith(".js")) {
            return open(path, "text/javascript", "UTF-8", 404, "Not Found");
        }
        if (path.endsWith(".css")) {
            return open(path, "text/css", "UTF-8", 404, "Not Found");
        }
        if (path.endsWith(".png")) {
            return open(path, "image/png", null, 404, "Not Found");
        }
        return error(404, "Not Found");
    }

    private WebResourceResponse open(String path, String mimeType, String encoding,
                                     int failureStatus, String failureReason) {
        try {
            InputStream stream = assets.open("workbench" + path, AssetManager.ACCESS_STREAMING);
            return new WebResourceResponse(mimeType, encoding, 200, "OK", HEADERS, stream);
        } catch (IOException error) {
            return error(failureStatus, failureReason);
        }
    }

    private static WebResourceResponse error(int status, String reason) {
        return new WebResourceResponse("text/plain", "UTF-8", status, reason, HEADERS,
                new ByteArrayInputStream(new byte[0]));
    }

    private static Map<String, String> responseHeaders() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("Content-Security-Policy", "default-src 'self'; script-src 'self'; "
                + "style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; "
                + "connect-src 'self'; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; "
                + "base-uri 'none'; form-action 'self'");
        headers.put("Referrer-Policy", "no-referrer");
        headers.put("X-Content-Type-Options", "nosniff");
        return Collections.unmodifiableMap(headers);
    }
}
