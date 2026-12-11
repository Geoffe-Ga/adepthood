"""A Creek ``/v1`` upload double that stages a busy upload as contract 0.59 does (#4006).

Served through :class:`httpx.MockTransport` to the real
:class:`~services.creek_vault_client.HttpCreekVaultClient`, so the declared
minor and the bodies are what is judged. Faithful to the merged Creek
implementation (Creek-Vault#2129, ``creek_mcp/httpapi/upload.py`` and
``creek_mcp/httpapi/jobs.py``):

- While :attr:`StagedCreek.busy` is set, an upload declared at 0.59 or later is
  kept and answered ``202 staged`` with a fresh job id; an earlier caller is
  answered ``503 temporarily_unavailable``. A free vault files it at once.
- ``GET /v1/jobs/{job_id}`` answers the job: ``queued`` until the test settles
  it with :meth:`StagedCreek.succeed` or :meth:`StagedCreek.fail`; an unknown id
  is ``404 not_found``.

The handshake is the vendored 0.59 one, narrowed by default to the two
capabilities an upload needs.
"""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Callable, Iterable
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final

import httpx

from services.creek_vault_client import HttpCreekVaultClient

FIXTURE: Final = Path(__file__).parent / "fixtures" / "creek_upload_staged_v059"
VAULT_URL: Final = "https://staged-vault.example.test"
_API_KEY: Final = "staged-vault-key"  # pragma: allowlist secret
CONTRACT_HEADER: Final = "X-Creek-Contract-Version"
UPLOADS_PATH: Final = "/v1/uploads"
JOBS_PATH: Final = "/v1/jobs/"
#: The minor that stages a busy upload, as ``(major, minor)``.
_STAGED_MINOR: Final = (0, 59)
_UPLOAD_ONLY: Final = ("capabilities", "upload")
_FRAGMENT_DIGEST_CHARS: Final = 12


def capabilities(
    *, minors: Iterable[str] | None = None, names: Iterable[str] | None = _UPLOAD_ONLY
) -> dict[str, Any]:
    """The vendored 0.59 handshake, optionally listing other minors or capabilities."""
    loaded: dict[str, Any] = json.loads(
        (FIXTURE / "examples" / "capabilities" / "success.json").read_bytes()
    )
    if minors is not None:
        loaded["supported_contract_minors"] = list(minors)
    if names is not None:
        loaded["capabilities"] = list(names)
    return loaded


def declared_minor(request: httpx.Request) -> tuple[int, int]:
    """The ``(major, minor)`` a request declared."""
    major, _, minor = request.headers.get(CONTRACT_HEADER, "0.0").partition(".")
    return int(major), int(minor)


def _error(status: HTTPStatus, code: str) -> httpx.Response:
    """One published error envelope."""
    return httpx.Response(status, json={"code": code, "message": code, "request_id": "req-t"})


def fragment_id_for(external_id: str) -> str:
    """The fragment id this double files ``external_id`` under."""
    digest = hashlib.sha256(external_id.encode()).hexdigest()[:_FRAGMENT_DIGEST_CHARS]
    return f"frag-{digest}"


def upload_response(external_id: str, tier: str) -> dict[str, Any]:
    """The ``UploadResponse`` a filed document answers."""
    fragment = fragment_id_for(external_id)
    return {
        "action": "created",
        "affected_fragment_ids": [fragment],
        "external_id": external_id,
        "fragment_id": fragment,
        "source_type": "document",
        "status": "ok",
        "tier_ceiling": tier,
    }


class StagedCreek:
    """The upload and job halves of a Creek 0.59 vault, recording every request."""

    def __init__(self, handshake: dict[str, Any] | None = None, *, busy: bool = True) -> None:
        """Start busy (a pass holding the lock) unless told otherwise."""
        self.handshake = handshake if handshake is not None else capabilities()
        self.busy = busy
        self.requests: list[httpx.Request] = []
        #: Each job's status body, by job id.
        self.jobs: dict[str, Any] = {}
        #: Each staged job's upload body, by job id.
        self.staged: dict[str, dict[str, Any]] = {}
        #: Overrides the staged answer's body, to test strict parsing.
        self.staged_body: dict[str, Any] | None = None
        #: Answers every job poll instead of the jobs above, when set.
        self.on_poll: Callable[[httpx.Request], httpx.Response] | None = None
        self.http = httpx.AsyncClient(transport=httpx.MockTransport(self))

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Route one request the adapter sent."""
        self.requests.append(request)
        path = request.url.path
        if path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=self.handshake)
        if path == UPLOADS_PATH and request.method == "POST":
            return self._upload(request)
        if path.startswith(JOBS_PATH) and self.on_poll is not None:
            return self.on_poll(request)
        if path.startswith(JOBS_PATH) and request.method == "GET":
            job = self.jobs.get(path.removeprefix(JOBS_PATH))
            if job is None:
                return _error(HTTPStatus.NOT_FOUND, "not_found")
            return httpx.Response(HTTPStatus.OK, json=job)
        return _error(HTTPStatus.NOT_FOUND, "not_found")

    def _upload(self, request: httpx.Request) -> httpx.Response:
        """File the document, stage it, or refuse it busy, as Creek 0.59 would."""
        body: dict[str, Any] = json.loads(request.content)
        external_id = str(body["external_id"])
        if not self.busy:
            return httpx.Response(HTTPStatus.OK, json=upload_response(external_id, body["tier"]))
        if declared_minor(request) < _STAGED_MINOR:
            return _error(HTTPStatus.SERVICE_UNAVAILABLE, "temporarily_unavailable")
        job_id = str(uuid.uuid4())
        self.staged[job_id] = body
        self.jobs[job_id] = {"status": "ok", "job_id": job_id, "state": "queued"}
        answer = {
            "status": "staged",
            "tier_ceiling": request.headers["X-Creek-Tier-Ceiling"],
            "external_id": external_id,
            "job_id": job_id,
        }
        return httpx.Response(HTTPStatus.ACCEPTED, json=self.staged_body or answer)

    def only_job(self) -> str:
        """The id of the one job this double staged."""
        (job_id,) = self.staged
        return job_id

    def succeed(self, job_id: str) -> None:
        """File the staged document: its job succeeds with the upload's answer."""
        body = self.staged[job_id]
        self.jobs[job_id] = {
            "status": "ok",
            "job_id": job_id,
            "state": "succeeded",
            "result": upload_response(str(body["external_id"]), body["tier"]),
            "failure_code": None,
        }

    def fail(self, job_id: str, code: str | None) -> None:
        """End the staged job ``failed`` with ``code``."""
        self.jobs[job_id] = {
            "status": "ok",
            "job_id": job_id,
            "state": "failed",
            "result": None,
            "failure_code": code,
        }

    def uploads(self) -> list[httpx.Request]:
        """Every upload request the adapter sent, in order."""
        return [r for r in self.requests if r.url.path == UPLOADS_PATH]

    def polls(self) -> list[httpx.Request]:
        """Every job poll the adapter sent, in order."""
        return [r for r in self.requests if r.url.path.startswith(JOBS_PATH)]

    def client(self) -> HttpCreekVaultClient:
        """A real adapter dialling this double."""
        return HttpCreekVaultClient(VAULT_URL, _API_KEY, http_client=self.http)

    async def aclose(self) -> None:
        """Close the shared HTTP client."""
        await self.http.aclose()
