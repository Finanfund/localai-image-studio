"""Synthetic ADB smart socket and sync responses. Never contact a server."""

import asyncio
import io
from pathlib import Path
import stat
import struct
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from desktop import adb_camera as adb
from desktop.usb_camera import UsbError


DEVICE = b"wifi:34567 device product:test transport_id:51\n"
DIR = struct.pack("<4sIII", b"STAT", stat.S_IFDIR, 4096, 5)
FILE = struct.pack("<4sIII", b"STAT", stat.S_IFREG, 4, 3)
END = b"DONE" + bytes(16)


def host(data):
    return b"OKAY%04x" % len(data) + data


def entry(name=b"sample.jpg", mode=stat.S_IFREG, size=4, modified=3):
    return struct.pack("<4sIIII", b"DENT", mode, size, modified, len(name)) + name


def packet(verb, data):
    return struct.pack("<4sI", verb, len(data)) + data


class ServerTests(unittest.TestCase):
    def test_only_project_executable_and_matching_socket(self):
        client = ("127.0.0.1", 21000)
        peer = Mock(laddr=("127.0.0.1", 5037), raddr=client, pid=77)
        with (patch("psutil.net_connections", return_value=[peer]),
              patch("psutil.Process") as process, patch.object(Path, "is_file", return_value=True)):
            process.return_value.pid = 77
            process.return_value.create_time.return_value = 123
            process.return_value.exe.return_value = str(adb._ADB)
            self.assertEqual(adb._server_identity(client), (77, 123))
            with self.assertRaises(UsbError):
                adb._server_identity(("127.0.0.1", 22000))
            process.return_value.exe.return_value = "other/adb.exe"
            with self.assertRaises(UsbError):
                adb._server_identity(client)


class CameraTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.connect = self.enterContext(patch.object(asyncio, "open_connection"))
        self.identity = self.enterContext(patch.object(adb, "_server_identity", return_value=(20, 1)))
        self.camera = adb.AdbCamera()
        self.addAsyncCleanup(self.camera.close)

    def simulate(self, listing=None, devices=DEVICE, version=b"0029", folders=DIR * 2):
        streams = []
        for data in (host(version), host(devices),
                     b"OKAYOKAY" + folders + (entry() if listing is None else listing) + END):
            reader = asyncio.StreamReader()
            reader.feed_data(data)
            writer = Mock()
            writer.is_closing.return_value = False
            streams.append((reader, writer))
        self.connect.side_effect = streams
        self.reader, self.writer = streams[-1]
        return streams

    async def test_absent_incompatible_or_restarted_server(self):
        self.connect.side_effect = ConnectionRefusedError()
        with self.assertRaisesRegex(UsbError, "ADB"):
            await self.camera.scan()
        self.simulate(version=b"0028")
        with self.assertRaisesRegex(UsbError, "ADB"):
            await self.camera.scan()
        self.assertEqual(self.connect.await_count, 2)
        streams = self.simulate()
        self.identity.side_effect = [(11, 1), (11, 1), (11, 2)]
        with self.assertRaises(UsbError):
            await self.camera.scan()
        for _, writer in streams:
            writer.close.assert_called()
        self.writer.write.assert_not_called()

    async def test_authorization_and_unique_transport(self):
        for devices, message in ((b"test unauthorized\nfoo offline\n", "未发现"),
                                 (DEVICE + DEVICE, "仅保留"), (b"test device\n", "中断"),
                                 (DEVICE.rstrip() + b";1", "中断"),
                                 (DEVICE.rstrip() + b" transport_id:4", "中断")):
            self.simulate(devices=devices)
            with self.assertRaisesRegex(UsbError, message):
                await self.camera.scan()
            self.writer.write.assert_not_called()

    async def test_only_direct_images_and_opaque_ids(self):
        name = "照片 '$(echo test)'.JPG".encode()
        ignored = [b"../x.jpg", b"sub/x.png", b"dir\\x.bmp", b"bad\0.jpg", b"bad\n.jpg",
                   b"bad\xff.jpg", b"video.mp4", b"other.txt"]
        listing = (entry(name) + entry(b"new.heic", modified=4) + entry(b"dir.jpg", stat.S_IFDIR)
                   + entry(b"link.jpg", stat.S_IFLNK) + b"".join(map(entry, ignored)))
        streams = self.simulate(listing, devices=b"usb offline\n" + DEVICE)
        rows = await self.camera.scan()
        self.assertTrue(self.camera.connected)
        self.assertEqual([r["name"] for r in rows], ["new.heic", name.decode()])
        self.assertEqual(self.camera.count, 2)
        key = rows[1]["id"]
        self.assertRegex(key, r"^[a-f0-9]{32}$")
        for invalid, kind in ((name.decode(), "image"), ("0"*32, "image"), (key, "shell")):
            with self.assertRaises(UsbError):
                await self.camera.read(invalid, kind)
        self.reader.feed_data(DIR * 2 + FILE + packet(b"DATA", b"ab") + packet(b"DATA", b"cd")
                              + packet(b"DONE", b""))
        self.assertEqual(await self.camera.read(key, "image"), (b"abcd", "image/jpeg"))
        self.assertEqual([call.args for call in self.connect.await_args_list], [("127.0.0.1", 5037)] * 3)
        commands = [call.args[0] for _, writer in streams for call in writer.write.call_args_list]
        dirs = [packet(b"STAT", b"/sdcard/DCIM"), packet(b"STAT", b"/sdcard/DCIM/Camera")]
        path = b"/sdcard/DCIM/Camera/" + name
        self.assertEqual(commands, [b"000chost:version", b"000ehost:devices-l",
                                    b"0014host:transport-id:51", b"0005sync:", *dirs,
                                    packet(b"LIST", b"/sdcard/DCIM/Camera"), *dirs,
                                    packet(b"STAT", path), packet(b"RECV", path)])
        await self.camera.close()
        self.assertFalse(self.camera.connected)
        self.writer.close.assert_called()
        with self.assertRaises(UsbError):
            await self.camera.read(key, "image")

    async def test_preview(self):
        from PIL import Image
        buffer = io.BytesIO()
        Image.new("RGB", (500, 200)).save(buffer, "PNG")
        data = buffer.getvalue()
        self.simulate(entry(b"image.png", size=len(data)))
        key = (await self.camera.scan())[0]["id"]
        for kind, dimensions in (("thumb", (320, 128)), ("preview", (500, 200))):
            self.reader.feed_data(DIR * 2 + struct.pack("<4sIII", b"STAT", stat.S_IFREG, len(data), 3)
                                  + packet(b"DATA", data) + packet(b"DONE", b""))
            preview, mime = await self.camera.read(key, kind)
            self.assertEqual(mime, "image/jpeg")
            with Image.open(io.BytesIO(preview)) as image:
                self.assertEqual(image.size, dimensions)

    async def test_stale_changed_symlink_truncated_and_oversized(self):
        link = struct.pack("<4sIII", b"STAT", stat.S_IFLNK, 4, 3)
        self.simulate(folders=DIR + link)
        with self.assertRaisesRegex(UsbError, "Camera"):
            await self.camera.scan()
        for data in (link, DIR * 2 + link, DIR * 2 + FILE[:-4] + bytes(4),
                     DIR * 2 + FILE + packet(b"DATA", b"abcde"), DIR * 2 + FILE + packet(b"DONE", b""), b""):
            self.simulate()
            key = (await self.camera.scan())[0]["id"]
            self.reader.feed_data(data)
            self.reader.feed_eof()
            if not data:
                self.assertFalse(self.camera.connected)
            with self.assertRaises(UsbError):
                await self.camera.read(key, "image")
            self.writer.close.assert_called()
            self.assertEqual(self.camera.count, 0)
        self.simulate(entry(size=adb._MAX_BYTES + 1))
        key = (await self.camera.scan())[0]["id"]
        with self.assertRaisesRegex(UsbError, "256"):
            await self.camera.read(key, "thumb")
        self.simulate()
        with patch.object(adb, "_CATALOG_BYTES", 40), self.assertRaisesRegex(UsbError, "上限"):
            await self.camera.scan()

    async def test_interrupted_transfer_releases_stream(self):
        for disconnect in (True, False):
            self.simulate()
            key = (await self.camera.scan())[0]["id"]
            self.reader.feed_data(DIR * 2 + FILE + packet(b"DATA", b"x"))
            reading = asyncio.create_task(self.camera.read(key, "image"))
            await asyncio.sleep(0)
            if disconnect:
                await self.camera.close()
            else:
                reading.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await reading
            self.writer.close.assert_called()
            self.assertEqual(self.camera.count, 0)


if __name__ == "__main__":
    unittest.main()
