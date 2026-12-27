package app.localai.android;

import java.io.InterruptedIOException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;

// Pure JVM checks. The leader runs on the calling thread, just like the page decoder.
public final class PreviewFlightsTest {
    private static void check(boolean condition, String name) {
        if (!condition) throw new AssertionError(name);
    }

    private static Thread joinFlight(FutureTask<?> task) throws InterruptedException {
        Thread waiter = new Thread(task);
        waiter.setDaemon(true);
        waiter.start();
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        while (waiter.isAlive() && waiter.getState() != Thread.State.WAITING && System.nanoTime() < deadline)
            Thread.sleep(1);
        check(waiter.getState() == Thread.State.WAITING, "second viewer joins pending request");
        return waiter;
    }

    public static void main(String[] args) throws Exception {
        var flights = new PreviewFlights<String, Object>();
        Object frame = new Object(), other = new Object();
        var viewer = new FutureTask<>(() -> flights.load("shared", () -> {
            throw new AssertionError("duplicate download or decode");
        }));
        var canceled = new FutureTask<>(() -> {
            try {
                flights.load("shared", () -> other);
                return false;
            } catch (InterruptedIOException expected) {
                return Thread.currentThread().isInterrupted();
            }
        });
        check(flights.load("shared", () -> {
            try {
                joinFlight(viewer);
                joinFlight(canceled).interrupt();
                check(canceled.get(3, TimeUnit.SECONDS), "canceled waiter exits independently");
                check(flights.load("other", () -> other) == other, "unrelated decode can proceed");
            } catch (Exception failure) { throw new AssertionError(failure); }
            return frame;
        }) == frame, "owner receives frame");
        check(viewer.get(3, TimeUnit.SECONDS) == frame, "same bitmap instance");
        check(flights.load("shared", () -> other) == other, "no retained result after completion");
        var retry = new FutureTask<>(() -> flights.load("retry", () -> frame));
        try {
            flights.load("retry", () -> {
                try { joinFlight(retry); }
                catch (InterruptedException failure) { throw new AssertionError(failure); }
                throw new InterruptedIOException();
            });
            throw new AssertionError("owner cancellation swallowed");
        } catch (InterruptedIOException expected) {
            check(retry.get(3, TimeUnit.SECONDS) == frame, "surviving viewer retries its own source");
        }
        System.out.println("Preview concurrent reuse, independent keys, cleanup and cancellation checks passed");
    }
}
