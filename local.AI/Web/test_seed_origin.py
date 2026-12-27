import asyncio
import json
import unittest
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from PIL import Image

from server import Studio
from assets import get_asset, source_seed, upload_assets


class SeedOriginTests(unittest.IsolatedAsyncioTestCase):
    def test_source_seed(self):
        legacy = {"name": "图像 2 · 1234.png"}
        self.assertEqual(source_seed(legacy), 1234)
        self.assertEqual(source_seed({"name": "图像 1 · 0-编辑-编辑.png"}), 0)
        self.assertEqual(source_seed(legacy | {"sourceSeed": "0"}), 0)
        for invalid in [True, -1, 1.1, 2**64, str(2**64), "１２", "1e6", None]:
            self.assertIsNone(source_seed(legacy | {"sourceSeed": invalid}))
        for name in ["1234.png", "图像 0 · 32.png", "图像 1 · 99.jpg", "图像 1 · 42-蒙版.png",
                     "图像 3 · 18446744073709551616.png", "a图像 1 · 2.png"]:
            self.assertIsNone(source_seed({"name": name}))

    async def test_gallery_copy_and_edit(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            first, second, version = "a" * 32, "b" * 32, "c" * 32
            output = root / "output" / first / version / "image.png"
            output.parent.mkdir(parents=True)
            Image.new("RGB", (8, 8)).save(output)
            studio = Studio.__new__(Studio)
            studio.root = root
            studio.store = Mock()
            studio.store.job.return_value = {"results": [
                {"slot": 2, "filename": output.relative_to(root / "output").as_posix(), "seed": 2**64 - 1}
            ]}
            studio.previews = Mock(root=root)
            studio.uploads = Counter()
            studio.media_slots = asyncio.Semaphore(1)

            async def import_asset(destination, **data):
                request = SimpleNamespace(match_info={"project": destination},
                                          json=AsyncMock(return_value={"project": first, **data}))
                response = await studio.library_import(request)
                return get_asset(root, destination, json.loads(response.body)["asset"]["id"])

            original = await import_asset(first, kind="output", version=version, index=2)
            copied = await import_asset(second, kind="input", assetId=original["id"])
            self.assertEqual(original["sourceSeed"], str(2**64 - 1))
            self.assertEqual(copied["sourceSeed"], original["sourceSeed"])

            part = SimpleNamespace(name="files", filename="edited.png",
                                   read_chunk=AsyncMock(side_effect=[output.read_bytes(), b""]))
            reader = SimpleNamespace(next=AsyncMock(side_effect=[part, None]))
            request = SimpleNamespace(content_type="multipart/form-data", query={"sourceAssetId": copied["id"]},
                                      multipart=AsyncMock(return_value=reader))
            edited, = await upload_assets(request, root, second)
            self.assertEqual(edited["sourceSeed"], original["sourceSeed"])

            part = SimpleNamespace(name="files", filename="图像 1 · 42.png",
                                   read_chunk=AsyncMock(side_effect=[output.read_bytes(), b""]))
            reader = SimpleNamespace(next=AsyncMock(side_effect=[part, None]))
            request = SimpleNamespace(content_type="multipart/form-data", query={},
                                      multipart=AsyncMock(return_value=reader))
            uploaded, = await upload_assets(request, root, second)
            self.assertIsNone(source_seed(uploaded))
