"""Synthetic original-frame geometry and batch tests. No model or CUDA access."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import inference as inf
import original_engine as original


class SyntheticEngine(original.OriginalEngine):
    def __init__(self, predictions, size=16):
        self.device = torch.device("cpu")
        self.tile_batch = size
        self.predictions = iter(predictions)
        self.sizes = []
        self.crops = []

    def _input(self, pixels, divisor):
        return pixels

    def _predict(self, pixels):
        self.sizes.append(len(pixels))
        result = np.zeros((len(pixels), len(inf._ANCHORS), 15), np.float32)
        for output in result:
            for anchor, score, box, points in next(self.predictions):
                x, y, stride = inf._ANCHORS[anchor]
                output[anchor, 0] = score
                output[anchor, 1:3] = ([x, y] - box[:2]) / stride
                output[anchor, 3:5] = (box[2:] - [x, y]) / stride
                output[anchor, 5:] = ((points - [x, y]) / stride).ravel()
        return torch.from_numpy(result)

    def recognizer(self, pixels):
        self.crops.append(pixels)
        return (torch.ones((len(pixels), 512)),)


class OriginalTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        previous = torch.get_num_threads()
        torch.set_num_threads(1)
        cls.addClassCleanup(torch.set_num_threads, previous)

    def test_grid_bounds_and_overlap(self):
        for width, height, count in [(800, 600, 1), (1600, 1600, 10), (6000, 4000, 7),
                                     (3024, 4032, 7), (6001, 2001, 4), (4096, 2048, 4)]:
            full, *tiles = original._windows(height, width)
            self.assertEqual(full, (0, 0, width, height))
            self.assertEqual(len(tiles) + 1, count)
            if tiles:
                side = max(tiles[0][2:])
                self.assertTrue(1280 <= max(width, height) * 640 / side <= 1536)
                for axis, length in enumerate((width, height)):
                    ranges = sorted({(t[axis], t[axis + 2]) for t in tiles})
                    self.assertEqual((ranges[0][0], ranges[-1][1]), (0, length))
                    for (_, end), (start, _) in zip(ranges, ranges[1:]):
                        self.assertGreaterEqual(end - start, .2 * side)

    def test_nms_across_views_and_alignment_from_original(self):
        image = np.random.default_rng(1).integers(256, size=(1280, 1920, 3), dtype=np.uint8)
        box = np.array([718, 665, 812, 770])
        points = inf._TEMPLATE + [710, 655]
        detections = [[] for _ in range(7)]
        # Same face in the full view, clipped by one tile, intact in another.
        for slot, (x, y, r, b) in enumerate(original._windows(1280, 1920)):
            if slot in (0, 4, 5):
                scale = np.array([3, 1280 / 426]) if slot == 0 else np.array([1.25, 1.25])
                local = (box - [x, y, x, y]) / np.tile(scale, 2)
                if slot == 4:
                    local[2] = 639
                detections[slot].append((1800, {0: .8, 4: .99, 5: .9}[slot],
                                         local, (points - [x, y]) / scale))
        engine = SyntheticEngine(detections, 4)
        (faces,) = engine.run([image])
        (actual, score, vector), = faces
        self.assertEqual(engine.sizes, [4, 3])
        np.testing.assert_allclose(actual, box)
        self.assertAlmostEqual(score, .9)
        self.assertAlmostEqual(float(np.linalg.norm(vector)), 1, places=5)
        np.testing.assert_array_equal(engine.crops[0][0], image[655:767, 710:822])

    def test_padding_clipping_empty_and_isolated_photos(self):
        image = np.zeros((160, 320, 3), np.uint8)
        face = (300, .7, np.array([-10, -30, 90, 120]), inf._TEMPLATE)
        padding = (301, .8, np.array([20, 350, 80, 430]), inf._TEMPLATE + 350)
        engine = SyntheticEngine([[face, padding], [], [face]])
        self.assertEqual(engine.run([]), [])
        result = engine.run([image, image, image])
        self.assertEqual([len(rows) for rows in result], [1, 0, 1])
        self.assertEqual(result[0][0][0], (0, 0, 45, 60))

    def test_tile_batch_across_images(self):
        image = np.zeros((960, 1440, 3), np.uint8)
        detections = [[] for _ in range(35)]
        # Missed in the full view. Two overlapping tiles of photo 3 detect
        # the same small face on opposite sides of the batch boundary.
        for slot, x in [(15, 0), (16, 400)]:
            box = np.array([481, 200, 499, 220]) - [x, 0, x, 0]
            points = inf._TEMPLATE / 6 + [481 - x, 197]
            detections[slot].append((100, slot / 20, box, points))
        engine = SyntheticEngine(detections)
        results = engine.run([image] * 5)
        self.assertEqual([len(faces) for faces in results], [0, 0, 1, 0, 0])
        self.assertEqual(results[2][0][0], (481, 200, 499, 220))
        self.assertAlmostEqual(results[2][0][1], .8)
        self.assertEqual(engine.sizes, [16, 16, 3])

    def test_reused_buffers_match_letterbox_for_mixed_aspects(self):
        rng = np.random.default_rng(22)
        images = [rng.integers(256, size=(h, w, 3), dtype=np.uint8)
                  for h, w in [(1234, 1851), (499, 211), (901, 3001), (22, 433)]]
        views = [(i, view) for i, image in enumerate(images)
                 for view in original._windows(*image.shape[:2])]
        engine = SyntheticEngine([], 4)
        buffers = set()
        observed = []
        for chunk, pixels, futures in engine._batches(images, views):
            scales = [future.result() for future in futures]
            reference, factors = inf._prepare([images[i][y:b, x:r]
                                              for i, (x, y, r, b) in chunk])
            np.testing.assert_array_equal(pixels, reference)
            np.testing.assert_array_equal(scales, factors)
            buffers.add(pixels.ctypes.data)
            observed.extend(chunk)
        self.assertEqual(observed, views)
        self.assertEqual(len(buffers), 2)

    def test_graph_cache_exact_sizes_replay_and_budget(self):
        # A view into the static input exposes stale copies even without CUDA.
        graphs = original._BatchGraphs()
        def forward(tensor):
            return tensor[:, :1]

        with patch.object(torch.cuda, "mem_get_info", return_value=(1200 * 2**20, 0)) as free, \
             patch.object(torch.cuda, "CUDAGraph") as graph, patch.object(torch.cuda, "graph") as capture:
            for _ in range(15):
                graphs.run("full", forward, torch.zeros(8, 2))
            graph.assert_not_called()
            free.return_value = (2000 * 2**20, 0)
            for group, size in [("full", 8), ("tail", 3), ("face", 3), ("tail", 7), ("tail", 1)]:
                for i in range(16):
                    pixels = torch.full((size, 2), i)
                    output = graphs.run(group, forward, pixels)
                    self.assertTrue(torch.equal(output, forward(pixels)))
            self.assertEqual(set(graphs.cache), {("full", 8), ("tail", 3), ("face", 3), ("tail", 7)})
            self.assertEqual(capture.call_count, 4)
            self.assertEqual(capture.call_args.kwargs["pool"], graph.return_value.pool.return_value)
            self.assertGreater(graph.return_value.replay.call_count, capture.call_count)

    def test_no_face_cap_and_low_memory_recognition(self):
        faces = []
        for i in range(37):
            x, y = i % 7 * 80, i // 7 * 80
            faces.append((i, .5 + i / 100, np.array([x, y, x+60, y+60]),
                          inf._TEMPLATE / 2 + [x, y]))
        engine = SyntheticEngine([faces], 4)
        (result,) = engine.run([np.zeros((640, 640, 3), np.uint8)])
        self.assertEqual([len(chunk) for chunk in engine.crops], [8, 8, 8, 8, 5])
        np.testing.assert_allclose([face[1] for face in result], [.5+i/100 for i in reversed(range(37))])

    def test_vram_budget(self):
        with patch.object(inf, "_load"):
            for mb, size in [(1250, 4), (1600, 8), (3000, 16)]:
                with patch.object(torch.cuda, "mem_get_info", return_value=(mb * 2**20, 0)):
                    self.assertEqual(original.OriginalEngine(Path(".")).tile_batch, size)


if __name__ == "__main__":
    unittest.main()
