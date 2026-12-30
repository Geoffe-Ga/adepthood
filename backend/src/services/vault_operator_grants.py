"""Operator access to a writer's vault: consent first, a reason, the owner told (#3887).

The one sanctioned way for anyone at Adepthood to read a writer's vault content
is a time-boxed, read-only **operator grant** (epic #3885; Creek contract 0.54,
which audits every read under one with its reason). Its lifecycle:

* **The owner gives it** ("Let support look at my Corpus", 2, 8 or 24 hours):
  requested and opened at once, reason ``owner_requested_support``.
* **An operator asks for it** (the admin route), with a reason from the closed
  set and a note. It is *pending*: the owner is told at once, in the app and by
  email, and it opens when they approve or 24 hours after the request,
  whichever is first -- unless they decline, which ends it.
  ``security_incident`` opens at once, and the owner is still told at once.
* **It ends** at its end time, or when the owner presses "Stop now" (revoked).

**Told before, or at the moment, it opens.** Every request and every opening
writes the owner's in-app notice in the *same transaction* as the event, and
:func:`_open` is the only code that writes an ``opened`` event. The email
follows the commit and is never the only notice. There is no option to open a
grant quietly.

**Append-only and content-free.** The lifecycle is a sequence of
``vaultoperatorgrantevent`` rows the database will not let the app rewrite;
state is folded from them (:func:`fold`). The note is the only free text: it is
stored encrypted, returned to the owner verbatim, and never logged, emailed or
put in an event.

**The token.** While a grant is open, an operator can mint the Creek operator
grant token (:func:`mint_operator_token`): ``client_id`` ``operator-grant:<id>``,
the ``reason`` claim, ``scope`` exactly ``vault:read``, expiring no later than
the grant's end and at most 24 hours after issue. The vault asks
:func:`operator_token_status` on every call, so a stop or an end lands at once.
"""

from __future__ import annotations

import enum
import logging
import os
import secrets
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from typing import Final

import jwt
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import OWNER_ENV_VAR
from domain.creek_vault import resolve_vault_owner
from domain.dates import ensure_aware
from domain.vault_access_log import OPERATOR_GRANT_CONSUMER_PREFIX, VaultOperatorReason
from models.user import User
from models.vault_operator_grant import (
    GrantEventKind,
    VaultOperatorGrantEvent,
    VaultOperatorGrantNote,
    VaultOperatorGrantNotice,
)
from services.email import EmailDeliveryError, EmailMessagePayload, EmailSender
from services.oauth_authorization import account_may_authorize
from services.oauth_signing_keys import SIGNING_ALGORITHM
from services.oauth_tokens import (
    ACCESS_JWT_TYPE,
    AgentTokenClaims,
    Signer,
    TokenStatus,
    agent_subject,
    agent_token_active,
)
from services.user_vault_config import has_vault_config
from services.vault_access_due import VAULT_CONTACTS

logger = logging.getLogger(__name__)

#: The lengths a grant may run for, in hours.
GRANT_HOURS: Final = frozenset({2, 8, 24})

#: How long an operator's request waits for the owner before it opens.
OPERATOR_REQUEST_DELAY: Final = timedelta(hours=24)

#: The longest a Creek operator-grant token may live (``MAX_OPERATOR_GRANT_SECONDS``).
MAX_TOKEN_LIFETIME: Final = timedelta(hours=24)

#: The one scope a grant token carries.
GRANT_SCOPE: Final = "vault:read"

#: The most a note may hold.
NOTE_MAX_LENGTH: Final = 2000

_GRANT_ID_PREFIX: Final = "g_"
_GRANT_ID_BYTES: Final = 16
#: A token's ``iat`` truncates to the second; a grant opened inside that second covers it.
_IAT_LAST_INSTANT: Final = timedelta(seconds=1) - timedelta(microseconds=1)

