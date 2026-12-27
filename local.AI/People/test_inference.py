"""Synthetic feature geometry tests; no model files or media required."""
from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import inference as inf


class GeometryTest(unittest.TestCase):
    def test_batched_candidates_keep_coordinates_and_order(self):
        import torch
        values = torch.zeros((3, 14, 15))
        values[0, 12, 0] = .8
        values[0, 3, 0] = .5
        values[1, 9, 0] = .49
        values[2, 1, 0] = .61
        batch, anchors, rows = inf._candidates(values)
        self.assertEqual(batch.tolist(), [0, 0, 2])
        self.assertEqual(anchors.tolist(), [3, 12, 1])
        np.testing.assert_allclose(rows[:, 0], [.5, .8, .61])
        values[2, 1, 0] = float('nan')
        with self.assertRaises(FloatingPointError):
            inf._candidates(values)

    def test_padding_and_inverse_resize(self):
        inputs = [np.full((173, 333, 3), (11, 21, 31), np.uint8),
                  np.full((333, 173, 3), 101, np.uint8)]
        pixels, ratios = inf._prepare(inputs)
        self.assertEqual(pixels.shape, (2, 640, 640, 3))
        short = 173 * 640 // 333
        np.testing.assert_array_equal(pixels[0, short - 1, -1], [11, 21, 31])
        self.assertFalse(pixels[0, short:].any())
        self.assertTrue((pixels[1, :, :short] == 101).all())
        self.assertFalse(pixels[1, :, short:].any())
        np.testing.assert_allclose(ratios, [[333/640, 173/short], [173/short, 333/640]])

    def test_alignment(self):
        points = inf._TEMPLATE @ np.array([[1.2, -1.6], [1.6, 1.2]]) + [200, 100]
        transform = inf._similarity(points)
        np.testing.assert_allclose(points @ transform[:, :2].T + transform[:, 2],
                                   inf._TEMPLATE, atol=1e-5)
        self.assertIsNone(inf._similarity(np.ones((5, 2))))

    def test_decode_nms_clip_and_align(self):
        image = np.random.default_rng(1).integers(256, size=(160, 320, 3), dtype=np.uint8)
        rows = np.zeros((16800, 15), np.float32)
        scale = np.array([0.5, 0.5], np.float32)
        self.assertEqual(list(inf._faces(image, scale, rows)), [])
        # Both anchors at (112,112), then an overlapping box at another stride.
        for index, score in [(2*(14*80 + 14), 0.6), (2*(14*80 + 14)+1, 0.9),
                             (12800 + 2*(7*40 + 7), 0.7)]:
            x, y, stride = inf._ANCHORS[index]
            self.assertEqual((x, y), (112, 112))
            rows[index, 0] = score
            rows[index, 1:5] = np.array([124, 120, 118, 122]) / stride
            rows[index, 5:] = ((inf._TEMPLATE * 2 - [x, y]) / stride).ravel()
        (box, score, aligned), = inf._faces(image, scale, rows)
        self.assertEqual(box, (0, 0, 115, 117))
        self.assertAlmostEqual(score, 0.9)
        np.testing.assert_array_equal(aligned, image[:112, :112])


if __name__ == "__main__":
    unittest.main()
