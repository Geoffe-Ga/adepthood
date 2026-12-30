"""Stable tool inventory shared by Habit MCP documentation and transport tests.

This module deliberately contains no MCP transport or database access.  The
transport added in issue #3988 will bind these names to the same owner-scoped
services used by HTTP and the Expo client.  Keeping the inventory executable
prevents documentation and discovery from quietly losing required tools while
those services are built in dependency order.
"""

from dataclasses import dataclass
from enum import StrEnum
from typing import Final, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

_CLOSED_MODEL = ConfigDict(extra="forbid", frozen=True)


class HabitErrorCode(StrEnum):
    """Stable domain error codes returned inside an MCP failure envelope."""

    VALIDATION_ERROR = "VALIDATION_ERROR"
    NOT_FOUND = "NOT_FOUND"
    CONFLICT = "CONFLICT"
    NO_MATCH = "NO_MATCH"
    INTEGRATION_UNAVAILABLE = "INTEGRATION_UNAVAILABLE"
    UNAUTHORIZED = "UNAUTHORIZED"


class HabitMcpError(BaseModel):
    """A machine-readable domain failure safe to expose through MCP."""

    model_config = _CLOSED_MODEL

    code: HabitErrorCode
    message: str = Field(min_length=1)
    field: str | None = None


class HabitSuccessEnvelope(BaseModel):
    """The shared success discriminator around tool-specific result data."""

    model_config = _CLOSED_MODEL

    ok: Literal[True] = True
    data: dict[str, object]


class HabitFailureEnvelope(BaseModel):
    """The shared failure discriminator around a domain error."""

    model_config = _CLOSED_MODEL

    ok: Literal[False] = False
    error: HabitMcpError


class HabitPageRequest(BaseModel):
    """Shared opaque-cursor input accepted by list and history tools."""

    model_config = _CLOSED_MODEL

    limit: int = Field(default=50, ge=1, le=100)
    cursor: str | None = Field(default=None, min_length=1)


class HabitPage(BaseModel):
    """Shared page shape nested inside a successful list result."""

    model_config = _CLOSED_MODEL

    items: list[dict[str, object]]
    next_cursor: str | None = Field(default=None, min_length=1)


class HabitIdempotencyInput(BaseModel):
    """Shared retry key required by every mutating Habit tool."""

    model_config = _CLOSED_MODEL

    idempotency_key: str = Field(min_length=1, max_length=255)


class HabitTimestampInput(BaseModel):
    """Contract canary proving event instants must contain an offset."""

    model_config = _CLOSED_MODEL

    occurred_at: AwareDatetime


@dataclass(frozen=True, slots=True)
class HabitToolContract:
    """The protocol-significant metadata for one Habit MCP tool."""

    name: str
    read_only: bool
    destructive: bool = False
    idempotent: bool = False
    open_world: bool = False


HABIT_TOOLS: Final[tuple[HabitToolContract, ...]] = (
    HabitToolContract("habit_list", read_only=True),
    HabitToolContract("habit_get", read_only=True),
    HabitToolContract("habit_create", read_only=False, idempotent=True),
    HabitToolContract("habit_update", read_only=False, idempotent=True),
    HabitToolContract("habit_pause", read_only=False, idempotent=True),
    HabitToolContract("habit_resume", read_only=False, idempotent=True),
    HabitToolContract("habit_archive", read_only=False, idempotent=True),
    HabitToolContract("habit_delete", read_only=False, destructive=True, idempotent=True),
    HabitToolContract("habit_record_event", read_only=False, idempotent=True),
    HabitToolContract("habit_update_event", read_only=False, idempotent=True),
    HabitToolContract("habit_delete_event", read_only=False, destructive=True, idempotent=True),
    HabitToolContract("habit_history", read_only=True),
    HabitToolContract("habit_today", read_only=True),
    HabitToolContract("habit_review_experiment", read_only=False, idempotent=True),
    HabitToolContract("habit_configure_reminder", read_only=False, idempotent=True),
    HabitToolContract("habit_list_reminders", read_only=True),
    HabitToolContract("habit_delete_reminder", read_only=False, destructive=True, idempotent=True),
    HabitToolContract("habit_export_data", read_only=True),
    HabitToolContract("habit_delete_all_data", read_only=False, destructive=True, idempotent=True),
)
