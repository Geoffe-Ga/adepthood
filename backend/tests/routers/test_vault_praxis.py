"""``GET /vault/praxis`` and ``GET /vault/praxis/{praxis_id}``: the writer's Praxis pages (#3908).

Each test drives the real route; the vault is a real
:class:`~services.creek_vault_client.HttpCreekVaultClient` whose only transport
is a scripted Creek serving the vendored 0.49 cells, so the strict parse, the
gate and the projection run together.

Pinned here:

* **Gated, never empty in place of absent.** A vault that does not advertise
  ``praxis`` at 0.49 is asked nothing and is ``update_needed``; no vault is
  ``not_connected``; an outage is ``unreachable``.
* **Derivation is carried, not hidden.** Each page says who made each of its
  two judgments, and ``keyword_derived`` is Creek's own count.
* **A source links only to the caller's own live entry.**
* **Opening a page** answers its markdown; Creek's ``403 privacy_refused`` is
  ``404 praxis_not_available``; a ``503`` is ``503 vault_unavailable``; a
  malformed id is a ``422`` before any vault is dialled.
"""

from __future__ import annotations

import json
from collections.abc import AsyncGenerator, Callable, Mapping
from datetime import UTC, datetime
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final

import httpx
import pytest
import pytest_asyncio
from httpx import AsyncClient, Response
from sqlalchemy.ext.asyncio import AsyncSession

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import CreekVaultPipelineClient
from main import app
from models.journal_entry import JournalEntry
from services.creek_vault_client import HttpCreekVaultClient, LocalFallbackCreekVaultClient
from services.creek_vault_departures import _PRAXIS_CALL, _VAULT_TOTAL_DEADLINE_SECONDS
from services.entry_praxis import praxis_mark
from tests.helpers.oauth import signup
from tests.helpers.openapi_errors import declared_response_schema, live_document, response_validator

_LIST: Final = "/vault/praxis"
_SLICE: Final = Path(__file__).parent.parent / "fixtures" / "creek_praxis_v049"
_CAPABILITIES_PATH: Final = "/v1/capabilities"
_PAGE_ID: Final = "praxis-frag-abc"
_MARKDOWN: Final = "# Morning sit\n\nTen minutes, before the phone.\n"


def _read(path: Path) -> dict[str, Any]:
    """One vendored JSON document."""
    document: dict[str, Any] = json.loads(path.read_bytes())
    return document


def _cell(name: str) -> dict[str, Any]:
    """One vendored ``praxis`` example cell."""
    return _read(_SLICE / "examples" / "praxis" / f"{name}.json")


def _handshake(*, praxis: bool = True, minors: tuple[str, ...] | None = None) -> dict[str, Any]:
    """The published 0.49 capability document, optionally without praxis or 0.49."""
    document = _read(_SLICE / "examples" / "capabilities" / "success.json")
    names = [name for name in document["capabilities"] if praxis or name != "praxis"]
    listed = document["supported_contract_minors"] if minors is None else list(minors)
    return document | {"capabilities": names, "supported_contract_minors": listed}


def _listing_with_source(external_id: str | None) -> dict[str, Any]:
    """The published listing, its first page's source naming ``external_id``."""
    listing = _cell("success")
    first, second = listing["pages"]
    source = first["sources"][0] | {"external_id": external_id}
    return listing | {"pages": [first | {"sources": [source]}, second]}


def _page_answer(listing: dict[str, Any] | None = None) -> dict[str, Any]:
    """A page read of the listing's first page."""
    first = (_cell("success") if listing is None else listing)["pages"][0]
    return {"status": "ok", "tier_ceiling": "personal", "page": first, "markdown": _MARKDOWN}


