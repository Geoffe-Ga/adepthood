"""``scripts/frontend/web-image-smoke.sh`` passes a good site and fails a broken one.

The script is the only gate that questions the deployed nginx image, so each
fault it claims to catch is planted here against a small local server.
"""

from __future__ import annotations

import subprocess
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

_SCRIPT = Path(__file__).resolve().parents[3] / "scripts" / "frontend" / "web-image-smoke.sh"
_API = "https://api.example.com"
_INDEX = '<div id="root"></div><script src="/_expo/app.js" defer></script>'
_POLICY = f"default-src 'self'; connect-src 'self' {_API} https://api.openai.com"
_USAGE_ERROR = 2


def _healthy() -> dict[str, tuple[HTTPStatus, dict[str, str], str]]:
    """Answers a correctly built image gives, by path."""
    page = {"X-Frame-Options": "DENY", "Content-Security-Policy": _POLICY}
    script = {
        "Content-Type": "application/javascript",
        "Cache-Control": "public, immutable",
    }
    return {
        "/": (HTTPStatus.OK, page, _INDEX),
        "/_expo/app.js": (HTTPStatus.OK, script, "0;"),
        "/journal/today": (HTTPStatus.OK, page, _INDEX),
        "/wp-admin/setup.php": (HTTPStatus.NOT_FOUND, {}, ""),
    }


@contextmanager
def _serving(answers: dict[str, tuple[HTTPStatus, dict[str, str], str]]) -> Iterator[str]:
    """Serve ``answers`` on a free port and yield the base URL."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            status, headers, body = answers[self.path]
            self.send_response(status)
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body.encode())

        def log_request(self, code: int | str = "-", size: int | str = "-") -> None:
            """Keep the test output quiet."""

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def _smoke(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run([str(_SCRIPT), *args], capture_output=True, text=True, check=False)


def test_a_correct_site_passes() -> None:
    """The healthy answers exit 0."""
    with _serving(_healthy()) as base:
        result = _smoke(base, _API)
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(
    ("path", "status", "headers", "body", "complaint"),
    [
        ("/", HTTPStatus.OK, {}, "Welcome to nginx!", "not the app's index.html"),
        ("/", HTTPStatus.OK, {"X-Frame-Options": "DENY"}, _INDEX, "does not name"),
        ("/_expo/app.js", HTTPStatus.OK, {"Content-Type": "text/html"}, "", "JavaScript"),
        ("/journal/today", HTTPStatus.NOT_FOUND, {}, "", "answered 404, expected 200"),
        ("/wp-admin/setup.php", HTTPStatus.OK, {}, _INDEX, "answered 200, expected 404"),
    ],
)
def test_each_planted_fault_fails(
    path: str, status: HTTPStatus, headers: dict[str, str], body: str, complaint: str
) -> None:
    """One wrong answer exits 1 and names what was wrong."""
    with _serving({**_healthy(), path: (status, headers, body)}) as base:
        result = _smoke(base, _API)
    assert result.returncode == 1
    assert complaint in result.stderr


def test_missing_arguments_are_a_usage_error() -> None:
    """Called without a site, it says how to call it rather than passing."""
    assert _smoke().returncode == _USAGE_ERROR
