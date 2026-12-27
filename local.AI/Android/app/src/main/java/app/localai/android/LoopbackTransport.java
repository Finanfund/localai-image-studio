package app.localai.android;

import android.net.Uri;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;

/** The desktop service is available through adb reverse tcp:8194 tcp:8194. */
final class LoopbackTransport {
    private static final String AUTHORITY = "127.0.0.1:8194";
    static final String ORIGIN = "http://" + AUTHORITY;
    static final String SERVER_URL = ORIGIN + "/";

    private LoopbackTransport() {}

    static boolean isServer(Uri uri) {
        return "http".equals(uri.getScheme()) && AUTHORITY.equals(uri.getEncodedAuthority());
    }

    static HttpURLConnection openConnection(String url, String cookies) throws IOException {
        if (!url.startsWith(SERVER_URL) || !isServer(Uri.parse(url))) {
            throw new IOException("Invalid Local AI server URL");
        }
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection(Proxy.NO_PROXY);
        if (cookies != null && !cookies.isEmpty()) connection.setRequestProperty("Cookie", cookies);
        return connection;
    }
}
