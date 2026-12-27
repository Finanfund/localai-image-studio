"""Exercise the one workspace login, camera guards and both simulated transports."""
import asyncio
import io
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from aiohttp.test_utils import TestClient, TestServer
from desktop import usb_camera, fixture
from desktop.phone_album import PREFIX, local_request
from server import COOKIE


class PhoneAlbumTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory(prefix="localai-unified-")
        self.addCleanup(directory.cleanup)
        (Path(directory.name) / "dist" / "assets").mkdir(parents=True)
        with patch.dict(os.environ, {"LOCALAI_WEB_PASSWORD":fixture.PASSWORD}):
            self.studio = fixture.FixtureStudio(Path(directory.name), SimpleNamespace(port=0),
                                                app_root=Path(directory.name))
        self.addCleanup(self.studio.store.close)
        self.client = TestClient(TestServer(self.studio.app(), host="127.0.0.1"))
        self.addAsyncCleanup(self.client.close)
        await self.client.start_server()
        self.host = f"127.0.0.1:{self.client.port}"
        self.studio.hosts = {self.host, f"localhost:{self.client.port}", f"invalid.example:{self.client.port}"}
        self.page = {"Origin":"http://" + self.host, "Sec-Fetch-Site":"same-origin"}
        self.headers = {**self.page, "X-LocalAI-Phone":"1"*32, "X-LocalAI-Source":"mtp"}
        self.album = self.studio.phone_album

    async def login(self, client=None):
        response = await (client or self.client).post("/api/login", headers=self.page, json={"password":fixture.PASSWORD})
        self.assertEqual(response.status, 200)
        self.assertEqual(set(response.cookies), {COOKIE})

    async def connect(self, source="mtp"):
        res = await self.client.post(PREFIX+"access", headers={**self.headers, "X-LocalAI-Source":source})
        self.assertEqual(res.status, 200, await res.text())
        self.assertIn("no-store", res.headers["Cache-Control"])
        return (await res.json())["items"]

    async def test_unified_login_and_photos(self):
        self.assertEqual((await self.client.post(PREFIX+"access", headers=self.headers)).status, 401)
        await self.login()
        self.assertTrue((await (await self.client.get("/api/session")).json())["signedIn"])
        self.assertTrue((await (await self.client.get("/api/projects")).json())["branchEditing"])
        self.assertIsNone(self.album.link)
        for transport in ("mtp", "adb"):
            rows = await self.connect(transport)
            photo = rows[0]
            path = PREFIX + photo["id"] + "/"
            status = await self.client.get(PREFIX+"status", headers=self.headers)
            self.assertEqual(await status.json(), {"connected":True, "count":len(rows)})
            for kind in ("thumb", "preview"):
                res = await self.client.get(path+kind, headers={"Sec-Fetch-Site":"same-origin"})
                self.assertEqual(res.status, 200)
                self.assertIn("no-store", res.headers["Cache-Control"])
                self.assertEqual(res.headers["Cross-Origin-Resource-Policy"], "same-origin")
                await res.read()
            self.assertEqual((await self.client.get(path+"image", headers=self.page)).status, 403)
            original = await self.client.get(path+"image", headers={**self.page, "X-LocalAI-Android-Action":"phone-original"})
            self.assertEqual(len(await original.read()), photo["size"])
            await self.client.post(PREFIX+"disconnect", headers=self.headers)
            self.assertIsNone(self.album.link)
            self.assertEqual((await self.client.get(path+"thumb", headers=self.page)).status, 403)
        await self.connect()
        self.assertEqual((await self.client.post("/api/logout", headers=self.page)).status, 200)
        self.assertIsNone(self.album.link)
        self.assertEqual((await self.client.get("/api/projects")).status, 401)

    async def test_origin_and_device_boundaries(self):
        await self.login()
        for changes, code in [
            ({"Origin":None},403), ({"Origin":"http://localhost:8194"},403),
            ({"Sec-Fetch-Site":None},403), ({"Sec-Fetch-Site":"cross-site"},403),
            ({"X-LocalAI-Phone":"missing"},403), ({"X-LocalAI-Source":"other"},400),
            ({"X-Forwarded-For":"127.0.0.1"},404),
            ({"Host":f"invalid.example:{self.client.port}","Origin":None},404)
        ]:
            headers = {k:v for k,v in {**self.headers,**changes}.items() if v}
            res = await self.client.post(PREFIX+"access",headers=headers)
            self.assertEqual(res.status, code, changes)
            self.assertIsNone(self.album.link)

    def test_server_socket_and_peer(self):
        for local, peer, tls, allowed in [
            ("127.0.0.1","127.0.0.1",False,True),
            ("127.0.0.1","127.0.0.1",True,False),
            ("invalid.example","127.0.0.1",False,False),
            ("127.0.0.1","invalid.example",False,False),
        ]:
            transport = Mock()
            transport.get_extra_info.side_effect = {"sockname":(local,8194),"peername":(peer,50193)}.get
            req = SimpleNamespace(transport=transport,host="127.0.0.1:8194",secure=tls,headers={})
            self.assertEqual(local_request(req), allowed)

    async def test_scoped_lease(self):
        await self.login()
        photo = (await self.connect())[0]
        path = PREFIX + photo["id"] + "/thumb"
        other = {**self.headers,"X-LocalAI-Phone":"2"*32}
        self.assertEqual((await self.client.post(PREFIX+"access", headers=other)).status,409)
        await self.client.post(PREFIX+"disconnect", headers=other)
        self.assertIsNotNone(self.album.link)
        import aiohttp
        async with aiohttp.ClientSession(base_url="http://"+self.host, cookie_jar=aiohttp.CookieJar(unsafe=True)) as second:
            await self.login(second)
            self.assertEqual((await second.get(path, headers=self.page)).status, 403)
            self.assertEqual((await second.post(PREFIX+"access", headers=self.headers)).status, 409)
            await second.post("/api/logout", headers=self.page)
        self.assertIsNotNone(self.album.link)
        await self.connect("adb")
        self.assertEqual((await self.client.get(path, headers=self.page)).status,404)
        self.album.link.camera.connected = False
        self.assertFalse((await (await self.client.get(PREFIX+"status", headers=self.headers)).json())["connected"])
        self.assertIsNone(self.album.link)
        await self.connect()
        self.album.link.deadline = 0
        self.assertFalse((await (await self.client.get(PREFIX+"status", headers=self.headers)).json())["connected"])

    async def test_cancel_scan_on_disconnect_or_logout(self):
        started = asyncio.Event()
        class SlowCamera(fixture.FixtureCamera):
            async def scan(self):
                started.set()
                await asyncio.Event().wait()
        self.album.cameras["mtp"] = SlowCamera
        await self.login()
        for url in (PREFIX + "disconnect", "/api/logout"):
            started.clear()
            pending = asyncio.ensure_future(self.client.post(PREFIX+"access", headers=self.headers))
            await asyncio.wait_for(started.wait(), 2)
            await self.client.post(url, headers=self.headers)
            self.assertEqual((await asyncio.wait_for(pending, 2)).status,409)
            self.assertIsNone(self.album.link)


