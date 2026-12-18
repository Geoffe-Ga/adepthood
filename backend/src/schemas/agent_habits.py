"""What the habit API says to Habit Goblin, and what it accepts (ADR 0015 D6).

These shapes are a contract with another service, so they are written out here
and do not reuse the app's own habit DTOs: the app's can then keep changing
with its screens without moving what Habit Goblin's tools were built against.

**Adepthood's terms, unflattened.** A habit carries its stage, whether it was
brought along from before the program, and all three goal tiers with their
targets. Nothing is reduced to a single "done" flag to suit a simpler client.

**No account id, anywhere.** Every response model inherits
:class:`schemas._base.OwnedResourcePublic`, which refuses the field.

**A recording names a day and an amount, and nothing else.** No goal id: the
server chooses the goal that stands for the habit, by the same rule a journal
suggestion uses. No miss, no negative correction, no note: each of those is its
own deliberate tool (#4029, #4032), not a flag on this one.
"""

from __future__ import annotations

from datetime import date
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from schemas._base import OwnedResourcePublic
from schemas.checkin import CheckInReasonCode
from schemas.milestone import Milestone


class AgentSessionResponse(BaseModel):
    """What the presented token may do: the permissions Habit Goblin shapes its tools by."""

    scopes: list[str]


class AgentGoal(OwnedResourcePublic):
    """One tier of a habit: what counts, how much, how often."""

    goal_id: int
    tier: str
    target: float
    target_unit: str
    frequency: float
    frequency_unit: str
    is_additive: bool


class AgentHabit(OwnedResourcePublic):
    """One habit on the person's list, with its current streak and today's total."""

    habit_id: int
    name: str
    stage: str
    is_carryover: bool
    streak: int
    day_units: float
    goals: list[AgentGoal]


class AgentTodayResponse(OwnedResourcePublic):
    """The person's list for their own today, and which day and zone that is."""

    timezone: str
    local_date: date
    habits: list[AgentHabit]


class AgentCompletionRequest(BaseModel):
    """A completion to record; rejects unknown fields.

    ``completed_on`` is the calendar day in the account's time zone; omit it for
    today. ``completed_units`` is an amount to add to that day; omit it to log
    the goal's own target once, which is safe to repeat.
    """

    model_config = ConfigDict(extra="forbid")

    completed_on: date | None = None
    did_complete: Literal[True] = True
    completed_units: float | None = Field(default=None, gt=0, allow_inf_nan=False)


class AgentCompletionResponse(OwnedResourcePublic):
    """What recording did: the goal and day it landed on, and the streak after it."""

    habit_id: int
    goal_id: int
    local_day: date
    streak: int
    day_units: float
    reason_code: CheckInReasonCode
    milestones: list[Milestone] = Field(default_factory=list)