class _Creek:
    """A scripted Creek: a handshake, then one answer for every praxis read."""

    def __init__(
        self,
        body: object = None,
        *,
        status: int = HTTPStatus.OK,
        handshake: Mapping[str, object] | None = None,
    ) -> None:
        """Script the praxis answer and, optionally, the handshake."""
        self.body = _cell("success") if body is None else body
        self.status = status
        self.handshake = _handshake() if handshake is None else handshake
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Record and answer one request."""
        self.requests.append(request)
        if request.url.path == _CAPABILITIES_PATH:
            return httpx.Response(HTTPStatus.OK, json=self.handshake)
        return httpx.Response(self.status, json=self.body)

    def praxis_calls(self) -> list[httpx.Request]:
        """Every request that reached a praxis route."""
        return [r for r in self.requests if r.url.path.startswith("/v1/praxis")]


@pytest_asyncio.fixture
async def serve() -> AsyncGenerator[Callable[[_Creek], None], None]:
    """Make every request's vault an adapter over the given scripted Creek."""

    def _install(creek: _Creek) -> None:
        def _client() -> CreekVaultPipelineClient:
            return HttpCreekVaultClient(
                "https://vault.example.test",
                "praxis-route-key",  # pragma: allowlist secret
                http_client=httpx.AsyncClient(transport=httpx.MockTransport(creek)),
            )

        app.dependency_overrides[get_creek_vault_client] = _client

    yield _install
    app.dependency_overrides.pop(get_creek_vault_client, None)


def _validate(response: Response, path: str) -> None:
    """Hold a live body to the schema the published document declares for it."""
    document = live_document()
    schema = declared_response_schema(document, "get", path, response.status_code)
    response_validator(document, schema).validate(response.json())


async def _entry(db_session: AsyncSession, user_id: int, *, deleted: bool = False) -> int:
    """One journal entry of ``user_id``; its id."""
    entry = JournalEntry(
        sender="user",
        user_id=user_id,
        message="a morning sit",
        deleted_at=datetime.now(UTC) if deleted else None,
    )
    db_session.add(entry)
    await db_session.commit()
    await db_session.refresh(entry)
    assert entry.id is not None
    return entry.id


# --- the listing --------------------------------------------------------------


@pytest.mark.asyncio
async def test_the_listing_carries_every_page_its_derivation_and_the_keyword_count(
    async_client: AsyncClient, db_session: AsyncSession, serve: Callable[[_Creek], None]
) -> None:
    """Both published pages, in Creek's order, each saying who made each judgment."""
    headers, user_id = await signup(async_client, "praxis_list")
    entry_id = await _entry(db_session, user_id)
    creek = _Creek(_listing_with_source(str(entry_id)))
    serve(creek)

    response = await async_client.get(_LIST, headers=headers)

    assert response.status_code == HTTPStatus.OK
    _validate(response, _LIST)
    body = response.json()
    assert body["vault_status"] == "ok"
    assert body["keyword_derived"] == 1
    daily, situational = body["pages"]
    assert daily["praxis_id"] == _PAGE_ID
    assert daily["cadence"] == "Daily"
    assert daily["praxis_type"] == "habit"
    assert daily["derivation"] == {"potential": "model", "cadence": "model"}
    assert daily["sources"] == [{"title": "Morning sit", "journal_entry_id": entry_id}]
    assert situational["derivation"] == {"potential": "keyword", "cadence": "keyword"}
    assert situational["sources"] == [{"title": "Tired", "journal_entry_id": None}]
    (call,) = creek.praxis_calls()
    assert call.headers["X-Creek-Contract-Version"] == "0.49"
    assert call.headers["X-Creek-Tier-Ceiling"] == "personal"


@pytest.mark.parametrize(
    "claimed",
    ["entry-42", "999999", "-1", "٣"],
    ids=["not-a-number", "nobody's", "negative", "non-ascii-digit"],
)
@pytest.mark.asyncio
async def test_a_source_naming_no_entry_of_the_caller_has_no_link(
    async_client: AsyncClient, serve: Callable[[_Creek], None], claimed: str
) -> None:
    """Whatever the vault claims, only the caller's own entry ids become links."""
    headers, _user_id = await signup(async_client, f"praxis_unlinked_{abs(hash(claimed))}")
    serve(_Creek(_listing_with_source(claimed)))

    response = await async_client.get(_LIST, headers=headers)

    assert response.json()["pages"][0]["sources"][0]["journal_entry_id"] is None


@pytest.mark.asyncio
async def test_a_deleted_entry_is_not_linked(
    async_client: AsyncClient, db_session: AsyncSession, serve: Callable[[_Creek], None]
) -> None:
    """An entry the writer deleted is shown by its source title alone."""
    headers, user_id = await signup(async_client, "praxis_deleted")
    entry_id = await _entry(db_session, user_id, deleted=True)
    serve(_Creek(_listing_with_source(str(entry_id))))

    response = await async_client.get(_LIST, headers=headers)

    assert response.json()["pages"][0]["sources"][0]["journal_entry_id"] is None


