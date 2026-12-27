"""Local project image assets. All stored paths are relative to root/input."""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import uuid
import warnings
from contextlib import asynccontextmanager, nullcontext, suppress
from datetime import datetime, timezone
from pathlib import Path
from typing import BinaryIO

from aiohttp import web
from PIL import Image, ImageOps, UnidentifiedImageError
from pillow_heif import register_heif_opener
from cloud_drive import indexed_jpeg

register_heif_opener(decode_threads=2, thumbnails=False, depth_images=False, aux_images=False)

_MAX_BYTES = 256 * 1024 * 1024
_MAX_PIXELS = 100_000_000
_MAX_EDGE = 16_384
_MAX_UPLOAD_BYTES = 8 * 1024 ** 3
_UPLOAD_READ_TIMEOUT = 30
_FORMATS = {"JPEG": "jpg", "PNG": "png", "WEBP": "webp", "BMP": "bmp", "TIFF": "tiff", "GIF": "gif", "HEIF": "heic"}
_ID = re.compile(r"^[0-9a-f]{32}$")
_LEGACY_OUTPUT = re.compile(r"图像 [1-9][0-9]* · (0|[1-9][0-9]{0,19})(?:-编辑)*\.png")


def source_seed(asset: dict) -> int | None:
    """Read exact uint64 provenance, including pre-metadata gallery imports."""
    if "sourceSeed" in asset:
        value = asset["sourceSeed"]
    else:
        name = asset.get("name")
        match = _LEGACY_OUTPUT.fullmatch(name) if isinstance(name, str) else None
        if not match:
            return None
        value = match[1]
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,20}", value):
        value = int(value)
    if type(value) is int and 0 <= value < 2 ** 64:
        return value
    return None


def _id(value: str) -> str:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise ValueError("Invalid asset or project ID")
    return value


def _name(value: str) -> str:
    # Treat both Windows and POSIX separators as untrusted input.
    value = str(value or "image").replace("\\", "/").split("/")[-1]
    value = "".join(c for c in value if c.isprintable() and c not in '<>:"/\\|?*').strip(" .")
    return value[:200] or "image"


def _relative(project: str, asset_id: str, name: str) -> str:
    return f"{project}/{asset_id}/{name}"


def cloud_preview_fields(project: str, asset: dict) -> dict:
    # Only an import receipt proves this is the very same camera JPEG.
    # originAsset also tracks edited descendants and is not a pixel identity.
    source = asset.get("cloudId")
    if asset.get("kind") != "image" or not isinstance(source, str) or not _ID.fullmatch(source):
        return {}
    base = f"/api/projects/{_id(project)}/assets/{_id(asset['id'])}"
    return {"previewUrl": f"{base}/cloud/{source}/preview"}


def _camera_jpeg(image) -> bool:
    # Some cameras append large thumbnails to a JPEG. Pillow exposes these
    # as MPO frames even when the caller explicitly requests JPEG only.
    if image.format != "MPO" or image.tell() != 0:
        return False
    entries = image.mpinfo.get(0xB002, ())
    return (len(entries) == image.n_frames and len(entries) > 1
            and entries[0]["Attribute"]["MPType"] == "Baseline MP Primary Image"
            and all(entry["Attribute"]["MPType"] in (
                "Large Thumbnail (VGA Equivalent)", "Large Thumbnail (Full HD Equivalent)"
            ) for entry in entries[1:]))


