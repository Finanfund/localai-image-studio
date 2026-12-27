package app.localai.android;

import java.util.concurrent.CancellationException;
import java.util.function.IntConsumer;
import java.util.function.LongConsumer;

/** Share the decoded LRU budget between the page and comparison workers. */
final class PreviewDecodeBudget {
    private final int capacity;
    private final IntConsumer trim;
    private long pending;

    PreviewDecodeBudget(int capacity, IntConsumer trim) {
        this.capacity = capacity;
        this.trim = trim;
    }

    final class Reservation implements LongConsumer, AutoCloseable {
        private long estimate;

        // Called once after validating the header, before allocating pixels.
        @Override public void accept(long bytes) {
            synchronized (PreviewDecodeBudget.this) {
                if (Thread.currentThread().isInterrupted()) throw new CancellationException();
                pending += bytes;
                estimate = bytes;
                trim.accept((int) Math.max(0, capacity - pending));
            }
        }

        // Exchange the estimate for the bitmap's actual allocation atomically.
        // An oversized frame can still be displayed without flushing the LRU on put.
        void publish(int bytes, Runnable insert) {
            synchronized (PreviewDecodeBudget.this) {
                close();
                if (bytes <= capacity - pending) {
                    if (bytes > 0 && pending != 0) trim.accept((int) (capacity - pending - bytes));
                    insert.run();
                }
            }
        }

        @Override public void close() {
            synchronized (PreviewDecodeBudget.this) {
                pending -= estimate;
                estimate = 0;
            }
        }
    }
}
