"""Local, batched SCRFD detection and ArcFace recognition for buffalo_l."""
from pathlib import Path

import cv2
import numpy as np
import torch
import torch.nn.functional as F


_SIZE = 640
_STRIDES = (8, 16, 32)
_TEMPLATE = np.array([
    [38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366],
    [41.5493, 92.3655], [70.7299, 92.2041],
])


def _anchors():
    levels = []
    for stride in _STRIDES:
        size = _SIZE // stride
        y, x = np.mgrid[:size, :size]
        centers = np.stack((x.ravel(), y.ravel()), axis=1) * stride
        levels.append(np.column_stack((centers, np.full(len(centers), stride))))
    return np.repeat(np.vstack(levels).astype(np.float32), 2, axis=0)


_ANCHORS = _anchors()


def _load(path, device, dtype):
    """Lower the two specific buffalo_l graphs to native batched Torch operations."""
    import onnx

    source = onnx.load(path, load_external_data=False).graph
    if [o.name for o in source.output] not in (
        ["448", "471", "494", "451", "474", "497", "454", "477", "500"],
        ["683"],
    ):
        raise ValueError(f"Unexpected buffalo_l output layout: {path.name}")

    # FX releases intermediate activations at their last consumer. Keep the
    # parameters as buffers so the worker needs no compiler or cached engine.
    graph = torch.fx.Graph()
    module = torch.nn.Module()
    pixels = torch.fx.Proxy(graph.placeholder("pixels"))
    values = {source.input[0].name: pixels}
    constants = {t.name: t for t in source.initializer}

    def parameter(name, precision=dtype):
        if name not in values:
            data = onnx.numpy_helper.to_array(constants[name])
            tensor = torch.from_numpy(data.copy()).to(device=device, dtype=precision)
            if tensor.ndim == 4:
                tensor = tensor.contiguous(memory_format=torch.channels_last)
            key = f"weight_{len(values)}"
            module.register_buffer(key, tensor)
            values[name] = torch.fx.Proxy(graph.get_attr(key), pixels.tracer)
        return values[name]

    for node in source.node:
        kind, names = node.op_type, node.input
        attrs = {a.name: onnx.helper.get_attribute_value(a) for a in node.attribute}
        # These nodes only compute the next pyramid level's size. On the
        # fixed 640-square detector input both resizes are exactly 2x.
        if kind in {"Shape", "Gather", "Unsqueeze", "Slice", "Concat"}:
            continue
        x = values[names[0]]
        if kind == "Conv":
            y = F.conv2d(x, parameter(names[1]), parameter(names[2]),
                         stride=attrs["strides"], padding=attrs["pads"][:2],
                         dilation=attrs["dilations"], groups=attrs["group"])
        elif kind == "BatchNormalization":
            weight, bias, mean, var = (parameter(n, torch.float32) for n in names[1:])
            y = F.batch_norm(x, mean, var, weight, bias, eps=attrs["epsilon"])
        elif kind == "PRelu":
            y = F.prelu(x, parameter(names[1]).flatten())
        elif kind == "Relu":
            y = torch.relu(x)
        elif kind in ("MaxPool", "AveragePool"):
            pool = F.max_pool2d if kind == "MaxPool" else F.avg_pool2d
            y = pool(x, attrs["kernel_shape"], attrs["strides"],
                     ceil_mode=bool(attrs["ceil_mode"]))
        elif kind == "Resize":
            y = F.interpolate(x, scale_factor=2, mode="nearest")
        elif kind == "Add":
            y = x + values[names[1]]
        elif kind == "Mul":
            y = x * parameter(names[1])
        elif kind == "Sigmoid":
            y = torch.sigmoid(x)
        elif kind == "Transpose":
            # The single-image export uses HWNC. Put N first, otherwise
            # flattening mixes different photos' anchors in the same rows.
            y = x.permute(0, 2, 3, 1)
        elif kind == "Reshape":
            width = int(onnx.numpy_helper.to_array(constants[names[1]])[-1])
            y = x.reshape(-1, width)
        elif kind == "Flatten":
            y = x.flatten(1)
        elif kind == "Gemm":
            y = F.linear(x, parameter(names[1]), parameter(names[2]))
        else:
            raise ValueError(f"Unsupported {path.name} operation: {kind}")
        values[node.output[0]] = y
    graph.output(tuple(values[o.name].node for o in source.output))
    return torch.fx.GraphModule(module, graph).eval()


