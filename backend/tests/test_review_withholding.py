"""A mirrored review stops holding a page's words once that page may not be sent (#3060, #3059).

Masking a folded passage happens when a review is *sent*
(:mod:`services.folded_quote_privacy`), so a review already in the vault kept
the passage after its source page became Intimate. These tests drive the real
routes against a vault that remembers what it holds, and pin that:

* the change itself replaces each such copy, through quotes of quotes and
  letter quotes, with or without standing corpus consent;
* a copy it cannot replace is owed durably, in the commit of the tier, is never
  reported gone, and is withdrawn by the background sweep;
* a copy in a vault since left, or one no record places, stays owed;
* nothing else is touched: a review quoting another page, a page's own time of
  editing, a deletion already asked for;
* the one-time backfill (``d7e1a4c92b36``) replaces a copy made before all this.
"""

from __future__ import annotations

import asyncio
import importlib.util
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, datetime
from http import HTTPStatus
from pathlib import Path
from typing import cast

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from httpx import AsyncClient
from sqlalchemy import Connection, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, delete, select

from dependencies.creek_vault import get_creek_vault_client, resolved_vault_destination
from domain.creek_vault import (
    CreekCapability,
    CreekVaultClient,
    CreekVaultPipelineClient,
    CreekVaultUnavailableError,
    VaultIngestRequest,
    VaultIngestResult,
    VaultJournalWithdrawResult,
)
from main import app
from models.journal_entry import EntryStatus, JournalClassification, JournalEntry, JournalTag
from models.journal_withdrawal_obligation import (
    JournalWithdrawalObligation,
    JournalWithdrawalState,
)
from models.promoted_quote import PromotedQuote
from services import review_withholding
from services.account_egress_barrier import hold_account
from services.corpus_consent import set_consent
from services.corpus_ingest import INGEST_SOURCE
from services.creek_vault_voice_drafts import (
    JournalRetrySchedule,
    resume_voice_draft_retractions,
)
from services.folded_quote_privacy import QUOTE_SOURCE_RESTRICTED
from services.journal_vault_resend import ResendBackoff, resend_owed_journal_entries
from services.journal_vault_write import wait_for_deferred_journal_writes
from services.journal_withdrawal_obligation import record_obligation
from services.user_vault_config import store_vault_config
from tests.support.lineage_canaries import (
    LETTER_LINE,
    folded_blockquote,
    seed_letter_note,
    seed_letter_quote,
)
from tests.test_journal_vault_write import SequencedVaultClient

_PASSWORD = "secret12345"  # pragma: allowlist secret
_KEY = "withholding-vault-key-0123456789"  # pragma: allowlist secret
_VAULT_A = "https://vault-a.example.com"
_VAULT_B = "https://vault-b.example.com"
_PASSAGE = "The heron stood where the ice had been."
_SOURCE_BODY = f"Up before the kettle. {_PASSAGE} Home by nine."
_PROSE = "This week I kept going back to the river."
_T0 = datetime(2026, 12, 30, 12, 0, tzinfo=UTC)
_LONG_AGO = datetime(2026, 11, 2, 8, 0, tzinfo=UTC)
_WITHHOLD = JournalWithdrawalState.PENDING_WITHHOLD
_CONFIRMED = JournalWithdrawalState.CONFIRMED


class _RememberingVault(SequencedVaultClient):
    """A vault that keeps the last body each entry sent it, and can be told to refuse."""

    def __init__(self) -> None:
        """Hold nothing, accept everything."""
        super().__init__(
            capabilities=frozenset({CreekCapability.JOURNAL, CreekCapability.JOURNAL_WITHDRAW})
        )
        self.copies: dict[int, str] = {}
        self.refuses_writes = False
        self.answers = asyncio.Event()
        self.answers.set()

    async def ingest(self, request: VaultIngestRequest, /) -> VaultIngestResult:
        """Record the dial, then keep the body or refuse it, once allowed to answer."""
        self.ingest_calls.append(request)
        await self.answers.wait()
        if self.refuses_writes:
            raise CreekVaultUnavailableError("creek vault call failed: creek.journal")
        self.copies[request.entry_id] = request.body
        return VaultIngestResult(stored=True, vault_ref=f"frag-{request.entry_id}")

    async def withdraw_journal_entry(
        self, entry_id: int, revision: int, /
    ) -> VaultJournalWithdrawResult:
        """Forget the entry's copy, unless told to fail."""
        answer = await super().withdraw_journal_entry(entry_id, revision)
        self.copies.pop(entry_id, None)
        return answer

    def holders_of(self, words: str) -> list[int]:
        """The entries whose copy here still carries ``words``."""
        return sorted(entry_id for entry_id, body in self.copies.items() if words in body)


