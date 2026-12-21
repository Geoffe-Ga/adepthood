"""``GET /user/vault-key-vendors`` is budgeted per account (#3484).

Every answer dials the caller's vault for its capability handshake, which can
wake a scale-to-zero vault Machine. Until #3484 the route had no limit of its
own, so a client could dial a vault as often as the ambient floor allowed. It
now keeps a per-account budget sized above what the app asks for: a journal
save re-asks at most once per five minutes, and an upload outside a run asks
once per document, at most twenty a minute.
"""

from __future__ import annotations

from collections.abc import Iterator
from http import HTTPStatus

import pytest
from httpx import AsyncClient

from dependencies.creek_vault import get_creek_vault_client, get_reflection_boundary
from domain.creek_vault import VaultKeyProvider
from main import app
from routers.botmason import VAULT_KEY_VENDOR_READS_PER_MINUTE
from services.reflection_boundary import ReflectionBoundary

_VENDORS = "/user/vault-key-vendors"
_PASSWORD = "secret12345"  # pragma: allowlist secret
_ANSWERED_BY_THE_APP = 20


class _Handshake:
    """A vault that writes with an Anthropic key, and no other."""

    def accepts_key(self, provider: VaultKeyProvider) -> bool:
        """Only the one vendor."""
        return provider is VaultKeyProvider.ANTHROPIC


class _CountingVault:
    """Counts the handshakes the route dials."""

    def __init__(self) -> None:
        """No dial yet."""
        self.handshakes = 0

    async def handshake(self) -> _Handshake:
        """One dial."""
        self.handshakes += 1
        return _Handshake()


@pytest.fixture
def vault() -> Iterator[_CountingVault]:
    """Serve every caller as vault-bound, through one counting vault."""
    counting = _CountingVault()
    app.dependency_overrides[get_creek_vault_client] = lambda: counting
    app.dependency_overrides[get_reflection_boundary] = lambda: ReflectionBoundary.VAULT_BOUND
    yield counting
    app.dependency_overrides.pop(get_creek_vault_client, None)
    app.dependency_overrides.pop(get_reflection_boundary, None)


async def _signup(client: AsyncClient, username: str) -> dict[str, str]:
    """A fresh account's auth header."""
    resp = await client.post(
        "/auth/signup",
        json={"email": f"{username}@example.com", "password": _PASSWORD},
    )
    assert resp.status_code == HTTPStatus.OK
    return {"Authorization": f"Bearer {resp.json()['token']}"}


def test_the_budget_covers_what_the_app_asks_for() -> None:
    """Above the upload pace, so an import outside a run is never refused its key."""
    assert VAULT_KEY_VENDOR_READS_PER_MINUTE > _ANSWERED_BY_THE_APP


@pytest.mark.asyncio
async def test_reads_are_limited_per_account_and_a_refused_read_dials_nothing(
    async_client: AsyncClient, vault: _CountingVault
) -> None:
    """A spent budget refuses the next read without waking the vault.

    Another account's budget is untouched: the bucket follows the identity.
    """
    first = await _signup(async_client, "vendors-limit-a")
    second = await _signup(async_client, "vendors-limit-b")
    for _ in range(VAULT_KEY_VENDOR_READS_PER_MINUTE):
        resp = await async_client.get(_VENDORS, headers=first)
        assert resp.status_code == HTTPStatus.OK
        assert resp.json() == {"vendors": ["anthropic"]}
    dialled = vault.handshakes

    refused = await async_client.get(_VENDORS, headers=first)

    assert refused.status_code == HTTPStatus.TOO_MANY_REQUESTS
    assert "retry-after" in refused.headers
    assert vault.handshakes == dialled
    other = await async_client.get(_VENDORS, headers=second)
    assert other.status_code == HTTPStatus.OK