def _process(directory: Path, project: str, asset_id: str, name: str, kind: str,
             origin_asset=None, seed=None, cloud_id=None) -> dict:
    source = directory / "upload.tmp"
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        with (indexed_jpeg(source) if cloud_id else Image.open(source)) as image:
            camera_jpeg = _camera_jpeg(image)
            fmt = "JPEG" if camera_jpeg else image.format
            if fmt not in _FORMATS:
                raise ValueError("Unsupported image format")
            # HEIF containers can contain several stills. Pillow opens the primary image.
            if not camera_jpeg and fmt != "HEIF" and getattr(image, "n_frames", 1) != 1:
                raise ValueError("Animated or multi-page images are not supported")
            width, height = image.size
            if not width or not height or max(width, height) > _MAX_EDGE or width * height > _MAX_PIXELS:
                raise ValueError("Image dimensions exceed the supported limit")
            if kind == "mask" and (fmt != "PNG" or image.mode not in ("1", "L")):
                raise ValueError("Mask must be an opaque grayscale PNG")
            ImageOps.exif_transpose(image, in_place=True)
            width, height = image.size
            if fmt == "HEIF":
                filename = "image.jpg"
                canonical = image if image.mode == "RGB" else image.convert("RGB")
                profile = image.info.get("icc_profile")
                canonical.save(directory / filename, format="JPEG", quality=95, subsampling=0, icc_profile=profile)
            else:
                filename = "image.png"
                profile = None
                if kind == "mask":
                    canonical = image.convert("L")
                elif image.mode in ("RGBA", "LA") or "transparency" in image.info:
                    canonical = image.convert("RGBA")
                else:
                    canonical = image.convert("RGB")
                canonical.save(directory / filename, format="PNG")
            canonical.thumbnail((400, 400), Image.Resampling.LANCZOS)
            canonical.save(directory / "thumb.webp", format="WEBP", quality=85, icc_profile=profile)
    source.rename(directory / ("original." + _FORMATS[fmt]))
    record = {
        "id": asset_id, "name": _name(name), "kind": kind,
        "filename": _relative(project, asset_id, filename),
        "preview": _relative(project, asset_id, filename),
        "thumb": _relative(project, asset_id, "thumb.webp"),
        "width": width, "height": height,
        "created": datetime.now(timezone.utc).isoformat(),
    }
    if origin_asset:
        record["originAsset"] = _id(origin_asset)
    if cloud_id is not None:
        record["cloudId"] = _id(cloud_id)
    if seed is None and _LEGACY_OUTPUT.fullmatch(record["name"]):
        # A new external upload may coincidentally have an old gallery name.
        record["sourceSeed"] = None
    if seed is not None:
        parsed = source_seed({"sourceSeed": seed})
        if parsed is None:
            raise ValueError("Invalid source seed")
        record["sourceSeed"] = str(parsed)
    (directory / "asset.json").write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    return record


def get_asset(root: Path, project: str, asset_id: str) -> dict:
    project, asset_id = _id(project), _id(asset_id)
    path = Path(root) / "input" / project / asset_id / "asset.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise KeyError(asset_id) from exc
    if not isinstance(data, dict) or data.get("id") != asset_id:
        raise ValueError("Invalid asset metadata")
    # Never pass a stored path outside the known asset directory to callers.
    for field in ("filename", "preview", "thumb"):
        value = data.get(field)
        if not isinstance(value, str) or not re.fullmatch(rf"{project}/{asset_id}/[a-zA-Z0-9_.-]+", value):
            raise ValueError("Invalid asset path")
    return data


def list_assets(root: Path, project: str) -> list[dict]:
    project = _id(project)
    folder = Path(root) / "input" / project
    if not folder.exists():
        return []
    records = []
    for path in folder.iterdir():
        if path.is_dir() and _ID.fullmatch(path.name):
            try:
                records.append(get_asset(root, project, path.name))
            except (KeyError, ValueError, OSError, json.JSONDecodeError):
                continue
    return sorted(records, key=lambda item: item.get("created", ""), reverse=True)


def original_image_path(preview: Path) -> Path:
    for extension in _FORMATS.values():
        candidate = preview.with_name(f"original.{extension}").resolve()
        if candidate.parent == preview.parent and candidate.is_file():
            return candidate
    return preview


