# Vendored browser algorithms

- LazyBrush / LazyPoint: https://github.com/dulnan/lazy-brush/tree/9d95eceffb4bf003e548a37e6f4e7b09ad662c20 (MIT; source files src/LazyBrush.ts and src/LazyPoint.ts; vendored at commit 9d95eceffb4bf003e548a37e6f4e7b09ad662c20).
- Cornerstone3D LivewireScissors / BucketQueue: https://github.com/cornerstonejs/cornerstone3D/tree/eee712024c5c8089f3a7bbbb654cadedd4baab6d (MIT; source files packages/tools/src/utilities/livewire/LivewireScissors.ts and packages/tools/src/utilities/BucketQueue.ts; vendored at commit eee712024c5c8089f3a7bbbb654cadedd4baab6d).

Adaptations are limited to standalone browser ESM: TypeScript annotations and framework-only imports were removed; Cornerstone logger calls were removed; relative imports were made local and explicit with .js extensions. Numerical algorithm bodies and constants are otherwise preserved. LICENSE-lazy-brush.txt and LICENSE-cornerstone3d.txt reproduce the upstream MIT notices.

Local boundary fixes: Livewire uses finite no-edge costs for zero-gradient/one-pixel-axis images, zero derivatives on single-pixel axes, and a flat Laplace cost below the 5x5 kernel size. BucketQueue.remove accepts index 0 (only null/undefined are absent). These prevent NaN costs or invalid neighborhood reads on valid small/constant input without changing regular edge weights.

