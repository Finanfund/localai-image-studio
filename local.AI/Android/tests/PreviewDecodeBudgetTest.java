package app.localai.android;

import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicInteger;

// Pure JVM test, no Android runtime or media required.
public final class PreviewDecodeBudgetTest {
    private static void check(boolean condition, String name) {
        if (!condition) throw new AssertionError(name);
    }

    public static void main(String[] args) {
        AtomicInteger target = new AtomicInteger();
        AtomicInteger inserted = new AtomicInteger();
        var budget = new PreviewDecodeBudget(230, target::set);
        try (var page = budget.new Reservation()) {
            page.accept(32);
            check(target.get() == 198, "one pending page");
            CompletableFuture.runAsync(() -> {
                try (var comparison = budget.new Reservation()) {
                    comparison.accept(96);
                    check(target.get() == 102, "overlapping decode");
                    comparison.publish(100, inserted::incrementAndGet);
                    check(target.get() == 98, "actual allocation and pending page");
                }
            }).join();
            page.publish(32, inserted::incrementAndGet);
        }
        check(inserted.get() == 2, "both frames fit");
        try (var oversized = budget.new Reservation()) {
            oversized.accept(250);
            check(target.get() == 0, "clamp at zero");
            oversized.publish(250, inserted::incrementAndGet);
        }
        check(inserted.get() == 2, "skip oversized cache entry");
        try (var failed = budget.new Reservation()) {
            failed.accept(48);
            throw new IllegalArgumentException();
        } catch (IllegalArgumentException expected) {
            check(target.get() == 182, "failed decode reserved once");
        }
        try (var cancelled = budget.new Reservation()) {
            Thread.currentThread().interrupt();
            cancelled.accept(80);
            throw new AssertionError("expected cancellation");
        } catch (CancellationException expected) {
            check(Thread.interrupted() && target.get() == 182, "no eviction on cancellation");
        }
        try (var retry = budget.new Reservation()) {
            retry.accept(12);
            check(target.get() == 218, "reservations released exactly once");
        }
        System.out.println("PreviewDecodeBudget checks passed");
    }
}
