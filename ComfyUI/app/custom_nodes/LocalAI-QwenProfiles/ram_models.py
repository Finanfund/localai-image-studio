"""Keep each loaded image recipe and its retention timer together."""
from dataclasses import dataclass
import os
from threading import Lock, Timer, current_thread
import time
from uuid import uuid4



RETENTION_SECONDS = {"1h": 3600, "5h": 18000, "1d": 86400, "forever": None}


@dataclass
class _RamModel:
    id: str
    model: str
    variant: str
    size: int
    weights: dict
    retention: str | None = None
    expires_at: float | None = None


class RamModels:
    def __init__(self):
        self._lock = Lock()
        self._models = {}
        self._active_path = None
        self._timer = None
        self._next_expiry = None

    def _expire_locked(self, now):
        next_expiry = None
        for path, entry in list(self._models.items()):
            if entry.expires_at is None:
                continue
            if entry.expires_at <= now:
                self._set_retention_locked(path, entry, None, now)
            elif next_expiry is None or entry.expires_at < next_expiry:
                next_expiry = entry.expires_at

        if next_expiry == self._next_expiry:
            return
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        self._next_expiry = next_expiry
        if next_expiry is not None:
            self._timer = Timer(next_expiry - now, self._on_expiry)
            self._timer.daemon = True
            self._timer.start()

    def _on_expiry(self):
        with self._lock:
            if current_thread() is self._timer:
                self._timer = None
                self._next_expiry = None
                self._expire_locked(time.time())

    def _set_retention_locked(self, path, entry, retention, now):
        if retention is None and path != self._active_path:
            del self._models[path]
            return
        duration = RETENTION_SECONDS.get(retention)
        entry.retention = retention
        entry.expires_at = now + duration if duration is not None else None

    def _deactivate_locked(self):
        entry = self._models.get(self._active_path)
        if entry is not None and entry.retention is None:
            del self._models[self._active_path]
        self._active_path = None

    def get(self, path, variant):
        with self._lock:
            self._expire_locked(time.time())
            return self._models.get((os.path.normcase(path), variant))

    def activate(self, path, model, variant, size, weights):
        # H3 has two recipes with the same diffusion file but different encoders.
        path = (os.path.normcase(path), variant)
        with self._lock:
            self._expire_locked(time.time())
            if path != self._active_path:
                self._deactivate_locked()
            entry = self._models.get(path)
            if entry is None:
                self._models[path] = _RamModel(uuid4().hex, model, variant, int(size), weights)
            else:
                entry.size, entry.weights = int(size), weights
            self._active_path = path

    def deactivate(self):
        with self._lock:
            self._expire_locked(time.time())
            self._deactivate_locked()

    def evict_part(self, path, variant, name, sizes):
        # Keep the selected recipe's retention preference through a temporary
        # downgrade. An empty pinned entry carries no weight references.
        key = (os.path.normcase(path), variant)
        with self._lock:
            self._expire_locked(time.time())
            entry = self._models.get(key)
            if entry is None or name not in entry.weights:
                return
            del entry.weights[name]
            entry.size = sum(sizes[part] for part in entry.weights)
            if not entry.weights and entry.retention is None:
                del self._models[key]
                if key == self._active_path:
                    self._active_path = None

    def release_if_unpinned(self, path, variant):
        path = (os.path.normcase(path), variant)
        with self._lock:
            self._expire_locked(time.time())
            entry = self._models.get(path)
            if entry is None or entry.retention is not None:
                return False
            del self._models[path]
            if path == self._active_path:
                self._active_path = None
            return True

    def retains(self, obj):
        with self._lock:
            self._expire_locked(time.time())
            for entry in self._models.values():
                main = entry.weights.get("main")
                clip = entry.weights.get("encoder")
                if main is not None and (obj is main or obj is main.model):
                    return True
                if clip is not None and (obj is clip or obj is clip.cond_stage_model):
                    return True
                if obj is entry.weights.get("vae"):
                    return True
            return False

    def _snapshot_locked(self):
        return [{"id": entry.id, "model": entry.model, "variant": entry.variant, "bytes": entry.size,
                 "components": list(entry.weights), "retention": entry.retention,
                 "expires_at": entry.expires_at, "active": path == self._active_path}
                for path, entry in self._models.items()]

    def snapshot(self):
        with self._lock:
            self._expire_locked(time.time())
            return self._snapshot_locked()

    def set_retention(self, model_id, retention):
        with self._lock:
            now = time.time()
            self._expire_locked(now)
            for path, entry in self._models.items():
                if entry.id == model_id:
                    break
            else:
                raise KeyError(model_id)
            self._set_retention_locked(path, entry, retention, now)
            self._expire_locked(now)
            return self._snapshot_locked()


ram_models = RamModels()