@unittest.skipUnless(sys.platform == "win32", "Windows portable-device worker")
class CameraTests(unittest.IsolatedAsyncioTestCase):
    async def test_paged_folder(self):
        # Replace device discovery entirely, keeping the real WinRT reader,
        # progress messages, binary stream and image conversion.
        from PIL import Image
        source = usb_camera._WORKER.read_text(encoding="utf-8")
        begin = source.index("function Get-CameraFolders")
        end = source.index("function Get-CameraIndex", begin)
        worker = source[:begin] + """
function Get-CameraFolders {
    $op = [Windows.Storage.StorageFolder]::GetFolderFromPathAsync((Join-Path $PSScriptRoot 'Camera'))
    return ,(Wait-Result $op ([Windows.Storage.StorageFolder]))
}
""" + source[end:]
        with tempfile.TemporaryDirectory(prefix="localai-camera-test-") as folder:
            path = Path(folder) / "camera.ps1"
            path.write_text(worker, encoding="utf-8-sig")
            photos = path.parent / "Camera"
            photos.mkdir()
            image = io.BytesIO()
            Image.new("RGB", (600,400), "#145694").save(image, "JPEG")
            for number in range(130):
                (photos / f"{number}.jpg").write_bytes(image.getvalue())
            camera = usb_camera.UsbCamera()
            with patch.object(usb_camera, "_WORKER", path):
                try:
                    items = await camera.scan()
                    self.assertEqual((len(items), camera.count), (130, 130))
                    photo = items[0]["id"]
                    self.assertEqual(await camera.read(photo, "image"), (image.getvalue(), "image/jpeg"))
                    data, _ = await camera.read(photo, "thumb")
                    with Image.open(io.BytesIO(data)) as thumbnail:
                        self.assertLessEqual(max(thumbnail.size), 320)
                finally:
                    await camera.close()


if __name__ == "__main__":
    unittest.main()
