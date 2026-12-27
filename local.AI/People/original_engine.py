"""Multi-scale SCRFD on oriented originals, followed by one ArcFace pass."""
from collections import Counter, deque
from concurrent.futures import ThreadPoolExecutor
from functools import cached_property, partial
from pathlib import Path

import cv2
import numpy as np
import torch

import inference as inf


def _windows(height, width):
    """Full view plus a grid at up to 1536 effective long-edge pixels."""
    yield 0, 0, width, height
    longest = max(width, height)
    if longest <= inf._SIZE * 5 // 4:
        return  # Less than 25% gain over the full view.
    side = max(inf._SIZE, (longest * inf._SIZE + 1535) // 1536)
    # For panoramas, avoid two almost identical rows along the short axis.
    if side < min(width, height) <= longest // 2:
        side = min(width, height)

    def origins(length):
        extent = max(0, length - side)
        step = side * 4 // 5  # At least 20% overlap, spread evenly.
        gaps = (extent + step - 1) // step
        return [extent * i // gaps for i in range(gaps + 1)] if gaps else [0]

    for y in origins(height):
        for x in origins(width):
            yield x, y, min(x + side, width), min(y + side, height)


def _decode(image, window, scale, indices, rows):
    """Map raw proposals and all five landmarks into original coordinates."""
    x, y, right, bottom = window
    height, width = image.shape[:2]
    origin = np.array([x, y], np.float32)
    anchors = inf._ANCHORS[indices]
    centers, strides = anchors[:, :2], anchors[:, 2:]
    lo = (centers - rows[:, 1:3] * strides) * scale + origin
    hi = (centers + rows[:, 3:5] * strides) * scale + origin
    # Ignore partial detections touching an artificial crop edge. Overlap
    # covers small faces there, and the full view still covers large ones.
    # Never reject a proposal just for touching the actual image boundary.
    lower = np.where(origin > 0, origin + 2 * scale, -np.inf)
    end = np.array([right, bottom], np.float32)
    upper = np.where(end < (width, height), end - 2 * scale, np.inf)
    valid = ((lo > lower) & (hi < upper)).all(axis=1)
    lo = np.maximum(lo, 0)
    hi = np.minimum(hi, (width, height))
    valid &= (hi > lo).all(axis=1)
    boxes = np.column_stack((lo, hi))
    points = centers[:, None, :] + rows[:, 5:].reshape(-1, 5, 2) * strides[:, None, :]
    return boxes[valid], rows[valid, 0], points[valid] * scale + origin


def _resize(canvas, image):
    """Match inf._prepare exactly, reusing the destination across batches."""
    h, w = image.shape[:2]
    nw = max(1, inf._SIZE * w // max(w, h))
    nh = max(1, inf._SIZE * h // max(w, h))
    canvas[nh:] = 0
    canvas[:, nw:] = 0
    cv2.resize(image, (nw, nh), dst=canvas[:nh, :nw])
    return np.array([w / nw, h / nh], np.float32)


class _BatchGraphs:
    """Replay recurring exact batch sizes without padding or splitting tails."""

    def __init__(self):
        self.hits = Counter()
        self.cache = {}
        self.pool = None

    def run(self, group, forward, tensor):
        # Each group has fixed spatial dimensions, layout and precision.
        key = group, len(tensor)
        if key in self.cache:
            graph, source, output = self.cache[key]
            source.copy_(tensor)
        else:
            # Reserve a slot for full tiles. Only capture frequently recurring
            # tails and face counts, with bounded persistent inputs and outputs.
            limit = {"full": 1, "tail": 2, "face": 4}[group]
            self.hits[key] += 1
            warmup = 3 if group == "full" else 12
            if (self.hits[key] <= warmup or
                    sum(kind == group for kind, _ in self.cache) >= limit or
                    torch.cuda.mem_get_info()[0] < 1400 * 2**20):
                return forward(tensor)
            # The single GPU worker consumes each result on CPU before any
            # other replay, so the graphs can share temporary allocations.
            graph = torch.cuda.CUDAGraph()
            source = tensor.clone(memory_format=torch.preserve_format)
            with torch.cuda.graph(graph, pool=self.pool):
                output = forward(source)
            self.pool = graph.pool()
            self.cache[key] = graph, source, output
        graph.replay()
        return output


class OriginalEngine(inf.Engine):
    """Use the preview engine's models and output API on original images."""

    def __init__(self, model_dir: Path):
        free = torch.cuda.mem_get_info()[0]
        self.tile_batch = 16 if free > 2400 * 2**20 else 8 if free > 1500 * 2**20 else 4
        super().__init__(model_dir)
        self._graphs = _BatchGraphs()
        self.recognizer = partial(self._graphs.run, "face", self.recognizer)

    def _predict(self, tensor):
        group = "full" if len(tensor) == self.tile_batch else "tail"
        return self._graphs.run(group, self._forward, tensor)

    @cached_property
    def _buffers(self):
        # At most 37.5 MiB total. Only the inference thread touches Torch.
        shape = (2, self.tile_batch, inf._SIZE, inf._SIZE, 3)
        return torch.empty(shape, dtype=torch.uint8, pin_memory=self.device.type == "cuda").numpy()

    def _batches(self, images, views):
        # Resize directly from original slices. Only prepare one batch ahead.
        # The blocking upload in _input finishes before a buffer is reused.
        pending = deque()
        with ThreadPoolExecutor(max_workers=3) as pool:
            for n, start in enumerate(range(0, len(views), self.tile_batch)):
                chunk = views[start:start + self.tile_batch]
                pixels = self._buffers[n % 2, :len(chunk)]
                scales = [pool.submit(_resize, canvas, images[i][y:b, x:r])
                          for canvas, (i, (x, y, r, b)) in zip(pixels, chunk, strict=True)]
                pending.append((chunk, pixels, scales))
                if len(pending) == 2:
                    yield pending.popleft()
            yield from pending

    def _proposals(self, images, views, pixels, futures, proposals):
        scales = [future.result() for future in futures]
        batch, anchors, rows = inf._candidates(self._predict(self._input(pixels, 128)))
        for slot, (index, window) in enumerate(views):
            mask = batch == slot
            if mask.any():
                proposals[index].append(_decode(images[index], window, scales[slot],
                                                anchors[mask], rows[mask]))

    def _detect(self, images):
        views = [(i, window) for i, image in enumerate(images)
                 for window in _windows(*image.shape[:2])]
        proposals = [[] for _ in images]
        for chunk, pixels, futures in self._batches(images, views):
            self._proposals(images, chunk, pixels, futures, proposals)
        for index, parts in enumerate(proposals):
            if not parts:
                continue
            boxes, scores, points = (np.concatenate(values) for values in zip(*parts))
            for i in inf._nms(boxes, scores):
                matrix = inf._similarity(points[i])
                if matrix is not None:
                    crop = cv2.warpAffine(images[index], matrix, (112, 112))
                    yield index, tuple(map(float, boxes[i])), float(scores[i]), crop

    def _recognize(self, faces, result):
        size = 2 * self.tile_batch
        for start in range(0, len(faces), size):
            super()._recognize(faces[start:start + size], result)
