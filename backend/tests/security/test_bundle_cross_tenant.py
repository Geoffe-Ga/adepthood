"""One account's bundle can never address another account's fragments (#3884).

A bundle member's ``external_id`` is Creek's idempotency key: the same id
updates the same fragment in place. If a caller could choose it, one account
could overwrite another's notes by naming their ids. So the route takes no id
from the request at all -- each is derived from the caller's own account, the
namespace and the path -- and these tests pin that from the outside: two
accounts sending byte-identical bundles address disjoint ids, each account's
receipts name only its own, and a member that tries to carry an id is refused.
"""

from __future__ import annotations

import base64
from collections.abc import Iterator
from http import HTTPStatus
from typing import Final

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from models.upload_receipt import UploadReceipt
from services.creek_vault_upload import FolderSource, upload_external_id
from services.upload_handshake_memo import UPLOAD_HANDSHAKE_MEMO
from tests.creek_bundle_vault import BundleVault, serving

_BUNDLE_PATH: Final = "/corpus/import/bundle"
_SIGNUP_PASSWORD: Final = "secret12345"  # pragma: allowlist secret
_NAMESPACE: Final = "Shared Name"
_RUN: Final = "run-cross-tenant-0001"
_MEMBERS: Final = ("Index.md", "Work/Index.md")
_ZIP_B64: Final = base64.b64encode(b"PK\x05\x06" + bytes(18)).decode()


@pytest.fixture(autouse=True)
def _fresh_run_probes() -> Iterator[None]:
    """Forget every Seed run's probe, so no account reuses another's handshake."""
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


def _body(members: list[object]) -> dict[str, object]:
    """One bundle body, identical for every account."""
    return {
        "content_base64": _ZIP_B64,
        "classification": "personal",
        "source_namespace": _NAMESPACE,
        "upload_run": _RUN,
        "members": members,
    }


def _own_id(user_id: int, path: str) -> str:
    """The id ``user_id``'s own lone upload of ``path`` is addressed by."""
    source = FolderSource(namespace=_NAMESPACE, relative_path=path)
    return upload_external_id(user_id, path.rsplit("/", 1)[-1], source)


@pytest.mark.asyncio
async def test_identical_bundles_from_two_accounts_address_disjoint_ids(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Same namespace, same paths, same bytes: two accounts, two sets of fragments."""
    vault = BundleVault()
    owner_headers, owner = await _signup(async_client, "bundle-owner")
    other_headers, other = await _signup(async_client, "bundle-other")

    async with serving(vault):
        for headers in (owner_headers, other_headers):
            response = await async_client.post(
                _BUNDLE_PATH, json=_body(list(_MEMBERS)), headers=headers
            )
            assert response.status_code == HTTPStatus.ACCEPTED

    owner_sent, other_sent = (
        [m["external_id"] for m in body["members"]] for body in vault.bundle_bodies
    )
    assert owner_sent == [_own_id(owner, path) for path in _MEMBERS]
    assert other_sent == [_own_id(other, path) for path in _MEMBERS]
    assert set(owner_sent).isdisjoint(other_sent)

    rows = (await db_session.execute(select(UploadReceipt))).scalars().all()
    by_account = {
        user: {r.external_id for r in rows if r.user_id == user} for user in (owner, other)
    }
    assert by_account == {owner: set(owner_sent), other: set(other_sent)}


@pytest.mark.asyncio
async def test_a_member_cannot_carry_an_id_of_its_choosing(async_client: AsyncClient) -> None:
    """A member is a path and nothing else: naming another account's id is refused."""
    vault = BundleVault()
    _, victim = await _signup(async_client, "bundle-victim")
    attacker_headers, _ = await _signup(async_client, "bundle-attacker")
    forged = {"path": "Index.md", "external_id": _own_id(victim, "Index.md")}

    async with serving(vault):
        response = await async_client.post(
            _BUNDLE_PATH, json=_body([forged]), headers=attacker_headers
        )

    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert vault.bundle_bodies == []