def _stage_image_copy(root: Path, project: str, source: Path | BinaryIO, name: str,
                      origin_asset=None, seed=None, asset_id=None, cloud_id=None):
    size = source.stat().st_size if isinstance(source, Path) else os.fstat(source.fileno()).st_size
    if size > _MAX_BYTES:
        raise web.HTTPRequestEntityTooLarge(max_size=_MAX_BYTES, actual_size=size)
    staging_id = uuid.uuid4().hex
    asset_id = staging_id if asset_id is None else _id(asset_id)
    directory = Path(root) / "input" / _id(project) / (".upload-" + staging_id)
    directory.mkdir(parents=True)
    complete = False
    try:
        copied = 0
        reader = source.open("rb") if isinstance(source, Path) else nullcontext(source)
        with reader as content, (directory / "upload.tmp").open("xb") as output:
            while chunk := content.read(1024 * 1024):
                copied += len(chunk)
                if copied > _MAX_BYTES:
                    raise web.HTTPRequestEntityTooLarge(max_size=_MAX_BYTES, actual_size=copied)
                output.write(chunk)
        if not copied:
            raise ValueError("Empty image")
        record = _process(directory, project, asset_id, name, "image", origin_asset, seed, cloud_id)
        complete = True
        return directory, record
    except (ValueError, OSError, SyntaxError, AssertionError, Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
        raise web.HTTPBadRequest(text="无法导入这张图片。") from exc
    finally:
        if not complete:
            shutil.rmtree(directory, ignore_errors=True)


async def copy_image_asset(root: Path, project: str, source: Path | BinaryIO, name: str, *,
                           origin_asset=None, seed=None, asset_id=None, cloud_id=None) -> dict:
    task = asyncio.create_task(asyncio.to_thread(
        _stage_image_copy, root, project, source, name, origin_asset, seed, asset_id, cloud_id))
    try:
        directory, record = await asyncio.shield(task)
    except asyncio.CancelledError:
        # Keep the project deletion guards until staging has stopped.
        with suppress(Exception):
            directory, _ = await task
            await asyncio.to_thread(shutil.rmtree, directory, True)
        raise
    try:
        directory.rename(directory.with_name(record["id"]))
    except OSError:
        await asyncio.to_thread(shutil.rmtree, directory, True)
        raise
    return record


async def upload_assets(request: web.Request, root: Path, project: str) -> list[dict]:
    async with receive_assets(request, root, project) as records:
        return records


async def _read_upload(wait):
    try:
        return await asyncio.wait_for(wait, _UPLOAD_READ_TIMEOUT)
    except TimeoutError as exc:
        raise web.HTTPRequestTimeout(text="接收照片超时，请检查连接后重试。") from exc


@asynccontextmanager
async def receive_assets(request: web.Request, root: Path, project: str, *, single_image=False):
    """Publish uploads and roll back this request's files if the caller cannot commit."""
    try:
        project = _id(project)
    except ValueError as exc:
        raise web.HTTPBadRequest(text=str(exc)) from exc
    if not request.content_type.startswith("multipart/"):
        raise web.HTTPBadRequest(text="Expected multipart form data")
    base = Path(root) / "input" / project
    staged = []
    published = []
    kind = "image"
    seen_file = False
    records = []
    complete = False
    uploaded = 0
    try:
        parent_id = request.query.get("sourceAssetId") if not single_image else None
        seed = None
        if parent_id is not None:
            try:
                parent = get_asset(root, project, parent_id)
            except KeyError as exc:
                raise web.HTTPBadRequest(text="Unknown source asset") from exc
            if parent["kind"] != "image":
                raise web.HTTPBadRequest(text="Expected source image")
            seed = source_seed(parent)
        reader = await request.multipart()
        while (part := await _read_upload(reader.next())) is not None:
            if part.name == "kind" and not seen_file:
                data = await _read_upload(part.read_chunk(size=128))
                if len(data) >= 128 or await _read_upload(part.read_chunk(size=128)):
                    raise web.HTTPBadRequest(text="Invalid kind")
                kind = data.decode("utf-8")
                if kind not in ("image", "mask") or (single_image and kind != "image"):
                    raise web.HTTPBadRequest(text="Invalid kind")
                continue
            if part.name != "files" or not part.filename or (single_image and seen_file):
                raise web.HTTPBadRequest(text="Invalid multipart field or too many files")
            seen_file = True
            asset_id = uuid.uuid4().hex
            await asyncio.to_thread(base.mkdir, parents=True, exist_ok=True)
            directory = base / (".upload-" + asset_id)
            await asyncio.to_thread(directory.mkdir)
            staged.append(directory)
            handle = await asyncio.to_thread((directory / "upload.tmp").open, "wb")
            size = 0
            try:
                while chunk := await _read_upload(part.read_chunk(size=256 * 1024)):
                    size += len(chunk)
                    uploaded += len(chunk)
                    if size > _MAX_BYTES:
                        raise web.HTTPRequestEntityTooLarge(max_size=_MAX_BYTES, actual_size=size)
                    if uploaded > _MAX_UPLOAD_BYTES:
                        raise web.HTTPRequestEntityTooLarge(max_size=_MAX_UPLOAD_BYTES, actual_size=uploaded)
                    await asyncio.to_thread(handle.write, chunk)
            finally:
                await asyncio.to_thread(handle.close)
            if not size:
                raise web.HTTPBadRequest(text="Empty image")
            record = await asyncio.to_thread(_process, directory, project, asset_id, part.filename, kind,
                                             seed=seed if kind == "image" else None)
            records.append(record)
        if not records:
            raise web.HTTPBadRequest(text="No files uploaded")
        for directory, record in zip(staged, records):
            target = base / record["id"]
            directory.rename(target)
            published.append(target)
    except web.HTTPException:
        raise
    except (ValueError, UnicodeError, UnidentifiedImageError, Image.DecompressionBombError, Image.DecompressionBombWarning, OSError, AssertionError) as exc:
        raise web.HTTPBadRequest(text="Invalid image or multipart upload") from exc
    else:
        yield records
        complete = True
    finally:
        if not complete:
            for directory in staged + published:
                if directory.exists():
                    await asyncio.to_thread(shutil.rmtree, directory, True)