_EVENT_LOG: Final = "vault_operator_grant_event"
_EMAIL_FAILED: Final = "vault_operator_grant_email_failed"
_OPERATOR_STATUS_EVENT: Final = "vault_operator_grant_token_status"

_FINAL_EVENTS: Final = frozenset(
    {GrantEventKind.ENDED, GrantEventKind.DECLINED, GrantEventKind.REVOKED}
)


class GrantState(enum.StrEnum):
    """Where a grant stands."""

    PENDING = "pending"
    OPEN = "open"
    ENDED = "ended"
    DECLINED = "declined"
    REVOKED = "revoked"


class GrantRefusal(enum.StrEnum):
    """Why a lifecycle step was refused: closed tokens a route maps onto a status."""

    NO_VAULT = "no_vault"
    ALREADY_ACTIVE = "grant_already_active"
    NOT_PENDING = "grant_not_pending"
    NOT_OPEN = "grant_not_open"
    NO_AGENT_ADDRESS = "no_agent_address"


class GrantRefusedError(Exception):
    """A lifecycle step that cannot be taken; carries only its closed token."""

    def __init__(self, refusal: GrantRefusal) -> None:
        """Remember the refusal; the message is the token and nothing else."""
        super().__init__(refusal.value)
        self.refusal = refusal


@dataclass(frozen=True)
class GrantView:
    """One grant, folded from its events."""

    grant_id: str
    user_id: int
    reason: VaultOperatorReason
    requester_id: int | None
    hours: int
    requested_at: datetime
    opens_at: datetime | None
    opened_at: datetime | None
    ends_at: datetime | None
    closed_at: datetime | None
    state: GrantState
    first_event_id: int

    @property
    def owner_initiated(self) -> bool:
        """Whether the owner gave this grant themselves."""
        return self.requester_id is None

    def active_at(self, now: datetime) -> bool:
        """Whether the grant still stands -- pending, or open and not past its end."""
        if self.state is GrantState.PENDING:
            return True
        return self.state is GrantState.OPEN and self._before_end(now)

    def _before_end(self, now: datetime) -> bool:
        return self.ends_at is not None and ensure_aware(now) < ensure_aware(self.ends_at)

    def open_at(self, now: datetime) -> bool:
        """Whether reads may be served under this grant at ``now``."""
        return self.state is GrantState.OPEN and self._before_end(now)


_STATE_BY_FINAL: Final = {
    GrantEventKind.ENDED: GrantState.ENDED,
    GrantEventKind.DECLINED: GrantState.DECLINED,
    GrantEventKind.REVOKED: GrantState.REVOKED,
}


def _state(kinds: set[GrantEventKind]) -> GrantState:
    """The state a set of events leaves a grant in."""
    for kind, state in _STATE_BY_FINAL.items():
        if kind in kinds:
            return state
    return GrantState.OPEN if GrantEventKind.OPENED in kinds else GrantState.PENDING


def fold(events: Sequence[VaultOperatorGrantEvent]) -> GrantView:
    """One grant's events, in any order, as a view of where it stands."""
    by_kind = {GrantEventKind(event.event): event for event in events}
    opened = by_kind.get(GrantEventKind.OPENED)
    final = next((by_kind[kind] for kind in _STATE_BY_FINAL if kind in by_kind), None)
    return replace(
        _as_requested(by_kind[GrantEventKind.REQUESTED]),
        opened_at=_at(opened),
        ends_at=None if opened is None else opened.ends_at,
        closed_at=_at(final),
        state=_state(set(by_kind)),
    )


def _at(event: VaultOperatorGrantEvent | None) -> datetime | None:
    """When an event happened, or ``None`` when it has not."""
    return None if event is None else event.at


