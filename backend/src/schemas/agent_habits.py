"""What the habit API says to Habit Goblin, and what it accepts (ADR 0017).

These shapes are a contract with another service, so they are written out here
and do not reuse the app's own habit DTOs: the app's can then keep changing with
its screens.

**Adepthood's rules, already applied.** ``status`` says where a habit stands on
a day, so Habit Goblin never has to work out tiers, weeks or limits for itself.

**A recording names a moment and an amount, and nothing else.** No goal: the
server chooses the one that stands for the habit. No day: the server reads it
from the moment, in the account's own time zone.
"""

from __future__ import annotations

from datetime import date
from typing import Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from schemas._base import OwnedResourcePublic
from schemas.checkin import CheckInReasonCode

#: Where a habit stands on one day. ``limit`` is a habit of staying under an
#: amount: there is nothing to check off, so it is never open or done.
HabitDayStatus = Literal["done", "partly", "open", "not_due", "limit"]


class AgentAccess(BaseModel):
    """What the presented note may do, and the time zone the account's days are in."""

    timezone: str
    scopes: list[str]


class AgentGoal(OwnedResourcePublic):
    """One tier of a habit: what counts, how much, how often."""

    tier: str
    target: float
    target_unit: str
    frequency: float
    frequency_unit: str
    days_of_week: list[str] | None
    is_additive: bool


class AgentHabit(OwnedResourcePublic):
    """One habit on the person's list, and where it stands on the day asked for."""

    habit_id: int
    name: str
    stage: str
    is_carryover: bool
    start_date: date
    streak: int
    day_units: float
    period_units: float
    status: HabitDayStatus
    goals: list[AgentGoal]


class AgentToday(OwnedResourcePublic):
    """The person's list on one of their days, and which day and zone that is."""

    timezone: str
    local_date: date
    habits: list[AgentHabit]


class AgentDay(OwnedResourcePublic):
    """What was logged for one habit on one local day."""

    local_day: date
    units: float
    done: bool


class AgentHabitDays(OwnedResourcePublic):
    """One habit's logged days, oldest first. Days with nothing logged are left out."""

    habit_id: int
    name: str
    is_limit: bool
    days: list[AgentDay]


class AgentDays(OwnedResourcePublic):
    """Logged days for the person's list, between two days, both included."""

    model_config = ConfigDict(from_attributes=True, populate_by_name=True)

    timezone: str
    first: date = Field(serialization_alias="from")
    last: date = Field(serialization_alias="to")
    habits: list[AgentHabitDays]


class AgentCompletionRequest(BaseModel):
    """A completion to record; rejects unknown fields.

    ``completed_units`` is an amount to add to the day; omit it to log the
    habit's own goal once, which is safe to repeat.
    """

    model_config = ConfigDict(extra="forbid")

    occurred_at: AwareDatetime
    # What leaving it out means is decided in ``services.agent_habits._write``.
    completed_units: float | None = Field(default=None, gt=0, allow_inf_nan=False)


class AgentCompletion(OwnedResourcePublic):
    """What recording did: the day it landed on, and where the habit stands after it."""

    habit_id: int
    local_day: date
    status: HabitDayStatus
    streak: int
    day_units: float
    reason_code: CheckInReasonCode