@dataclass
class _Writer:
    """One signed-up account with a vault connected."""

    client: AsyncClient
    session: AsyncSession
    headers: dict[str, str]
    user_id: int

    async def page(self, message: str, *, review: bool = False) -> int:
        """Write a Personal page through the real route, mirrored; a review if asked."""
        payload = {"message": message, "classification": "personal"}
        if review:
            payload["tag"] = JournalTag.HIERARCHICAL_REFLECTION.value
        response = await self.client.post("/journal/", json=payload, headers=self.headers)
        assert response.status_code == HTTPStatus.CREATED, response.text
        return int(response.json()["id"])

    async def quote(self, source_id: int, body: str, words: str, into: int) -> int:
        """Promote ``words`` of ``source_id`` and fold them into ``into``."""
        start = body.index(words)
        promoted = await self.client.post(
            f"/journal/{source_id}/promote",
            json={"anchor_start": start, "anchor_end": start + len(words)},
            headers=self.headers,
        )
        assert promoted.status_code == HTTPStatus.CREATED, promoted.text
        quote_id = int(promoted.json()["id"])
        folded = await self.client.patch(
            f"/promotions/{quote_id}", json={"included_in_entry_id": into}, headers=self.headers
        )
        assert folded.status_code == HTTPStatus.OK, folded.text
        return quote_id

    async def set_tier(self, entry_id: int, tier: str) -> tuple[int, object]:
        """Choose a tier through the real route; the status and any detail."""
        response = await self.client.patch(
            f"/journal/{entry_id}", json={"classification": tier}, headers=self.headers
        )
        return response.status_code, response.json().get("detail")

    async def pending_copy(self, entry_id: int) -> str | None:
        """Where opening the page says a copy of its words may remain."""
        response = await self.client.get(f"/journal/{entry_id}", headers=self.headers)
        assert response.status_code == HTTPStatus.OK, response.text
        where: str | None = response.json()["pending_copy"]
        return where

    async def row(self, entry_id: int) -> JournalEntry:
        """The entry as the database has it now."""
        result = await self.session.execute(
            select(JournalEntry)
            .where(col(JournalEntry.id) == entry_id)
            .execution_options(populate_existing=True)
        )
        entry = result.scalar_one()
        await self.session.commit()
        return entry

    async def owed(self, entry_id: int) -> str | None:
        """The state of the entry's obligation, or ``None`` when it has none."""
        result = await self.session.execute(
            select(JournalWithdrawalObligation.state).where(
                col(JournalWithdrawalObligation.journal_entry_id) == entry_id
            )
        )
        state = result.scalars().first()
        await self.session.commit()
        return state

    async def consent(self) -> None:
        """Grant standing journal consent, which the background re-send asks for."""
        await set_consent(self.session, user_id=self.user_id, source=INGEST_SOURCE, granted=True)
        await self.session.commit()

    async def connect(self, url: str) -> None:
        """Connect (or replace) the account's vault."""
        await store_vault_config(self.session, self.user_id, vault_url=url, api_key=_KEY)
        await self.session.commit()


@pytest.fixture
def vault() -> Iterator[_RememberingVault]:
    """The vault every request in the test dials."""
    double = _RememberingVault()
    app.dependency_overrides[get_creek_vault_client] = lambda: double
    yield double
    app.dependency_overrides.pop(get_creek_vault_client, None)


