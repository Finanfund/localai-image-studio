"""No private credentials or user media needed."""
import json
import secrets
from pathlib import Path
import time
from types import SimpleNamespace
import unittest
import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))

from server import COOKIE, SESSION_AGE, SESSION_RENEW, Studio


class SessionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.studio = Studio.__new__(Studio)
        self.studio.secret = secrets.token_bytes(32)

    async def status(self, delta, secure=True, broken=False):
        value = f"{int(time.time()) + delta}.sample"
        signature = "xxx" if broken else self.studio.signature(value)
        request = SimpleNamespace(method="GET", secure=secure, cookies={COOKIE: f"{value}.{signature}"})
        return await self.studio.session_status(request)

    async def test_active_private_session_renews_only_near_expiry(self):
        fresh = await self.status(SESSION_AGE)
        self.assertNotIn(COOKIE, fresh.cookies)
        renewed = await self.status(SESSION_RENEW-1)
        self.assertTrue(json.loads(renewed.body)["signedIn"])
        cookie = renewed.cookies[COOKIE]
        self.assertTrue(cookie["secure"])
        self.assertTrue(cookie["httponly"])
        self.assertEqual(cookie["samesite"], "Strict")
        self.assertNotIn(COOKIE, (await self.status(600, secure=False)).cookies)

    async def test_no_expired_or_corrupted_session_refresh(self):
        for response in (await self.status(-10), await self.status(30, broken=True)):
            self.assertFalse(json.loads(response.body)["signedIn"])
            self.assertNotIn(COOKIE, response.cookies)
