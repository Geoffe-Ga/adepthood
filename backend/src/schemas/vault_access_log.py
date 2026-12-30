"""What ``GET /vault/access-log`` answers: who read your Corpus, and its chain (#3886).

Two halves, each closed (``extra="forbid"``) so the content-free promise is a
property of the type:

* ``rows`` -- the list Settings renders, newest first: who, in adepthood's own
  plain words; what for; when; whether it was refused; an operator grant's
  closed reason and its words; and whether a row names a session this writer
  never had (``not_started_by_you``). No stamp or session id the vault holds is
  rendered from here.
* ``check`` -- what the writer's device needs to re-hash the chain itself from
  the head it remembers: the stored row at that head (``link``) and the rows
  after it (``tail``), each in exactly the published access-log fields, so the
  device rebuilds Creek's canonical line byte for byte. These carry audit
  stamps and opaque session ids -- never an argument, a path, a title or a
  content hash -- and are shown to nobody; the device only hashes them.

``status`` is ``unavailable`` when the account has no vault to have a log of.
``chain_broken_at`` is set while the vault's latest batch did not continue the
copy the app holds.
"""

from __future__ import annotations

import enum
from datetime import datetime

from pydantic import BaseModel, ConfigDict

from domain.vault_access_log import VaultAccessOutcome, VaultOperatorReason

_CLOSED = ConfigDict(extra="forbid", frozen=True)


class AccessLogStatus(enum.StrEnum):
    """Whether this account has a vault whose log the app keeps."""

    OK = "ok"
    UNAVAILABLE = "unavailable"


class AccessLogRowResponse(BaseModel):
    """One read of the writer's Corpus, in plain words."""

    model_config = _CLOSED

    seq: int
    at: datetime
    who: str
    tool_label: str
    outcome: VaultAccessOutcome
    operator_reason: VaultOperatorReason | None
    reason_label: str | None
    not_started_by_you: bool


class AccessChainRowResponse(BaseModel):
    """One stored row in exactly the fields Creek hashes; ``at`` in its published spelling."""

    model_config = _CLOSED

    seq: int
    at: str
    consumer: str
    tool: str
    outcome: VaultAccessOutcome
    returns_content: bool
    on_behalf_of: str | None
    prev: str
    operator_reason: VaultOperatorReason | None


class AccessChainCheckResponse(BaseModel):
    """The chain after the head the device remembers: the head's own row, and what follows."""

    model_config = _CLOSED

    since: int
    link: AccessChainRowResponse | None
    tail: list[AccessChainRowResponse]
    complete: bool


class AccessLogResponse(BaseModel):
    """A page of the list, the cursor to the next, and the device's chain check."""

    model_config = _CLOSED

    status: AccessLogStatus
    vault: str | None
    rows: list[AccessLogRowResponse]
    next_before: int | None
    chain_broken_at: datetime | None
    check: AccessChainCheckResponse | None