@pytest.mark.asyncio
async def test_an_empty_listing_is_ok_with_no_pages(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """Nothing admitted is an empty list from a vault that answered, not an absence."""
    headers, _user_id = await signup(async_client, "praxis_empty")
    serve(_Creek(_cell("empty")))

    body = (await async_client.get(_LIST, headers=headers)).json()

    assert body["vault_status"] == "ok"
    assert body["pages"] == []


@pytest.mark.parametrize(
    "handshake",
    [_handshake(praxis=False), _handshake(minors=("0.48", "0.43", "0.22"))],
    ids=["no-praxis-capability", "no-0.49"],
)
@pytest.mark.asyncio
async def test_a_vault_without_the_0_49_reads_needs_an_update_and_is_never_asked(
    async_client: AsyncClient, serve: Callable[[_Creek], None], handshake: dict[str, Any]
) -> None:
    """Below 0.49 or without the capability, the list is absent: ``update_needed``."""
    headers, _user_id = await signup(async_client, f"praxis_old_{len(handshake['capabilities'])}")
    creek = _Creek(handshake=handshake)
    serve(creek)

    body = (await async_client.get(_LIST, headers=headers)).json()

    assert body["vault_status"] == "update_needed"
    assert body["pages"] == []
    assert creek.praxis_calls() == []


@pytest.mark.asyncio
async def test_a_vault_refusing_the_minor_anyway_needs_an_update(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """A handshake that overstated itself answers 409: still ``update_needed``, not an outage."""
    headers, _user_id = await signup(async_client, "praxis_overstated")
    serve(_Creek(_cell("incompatible-version"), status=HTTPStatus.CONFLICT))

    body = (await async_client.get(_LIST, headers=headers)).json()

    assert body["vault_status"] == "update_needed"
    assert body["vault_unreachable"] is False


@pytest.mark.asyncio
async def test_a_vault_answering_503_is_unreachable(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """Creek's own ``503 unavailable`` is the dashboard's outage state."""
    headers, _user_id = await signup(async_client, "praxis_503")
    serve(_Creek(_cell("unavailable-service"), status=HTTPStatus.SERVICE_UNAVAILABLE))

    body = (await async_client.get(_LIST, headers=headers)).json()

    assert body["vault_status"] == "unreachable"
    assert body["vault_unreachable"] is True
    assert body["vault_answered"] is True
    assert body["pages"] == []


@pytest.mark.asyncio
async def test_an_unreachable_handshake_is_unreachable(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """A vault whose handshake does not land is out, and nothing more is asked."""
    headers, _user_id = await signup(async_client, "praxis_down")
    creek = _Creek(handshake={"status": "unavailable"})
    serve(creek)

    body = (await async_client.get(_LIST, headers=headers)).json()

    assert body["vault_status"] == "unreachable"
    assert body["vault_answered"] is False
    assert creek.praxis_calls() == []


def test_the_praxis_reads_are_given_the_whole_request_deadline() -> None:
    """Listing a large vault's pages outlasts the ten-second phase budget (#4210)."""
    assert _PRAXIS_CALL.deadline == _VAULT_TOTAL_DEADLINE_SECONDS


@pytest.mark.asyncio
async def test_an_account_with_no_vault_is_not_connected(async_client: AsyncClient) -> None:
    """The local fallback stands in front of no vault: ``not_connected``, nothing asked."""
    headers, _user_id = await signup(async_client, "praxis_no_vault")
    app.dependency_overrides[get_creek_vault_client] = LocalFallbackCreekVaultClient
    try:
        listing = await async_client.get(_LIST, headers=headers)
        page = await async_client.get(f"{_LIST}/{_PAGE_ID}", headers=headers)
    finally:
        app.dependency_overrides.pop(get_creek_vault_client, None)

    assert listing.json()["vault_status"] == "not_connected"
    assert page.status_code == HTTPStatus.CONFLICT
    assert page.json()["detail"] == "vault_not_connected"


# --- the pages that go with one entry (#4210) -------------------------------------


async def _marked_entry(
    db_session: AsyncSession, user_id: int, title: str, *, tier: str = "personal"
) -> int:
    """An entry the published ``habit`` page called ``title`` was shown beside."""
    entry_id = await _entry(db_session, user_id)
    entry = await db_session.get_one(JournalEntry, entry_id)
    entry.classification = tier
    entry.praxis_shown = [praxis_mark(user_id, "habit", title)]
    await db_session.commit()
    return entry_id


@pytest.mark.asyncio
async def test_an_entry_lists_the_pages_shown_beside_it_and_no_other(
    async_client: AsyncClient, db_session: AsyncSession, serve: Callable[[_Creek], None]
) -> None:
    """The page it was shown comes back with the id that opens it; the rest stay out."""
    headers, user_id = await signup(async_client, "praxis_entry")
    listing = _cell("success")
    entry_id = await _marked_entry(db_session, user_id, listing["pages"][0]["title"])
    serve(_Creek(listing))

    response = await async_client.get(_LIST, params={"entry_id": entry_id}, headers=headers)

    _validate(response, _LIST)
    body = response.json()
    assert body["vault_status"] == "ok"
    assert [page["praxis_id"] for page in body["pages"]] == [_PAGE_ID]
    assert body["keyword_derived"] == 0


@pytest.mark.asyncio
async def test_an_entry_also_lists_the_pages_made_from_it(
    async_client: AsyncClient, db_session: AsyncSession, serve: Callable[[_Creek], None]
) -> None:
    """A page whose source is the entry goes with it, though a renamed one no longer does."""
    headers, user_id = await signup(async_client, "praxis_entry_source")
    entry_id = await _marked_entry(db_session, user_id, "A name the page had before")
    serve(_Creek(_listing_with_source(str(entry_id))))

    response = await async_client.get(_LIST, params={"entry_id": entry_id}, headers=headers)

    assert [page["praxis_id"] for page in response.json()["pages"]] == [_PAGE_ID]


@pytest.mark.parametrize("tier", ["personal", "intimate"], ids=["none-shown", "made-private"])
@pytest.mark.asyncio
async def test_an_entry_with_nothing_to_show_asks_no_vault(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
    tier: str,
) -> None:
    """No page was shown beside it, or it is private now: empty, and nothing is dialled."""
    headers, user_id = await signup(async_client, f"praxis_entry_none_{tier}")
    if tier == "intimate":
        title = _cell("success")["pages"][0]["title"]
        entry_id = await _marked_entry(db_session, user_id, title, tier=tier)
    else:
        entry_id = await _entry(db_session, user_id)
    creek = _Creek()
    serve(creek)

    body = (await async_client.get(_LIST, params={"entry_id": entry_id}, headers=headers)).json()

    assert body["pages"] == []
    assert body["vault_unreachable"] is False
    assert creek.requests == []


@pytest.mark.asyncio
async def test_an_entrys_pages_say_when_the_vault_is_out(
    async_client: AsyncClient, db_session: AsyncSession, serve: Callable[[_Creek], None]
) -> None:
    """An outage is named, so the reader is never told the entry has no pages."""
    headers, user_id = await signup(async_client, "praxis_entry_out")
    entry_id = await _marked_entry(db_session, user_id, "Any page")
    serve(_Creek(_cell("unavailable-service"), status=HTTPStatus.SERVICE_UNAVAILABLE))

    body = (await async_client.get(_LIST, params={"entry_id": entry_id}, headers=headers)).json()

    assert body["vault_unreachable"] is True


@pytest.mark.parametrize("whose", ["another account's", "deleted"])
@pytest.mark.asyncio
async def test_an_entry_that_is_not_the_callers_is_not_found(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
    whose: str,
) -> None:
    """Someone else's entry and a deleted one answer alike, before any vault is dialled."""
    headers, user_id = await signup(async_client, f"praxis_entry_mine_{len(whose)}")
    if whose == "deleted":
        entry_id = await _entry(db_session, user_id, deleted=True)
    else:
        _other, other_id = await signup(async_client, "praxis_entry_theirs")
        entry_id = await _entry(db_session, other_id)
    creek = _Creek()
    serve(creek)

    response = await async_client.get(_LIST, params={"entry_id": entry_id}, headers=headers)

    assert response.status_code == HTTPStatus.NOT_FOUND
    assert response.json()["detail"] == "journal_entry_not_found"
    assert creek.requests == []


@pytest.mark.asyncio
async def test_an_older_pages_sentence_about_its_own_file_is_never_served(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """Creek's published pages open on their stored values; the reader sees neither."""
    headers, _user_id = await signup(async_client, "praxis_plain")
    serve(_Creek())

    pages = (await async_client.get(_LIST, headers=headers)).json()["pages"]

    assert all("as_needed" in page["excerpt"] for page in _cell("success")["pages"])
    assert [page["excerpt"] for page in pages] == ["", ""]


# --- opening one page -----------------------------------------------------------


@pytest.mark.asyncio
async def test_opening_a_page_answers_its_markdown_and_links_the_callers_entry(
    async_client: AsyncClient, db_session: AsyncSession, serve: Callable[[_Creek], None]
) -> None:
    """The page's listing fields and its body, its source linked to the caller's entry."""
    headers, user_id = await signup(async_client, "praxis_open")
    entry_id = await _entry(db_session, user_id)
    creek = _Creek(_page_answer(_listing_with_source(str(entry_id))))
    serve(creek)

    response = await async_client.get(f"{_LIST}/{_PAGE_ID}", headers=headers)

    assert response.status_code == HTTPStatus.OK
    _validate(response, "/vault/praxis/{praxis_id}")
    body = response.json()
    assert body["markdown"] == _MARKDOWN
    assert body["page"]["praxis_id"] == _PAGE_ID
    assert body["page"]["sources"] == [{"title": "Morning sit", "journal_entry_id": entry_id}]
    (call,) = creek.praxis_calls()
    assert call.url.path == f"/v1/praxis/{_PAGE_ID}"


@pytest.mark.asyncio
async def test_a_privacy_refusal_is_not_available_never_gone(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """Creek's ``403 privacy_refused`` is ``404 praxis_not_available``."""
    headers, _user_id = await signup(async_client, "praxis_refused")
    serve(_Creek(_cell("refusal"), status=HTTPStatus.FORBIDDEN))

    response = await async_client.get(f"{_LIST}/{_PAGE_ID}", headers=headers)

    assert response.status_code == HTTPStatus.NOT_FOUND
    assert response.json()["detail"] == "praxis_not_available"


@pytest.mark.asyncio
async def test_an_unavailable_vault_on_open_is_503(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """A ``503`` from Creek is the vault-unreachable state, not a missing page."""
    headers, _user_id = await signup(async_client, "praxis_open_503")
    serve(_Creek(_cell("unavailable-service"), status=HTTPStatus.SERVICE_UNAVAILABLE))

    response = await async_client.get(f"{_LIST}/{_PAGE_ID}", headers=headers)

    assert response.status_code == HTTPStatus.SERVICE_UNAVAILABLE
    assert response.json()["detail"] == "vault_unavailable"


@pytest.mark.asyncio
async def test_opening_on_a_vault_without_0_49_is_409_and_asks_nothing(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """A vault that cannot serve the read is told so locally."""
    headers, _user_id = await signup(async_client, "praxis_open_old")
    creek = _Creek(_page_answer(), handshake=_handshake(praxis=False))
    serve(creek)

    response = await async_client.get(f"{_LIST}/{_PAGE_ID}", headers=headers)

    assert response.status_code == HTTPStatus.CONFLICT
    assert response.json()["detail"] == "praxis_unsupported"
    assert creek.praxis_calls() == []


@pytest.mark.parametrize("raw", ["bad%0Aid", "a%2Fb", "x" * 513])
@pytest.mark.asyncio
async def test_a_malformed_id_is_422_before_any_vault_is_dialled(
    async_client: AsyncClient, serve: Callable[[_Creek], None], raw: str
) -> None:
    """An id the contract could not name never reaches a vault."""
    headers, _user_id = await signup(async_client, f"praxis_bad_{len(raw)}")
    creek = _Creek(_page_answer())
    serve(creek)

    response = await async_client.get(f"{_LIST}/{raw}", headers=headers)

    assert response.status_code in {HTTPStatus.UNPROCESSABLE_ENTITY, HTTPStatus.NOT_FOUND}
    assert creek.praxis_calls() == []
