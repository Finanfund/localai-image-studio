"""Exercise the release defaults without a service, device or photo library."""
import os
import hashlib
from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch

import people_config as config
import original_manifest as manifest
import original_export as exporter
import publish_people as publisher
import worker


class PeopleConfiguration(unittest.TestCase):
    def setUp(self):
        environment = patch.dict(os.environ, {"LOCALAI_PEOPLE_ENABLE":"0", "LOCALAI_PEOPLE_DEVICE":"0"})
        environment.start()
        self.addCleanup(environment.stop)

    def test_no_implicit_state_or_device(self):
        with self.assertRaises(SystemExit):
            config.require_enabled()
        with self.assertRaises(SystemExit):
            config.device_command("synthetic")
        os.environ.update(LOCALAI_PEOPLE_ENABLE="1", LOCALAI_PEOPLE_STATE="relative")
        with self.assertRaises(ValueError):
            config.require_enabled()

    def test_media_allowlist_is_checked_after_normalization(self):
        with tempfile.TemporaryDirectory() as scratch:
            parent = Path(scratch).resolve()
            root = parent / "approved"
            root.mkdir()
            os.environ.update(LOCALAI_PEOPLE_MEDIA_ROOT=str(root))
            self.assertEqual(config.approved_original(root / "sample"), root / "sample")
            for path in [root / ".." / "sample", parent / "approved-other" / "sample", Path("sample"), root]:
                with self.assertRaises(ValueError):
                    config.approved_original(path)
            os.environ.update(LOCALAI_PEOPLE_MEDIA_ROOT=str(parent.anchor))
            with self.assertRaises(ValueError):
                config.approved_original(root / "sample")

    def test_explicit_device_selection_builds_only_an_argument_vector(self):
        os.environ.update(LOCALAI_PEOPLE_ENABLE="1", LOCALAI_PEOPLE_STATE=str(Path("sample-state").absolute()),
                          LOCALAI_PEOPLE_ADB=str(Path("mock-adb").absolute()), LOCALAI_PEOPLE_DEVICE="1")
        for serial in ["", "-d", "two words"]:
            with self.assertRaises(ValueError):
                config.device_command(serial)
        self.assertEqual(config.device_command("synthetic")[1:], ["-s","synthetic"])

    def test_signed_community_destination_uses_public_application_id(self):
        with tempfile.TemporaryDirectory() as scratch:
            state = Path(scratch).resolve()
            target = "app.localai.android.community"
            destination = f"/sdcard/Android/data/{target}/files/people-v1.bin"
            payload = exporter.encode({"cloud":[], "phone":[]})
            (state / "people-v1.bin").write_bytes(payload)
            digest = hashlib.sha256(payload).hexdigest().encode()
            def emulator(args, **options):
                self.assertNotIn("run-as", args)
                command = args[3:]
                if command[:2] == ["shell", "getprop"]:
                    result = b"synthetic"
                elif command[:2] == ["shell", "am"]:
                    result = b"0"
                elif command[:2] == ["shell", "pm"]:
                    result = f"package:{target}".encode()
                elif len(command) == 2 and "dumpsys package" in command[1]:
                    result = b"versionCode=81"
                elif len(command) == 2 and command[1].startswith("test -d "):
                    result = b"ready"
                elif command[:2] == ["shell", "sha256sum"]:
                    result = digest
                else:
                    result = b""
                return Mock(stdout=result)

            with (patch.object(publisher, "ROOT", state),
                  patch.object(publisher, "device_command", return_value=["mock","-s","synthetic"]),
                  patch.object(publisher.subprocess, "run", side_effect=emulator) as run):
                with patch("builtins.print"):
                    publisher.push("synthetic", "synthetic")
                commands = [call.args[0][3:] for call in run.call_args_list]
                self.assertTrue(any(cmd[:2] == ["shell","mv"] and cmd[-1] == destination for cmd in commands))
                for command in commands:
                    for arg in command:
                        if "/Android/data/" in arg:
                            self.assertIn(destination.rsplit("/",1)[0], arg)
                self.assertEqual(commands[-1], ["shell","sha256sum",destination])

    def test_original_manifest_uses_only_configured_catalog_and_root(self):
        with tempfile.TemporaryDirectory() as scratch:
            state = Path(scratch).resolve()
            media = state / "media"
            catalog = state / "cloud-drive"
            media.mkdir()
            catalog.mkdir()
            inventory = state / "inventory.sqlite"
            digest = "a" * 64
            with closing(sqlite3.connect(catalog / "index.sqlite")) as db, db:
                db.executescript("""
                    CREATE TABLE album(revision);
                    INSERT INTO album VALUES('fixture');
                    CREATE TABLE photos(id,folder,name,size,digest,width,height,duplicateOf);
                """)
                db.execute("INSERT INTO photos VALUES(?,?,?,4,?,64,48,NULL)",
                           ("a"*32, str(media), "synthetic.dat", bytes.fromhex(digest)))
            with closing(sqlite3.connect(inventory)) as db, db:
                db.execute("CREATE TABLE files(path,size,sha256,lcn,kind)")
                db.execute("INSERT INTO files VALUES(?,4,?,0,'photo')", (str(media / "synthetic.dat"), digest))
            with closing(sqlite3.connect(":memory:")) as db, patch.object(manifest,"STATE",state):
                db.executescript("""
                    CREATE TABLE sources(hash PRIMARY KEY,file,size,drive,lcn,w,h);
                    CREATE TABLE links(source,handle,hash);
                    CREATE TABLE status(kind,revision);
                """)
                os.environ["LOCALAI_PEOPLE_MEDIA_ROOT"] = str(media)
                manifest.cloud(db, inventory)
                self.assertEqual(db.execute("SELECT hash,drive FROM sources").fetchall(), [(digest,"media")])
                # Public cloud_drive builds omit duplicateOf and use full digests.
                with closing(sqlite3.connect(catalog / "index.sqlite")) as basic, basic:
                    basic.execute("ALTER TABLE photos DROP COLUMN duplicateOf")
                with closing(sqlite3.connect(":memory:")) as pack:
                    pack.executescript("""
                        CREATE TABLE previews(id,data);
                        CREATE TABLE aliases(id,target);
                    """)
                    pack.execute("INSERT INTO previews VALUES(?,NULL)",("a"*32,))
                    self.assertEqual(worker.source(pack, catalog / "index.sqlite"), ("fixture",{"a"*32},{}))
                manifest.cloud(db)
                self.assertEqual(db.execute("SELECT hash,drive FROM sources").fetchall(), [(digest,"media")])
                os.environ["LOCALAI_PEOPLE_MEDIA_ROOT"] = str(state / "elsewhere")
                with self.assertRaises(ValueError):
                    manifest.cloud(db, inventory)


if __name__ == "__main__":
    unittest.main()
