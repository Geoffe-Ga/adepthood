"""One policy table for every wait a vault pass makes (#3996).

After #3879, #3994 and #3995 a wait is only ever a value written to a row's
``next_check_at``. These pin the table that computes every such value: it is
total over (stage, condition), each condition keeps the schedule it had before
the table existed, and the constants that used to say the same things are gone.
"""

from __future__ import annotations

from datetime import timedelta
from types import ModuleType
from typing import Final

import pytest

from domain.creek_vault import VaultPipelineStage
from domain.vault_pass_waits import (
    CLAIM_HEARTBEAT,
    CLAIM_HOLD,
    CLAIM_STALE_AFTER,
    PASS_WAITS,
    TICK,
    UNOWNED_GRACE,
    Pacing,
    PassCondition,
    attempts_spent,
    pass_wait,
    retry_delay,
)
from services import (
    creek_vault_pipeline,
    creek_vault_pipeline_hold,
    creek_vault_pipeline_scope,
    vault_pass_start,
    vault_pass_step,
    vault_pass_tick,
)

_SECOND: Final = timedelta(seconds=1)
_MINUTE: Final = timedelta(minutes=1)
_HOUR: Final = timedelta(hours=1)
_ALL_STAGES: Final = tuple(VaultPipelineStage)


def test_every_stage_has_a_rule_for_every_condition() -> None:
    """A stage or condition added without its wait fails here, not on a live pass."""
    expected = {(stage, condition) for stage in _ALL_STAGES for condition in PassCondition}

    assert set(PASS_WAITS) == expected


@pytest.mark.parametrize("stage", _ALL_STAGES, ids=str)
@pytest.mark.parametrize(
    ("age", "delay"),
    [
        (timedelta(0), 5 * _SECOND),
        (5 * _SECOND, 5 * _SECOND),
        (10 * _SECOND, 10 * _SECOND),
        (20 * _SECOND, 20 * _SECOND),
        (40 * _SECOND, 40 * _SECOND),
        (80 * _SECOND, 60 * _SECOND),
        (_HOUR, 60 * _SECOND),
    ],
)
def test_a_job_still_going_is_checked_on_a_doubling_cadence_capped_at_a_minute(
    stage: VaultPipelineStage, age: timedelta, delay: timedelta
) -> None:
    """5 s, 10 s, 20 s, 40 s, then every 60 s: inside Fly's 240 s idle stop (#3879)."""
    rule = pass_wait(stage, PassCondition.JOB_GOING)

    assert rule.pacing is Pacing.BY_AGE
    assert rule.delay(age=age) == delay
    assert rule.first == 5 * _SECOND
    assert rule.ceiling == 6 * _HOUR
    assert rule.attempts is None


@pytest.mark.parametrize("stage", _ALL_STAGES, ids=str)
def test_a_vault_lock_another_pass_holds_is_waited_out_like_a_job_for_six_hours(
    stage: VaultPipelineStage,
) -> None:
    """The lock-held wait kept the job's cadence and its ceiling; the table says so once."""
    rule = pass_wait(stage, PassCondition.LOCK_HELD)

    assert rule == pass_wait(stage, PassCondition.JOB_GOING)


@pytest.mark.parametrize("stage", _ALL_STAGES, ids=str)
@pytest.mark.parametrize(
    ("attempt", "delay"),
    [(1, _SECOND), (2, 2 * _SECOND), (3, 4 * _SECOND), (5, 16 * _SECOND), (6, 30 * _SECOND)],
)
def test_a_transient_failure_retries_in_seconds_three_times(
    stage: VaultPipelineStage, attempt: int, delay: timedelta
) -> None:
    """``busy``, a refused dial or an unanswered admission: 1 s doubling, capped at 30 s."""
    rule = pass_wait(stage, PassCondition.TRANSIENT)

    assert rule.pacing is Pacing.BY_ATTEMPT
    assert rule.delay(attempt=attempt) == delay
    assert rule.attempts == 3
    assert rule.ceiling is None


@pytest.mark.parametrize("stage", _ALL_STAGES, ids=str)
@pytest.mark.parametrize(
    ("attempt", "delay"),
    [(1, 5 * _MINUTE), (2, 10 * _MINUTE), (3, 20 * _MINUTE), (4, 30 * _MINUTE)],
)
def test_a_lost_or_interrupted_job_cools_down_in_minutes_three_times(
    stage: VaultPipelineStage, attempt: int, delay: timedelta
) -> None:
    """No reason, ``interrupted`` or a timed-out linker: 5 min doubling, capped at 30 (#3854)."""
    rule = pass_wait(stage, PassCondition.JOB_LOST)

    assert rule.pacing is Pacing.BY_ATTEMPT
    assert rule.delay(attempt=attempt) == delay
    assert rule.attempts == 3