def _as_requested(requested: VaultOperatorGrantEvent) -> GrantView:
    """A grant as its request alone describes it: pending, nothing opened or closed."""
    return GrantView(
        grant_id=requested.grant_id,
        user_id=requested.user_id,
        reason=VaultOperatorReason(requested.reason),
        requester_id=requested.requester_id,
        hours=requested.hours,
        requested_at=requested.at,
        opens_at=requested.opens_at,
        opened_at=None,
        ends_at=None,
        closed_at=None,
        state=GrantState.PENDING,
        first_event_id=requested.id or 0,
    )


# --- reading ---------------------------------------------------------------------


async def _events_where(
    session: AsyncSession, *, user_id: int | None = None, grant_id: str | None = None
) -> dict[str, list[VaultOperatorGrantEvent]]:
    """Events grouped by grant, for one account or one grant."""
    statement = select(VaultOperatorGrantEvent).execution_options(populate_existing=True)
    if user_id is not None:
        statement = statement.where(col(VaultOperatorGrantEvent.user_id) == user_id)
    if grant_id is not None:
        statement = statement.where(col(VaultOperatorGrantEvent.grant_id) == grant_id)
    grouped: dict[str, list[VaultOperatorGrantEvent]] = {}
    for event in (await session.execute(statement)).scalars().all():
        grouped.setdefault(event.grant_id, []).append(event)
    return grouped


async def grants_of(session: AsyncSession, user_id: int) -> list[GrantView]:
    """Every grant this account has had, newest request first."""
    views = [fold(events) for events in (await _events_where(session, user_id=user_id)).values()]
    return sorted(views, key=lambda view: ensure_aware(view.requested_at), reverse=True)


async def standing_grant(session: AsyncSession, user_id: int, now: datetime) -> GrantView | None:
    """The account's one grant still standing at ``now`` -- pending or open -- if any."""
    return next((view for view in await grants_of(session, user_id) if view.active_at(now)), None)


async def grant(session: AsyncSession, grant_id: str) -> GrantView | None:
    """One grant by its id, whoever's it is, or ``None``."""
    events = (await _events_where(session, grant_id=grant_id)).get(grant_id)
    return None if events is None else fold(events)


async def notes_of(session: AsyncSession, user_id: int) -> dict[str, str]:
    """The notes operators left on this account's requests, by grant id."""
    result = await session.execute(
        select(VaultOperatorGrantNote).where(col(VaultOperatorGrantNote.user_id) == user_id)
    )
    return {note.grant_id: note.note for note in result.scalars().all()}


# --- writing ---------------------------------------------------------------------


def new_grant_id() -> str:
    """An opaque grant id, valid after Creek's ``operator-grant:`` prefix."""
    return f"{_GRANT_ID_PREFIX}{secrets.token_hex(_GRANT_ID_BYTES)}"


def _append(
    session: AsyncSession,
    view: GrantView,
    kind: GrantEventKind,
    at: datetime,
    *,
    ends_at: datetime | None = None,
) -> None:
    """Add one lifecycle event for ``view``'s grant. The caller commits."""
    session.add(
        VaultOperatorGrantEvent(
            grant_id=view.grant_id,
            user_id=view.user_id,
            event=kind.value,
            reason=view.reason.value,
            requester_id=view.requester_id,
            hours=view.hours,
            at=at,
            ends_at=ends_at,
        )
    )
    logger.info(_EVENT_LOG, extra={"event": kind.value, "reason": view.reason.value})


def _notice(session: AsyncSession, view: GrantView, kind: GrantEventKind) -> None:
    """The owner's in-app notice of a request or an opening, in the same transaction."""
    session.add(
        VaultOperatorGrantNotice(grant_id=view.grant_id, user_id=view.user_id, event=kind.value)
    )


def _open(session: AsyncSession, view: GrantView, now: datetime) -> None:
    """Open a grant, and tell its owner in the same transaction. The only opener."""
    _append(session, view, GrantEventKind.OPENED, now, ends_at=now + timedelta(hours=view.hours))
    _notice(session, view, GrantEventKind.OPENED)


