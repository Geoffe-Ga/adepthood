"""``POST /corpus/import/bundle``: one ZIP of a folder's documents, filed member by member (#3884).

Driven through the real HTTP surface and the real Creek adapter, against a
``MockTransport`` vault speaking contract 0.58, so every seam a bundle crosses
-- the payload guard, the account barrier, the handshake reuse of a Seed run,
the capability gate, the wire, the receipts -- is the production one.

Pinned here: the answer is one row per declared member in order; each member is
addressed by exactly the id a lone folder upload of it carries; a settled member
earns the receipt a lone upload would and a deferred one none; a vault that
cannot take bundles is sent nothing and the whole bundle answers
``capability_unsupported``; busy and unresponsive vaults answer at the bundle
level with their waits; the managed ceiling, the operator suspension and the
payload guard behave as on ``POST /corpus/import``; members are validated as a
lone folder upload's path is; and no path reaches a log.
"""

from __future__ import annotations

import base64
import logging
from collections.abc import Iterator
from http import HTTPStatus
from typing import Final

import httpx
import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import VaultUploadStatus
from domain.vault_upload_bundle import MAX_BUNDLE_MEMBERS, VaultBundleMemberStatus
from main import app
from models.upload_receipt import UploadReceipt
from schemas.corpus_import_bundle import BUNDLE_ANSWERED_MESSAGE
from schemas.journal_upload import MAX_UPLOAD_BASE64_CHARS, UPLOAD_MESSAGES
from services.creek_vault_client import LocalFallbackCreekVaultClient
from services.creek_vault_upload import FolderSource, upload_external_id
from services.creek_vault_upload_limits import MANAGED_UPLOAD_BODY_BYTES
from services.privacy_suspension import VAULT_SEND_SUSPEND_ENV_VAR
from services.upload_handshake_memo import UPLOAD_HANDSHAKE_MEMO
from services.upload_receipts import batch_digest
from tests.creek_bundle_vault import BundleVault, fragment_for, serving

_BUNDLE_PATH: Final = "/corpus/import/bundle"
_IMPORT_PATH: Final = "/corpus/import"
_SIGNUP_PASSWORD: Final = "secret12345"  # pragma: allowlist secret
_NAMESPACE: Final = "My Vault"
_RUN: Final = "run-0123456789abcdef"
_MEMBERS: Final = ("Daily/2024-01-01.md", "Work/Index.md", "Home/Index.md", "export.zip")
_ZIP_B64: Final = base64.b64encode(b"PK\x05\x06" + bytes(18)).decode()
_SUSPENDED: Final = "true"

# Distinctive enough to find anywhere it must not appear.
_SENTINEL_PATH: Final = "SENTINEL_FOLDER_DO_NOT_LOG/Index.md"


@pytest.fixture(autouse=True)
def _fresh_run_probes() -> Iterator[None]:
    """Forget every Seed run's probe, so no test's vault answers another's handshake."""
    UPLOAD_HANDSHAKE_MEMO.clear()
    yield
    UPLOAD_HANDSHAKE_MEMO.clear()


async def _signup(client: AsyncClient, username: str) -> tuple[dict[str, str], int]:
    """Sign up a fresh account; return its Authorization header and user id."""
    response = await client.post(
        "/auth/signup",
        json={"email": f"{username}@example.com", "password": _SIGNUP_PASSWORD},
    )
    assert response.status_code == HTTPStatus.OK
    body = response.json()
    return {"Authorization": f"Bearer {body['token']}"}, int(body["user_id"])


def _bundle(**overrides: object) -> dict[str, object]:
    """A bundle body with per-test overrides."""
    body: dict[str, object] = {
        "content_base64": _ZIP_B64,
        "classification": "personal",
        "source_namespace": _NAMESPACE,
        "upload_run": _RUN,
        "members": list(_MEMBERS),
    }
    body.update(overrides)
    return body


