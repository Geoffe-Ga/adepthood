"""Executable wire-contract tests for the Habit MCP surface (issue #3982)."""

from datetime import datetime
from pathlib import Path
from typing import Final

import pytest
from pydantic import ValidationError

from habit_mcp.contract import (
    HABIT_TOOLS,
    HabitFailureEnvelope,
    HabitIdempotencyInput,
    HabitMcpError,
    HabitPage,
    HabitPageRequest,
    HabitSuccessEnvelope,
    HabitTimestampInput,
)

_DOCS: Final = Path(__file__).resolve().parents[3] / "docs"
_FRONT_DOOR_ADR: Final = "0017-habit-goblin-for-linked-accounts.md"

REQUIRED_TOOL_NAMES = {
    "habit_list",
    "habit_get",
    "habit_create",
    "habit_update",
    "habit_pause",
    "habit_resume",
    "habit_archive",
    "habit_delete",
    "habit_record_event",
    "habit_update_event",
    "habit_delete_event",
    "habit_history",
    "habit_today",
    "habit_review_experiment",
    "habit_configure_reminder",
    "habit_list_reminders",
    "habit_delete_reminder",
    "habit_export_data",
    "habit_delete_all_data",
}


def test_contract_contains_every_required_and_parity_tool_exactly_once() -> None:
    names = [tool.name for tool in HABIT_TOOLS]

    assert set(names) == REQUIRED_TOOL_NAMES
    assert len(names) == len(set(names))


def test_read_tools_are_never_marked_destructive_or_idempotent() -> None:
    for tool in HABIT_TOOLS:
        if tool.read_only:
            assert not tool.destructive
            assert not tool.idempotent


def test_tools_are_closed_world_adepthood_operations() -> None:
    assert all(not tool.open_world for tool in HABIT_TOOLS)


def test_every_write_is_retry_safe_and_deletes_are_destructive() -> None:
    writes = [tool for tool in HABIT_TOOLS if not tool.read_only]
    destructive_names = {tool.name for tool in writes if tool.destructive}

    assert all(tool.idempotent for tool in writes)
    assert destructive_names == {
        "habit_delete",
        "habit_delete_event",
        "habit_delete_reminder",
        "habit_delete_all_data",
    }


def test_success_and_failure_envelopes_are_discriminated_and_closed() -> None:
    success = HabitSuccessEnvelope(data={"habit_id": "habit-1"})
    failure = HabitFailureEnvelope(error=HabitMcpError(code="NOT_FOUND", message="Habit not found"))

    assert success.model_dump() == {
        "ok": True,
        "data": {"habit_id": "habit-1"},
    }
    assert failure.model_dump() == {
        "ok": False,
        "error": {
            "code": "NOT_FOUND",
            "message": "Habit not found",
            "field": None,
        },
    }

    with pytest.raises(ValidationError):
        HabitSuccessEnvelope(data={}, unexpected=True)
    with pytest.raises(ValidationError):
        HabitMcpError(code="UNKNOWN", message="Unknown code")


@pytest.mark.parametrize("limit", [1, 50, 100])
def test_pagination_accepts_only_documented_limits(limit: int) -> None:
    request = HabitPageRequest(limit=limit)
    page = HabitPage(items=[{"id": "habit-1"}], next_cursor="next-page")

    assert request.limit == limit
    assert request.cursor is None
    assert page.next_cursor == "next-page"


@pytest.mark.parametrize("limit", [0, 101])
def test_pagination_rejects_out_of_range_limits(limit: int) -> None:
    with pytest.raises(ValidationError):
        HabitPageRequest(limit=limit)


def test_pagination_rejects_blank_cursors() -> None:
    with pytest.raises(ValidationError):
        HabitPageRequest(cursor="")


def test_idempotency_key_has_explicit_wire_bounds() -> None:
    assert HabitIdempotencyInput(idempotency_key="agent:turn-123").idempotency_key == (
        "agent:turn-123"
    )

    with pytest.raises(ValidationError):
        HabitIdempotencyInput(idempotency_key="")
    with pytest.raises(ValidationError):
        HabitIdempotencyInput(idempotency_key="x" * 256)


def test_timestamps_require_an_explicit_utc_offset() -> None:
    timestamp = HabitTimestampInput(occurred_at="2026-12-09T03:47:00-08:00")

    assert timestamp.occurred_at == datetime.fromisoformat("2026-12-09T03:47:00-08:00")

    with pytest.raises(ValidationError):
        HabitTimestampInput(occurred_at="2026-12-09T03:47:00")


@pytest.mark.parametrize(
    "document",
    [
        "adr/0014-habit-goblin-contract-boundaries.md",
        "habit-goblin-mcp-contract.md",
        "habit-goblin-acceptance.md",
    ],
)
def test_every_document_that_says_stdio_points_at_the_record_that_replaced_it(
    document: str,
) -> None:
    """ADR 0017 took over D4's front door, so nobody builds a stdio server from these (#4025)."""
    text = (_DOCS / document).read_text(encoding="utf-8")
    assert "stdio" in text
    assert _FRONT_DOOR_ADR in text
    assert (_DOCS / "adr" / _FRONT_DOOR_ADR).is_file()