@dataclass(frozen=True)
class GrantRequest:
    """What a new grant is: whose, why, for how long, and who asked (``None``: the owner)."""

    user_id: int
    reason: VaultOperatorReason
    hours: int
    requester_id: int | None = None
    note: str | None = None


def _requested_view(request: GrantRequest, grant_id: str, now: datetime) -> GrantView:
    """The view of a grant at the moment it is requested."""
    return GrantView(
        grant_id=grant_id,
        user_id=request.user_id,
        reason=request.reason,
        requester_id=request.requester_id,
        hours=request.hours,
        requested_at=now,
        opens_at=None,
        opened_at=None,
        ends_at=None,
        closed_at=None,
        state=GrantState.PENDING,
        first_event_id=0,
    )


def _opens_at_once(request: GrantRequest) -> bool:
    """The owner's own grant, and a security incident, open the moment they are made."""
    return request.requester_id is None or request.reason is VaultOperatorReason.SECURITY_INCIDENT


async def _has_a_vault(session: AsyncSession, user_id: int) -> bool:
    """A connection of its own, or the deployment vault's binding -- read without its secret."""
    if resolve_vault_owner(os.getenv(OWNER_ENV_VAR)) == user_id:
        return True
    return await has_vault_config(session, user_id)


async def _refuse_unless_free(session: AsyncSession, user_id: int, now: datetime) -> None:
    """Refuse a new grant for an account with no vault, or one already standing."""
    if not await _has_a_vault(session, user_id):
        raise GrantRefusedError(GrantRefusal.NO_VAULT)
    # The account's row, locked until this grant commits: two requests racing
    # for one account take turns, so the second sees the first and is refused.
    await session.execute(select(User.id).where(col(User.id) == user_id).with_for_update())
    if any(view.active_at(now) for view in await grants_of(session, user_id)):
        raise GrantRefusedError(GrantRefusal.ALREADY_ACTIVE)


async def start_grant(
    session: AsyncSession, request: GrantRequest, *, now: datetime, mailer: GrantMailer
) -> GrantView:
    """Record a new grant: requested, told, and opened at once when it must be.

    Raises:
        GrantRefusedError: No vault, or a grant already pending or open.
    """
    await _refuse_unless_free(session, request.user_id, now)
    view = _requested_view(request, new_grant_id(), now)
    opens_at = None if _opens_at_once(request) else now + OPERATOR_REQUEST_DELAY
    session.add(
        VaultOperatorGrantEvent(
            grant_id=view.grant_id,
            user_id=view.user_id,
            event=GrantEventKind.REQUESTED.value,
            reason=view.reason.value,
            requester_id=view.requester_id,
            hours=view.hours,
            at=now,
            opens_at=opens_at,
        )
    )
    if request.note:
        session.add(
            VaultOperatorGrantNote(grant_id=view.grant_id, user_id=view.user_id, note=request.note)
        )
    _notice(session, view, GrantEventKind.REQUESTED)
    if opens_at is None:
        _open(session, view, now)
    await session.commit()
    await mailer.tell(session, view.grant_id)
    stored = await grant(session, view.grant_id)
    if stored is None:  # pragma: no cover - written above in this transaction
        raise GrantRefusedError(GrantRefusal.NOT_PENDING)
    return stored


def _require_pending(view: GrantView) -> None:
    """Refuse a yes or a no to a grant that is not waiting for one."""
    if view.state is not GrantState.PENDING:
        raise GrantRefusedError(GrantRefusal.NOT_PENDING)


async def approve_grant(
    session: AsyncSession, view: GrantView, *, now: datetime, mailer: GrantMailer
) -> GrantView:
    """The owner says yes to a pending request: it opens now, for the length asked."""
    _require_pending(view)
    _open(session, view, now)
    await session.commit()
    await mailer.tell(session, view.grant_id)
    return await _reread(session, view)


async def decline_grant(session: AsyncSession, view: GrantView, *, now: datetime) -> GrantView:
    """The owner says no to a pending request: it ends without opening."""
    _require_pending(view)
    _append(session, view, GrantEventKind.DECLINED, now)
    await session.commit()
    return await _reread(session, view)