def _id(user_id: int, path: str, namespace: str = _NAMESPACE) -> str:
    """The id a lone folder upload of ``path`` is addressed by."""
    source = FolderSource(namespace=namespace, relative_path=path)
    return upload_external_id(user_id, path.rsplit("/", 1)[-1], source)


async def _receipts(session: AsyncSession, user_id: int) -> list[UploadReceipt]:
    """Every receipt this account holds, oldest first."""
    statement = (
        select(UploadReceipt)
        .where(col(UploadReceipt.user_id) == user_id)
        .order_by(col(UploadReceipt.id))
    )
    rows = (await session.execute(statement)).scalars().all()
    return list(rows)


async def _send(
    client: AsyncClient,
    vault: BundleVault,
    username: str,
    *,
    managed: bool = True,
    **overrides: object,
) -> tuple[httpx.Response, int]:
    """Sign up, then send one bundle to ``vault``; return the answer and the account."""
    headers, user_id = await _signup(client, username)
    async with serving(vault, managed=managed):
        response = await client.post(_BUNDLE_PATH, json=_bundle(**overrides), headers=headers)
    return response, user_id


class TestAnsweredBundle:
    """A vault that takes bundles answers every member, in order, as a lone upload would."""

    @pytest.mark.asyncio
    async def test_every_member_is_answered_in_declared_order(
        self, async_client: AsyncClient
    ) -> None:
        """Stored, refused for its type, and deferred, each on its own row."""
        vault = BundleVault(refusals={3: "unsupported_source"}, deferred=frozenset({2}))

        response, user_id = await _send(async_client, vault, "bundle-answered")

        assert response.status_code == HTTPStatus.ACCEPTED
        body = response.json()
        assert body["destination"] == "vault"
        assert body["vault_status"] == VaultUploadStatus.ACCEPTED.value
        assert body["retry_after_seconds"] is None
        assert body["vault_pass_running"] is False
        assert body["message"] == BUNDLE_ANSWERED_MESSAGE
        assert [m["relative_path"] for m in body["members"]] == list(_MEMBERS)
        assert [m["vault_status"] for m in body["members"]] == [
            VaultBundleMemberStatus.ACCEPTED.value,
            VaultBundleMemberStatus.ACCEPTED.value,
            VaultBundleMemberStatus.DEFERRED.value,
            VaultBundleMemberStatus.UNSUPPORTED_SOURCE.value,
        ]
        assert [m["stored"] for m in body["members"]] == [True, True, False, False]
        assert [m["vault_ref"] for m in body["members"]] == [
            fragment_for(_id(user_id, _MEMBERS[0])),
            fragment_for(_id(user_id, _MEMBERS[1])),
            None,
            None,
        ]

    @pytest.mark.asyncio
    async def test_the_vault_is_sent_the_zip_unopened_and_every_members_lone_id(
        self, async_client: AsyncClient
    ) -> None:
        """One bundle, the bytes as sent, each member under the id a lone upload uses."""
        vault = BundleVault()

        _, user_id = await _send(async_client, vault, "bundle-wire")

        (sent,) = vault.bundle_bodies
        assert sent["content_base64"] == _ZIP_B64
        assert sent["tier"] == "personal"
        assert sent["members"] == [
            {"path": path, "external_id": _id(user_id, path)} for path in _MEMBERS
        ]
        assert vault.upload_ids == []

    @pytest.mark.asyncio
    async def test_a_note_imported_alone_then_in_a_bundle_is_one_fragment(
        self, async_client: AsyncClient
    ) -> None:
        """The lone folder upload and the bundle address the vault under the same id."""
        vault = BundleVault()
        headers, user_id = await _signup(async_client, "bundle-identity")
        lone = {
            "filename": "Index.md",
            "content_base64": _ZIP_B64,
            "classification": "personal",
            "source_namespace": _NAMESPACE,
            "source_relative_path": "Work/Index.md",
            "upload_run": _RUN,
        }

        async with serving(vault):
            alone = await async_client.post(_IMPORT_PATH, json=lone, headers=headers)
            bundled = await async_client.post(
                _BUNDLE_PATH, json=_bundle(members=["Work/Index.md"]), headers=headers
            )

        assert alone.status_code == bundled.status_code == HTTPStatus.ACCEPTED
        assert vault.upload_ids == vault.bundle_ids() == [_id(user_id, "Work/Index.md")]
        assert alone.json()["vault_ref"] == bundled.json()["members"][0]["vault_ref"]

    @pytest.mark.asyncio
    async def test_an_nfd_path_is_forwarded_as_spelled_and_addressed_as_its_nfc_twin(
        self, async_client: AsyncClient
    ) -> None:
        """The ZIP's own spelling is kept; the identity is the lone upload's normal form."""
        decomposed, precomposed = "Résumé/Index.md", "Résumé/Index.md"
        vault = BundleVault()

        _, user_id = await _send(async_client, vault, "bundle-nfd", members=[decomposed])

        (member,) = vault.bundle_bodies[0]["members"]
        assert member == {"path": decomposed, "external_id": _id(user_id, precomposed)}

    @pytest.mark.asyncio
    async def test_an_open_bundle_is_filed_at_open(self, async_client: AsyncClient) -> None:
        """The tier is the uploader's own, never widened."""
        vault = BundleVault()

        await _send(async_client, vault, "bundle-open", classification="public")

        assert vault.bundle_bodies[0]["tier"] == "open"