async def _writer(client: AsyncClient, session: AsyncSession, name: str) -> _Writer:
    """Sign up ``name`` and connect vault A."""
    response = await client.post(
        "/auth/signup", json={"email": f"{name}@example.com", "password": _PASSWORD}
    )
    assert response.status_code == HTTPStatus.OK
    payload = response.json()
    writer = _Writer(
        client,
        session,
        {"Authorization": f"Bearer {payload['token']}"},
        int(payload["user_id"]),
    )
    await writer.connect(_VAULT_A)
    return writer


def _factory(session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """A session factory on the test's own engine."""
    return async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)


async def _sweep(session: AsyncSession, vault: _RememberingVault) -> None:
    """One pass of the withdrawal sweep, as a fresh process runs it."""

    async def _client(_session: AsyncSession, _user_id: int) -> CreekVaultPipelineClient:
        # It answers every call the sweep makes of a page and nothing else.
        return cast("CreekVaultPipelineClient", vault)

    await resume_voice_draft_retractions(
        _factory(session),
        _client,
        resolved_vault_destination,
        now=_T0,
        journal_retries=JournalRetrySchedule(),
    )


async def _resend(session: AsyncSession, vault: _RememberingVault) -> None:
    """One pass of the background re-send, with no wait left over from another test."""

    async def _client(_session: AsyncSession, _user_id: int) -> CreekVaultClient:
        return vault

    await resend_owed_journal_entries(_factory(session), _client, backoff=ResendBackoff())


def _review_body(words: str) -> str:
    """A review's prose with ``words`` spliced in as the client splices a quote."""
    return f"{_PROSE}\n\n{folded_blockquote(words)}"


async def _page_and_review(writer: _Writer) -> tuple[int, int]:
    """A mirrored Personal page and a mirrored review that quotes it."""
    source_id = await writer.page(_SOURCE_BODY)
    review_id = await writer.page(_review_body(_PASSAGE), review=True)
    await writer.quote(source_id, _SOURCE_BODY, _PASSAGE, review_id)
    return source_id, review_id


# --- the change itself ---------------------------------------------------------