async def stop_grant(session: AsyncSession, view: GrantView, *, now: datetime) -> GrantView:
    """The owner's "Stop now": an open grant ends at once, and its token with it."""
    if not view.open_at(now):
        raise GrantRefusedError(GrantRefusal.NOT_OPEN)
    _append(session, view, GrantEventKind.REVOKED, now)
    await session.commit()
    return await _reread(session, view)


async def _reread(session: AsyncSession, view: GrantView) -> GrantView:
    """The grant as it stands after a committed step."""
    stored = await grant(session, view.grant_id)
    return view if stored is None else stored


# --- the clock -------------------------------------------------------------------


_CLOCK_STEPS: Final = {
    GrantState.PENDING: GrantEventKind.OPENED,
    GrantState.OPEN: GrantEventKind.ENDED,
}


def _due(view: GrantView, now: datetime) -> GrantEventKind | None:
    """What the clock owes a grant now: to open it, to end it, or nothing."""
    step = _CLOCK_STEPS.get(view.state)
    deadline = view.opens_at if view.state is GrantState.PENDING else view.ends_at
    if step is None or deadline is None:
        return None
    return step if ensure_aware(deadline) <= now else None


async def _standing(session: AsyncSession) -> list[GrantView]:
    """Every grant not yet final."""
    grouped = await _events_where(session)
    views = [fold(events) for events in grouped.values()]
    return [view for view in views if view.state in {GrantState.PENDING, GrantState.OPEN}]


async def advance_operator_grants(
    factory: async_sessionmaker[AsyncSession],
    mailer: GrantMailer,
    *,
    clock: Callable[[], datetime],
) -> None:
    """One recovery tick: open what its 24 hours made due, end what reached its end."""
    async with factory() as session:
        now = clock()
        for view in await _standing(session):
            due = _due(view, now)
            if due is GrantEventKind.OPENED:
                _open(session, view, now)
                await session.commit()
                await mailer.tell(session, view.grant_id)
            elif due is GrantEventKind.ENDED:
                _append(session, view, GrantEventKind.ENDED, now)
                await session.commit()


# --- telling the owner -------------------------------------------------------------


_SUBJECTS: Final = {
    GrantEventKind.REQUESTED.value: "Adepthood support asked to look at your Corpus",
    GrantEventKind.OPENED.value: "Adepthood support can now look at your Corpus",
}
_BODIES: Final = {
    GrantEventKind.REQUESTED.value: (
        "Adepthood support asked to look at your Corpus. Open Adepthood, then "
        "Settings and Where your writing lives, to see why and to say yes or no. "
        "If you do nothing, it opens 24 hours after the request; one tap declines it."
    ),
    GrantEventKind.OPENED.value: (
        "Adepthood support can now look at your Corpus, read-only, for a set time. "
        "Every read shows in Who has read your Corpus, with the reason. You can "
        "stop it at any moment from Settings, under Where your writing lives."
    ),
}


@dataclass(frozen=True)
class GrantMailer:
    """Emails the owner each notice that has not been emailed yet. Never the note."""

    sender: EmailSender

    async def tell(self, session: AsyncSession, grant_id: str) -> None:
        """Email every unsent notice of ``grant_id``, marking each one sent."""
        result = await session.execute(
            select(VaultOperatorGrantNotice, User.email)
            .join(User, col(User.id) == col(VaultOperatorGrantNotice.user_id))
            .where(
                col(VaultOperatorGrantNotice.grant_id) == grant_id,
                col(VaultOperatorGrantNotice.emailed).is_(False),
            )
        )
        for notice, address in result.all():
            await self._send(notice, address)
            session.add(notice)
        await session.commit()

    async def _send(self, notice: VaultOperatorGrantNotice, address: str) -> None:
        """Send one notice; a failed send stays unsent for the next tick to retry."""
        message = EmailMessagePayload(
            to=address, subject=_SUBJECTS[notice.event], body=_BODIES[notice.event]
        )
        try:
            await self.sender.send(message, redact_for_log=None)
        except EmailDeliveryError:
            logger.warning(_EMAIL_FAILED, extra={"event": notice.event})
            return
        notice.emailed = True