class TestReceipts:
    """One receipt per settled member, with the fields a lone upload records."""

    @pytest.mark.asyncio
    async def test_each_settled_member_earns_a_lone_uploads_receipt(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """Stored and refused members each get one; a deferred member gets none."""
        vault = BundleVault(refusals={3: "unsupported_source"}, deferred=frozenset({2}))

        _, user_id = await _send(async_client, vault, "bundle-receipts")

        receipts = await _receipts(db_session, user_id)
        settled = (_MEMBERS[0], _MEMBERS[1], _MEMBERS[3])
        assert [r.external_id for r in receipts] == [_id(user_id, p) for p in settled]
        assert [r.filename for r in receipts] == ["2024-01-01.md", "Index.md", "export.zip"]
        assert [r.vault_status for r in receipts] == ["accepted", "accepted", "unsupported_source"]
        assert [r.vault_ref for r in receipts] == [
            fragment_for(_id(user_id, _MEMBERS[0])),
            fragment_for(_id(user_id, _MEMBERS[1])),
            None,
        ]
        source = FolderSource(namespace=_NAMESPACE, relative_path=_MEMBERS[0])
        assert {r.batch for r in receipts} == {batch_digest(user_id, source)}
        assert {r.destination for r in receipts} == {"vault"}

    @pytest.mark.asyncio
    async def test_a_resent_bundle_updates_in_place_and_receipts_as_a_resent_upload_does(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """The same ids both times; one receipt per settled member per send, as today."""
        vault = BundleVault()
        headers, user_id = await _signup(async_client, "bundle-resend")

        async with serving(vault):
            for _ in range(2):
                response = await async_client.post(_BUNDLE_PATH, json=_bundle(), headers=headers)
                assert response.status_code == HTTPStatus.ACCEPTED

        first, second = vault.bundle_bodies
        assert first["members"] == second["members"]
        receipts = await _receipts(db_session, user_id)
        assert [r.external_id for r in receipts] == [_id(user_id, p) for p in _MEMBERS] * 2

    @pytest.mark.asyncio
    async def test_an_intimate_bundle_leaves_nothing_and_keeps_no_receipt(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """Intimate has no wire spelling: nothing is sent and the names are not kept."""
        vault = BundleVault()

        response, user_id = await _send(
            async_client, vault, "bundle-intimate", classification="intimate"
        )

        body = response.json()
        assert body["vault_status"] == VaultUploadStatus.CAPABILITY_UNSUPPORTED.value
        assert vault.bundle_bodies == []
        assert await _receipts(db_session, user_id) == []


class TestBundleLevelAnswers:
    """An answer the vault gave for the whole bundle speaks for every member."""

    @pytest.mark.asyncio
    async def test_a_vault_without_bundles_is_sent_nothing_and_the_device_falls_back(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """``capability_unsupported``, no member status, no receipt, no byte sent."""
        vault = BundleVault(bundles=False)

        response, user_id = await _send(async_client, vault, "bundle-unsupported")

        body = response.json()
        assert response.status_code == HTTPStatus.ACCEPTED
        assert body["vault_status"] == VaultUploadStatus.CAPABILITY_UNSUPPORTED.value
        assert body["message"] == UPLOAD_MESSAGES[VaultUploadStatus.CAPABILITY_UNSUPPORTED]
        assert [m["relative_path"] for m in body["members"]] == list(_MEMBERS)
        assert {(m["stored"], m["vault_status"], m["vault_ref"]) for m in body["members"]} == {
            (False, None, None)
        }
        assert vault.bundle_bodies == []
        assert await _receipts(db_session, user_id) == []

    @pytest.mark.asyncio
    async def test_a_busy_vault_names_its_wait_and_stores_no_member(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """``503 temporarily_unavailable`` is the lone upload's wait, for the whole bundle."""
        vault = BundleVault(
            failure=(HTTPStatus.SERVICE_UNAVAILABLE, "temporarily_unavailable"), retry_after="12"
        )

        response, user_id = await _send(async_client, vault, "bundle-busy")

        body = response.json()
        assert body["vault_status"] == VaultUploadStatus.VAULT_BUSY.value
        assert body["retry_after_seconds"] == 12
        assert not any(m["stored"] for m in body["members"])
        assert await _receipts(db_session, user_id) == []

    @pytest.mark.asyncio
    async def test_a_bundle_the_vault_cannot_read_degrades(self, async_client: AsyncClient) -> None:
        """``422 invalid_request`` is a mishap to fix and resend, not a closed route."""
        vault = BundleVault(failure=(HTTPStatus.UNPROCESSABLE_ENTITY, "invalid_request"))

        response, _ = await _send(async_client, vault, "bundle-unreadable")

        assert response.json()["vault_status"] == VaultUploadStatus.DEGRADED.value

    @pytest.mark.asyncio
    async def test_a_vault_that_never_answers_is_unresponsive(
        self, async_client: AsyncClient
    ) -> None:
        """A timed-out bundle may have landed, so it is the resendable wait."""

        def silent(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/v1/capabilities":
                return BundleVault()(request)
            message = "synthetic lost response"
            raise httpx.ReadTimeout(message)

        headers, _ = await _signup(async_client, "bundle-silent")
        async with serving(silent):
            response = await async_client.post(_BUNDLE_PATH, json=_bundle(), headers=headers)

        body = response.json()
        assert body["vault_status"] == VaultUploadStatus.VAULT_UNRESPONSIVE.value
        assert body["retry_after_seconds"] is not None

    @pytest.mark.asyncio
    async def test_an_account_without_a_vault_is_told_it_needs_one(
        self, async_client: AsyncClient
    ) -> None:
        """``vault_required``, as on ``POST /corpus/import``; nothing is read."""
        headers, _ = await _signup(async_client, "bundle-no-vault")
        app.dependency_overrides[get_creek_vault_client] = LocalFallbackCreekVaultClient
        try:
            response = await async_client.post(_BUNDLE_PATH, json=_bundle(), headers=headers)
        finally:
            app.dependency_overrides.pop(get_creek_vault_client, None)

        body = response.json()
        assert response.status_code == HTTPStatus.ACCEPTED
        assert body["destination"] == "corpus"
        assert body["corpus_status"] == "vault_required"
        assert body["vault_status"] is None
        assert body["members"] == []


class TestTheGuardsOfALoneUpload:
    """The payload guard, the managed ceiling and the suspension hold as on ``/corpus/import``."""

    @pytest.mark.asyncio
    async def test_a_managed_bundle_over_the_replay_ceiling_is_a_private_413(
        self, async_client: AsyncClient
    ) -> None:
        """Refused before transmission, naming neither a path nor a byte."""
        vault = BundleVault()
        oversized = base64.b64encode(bytes(MANAGED_UPLOAD_BODY_BYTES)).decode()

        response, _ = await _send(
            async_client,
            vault,
            "bundle-too-large",
            content_base64=oversized,
            members=[_SENTINEL_PATH],
        )

        assert response.status_code == HTTPStatus.REQUEST_ENTITY_TOO_LARGE
        assert response.json()["detail"] == "managed_document_too_large"
        assert _SENTINEL_PATH not in response.text
        assert vault.bundle_bodies == []

    @pytest.mark.asyncio
    async def test_under_the_operator_suspension_the_suspension_wins(
        self, async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """No 413 and no send: the bundle degrades like any other unsent call."""
        monkeypatch.setenv(VAULT_SEND_SUSPEND_ENV_VAR, _SUSPENDED)
        vault = BundleVault()
        oversized = base64.b64encode(bytes(MANAGED_UPLOAD_BODY_BYTES)).decode()

        response, _ = await _send(async_client, vault, "bundle-suspended", content_base64=oversized)

        assert response.status_code == HTTPStatus.ACCEPTED
        assert response.json()["vault_status"] == VaultUploadStatus.DEGRADED.value
        assert vault.bundle_bodies == []

    @pytest.mark.asyncio
    async def test_a_self_hosted_vault_takes_a_bundle_past_the_managed_ceiling(
        self, async_client: AsyncClient
    ) -> None:
        """The ceiling is the managed replay's alone."""
        vault = BundleVault()
        oversized = base64.b64encode(bytes(MANAGED_UPLOAD_BODY_BYTES)).decode()

        response, _ = await _send(
            async_client, vault, "bundle-self-hosted", managed=False, content_base64=oversized
        )

        assert response.json()["vault_status"] == VaultUploadStatus.ACCEPTED.value
        assert len(vault.bundle_bodies) == 1

    @pytest.mark.parametrize(
        ("content", "status", "detail"),
        [
            ("A" * (MAX_UPLOAD_BASE64_CHARS + 4), HTTPStatus.REQUEST_ENTITY_TOO_LARGE, None),
            ("not base64!", HTTPStatus.UNPROCESSABLE_ENTITY, "invalid_document_encoding"),
        ],
    )
    @pytest.mark.asyncio
    async def test_the_payload_guard_answers_first(
        self, async_client: AsyncClient, content: str, status: int, detail: str | None
    ) -> None:
        """An oversized or undecodable bundle is refused as such, and nothing is sent."""
        vault = BundleVault()

        response, _ = await _send(async_client, vault, "bundle-guard", content_base64=content)

        assert response.status_code == status
        if detail is not None:
            assert response.json()["detail"] == detail
        assert vault.bundle_bodies == []

    @pytest.mark.asyncio
    async def test_a_bundle_requires_authentication(self, async_client: AsyncClient) -> None:
        """No token, no bundle."""
        response = await async_client.post(_BUNDLE_PATH, json=_bundle())

        assert response.status_code == HTTPStatus.UNAUTHORIZED


_REFUSED_MEMBER_LISTS: Final = [
    pytest.param([], id="empty"),
    pytest.param(["Index.md"] * 2, id="duplicate"),
    pytest.param(["Résumé/Index.md", "Résumé/Index.md"], id="duplicate-after-nfc"),
    pytest.param([f"n{i}.md" for i in range(MAX_BUNDLE_MEMBERS + 1)], id="over-the-bound"),
    pytest.param(["../Index.md"], id="traversal"),
    pytest.param(["/Index.md"], id="absolute"),
    pytest.param(["Work//Index.md"], id="empty-component"),
    pytest.param(["Work\\Index.md"], id="backslash"),
    pytest.param(["Work/\x00Index.md"], id="control"),
    pytest.param(["Work/.hidden.md"], id="hidden-filename"),
    pytest.param(["Work/notes..md"], id="dot-run-filename"),
    pytest.param(["Work/ padded.md"], id="padded-filename"),
    pytest.param([f"Work/{'n' * 256}.md"], id="overlong-filename"),
]


class TestMemberValidation:
    """A member is a path a lone folder upload would carry, naming a plain file, once."""

    @pytest.mark.parametrize("members", _REFUSED_MEMBER_LISTS)
    @pytest.mark.asyncio
    async def test_an_inadmissible_member_list_is_a_422(
        self, async_client: AsyncClient, members: list[str]
    ) -> None:
        """Refused before the vault is asked anything."""
        vault = BundleVault()

        response, _ = await _send(async_client, vault, "bundle-members", members=members)

        assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert vault.bundle_bodies == []

    @pytest.mark.parametrize("field", ["source_namespace", "upload_run", "members"])
    @pytest.mark.asyncio
    async def test_the_folder_and_the_run_are_required(
        self, async_client: AsyncClient, field: str
    ) -> None:
        """A bundle is always a folder's, and always part of a run."""
        body = _bundle()
        del body[field]
        headers, _ = await _signup(async_client, f"bundle-requires-{field.replace('_', '-')}")

        response = await async_client.post(_BUNDLE_PATH, json=body, headers=headers)

        assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY

    @pytest.mark.asyncio
    async def test_a_padded_namespace_is_a_422(self, async_client: AsyncClient) -> None:
        """The namespace rule is the lone upload's."""
        vault = BundleVault()

        response, _ = await _send(
            async_client, vault, "bundle-namespace", source_namespace="My Vault "
        )

        assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY

    @pytest.mark.asyncio
    async def test_the_full_bound_of_members_is_admitted(self, async_client: AsyncClient) -> None:
        """Exactly the published maximum is one bundle."""
        vault = BundleVault()
        members = [f"n{i}.md" for i in range(MAX_BUNDLE_MEMBERS)]

        response, _ = await _send(async_client, vault, "bundle-full", members=members)

        assert response.status_code == HTTPStatus.ACCEPTED
        assert len(vault.bundle_bodies[0]["members"]) == MAX_BUNDLE_MEMBERS


class TestPrivacy:
    """A member's path is the writer's own words: in no log and no error."""

    @pytest.mark.asyncio
    async def test_no_path_reaches_a_log(
        self, async_client: AsyncClient, caplog: pytest.LogCaptureFixture
    ) -> None:
        """Neither the answered nor the failed bundle logs a path or a namespace."""
        caplog.set_level(logging.DEBUG)
        ok = BundleVault()
        failing = BundleVault(failure=(HTTPStatus.UNPROCESSABLE_ENTITY, "invalid_request"))

        await _send(async_client, ok, "bundle-log-ok", members=[_SENTINEL_PATH])
        await _send(async_client, failing, "bundle-log-failed", members=[_SENTINEL_PATH])

        rendered = "\n".join(
            f"{record.getMessage()} {record.__dict__}" for record in caplog.records
        )
        assert "SENTINEL_FOLDER_DO_NOT_LOG" not in rendered
        assert _NAMESPACE not in rendered

    @pytest.mark.asyncio
    async def test_a_refused_member_is_not_quoted_back(self, async_client: AsyncClient) -> None:
        """The validation error names the rule, never the value."""
        vault = BundleVault()

        response, _ = await _send(
            async_client, vault, "bundle-no-echo", members=["SENTINEL_FOLDER_DO_NOT_LOG/../x.md"]
        )

        assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert "SENTINEL_FOLDER_DO_NOT_LOG" not in response.text