@pytest.mark.asyncio
async def test_making_a_page_intimate_replaces_the_review_copies_that_quote_it(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """A week's review and the stage review quoting that week both lose the words, at once.

    No standing corpus consent: the background re-send would never have done it.
    """
    writer = await _writer(async_client, db_session, "withhold_now")
    source_id, week_id = await _page_and_review(writer)
    stage_id = await writer.page(_review_body(_PASSAGE), review=True)
    await writer.quote(week_id, _review_body(_PASSAGE), _PASSAGE, stage_id)
    assert vault.holders_of(_PASSAGE) == [source_id, week_id, stage_id]

    assert await writer.set_tier(source_id, "intimate") == (HTTPStatus.OK, None)

    assert vault.holders_of(_PASSAGE) == []
    assert vault.holders_of(_PROSE) == [week_id, stage_id]
    assert [await writer.owed(week_id), await writer.owed(stage_id)] == [_CONFIRMED, _CONFIRMED]
    assert _PASSAGE in (await writer.row(week_id)).message


@pytest.mark.asyncio
async def test_a_review_quoting_the_pages_letter_is_replaced_too(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """A letter answers to the page it was written on, so its folded words go with that page."""
    writer = await _writer(async_client, db_session, "withhold_letter")
    source_id = await writer.page(_SOURCE_BODY)
    review_id = await writer.page(_review_body(LETTER_LINE), review=True)
    note = await seed_letter_note(
        db_session, user_id=writer.user_id, entry=await writer.row(source_id)
    )
    await seed_letter_quote(
        db_session, user_id=writer.user_id, note=note, included_in_entry_id=review_id
    )
    assert vault.holders_of(LETTER_LINE) == [review_id]

    assert await writer.set_tier(source_id, "intimate") == (HTTPStatus.OK, None)

    assert vault.holders_of(LETTER_LINE) == []
    assert vault.holders_of(_PROSE) == [review_id]


@pytest.mark.asyncio
async def test_only_the_reviews_that_quote_the_page_are_sent_again(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """A review of another page is left alone, and being re-sent is not being edited."""
    writer = await _writer(async_client, db_session, "withhold_only")
    source_id, review_id = await _page_and_review(writer)
    other_words = "Bread rose twice."
    other_id = await writer.page(other_words)
    other_review = await writer.page(_review_body(other_words), review=True)
    await writer.quote(other_id, other_words, other_words, other_review)
    untouched = (await writer.row(other_review)).content_version
    vault.ingest_calls.clear()

    assert await writer.set_tier(source_id, "intimate") == (HTTPStatus.OK, None)

    assert [call.entry_id for call in vault.ingest_calls] == [review_id]
    assert (await writer.row(other_review)).content_version == untouched
    assert await writer.owed(other_review) is None


@pytest.mark.asyncio
async def test_choosing_intimate_again_sends_nothing_once_the_copies_are_replaced(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """The second choice of the same tier owes nothing new."""
    writer = await _writer(async_client, db_session, "withhold_again")
    source_id, _review_id = await _page_and_review(writer)
    assert await writer.set_tier(source_id, "intimate") == (HTTPStatus.OK, None)
    vault.ingest_calls.clear()

    assert await writer.set_tier(source_id, "intimate") == (HTTPStatus.OK, None)

    assert vault.ingest_calls == []


@pytest.mark.asyncio
async def test_a_page_made_personal_again_lets_the_review_catch_up(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """The passage may go where the review goes again, so the masked copy is stale, not owed."""
    writer = await _writer(async_client, db_session, "withhold_undo")
    await writer.consent()
    source_id, review_id = await _page_and_review(writer)
    assert await writer.set_tier(source_id, "intimate") == (HTTPStatus.OK, None)
    assert review_id not in vault.holders_of(_PASSAGE)

    assert await writer.set_tier(source_id, "personal") == (HTTPStatus.OK, None)
    assert await writer.owed(review_id) == _CONFIRMED
    await _resend(db_session, vault)

    assert review_id in vault.holders_of(_PASSAGE)


# --- a copy the change could not replace ---------------------------------------


@pytest.mark.asyncio
async def test_a_copy_that_could_not_be_replaced_is_owed_and_the_sweep_withdraws_it(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """Not a 200 while the vault still holds the words; then gone, without consent."""
    writer = await _writer(async_client, db_session, "withhold_later")
    source_id, review_id = await _page_and_review(writer)
    vault.refuses_writes = True

    answer = await writer.set_tier(source_id, "intimate")

    assert answer == (HTTPStatus.SERVICE_UNAVAILABLE, "vault_withdrawal_pending")
    assert (await writer.row(source_id)).classification == JournalClassification.INTIMATE
    assert await writer.owed(review_id) == _WITHHOLD
    assert vault.holders_of(_PASSAGE) == [review_id]

    await _sweep(db_session, vault)
    assert vault.holders_of(_PASSAGE) == []
    assert await writer.owed(review_id) == _CONFIRMED
    assert (await writer.row(review_id)).deleted_at is None

    vault.refuses_writes = False
    await _resend(db_session, vault)
    assert review_id not in vault.copies, "an account without consent was sent to"
    await writer.consent()
    await _resend(db_session, vault)
    assert _PROSE in vault.copies[review_id]
    assert vault.holders_of(_PASSAGE) == []


@pytest.mark.asyncio
async def test_choosing_intimate_again_retries_a_copy_still_owed(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """The retry the page offers reaches the review's copy as well as the page's."""
    writer = await _writer(async_client, db_session, "withhold_retry")
    source_id, review_id = await _page_and_review(writer)
    vault.refuses_writes = True
    status, _detail = await writer.set_tier(source_id, "intimate")
    assert status == HTTPStatus.SERVICE_UNAVAILABLE
    vault.refuses_writes = False

    assert await writer.set_tier(source_id, "intimate") == (HTTPStatus.OK, None)

    assert vault.holders_of(_PASSAGE) == []
    assert await writer.owed(review_id) == _CONFIRMED


@pytest.mark.asyncio
async def test_a_replacement_the_request_did_not_wait_out_still_settles_the_debt(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    vault: _RememberingVault,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A slow vault: the choice answers pending, and the send it left running finishes the job."""
    async with concurrent_session_factory() as session:
        writer = await _writer(concurrent_async_client, session, "withhold_slow")
        source_id, review_id = await _page_and_review(writer)
        monkeypatch.setattr(review_withholding, "JOURNAL_FOREGROUND_REPLICATION_SECONDS", 0.05)
        vault.answers.clear()

        answer = await writer.set_tier(source_id, "intimate")
        assert answer == (HTTPStatus.SERVICE_UNAVAILABLE, "vault_withdrawal_pending")
        assert await writer.owed(review_id) == _WITHHOLD

        vault.answers.set()
        await wait_for_deferred_journal_writes()

        assert vault.holders_of(_PASSAGE) == []
        assert vault.holders_of(_PROSE) == [review_id]
        assert await writer.owed(review_id) == _CONFIRMED


@pytest.mark.asyncio
async def test_what_is_owed_is_committed_with_the_tier(
    async_client: AsyncClient,
    db_session: AsyncSession,
    vault: _RememberingVault,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The process dies before its first dial: the tier and the debt are both there."""
    writer = await _writer(async_client, db_session, "withhold_crash")
    source_id, review_id = await _page_and_review(writer)

    async def _die(*_args: object, **_kwargs: object) -> bool:
        raise SystemError("the process ended here")

    monkeypatch.setattr("routers.journal.withdraw_owed_copies", _die)
    status, _detail = await writer.set_tier(source_id, "intimate")

    assert status == HTTPStatus.INTERNAL_SERVER_ERROR

    assert (await writer.row(source_id)).classification == JournalClassification.INTIMATE
    assert await writer.owed(review_id) == _WITHHOLD
    await _sweep(db_session, vault)
    assert vault.holders_of(_PASSAGE) == []


@pytest.mark.asyncio
async def test_a_debt_outlives_the_quote_that_caused_it(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """Letting go of the quote afterwards does not forget the copy already in the vault."""
    writer = await _writer(async_client, db_session, "withhold_unquoted")
    source_id, review_id = await _page_and_review(writer)
    vault.refuses_writes = True
    await writer.set_tier(source_id, "intimate")
    await db_session.execute(
        delete(PromotedQuote).where(col(PromotedQuote.user_id) == writer.user_id)
    )
    await db_session.commit()

    await _sweep(db_session, vault)

    assert vault.holders_of(_PASSAGE) == []
    assert await writer.owed(review_id) == _CONFIRMED


@pytest.mark.asyncio
async def test_a_copy_in_a_vault_since_left_waits_for_that_vault(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """Another vault is never asked about it, and never answers for it."""
    writer = await _writer(async_client, db_session, "withhold_former")
    source_id, review_id = await _page_and_review(writer)
    await writer.connect(_VAULT_B)
    other = _RememberingVault()
    app.dependency_overrides[get_creek_vault_client] = lambda: other

    answer = await writer.set_tier(source_id, "intimate")
    await _sweep(db_session, other)

    assert answer == (HTTPStatus.SERVICE_UNAVAILABLE, "vault_withdrawal_previous_vault")
    assert other.ingest_calls == []
    assert other.withdraw_calls == []
    assert await writer.owed(review_id) == _WITHHOLD

    await writer.connect(_VAULT_A)
    await _sweep(db_session, vault)
    assert vault.holders_of(_PASSAGE) == []
    assert await writer.owed(review_id) == _CONFIRMED


@pytest.mark.asyncio
async def test_only_the_reviews_copy_is_in_the_vault_since_left(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """The page itself was never mirrored: the answer still names where the review's copy is."""
    writer = await _writer(async_client, db_session, "withhold_former_review")
    source_id, review_id = await _page_and_review(writer)
    source = await writer.row(source_id)
    source.vault_ref = source.vault_destination = None
    db_session.add(source)
    await db_session.commit()
    await writer.connect(_VAULT_B)

    answer = await writer.set_tier(source_id, "intimate")

    assert answer == (HTTPStatus.SERVICE_UNAVAILABLE, "vault_withdrawal_previous_vault")
    assert vault.holders_of(_PASSAGE) == [source_id, review_id]


@pytest.mark.asyncio
async def test_a_review_erased_here_still_answers_for_the_copy_it_left(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """Its copy is in a vault since left, words and all, and so the change says where."""
    writer = await _writer(async_client, db_session, "withhold_erased")
    source_id, review_id = await _page_and_review(writer)
    await writer.connect(_VAULT_B)
    other = _RememberingVault()
    app.dependency_overrides[get_creek_vault_client] = lambda: other
    erased = await async_client.post(f"/journal/{review_id}/erase-locally", headers=writer.headers)
    assert erased.json()["remote_copy"] == "unconfirmed"
    assert await writer.owed(review_id) == JournalWithdrawalState.UNCONFIRMED
    # The page itself is only in the vault connected now, and leaves it.
    source = await writer.row(source_id)
    source.vault_destination = await resolved_vault_destination(db_session, writer.user_id)
    db_session.add(source)
    await db_session.commit()

    answer = await writer.set_tier(source_id, "intimate")

    assert answer == (HTTPStatus.SERVICE_UNAVAILABLE, "vault_withdrawal_previous_vault")
    assert other.withdraw_calls == [source_id]
    assert review_id in vault.holders_of(_PASSAGE)
    assert await writer.owed(review_id) == JournalWithdrawalState.UNCONFIRMED


@pytest.mark.asyncio
async def test_a_copy_no_record_places_is_masked_here_but_never_called_gone(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """It predates destination binding: some earlier vault may hold it too (#3095).

    Once the connected vault holds the masked text, the sweep stops asking it
    to withdraw what it was just sent.
    """
    writer = await _writer(async_client, db_session, "withhold_unbound")
    source_id, review_id = await _page_and_review(writer)
    review = await writer.row(review_id)
    review.vault_destination = None
    db_session.add(review)
    await db_session.commit()

    answer = await writer.set_tier(source_id, "intimate")
    await _sweep(db_session, vault)

    assert answer == (HTTPStatus.SERVICE_UNAVAILABLE, "vault_withdrawal_unrecorded_vault")
    assert vault.holders_of(_PASSAGE) == []
    assert _PROSE in vault.copies[review_id]
    assert await writer.owed(review_id) == _WITHHOLD


@pytest.mark.asyncio
async def test_a_struggling_vault_is_not_asked_for_every_review(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """The first refusal ends the attempt; every review stays owed for the sweep."""
    writer = await _writer(async_client, db_session, "withhold_many")
    source_id, first = await _page_and_review(writer)
    second = await writer.page(_review_body(_PASSAGE), review=True)
    await writer.quote(source_id, _SOURCE_BODY, _PASSAGE, second)
    vault.ingest_calls.clear()
    vault.refuses_writes = True

    status, _detail = await writer.set_tier(source_id, "intimate")

    assert status == HTTPStatus.SERVICE_UNAVAILABLE
    assert len(vault.ingest_calls) == 1
    await _sweep(db_session, vault)
    assert vault.holders_of(_PASSAGE) == []
    assert [await writer.owed(first), await writer.owed(second)] == [_CONFIRMED, _CONFIRMED]


# --- what a debt must not disturb ----------------------------------------------


@pytest.mark.asyncio
async def test_a_deletion_already_asked_for_is_not_replaced_by_a_lesser_debt(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """The review's whole copy is owed already, and the words are there until it goes."""
    writer = await _writer(async_client, db_session, "withhold_going")
    source_id, review_id = await _page_and_review(writer)
    await record_obligation(
        db_session,
        user_id=writer.user_id,
        entry_id=review_id,
        state=JournalWithdrawalState.PENDING_DELETE,
        destination=(await writer.row(review_id)).vault_destination,
    )
    await db_session.commit()
    vault.ingest_calls.clear()

    answer = await writer.set_tier(source_id, "intimate")

    assert answer == (HTTPStatus.SERVICE_UNAVAILABLE, "vault_withdrawal_pending")
    assert vault.ingest_calls == []
    assert await writer.owed(review_id) == JournalWithdrawalState.PENDING_DELETE
    await _sweep(db_session, vault)
    assert await writer.set_tier(source_id, "intimate") == (HTTPStatus.OK, None)
    assert vault.copies == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("leaving", ["deleted", "intimate"])
async def test_a_review_that_leaves_while_owing_takes_its_debt_with_it(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault, leaving: str
) -> None:
    """Its whole copy is withdrawn, so the lesser debt is met too, and nothing is asked twice."""
    writer = await _writer(async_client, db_session, f"withhold_{leaving}")
    source_id, review_id = await _page_and_review(writer)
    vault.refuses_writes = True
    await writer.set_tier(source_id, "intimate")
    assert await writer.owed(review_id) == _WITHHOLD

    if leaving == "deleted":
        gone = await async_client.delete(f"/journal/{review_id}", headers=writer.headers)
        assert gone.status_code == HTTPStatus.NO_CONTENT
    else:
        assert await writer.set_tier(review_id, "intimate") == (HTTPStatus.OK, None)
    vault.withdraw_calls.clear()
    await _sweep(db_session, vault)

    assert vault.copies == {}
    assert vault.withdraw_calls == []
    assert await writer.owed(review_id) == _CONFIRMED
    assert await writer.set_tier(source_id, "intimate") == (HTTPStatus.OK, None)


@pytest.mark.asyncio
async def test_a_review_never_mirrored_owes_nothing(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """No vault was ever offered it, so no vault has to give it up."""
    writer = await _writer(async_client, db_session, "withhold_unmirrored")
    source_id = await writer.page(_SOURCE_BODY)
    review = JournalEntry(
        user_id=writer.user_id,
        message=_review_body(_PASSAGE),
        sender="user",
        status=EntryStatus.FINISHED,
        tag=JournalTag.HIERARCHICAL_REFLECTION,
        updated_at=_LONG_AGO,
    )
    db_session.add(review)
    await db_session.commit()
    review_id = int(review.id or 0)
    await writer.quote(source_id, _SOURCE_BODY, _PASSAGE, review_id)

    assert await writer.set_tier(source_id, "intimate") == (HTTPStatus.OK, None)

    assert await writer.owed(review_id) is None
    assert review_id not in vault.copies
    stored = await writer.row(review_id)
    assert stored.updated_at.replace(tzinfo=UTC) == _LONG_AGO


@pytest.mark.asyncio
async def test_a_page_that_quotes_itself_does_not_wait_on_itself(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """A review folded into itself is withdrawn as the page it is, not re-sent as a review."""
    writer = await _writer(async_client, db_session, "withhold_self")
    review_id = await writer.page(_PASSAGE, review=True)
    await writer.quote(review_id, _PASSAGE, _PASSAGE, review_id)

    answer = await asyncio.wait_for(writer.set_tier(review_id, "intimate"), timeout=10)

    assert answer == (HTTPStatus.OK, None)
    assert vault.copies == {}


@pytest.mark.asyncio
async def test_a_fold_waits_for_a_change_of_tier_under_way(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    vault: _RememberingVault,
) -> None:
    """A quote cannot be folded between the check of its source and that source going Intimate.

    Folded unordered, it would be missed by the change and never owed.
    """
    async with concurrent_session_factory() as session:
        writer = await _writer(concurrent_async_client, session, "withhold_fold_race")
        source_id = await writer.page(_SOURCE_BODY)
        review_id = await writer.page(_PROSE, review=True)
        quote_id = await writer.quote(source_id, _SOURCE_BODY, _PASSAGE, review_id)
        await writer.client.patch(
            f"/promotions/{quote_id}", json={"included_in_entry_id": None}, headers=writer.headers
        )
        async with hold_account(session, writer.user_id):
            folding = asyncio.create_task(
                writer.client.patch(
                    f"/promotions/{quote_id}",
                    json={"included_in_entry_id": review_id},
                    headers=writer.headers,
                )
            )
            done, _waiting = await asyncio.wait({folding}, timeout=0.2)
            assert not done, "the fold did not wait for the account"
            source = await writer.row(source_id)
            source.classification = JournalClassification.INTIMATE
            session.add(source)
            await session.commit()
        refused = await folding
    assert refused.status_code == HTTPStatus.CONFLICT
    assert refused.json()["detail"] == QUOTE_SOURCE_RESTRICTED
    assert vault.holders_of(_PROSE) == [review_id]


# --- opening the page again ----------------------------------------------------


@pytest.mark.asyncio
async def test_opening_the_page_says_a_reviews_copy_is_still_owed_until_it_is_gone(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """The 503 is answered once; the page goes on saying it for as long as it is true."""
    writer = await _writer(async_client, db_session, "withhold_reopened")
    source_id, review_id = await _page_and_review(writer)
    assert await writer.pending_copy(source_id) is None, "a Personal page's copy is meant to be"
    vault.refuses_writes = True
    await writer.set_tier(source_id, "intimate")

    assert await writer.pending_copy(source_id) == "connected_vault"
    assert await writer.pending_copy(review_id) is None

    await _sweep(db_session, vault)
    assert vault.holders_of(_PASSAGE) == []
    assert await writer.pending_copy(source_id) is None


@pytest.mark.asyncio
async def test_opening_the_page_says_its_own_copy_is_still_owed_until_it_is_gone(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    writer = await _writer(async_client, db_session, "own_copy_reopened")
    page_id = await writer.page(_SOURCE_BODY)
    vault.withdraw_error = CreekVaultUnavailableError("creek vault call failed")
    status, _detail = await writer.set_tier(page_id, "intimate")
    assert status == HTTPStatus.SERVICE_UNAVAILABLE

    assert await writer.pending_copy(page_id) == "connected_vault"
    await writer.connect(_VAULT_B)
    assert await writer.pending_copy(page_id) == "previous_vault"
    await writer.connect(_VAULT_A)

    vault.withdraw_error = None
    await _sweep(db_session, vault)
    assert vault.holders_of(_PASSAGE) == []
    assert await writer.pending_copy(page_id) is None


@pytest.mark.asyncio
async def test_opening_an_intimate_page_no_vault_ever_held_says_nothing_is_owed(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    writer = await _writer(async_client, db_session, "never_mirrored")
    response = await async_client.post(
        "/journal/",
        json={"message": _SOURCE_BODY, "classification": "intimate"},
        headers=writer.headers,
    )
    assert response.status_code == HTTPStatus.CREATED

    assert await writer.pending_copy(int(response.json()["id"])) is None
    assert vault.copies == {}


# --- reviews mirrored before the fix -------------------------------------------


async def _left_by_the_old_build(writer: _Writer) -> tuple[int, int]:
    """A page made Intimate with nothing owed, as the build before the fix left it."""
    source_id, review_id = await _page_and_review(writer)
    await writer.session.execute(
        update(JournalEntry)
        .where(col(JournalEntry.id) == source_id)
        .values(classification=JournalClassification.INTIMATE)
    )
    await writer.session.commit()
    return source_id, review_id


async def _run_the_backfill(session: AsyncSession) -> None:
    """The one-time migration's own ``upgrade``, on the test's database."""
    path = Path(__file__).parents[1] / "migrations/versions/d7e1a4c92b36_owe_old_review_copies.py"
    spec = importlib.util.spec_from_file_location("owe_old_review_copies", path)
    assert spec is not None
    assert spec.loader is not None
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)

    def _upgrade(connection: Connection) -> None:
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()

    await (await session.connection()).run_sync(_upgrade)
    await session.commit()


@pytest.mark.asyncio
async def test_the_backfill_replaces_an_old_copy_and_leaves_one_it_could_not_replace(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """The review stays as written, and a copy without the words takes the old one's place."""
    writer = await _writer(async_client, db_session, "withhold_backfill")
    await writer.consent()
    _, review_id = await _left_by_the_old_build(writer)
    unasked = await _writer(async_client, db_session, "withhold_backfill_unasked")
    _, left_id = await _left_by_the_old_build(unasked)
    written = (await writer.row(review_id)).message
    assert {review_id, left_id} <= set(vault.holders_of(_PASSAGE))

    await _run_the_backfill(db_session)
    await _sweep(db_session, vault)
    await _resend(db_session, vault)

    assert _PASSAGE not in vault.copies[review_id]
    assert _PROSE in vault.copies[review_id]
    assert await writer.owed(review_id) == _CONFIRMED
    review = await writer.row(review_id)
    assert (review.message, review.deleted_at) == (written, None)
    assert _PASSAGE in vault.copies[left_id]
    assert await unasked.owed(left_id) is None