# --- the token ---------------------------------------------------------------------


def mint_operator_token(
    signer: Signer, *, subject: str, audience: str, view: GrantView
) -> tuple[str, datetime]:
    """Sign the Creek operator-grant token for an open grant; the token and its expiry.

    Raises:
        GrantRefusedError: The grant is not open now.
    """
    if not view.open_at(signer.now) or view.ends_at is None:
        raise GrantRefusedError(GrantRefusal.NOT_OPEN)
    issued_at = int(signer.now.timestamp())
    expires = min(ensure_aware(view.ends_at), signer.now + MAX_TOKEN_LIFETIME)
    claims = {
        "iss": signer.issuer,
        "sub": subject,
        "aud": audience,
        "scope": GRANT_SCOPE,
        "client_id": f"{OPERATOR_GRANT_CONSUMER_PREFIX}{view.grant_id}",
        "reason": view.reason.value,
        "iat": issued_at,
        "exp": int(expires.timestamp()),
        "jti": uuid.uuid4().hex,
    }
    token = jwt.encode(
        claims,
        signer.key.private_key,
        algorithm=SIGNING_ALGORITHM,
        headers={"kid": signer.key.kid, "typ": ACCESS_JWT_TYPE},
    )
    return token, expires


def is_operator_client(client_id: str) -> bool:
    """Whether a token's ``client_id`` names an operator grant."""
    return client_id.startswith(OPERATOR_GRANT_CONSUMER_PREFIX)


def _covers(view: GrantView, issued_at: datetime, now: datetime) -> bool:
    """Whether the grant is open now and was already open when the token was issued."""
    opened = view.opened_at
    if opened is None or not view.open_at(now):
        return False
    return ensure_aware(issued_at) + _IAT_LAST_INSTANT >= ensure_aware(opened)


async def operator_token_status(
    session: AsyncSession, claims: AgentTokenClaims, *, secret: str, now: datetime
) -> TokenStatus:
    """Whether a token minted under an operator grant may still be served."""
    view = await grant(session, claims.client_id.removeprefix(OPERATOR_GRANT_CONSUMER_PREFIX))
    if view is None:
        return TokenStatus.NO_GRANT
    if not _covers(view, claims.issued_at, now):
        return TokenStatus.GRANT_WITHDRAWN
    if await agent_subject(session, view.user_id, secret=secret) != claims.subject:
        return TokenStatus.UNKNOWN_SUBJECT
    if not await account_may_authorize(session, view.user_id):
        return TokenStatus.ACCOUNT_INACTIVE
    # The operator's read is about to reach the vault, and its row is one the
    # owner is promised to see (#4151).
    VAULT_CONTACTS.reached_directly(view.user_id)
    return TokenStatus.ACTIVE


async def vault_token_active(
    session: AsyncSession, claims: AgentTokenClaims, *, secret: str, now: datetime
) -> bool:
    """Whether a verified token may still be served: an operator grant's, or an agent's.

    What ``POST /internal/vault-provisioning/agent-token-status`` answers. A
    ``client_id`` under ``operator-grant:`` is judged by its grant alone and
    never by the agent rules, so a grant cannot outlive its end or a stop by
    looking like an agent.
    """
    if not is_operator_client(claims.client_id):
        return await agent_token_active(session, claims, secret=secret, now=now)
    status = await operator_token_status(session, claims, secret=secret, now=now)
    logger.info(_OPERATOR_STATUS_EVENT, extra={"outcome": status.value})
    return status is TokenStatus.ACTIVE