def _prepare(images):
    """Letterbox on the right and bottom. Track rounding separately per axis."""
    batch = np.zeros((len(images), _SIZE, _SIZE, 3), np.uint8)
    scales = []
    for canvas, image in zip(batch, images):
        h, w = image.shape[:2]
        nw = max(1, _SIZE * w // max(w, h))
        nh = max(1, _SIZE * h // max(w, h))
        cv2.resize(image, (nw, nh), dst=canvas[:nh, :nw])
        scales.append(np.array([w / nw, h / nh], np.float32))
    return batch, scales


def _similarity(points):
    """Least-squares rotation, uniform scale and translation to the 112px crop."""
    center = points.mean(axis=0, dtype=np.float64)
    target = _TEMPLATE.mean(axis=0)
    x, y = (points - center).T
    u, v = (_TEMPLATE - target).T
    norm = x @ x + y @ y
    if norm < 1e-6:
        return None
    a, b = (x @ u + y @ v) / norm, (x @ v - y @ u) / norm
    rotation = np.array([[a, -b], [b, a]])
    return np.column_stack((rotation, target - rotation @ center))


def _nms(boxes, scores):
    """Greedy IoU suppression in original image coordinates."""
    areas = (boxes[:, 2:] - boxes[:, :2] + 1).prod(axis=1)
    order = np.argsort(-scores, kind="stable")
    while len(order):
        i, rest = order[0], order[1:]
        yield i
        start = np.maximum(boxes[i, :2], boxes[rest, :2])
        end = np.minimum(boxes[i, 2:], boxes[rest, 2:])
        overlap = np.maximum(0, end - start + 1).prod(axis=1)
        order = rest[overlap <= 0.4 * (areas[i] + areas[rest] - overlap)]


def _faces(image, scale, predictions, indices=None):
    if indices is None:
        indices = np.flatnonzero(predictions[:, 0] >= 0.5)
        predictions = predictions[indices]
    if not len(indices):
        return
    rows = predictions
    anchor = _ANCHORS[indices]
    center, stride = anchor[:, :2], anchor[:, 2:]
    boxes = np.column_stack((center - rows[:, 1:3] * stride,
                             center + rows[:, 3:5] * stride))
    boxes *= np.tile(scale, 2)
    h, w = image.shape[:2]
    for i in _nms(boxes, rows[:, 0]):
        box = boxes[i].clip(0, (w, h, w, h))
        if not (box[2:] > box[:2]).all():
            continue
        points = (center[i] + rows[i, 5:].reshape(5, 2) * stride[i]) * scale
        matrix = _similarity(points)
        if matrix is not None:
            yield tuple(map(float, box)), float(rows[i, 0]), cv2.warpAffine(image, matrix, (112, 112))


def _candidates(predictions):
    batch, anchors = torch.where((predictions[..., 0] >= .5) | ~torch.isfinite(predictions[..., 0]))
    rows = predictions[batch, anchors].float().cpu().numpy()
    if not np.isfinite(rows).all():
        raise FloatingPointError("SCRFD returned non-finite values")
    return batch.cpu().numpy(), anchors.cpu().numpy(), rows


class Engine:
    """CUDA worker. All images and boxes are in oriented preview coordinates."""

    def __init__(self, model_dir: Path):
        self.device = torch.device("cuda")
        self.dtype = torch.float16
        self.detector = _load(model_dir / "det_10g.onnx", self.device, self.dtype)
        self.recognizer = _load(model_dir / "w600k_r50.onnx", self.device, self.dtype)
        self.graph = None
        self.warmups = 0

    def _input(self, bgr, divisor):
        rgb = torch.from_numpy(bgr).to(self.device).flip(3).permute(0, 3, 1, 2)
        return rgb.to(self.dtype).sub_(127.5).div_(divisor)

    def _forward(self, tensor):
        outputs = self.detector(tensor)
        # SCRFD flattens the two anchors per grid cell across the batch.
        grouped = []
        for offset, width in ((0, 1), (3, 4), (6, 10)):
            parts = [t.reshape(len(tensor), -1, width) for t in outputs[offset:offset + 3]]
            grouped.append(torch.cat(parts, dim=1))
        return torch.cat(grouped, dim=2)

    def _predict(self, tensor):
        # Replay a fixed batch without a host round trip per layer.
        if len(tensor) != 16:
            return self._forward(tensor)
        if self.graph is None:
            if self.warmups < 3 or torch.cuda.mem_get_info()[0] < 1400 * 2**20:
                self.warmups += 1
                return self._forward(tensor)
            self.static_input = tensor.clone(memory_format=torch.preserve_format)
            self.graph = torch.cuda.CUDAGraph()
            with torch.cuda.graph(self.graph):
                self.static_output = self._forward(self.static_input)
        else:
            self.static_input.copy_(tensor)
        self.graph.replay()
        return self.static_output

    def _detect(self, images):
        pixels, scales = _prepare(images)
        predictions = self._predict(self._input(pixels, 128))
        # Preserve row order and every above-threshold candidate, even for crowds.
        batch, anchors, rows = _candidates(predictions)
        for index, (image, scale) in enumerate(zip(images, scales, strict=True)):
            mask = batch == index
            for box, score, crop in _faces(image, scale, rows[mask], anchors[mask]):
                yield index, box, score, crop

    def _recognize(self, faces, result):
        pixels = np.stack([face[3] for face in faces])
        vectors, = self.recognizer(self._input(pixels, 127.5))
        vectors = F.normalize(vectors.float(), dim=1).cpu().numpy()
        if vectors.shape != (len(faces), 512) or not np.allclose(np.linalg.norm(vectors, axis=1), 1):
            raise FloatingPointError("ArcFace returned invalid embeddings")
        for (index, box, score, _), vector in zip(faces, vectors, strict=True):
            result[index].append((box, score, vector.copy()))

    @torch.inference_mode()
    def run(self, images: list[np.ndarray]) -> list[list[tuple[tuple, float, np.ndarray]]]:
        """Return score-sorted (xyxy, confidence, unit embedding) tuples per image."""
        result = [[] for _ in images]
        pending = []
        for start in range(0, len(images), 16):
            for index, box, score, crop in self._detect(images[start:start + 16]):
                pending.append((start + index, box, score, crop))
                if len(pending) == 32:
                    self._recognize(pending, result)
                    pending.clear()
        if pending:
            self._recognize(pending, result)
        return result
