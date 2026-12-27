"""Anonymous, precision-first grouping of normalized ArcFace vectors."""

import math
from collections.abc import Callable
from sqlite3 import Connection

import numpy as np


def _neighbors(vectors, checkpoint, progress, device):
    import torch

    count = len(vectors)
    k = min(48, count - 1)
    indices = np.empty((count, k), dtype=np.int32)
    scores = np.empty((count, k), dtype=np.float32)
    data = torch.from_numpy(vectors).to(device)
    # At most 64 MiB of pairwise scores.
    block = min(1024, max(1, (16 << 20) // count))
    for start in range(0, count, block):
        checkpoint()
        stop = min(start + block, count)
        similarities = data[start:stop] @ data.T
        similarities[:, start:stop].fill_diagonal_(-2)
        values, ids = similarities.topk(k)
        indices[start:stop] = ids.cpu().numpy()
        scores[start:stop] = values.cpu().numpy()
        del similarities
        progress(stop, count * 3)
    return indices, scores


def _group(vectors, photos, quality, checkpoint, progress, device):
    count = len(vectors)
    labels = np.zeros(count, dtype=np.int32)
    if count < 3:
        return labels
    neighbors, scores = _neighbors(vectors, checkpoint, progress, device)
    # Each core is a clique. A chain of local matches cannot merge groups.
    cores = []
    occupied = []
    centers = np.empty((count // 3, 512), dtype=np.float32)
    for step, seed in enumerate(np.argsort(-scores[:, 1], kind="stable")):
        if step % 128 == 0:
            checkpoint()
            progress(count + step, count * 3)
        if labels[seed] or not quality[seed] or scores[seed, 1] < 0.52:
            continue
        core = [seed]
        seen = {photos[seed]}
        for other, similarity in zip(neighbors[seed], scores[seed]):
            if similarity < 0.52:
                break
            if labels[other] or not quality[other] or photos[other] in seen:
                continue
            # Keep loose links to otherwise tight triangles for the margin
            # check below, where both competing groups can be considered.
            floor = max(0.52, scores[seed, 1] - 0.15, scores[other, 1] - 0.15)
            if np.all(vectors[core] @ vectors[other] >= floor):
                core.append(other)
                seen.add(photos[other])
        if len(core) < 3:
            continue
        center = vectors[core].mean(axis=0)
        center /= np.linalg.norm(center)
        # A frequent person may saturate top-k. Compare only to the original
        # frozen core, never to newly attached faces.
        matches = np.flatnonzero(centers[:len(cores)] @ center >= 0.65)
        if len(matches) == 1:
            target = int(matches[0])
            if seen.isdisjoint(occupied[target]) and np.all(
                vectors[core] @ vectors[cores[target]].T >= 0.45
            ):
                labels[core] = target + 1
                occupied[target].update(seen)
                continue
        centers[len(cores)] = center
        cores.append(core)
        occupied.append(seen)
        labels[core] = len(cores)

    # Only frozen cores vote. Resolve same-photo competition by confidence.
    proposals = []
    for index in range(count):
        if index % 128 == 0:
            checkpoint()
            progress(2 * count + index, 3 * count)
        if labels[index] or scores[index, 1] < 0.45:
            continue
        candidates = np.unique(labels[neighbors[index, scores[index] >= 0.40]])
        candidates = candidates[candidates > 0] - 1
        if not len(candidates):
            continue
        similarities = centers[candidates] @ vectors[index]
        best = int(similarities.argmax())
        confidence = similarities[best]
        if confidence < (0.51 if quality[index] else 0.60):
            continue
        if np.count_nonzero(similarities > confidence - 0.06) > 1:
            continue
        target = int(candidates[best])
        votes = vectors[cores[target]] @ vectors[index]
        if np.count_nonzero(votes >= (0.45 if quality[index] else 0.52)) >= 2 and votes.min() >= 0.30:
            proposals.append((-float(confidence), index, target))
    for step, (_, index, target) in enumerate(sorted(proposals)):
        if step % 256 == 0:
            checkpoint()
        if photos[index] not in occupied[target]:
            occupied[target].add(photos[index])
            labels[index] = target + 1
    return labels


def cluster(db: Connection, checkpoint: Callable, progress: Callable) -> dict:
    """Rebuild automatic IDs on a dedicated connection with committed input."""
    if db.in_transaction:
        raise ValueError("Commit face extraction before clustering")
    checkpoint()
    total = db.execute("SELECT count(*) FROM faces").fetchone()[0]
    vectors = np.empty((total, 512), dtype=np.float32)
    ids, photos, quality = [], [], []
    rows = db.execute("SELECT id, photo_id, x1, y1, x2, y2, score, embedding FROM faces ORDER BY id")
    for step, (face, photo, x1, y1, x2, y2, score, blob) in enumerate(rows):
        if step % 256 == 0:
            checkpoint()
        if photo is None or not blob or len(blob) != 2048:
            continue
        if not all(value is not None and math.isfinite(value) for value in (x1, y1, x2, y2, score)):
            continue
        side = min(x2 - x1, y2 - y1)
        if score < 0.65 or side < 36:
            continue
        vector = np.frombuffer(blob, dtype="<f4")
        norm = np.linalg.norm(vector)
        if not 0.99 <= norm <= 1.01:
            continue
        vectors[len(ids)] = vector / norm
        ids.append(face)
        photos.append(photo)
        quality.append(score >= 0.75 and side >= 48)

    device = "cpu"
    if len(ids) >= 3:
        import torch
        if torch.cuda.is_available():
            device = "cuda"
    labels = _group(vectors[:len(ids)], photos, quality, checkpoint, progress, device)
    assigned = int(np.count_nonzero(labels))
    checkpoint()
    db.execute("BEGIN IMMEDIATE")
    try:
        db.execute("UPDATE faces SET person_id=NULL WHERE person_id IS NOT NULL")
        for start in range(0, len(ids), 512):
            checkpoint()
            db.executemany(
                "UPDATE faces SET person_id=? WHERE id=?",
                ((int(label), face) for label, face in
                 zip(labels[start:start + 512], ids[start:start + 512]) if label),
            )
        checkpoint()
        db.commit()
    except BaseException:
        db.rollback()
        raise
    progress(max(1, 3 * len(ids)), max(1, 3 * len(ids)))
    return {"people": int(labels.max(initial=0)), "assigned": assigned, "unassigned": total - assigned}
