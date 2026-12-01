from __future__ import annotations

import unittest
from unittest.mock import patch

from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app import install_security_middleware


class RequestBodyLimitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.app = FastAPI()
        install_security_middleware(self.app)
        self.handled: list[int] = []

        @self.app.post("/raw")
        async def read_raw(request: Request) -> dict[str, int]:
            body = await request.body()
            self.handled.append(len(body))
            return {"length": len(body)}

        @self.app.post("/json")
        async def read_json(payload: dict) -> dict[str, bool]:
            self.handled.append(len(str(payload)))
            return {"ok": True}

        self.client = TestClient(self.app)
        self.addCleanup(self.client.close)

    def test_body_limit_covers_declared_and_chunked_requests(self) -> None:
        with patch("app.MAX_REQUEST_BODY_BYTES", 16):
            exact = self.client.post("/raw", content=b"x" * 16)
            self.assertEqual((exact.status_code, exact.json()), (200, {"length": 16}))

            self.handled.clear()
            declared_too_large = self.client.post(
                "/raw",
                content=b"tiny",
                headers={"Content-Length": "17"},
            )
            self.assertEqual((declared_too_large.status_code, declared_too_large.json()["detail"]), (413, "PAYLOAD_TOO_LARGE"))
            self.assertEqual(self.handled, [])

            self.handled.clear()
            streamed_too_large = self.client.post("/raw", content=iter([b"x" * 16, b"y"]))
            self.assertEqual(streamed_too_large.request.headers.get("transfer-encoding"), "chunked")
            self.assertEqual((streamed_too_large.status_code, streamed_too_large.json()["detail"]), (413, "PAYLOAD_TOO_LARGE"))
            self.assertEqual(self.handled, [])

    def test_invalid_and_mismatched_content_length_are_rejected(self) -> None:
        with patch("app.MAX_REQUEST_BODY_BYTES", 16):
            invalid = self.client.post("/raw", content=b"x", headers={"Content-Length": "-1"})
            self.assertEqual((invalid.status_code, invalid.json()["detail"]), (400, "INVALID_CONTENT_LENGTH"))

            self.handled.clear()
            mismatch = self.client.post("/raw", content=b"12345", headers={"Content-Length": "4"})
            self.assertEqual((mismatch.status_code, mismatch.json()["detail"]), (400, "CONTENT_LENGTH_MISMATCH"))
            self.assertEqual(self.handled, [])

            self.assertEqual(invalid.headers.get("x-content-type-options"), "nosniff")
            self.assertTrue(invalid.headers.get("x-request-id"))