@pytest.mark.parametrize("stage", _ALL_STAGES, ids=str)
@pytest.mark.parametrize(
    ("condition", "delay"),
    [
        (PassCondition.VAULT_UNHEARD, 5 * _SECOND),
        (PassCondition.CLIENT_UNRESOLVED, 2 * _MINUTE),
    ],
)
def test_a_vault_unheard_or_unresolved_is_set_back_a_fixed_while_without_bound(
    stage: VaultPipelineStage, condition: PassCondition, delay: timedelta
) -> None:
    """Unheard: one tick (#3900). Unresolvable: the claim's stale horizon (#3897)."""
    rule = pass_wait(stage, condition)

    assert rule.pacing is Pacing.FIXED
    assert rule.delay(age=_HOUR, attempt=9) == delay
    assert (rule.attempts, rule.ceiling) == (None, None)


@pytest.mark.parametrize("stage", _ALL_STAGES, ids=str)
@pytest.mark.parametrize(
    ("attempt_count", "lost", "delay"),
    [(1, False, _SECOND), (2, False, 2 * _SECOND), (1, True, 5 * _MINUTE), (2, True, 10 * _MINUTE)],
)
def test_a_retry_reads_its_wait_from_the_condition_the_failure_names(
    stage: VaultPipelineStage, attempt_count: int, *, lost: bool, delay: timedelta
) -> None:
    """The resubmit after attempt ``n`` waits the rule's ``n``th delay."""
    assert retry_delay(stage, attempt_count, lost=lost) == delay


@pytest.mark.parametrize("stage", _ALL_STAGES, ids=str)
def test_the_attempt_bound_is_one_bound_whichever_failure_spent_it(
    stage: VaultPipelineStage,
) -> None:
    """A run's attempts are counted across conditions, so the two bounds must agree."""
    transient = pass_wait(stage, PassCondition.TRANSIENT).attempts
    lost = pass_wait(stage, PassCondition.JOB_LOST).attempts

    assert transient == lost == 3
    assert not attempts_spent(stage, 2)
    assert attempts_spent(stage, 3)
    assert attempts_spent(stage, 4)


def test_the_lease_that_carries_a_pass_between_workers_keeps_its_timing() -> None:
    """A tick every 5 s; a claim held a minute, stale after two, beaten every thirty seconds."""
    assert TICK == 5 * _SECOND
    assert CLAIM_HOLD == _MINUTE
    assert CLAIM_STALE_AFTER == 2 * _MINUTE
    assert UNOWNED_GRACE == CLAIM_STALE_AFTER
    assert CLAIM_HEARTBEAT == 30 * _SECOND


#: The constants that decided a wait before the table, by the module that held them.
_RETIRED: Final[tuple[tuple[ModuleType, str], ...]] = (
    (creek_vault_pipeline, "_MAX_STAGE_ATTEMPTS"),
    (creek_vault_pipeline, "_RETRY_INITIAL_SECONDS"),
    (creek_vault_pipeline, "_RETRY_MAX_SECONDS"),
    (creek_vault_pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS"),
    (creek_vault_pipeline, "_LOST_JOB_COOLDOWN_MAX_SECONDS"),
    (creek_vault_pipeline, "_retry_delay_seconds"),
    (creek_vault_pipeline, "_RESUME_CLAIM_STALE_AFTER"),
    (creek_vault_pipeline, "_RESUME_CLAIM_HEARTBEAT_SECONDS"),
    (creek_vault_pipeline_scope, "LONG_JOB_POLL_CEILING_SECONDS"),
    (creek_vault_pipeline_scope, "FIRST_CHECK_SECONDS"),
    (creek_vault_pipeline_scope, "KEEP_AWAKE_MAX_CHECK_SECONDS"),
    (creek_vault_pipeline_scope, "next_check_delay"),
    (creek_vault_pipeline_hold, "FOREIGN_PASS_WAIT_SECONDS"),
    (vault_pass_step, "_JOB_CEILING"),
    (vault_pass_step, "_FOREIGN_PASS_CEILING"),
    (vault_pass_step, "_FIRST_CHECK"),
    (vault_pass_tick, "_CLAIM_HOLD"),
    (vault_pass_tick, "_SET_BACK_UNHEARD"),
    (vault_pass_start, "_CLAIM_HOLD"),
)


@pytest.mark.parametrize(
    ("module", "name"), _RETIRED, ids=[f"{m.__name__}.{n}" for m, n in _RETIRED]
)
def test_no_second_place_decides_how_long_a_pass_waits(module: ModuleType, name: str) -> None:
    """Each old constant is gone, so nothing can drift from the table."""
    assert not hasattr(module, name)


@pytest.mark.parametrize(
    ("condition", "age", "outlived"),
    [
        (PassCondition.JOB_GOING, 6 * _HOUR - _SECOND, False),
        (PassCondition.JOB_GOING, 6 * _HOUR, True),
        (PassCondition.LOCK_HELD, 6 * _HOUR, True),
        (PassCondition.TRANSIENT, 100 * _HOUR, False),
    ],
)
def test_only_a_rule_with_a_ceiling_is_ever_outlived(
    condition: PassCondition, age: timedelta, *, outlived: bool
) -> None:
    """A job or a held lock is given up at six hours; a counted retry never ages out."""
    assert pass_wait(VaultPipelineStage.CLASSIFY, condition).outlived(age) is outlived
