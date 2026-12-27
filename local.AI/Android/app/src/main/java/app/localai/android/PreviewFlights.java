package app.localai.android;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;

/** Share a live read or decode without adding a second cache or worker pool. */
final class PreviewFlights<K, V> {
    interface Load<V> { V run() throws IOException; }

    private static final class Pending<V> {
        final CountDownLatch done = new CountDownLatch(1);
        V result;
    }

    private final ConcurrentHashMap<K, Pending<V>> pending = new ConcurrentHashMap<>();

    V load(K key, Load<V> load) throws IOException {
        Pending<V> mine = new Pending<>();
        for (;;) {
            if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
            Pending<V> other = pending.putIfAbsent(key, mine);
            if (other == null) {
                try {
                    return mine.result = load.run();
                } finally {
                    pending.remove(key, mine);
                    mine.done.countDown();
                }
            }
            try {
                other.done.await();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new InterruptedIOException();
            }
            if (other.result != null) return other.result;
            // The owner may have been canceled or its source may be offline.
            // Retry with this viewer's own URL, which can still be available.
        }
    }
}
