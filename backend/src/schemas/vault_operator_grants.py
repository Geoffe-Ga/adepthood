"""What the operator-grant routes take and answer (#3887).

The owner's view of a grant carries the operator's note verbatim -- it is
theirs to read -- and nothing else free-form: the reason is Creek's closed set
with its plain words, and every other field is a state or an instant. Closed
models (``extra="forbid"``), so nothing else can be added by accident.
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from bounds import RowIdField
from domain.vault_access_log import VaultOperatorReason
from services.vault_operator_grants import NOTE_MAX_LENGTH, GrantState

_CLOSED = ConfigDict(extra="forbid", frozen=True)

#: The lengths a grant may run for, as the request body spells them.
GrantHours = Literal[2, 8, 24]


class SupportAccessRequest(BaseModel):
    """Let support look at my Corpus: for how long."""

    model_config = _CLOSED

    hours: GrantHours


class OperatorGrantRequest(BaseModel):
    """An operator asks to read one account's vault: whose, why, for how long, and a note."""

    model_config = _CLOSED

    user_id: RowIdField
    reason: VaultOperatorReason
    hours: GrantHours = 2
    note: Annotated[str, StringConstraints(min_length=1, max_length=NOTE_MAX_LENGTH)]


class OperatorGrantResponse(BaseModel):
    """One grant as its owner sees it."""

    model_config = _CLOSED

    grant_id: str
    state: GrantState
    reason: VaultOperatorReason
    reason_label: str
    owner_initiated: bool
    note: str | None
    hours: int
    requested_at: datetime
    opens_at: datetime | None
    opened_at: datetime | None
    ends_at: datetime | None
    closed_at: datetime | None


class OperatorGrantAdminResponse(BaseModel):
    """What the admin route answers: the grant's id and state, never the note back."""

    model_config = _CLOSED

    grant_id: str
    state: GrantState
    opens_at: datetime | None
    ends_at: datetime | None


class OperatorGrantTokenResponse(BaseModel):
    """The Creek operator-grant token for an open grant, and when it stops working."""

    model_config = _CLOSED

    access_token: str = Field(repr=False)
    expires_at: datetime


class OperatorGrantReasonCounts(BaseModel):
    """One reason's numbers in a month's transparency count: counts and nothing else."""

    model_config = _CLOSED

    reason: VaultOperatorReason
    requested: int
    given_by_the_writer: int
    opened: int
    declined: int


class OperatorGrantMonthlyCountsResponse(BaseModel):
    """A month's operator-grant counts, one row for every reason in the closed set (#3999)."""

    model_config = _CLOSED

    month: str
    reasons: list[OperatorGrantReasonCounts]
