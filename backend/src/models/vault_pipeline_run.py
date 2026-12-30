"""One rung of a vault's ontologization ladder, and how far it got.

A connected vault files what adepthood sends it as fragments, and a fragment
nobody classified carries no frequency, no phase and no links: the reflection
surface, the wheel and the invitation engine all read it as absence rather than
as writing. Creek's remedy is a batch pass — classify everything, then link it
four ways — and this table is adepthood's memory of having driven it.

**A rung is a row because "how long since" is a question, and a question needs
rows.** The pass is triggered from two request paths that run on ordinary user
activity, so the thing that keeps it from running on every journal save is a
per-stage interval, and an interval can only be measured against a stamp that
outlives the request that wrote it. A log line outlives nothing that can be
compared: it is retained for a window, it cannot be read back by the code that
has to decide, and no surface can query it.

**The row is content-free.** A stage, original trigger and optional follow-up
trigger, an outcome, attempt count, opaque job and lease UUIDs, four counts and
two instants. Nothing from any fragment, nothing from any document, and nothing
a reader could reconstruct one from. Creek's job surface and pipeline responses
publish counts and opaque correlation only: no fragment id, path, title,
excerpt, or error string.

**Every logical run writes one row before its first attempt.** Retries increment
that row rather than creating new debounce stamps. A write that arrives after a
classification was admitted cannot be claimed by that earlier snapshot, so it
adds only a follow-up trigger to the active row. Its scope is first committed to
the separate content-free ``vaultpipelinefollowup`` rendezvous row, allowing a
terminalizer to see it even while PostgreSQL makes the run-row update wait.
Terminalizing that row and inserting one ``queued`` successor then share a
transaction. The partial unique index spans both queued and attempted
user/stage pairs, closing concurrent admission across workers; a durable job id
lets a restarted process carry on the accepted pass instead of submitting a
duplicate. The vault pass tick takes a content-free UUID and timestamp lease on
a row whose ``next_check_at`` has come before it advances it (#3879). A live
process renews that timestamp, another process cannot release an owner it did
not claim, and a hard-killed process's lease becomes stale so any healthy
worker's tick can recover the same durable handle.

It also keeps a persistently failing linker from starving the rungs behind it:
after bounded retries its terminal or ambiguous result closes its interval and
the background continuation advances. Classification alone remains a hard
prerequisite because threads consume the labels it writes.

**The instant is declared zoned.** Comparing these rows against a clock is the
entire use of them, and that comparison is made by different requests in
different processes, so an unzoned answer would leave the deciding code to guess
which zone the deployment was in. ``DateTime(timezone=True)``, the declaration
``corpussweep`` makes, so the two can be read against each other.
"""

from __future__ import annotations

import enum
from datetime import UTC, datetime

from sqlalchemy import Boolean, CheckConstraint, Column, DateTime, Index, text
from sqlmodel import Field, SQLModel

from domain.creek_vault import VaultJobFailureCode, VaultPipelineStage
from domain.vault_model_only import RETIRED_PIPELINE_STAGES

# A stage reaches fragments or it reaches none; it cannot reach a negative
# number of them, and a negative count would read as a sentinel nobody defined.
_MIN_FRAGMENTS = 0

# Symbolic tokens from closed sets, never prose. The CHECKs below pin which, and
# the widths are the ``corpusconsentevent`` convention rather than a measurement
# of today's longest member: a column sized to the current vocabulary is one that
# has to be migrated the first time a member is renamed.
_STAGE_WIDTH = 20
_OUTCOME_WIDTH = 20
_TRIGGER_WIDTH = 20
_JOB_ID_WIDTH = 36
_FAILURE_CODE_WIDTH = 32
_MIN_ATTEMPTS = 1

#: A run starts with every admission it has made answered: nothing to doubt yet.
_NO_UNANSWERED_ADMISSION = "0"

#: The rows the vault pass tick reads (#3879): a rung still in flight that has
#: been handed a time to be advanced at. Frozen as literals because the
#: migration that builds the index must keep meaning the same thing.
DUE_ROW_CONDITION = "outcome IN ('queued', 'attempted') AND next_check_at IS NOT NULL"

#: Every occasion a pass may be recorded under, as stored. Mirrors
#: :class:`services.creek_vault_pipeline.VaultPipelineTrigger`, which a model may
#: not import; ``tests/test_corpus_import_complete.py`` pins the two together.
#: ``bulk_import`` is one whole pass after a bulk upload drains (#3773);
#: ``on_demand`` is the same pass, pressed by the owner from the dashboard;
#: ``on_demand_stage`` is one stage alone, pressed from that stage's own row.
PIPELINE_TRIGGERS: tuple[str, ...] = (
    "journal_write",
    "document_import",
    "bulk_import",
    "on_demand",
    "on_demand_stage",
)


class VaultPipelineOutcome(enum.StrEnum):
    """Where one durable rung is in its admission lifecycle.

    Seven members, separating promised work, uncertain admission, incomplete
    work, failure, ambiguity, and work deliberately not started.
    ``INCOMPLETE`` is Creek's ``complete: false``: the model's pass still has
    work to do. A keyword sort is never recorded as one (#3817) -- it is
    ``FAILED``, with the reason ``inference_unavailable``. The labels already
    written are real and the stages that read them may run. Folding this into
    ``COMPLETED`` would lose the reason to come back; folding it into ``FAILED``
    would stand down a stage that in fact wrote usable labels.

    Values are stored, so they are a persisted vocabulary and must not be
    reworded without a migration.

    Attributes:
        QUEUED: A joined write durably promised one follow-up, but no socket has
            opened for it yet. It is inserted in the same transaction that
            terminalizes the snapshot it follows, and startup may claim it.
        ATTEMPTED: The row was written and committed *before* the vault was
            dialled, and no answer has replaced it yet. It is what makes the
            stamp visible to a concurrent request while the call is still in
            flight -- without it, every request arriving during one pass reads
            an empty log and dials the vault too. A row left in this state is a
            process that died mid-call, and it is read as "attempted, outcome
            unknown": it holds the interval closed, and it does not count as a
            classification having landed.
        COMPLETED: The vault ran the stage and reported it clean.
        INCOMPLETE: The model's classification pass skipped some fragments.
            Only a classification pass can report this; the linker has no
            per-fragment error accumulator to collapse. Rows written before
            #3817 may also record a keyword sort this way.
        FAILED: The stage definitively failed or was refused after its bounded
            retry path. A timeout or lost answer alone is not sufficient.
        AMBIGUOUS: Bounded retries were exhausted without a terminal answer.
            The vault may still have landed an idempotent pass, so this outcome
            must never be promoted into proof that it failed.
        DEFERRED: The ladder chose not to send this stage at all: the vault
            was still running another pass that would have answered it
            ``busy``, or the clustering stage's embeddings did not finish in
            this pass and a cold cache would have timed it out. No socket was
            opened, so the row carries no attempt, and it closes no window --
            the stage stays due for the next pass.
    """

    QUEUED = "queued"
    ATTEMPTED = "attempted"
    COMPLETED = "completed"
    INCOMPLETE = "incomplete"
    FAILED = "failed"
    AMBIGUOUS = "ambiguous"
    DEFERRED = "deferred"


def _quoted(values: tuple[str, ...]) -> str:
    """Render enum values as the quoted SQL literal list a CHECK reads."""
    return ", ".join(f"'{value}'" for value in values)


#: The rungs a new row may name: the live ladder.
LIVE_STAGES: tuple[str, ...] = tuple(stage.value for stage in VaultPipelineStage)

#: Every word the ``stage`` column admits, in the order the deployed CHECK lists
#: them: the live rungs, and ``temporal`` where it always stood. Retiring a rung
#: (#3817) leaves its rows in the table, so the CHECK keeps admitting the word
#: and no migration rewrites it; :data:`LIVE_STAGES` is what every read filters
#: on, so a retired row is never shown, resumed or counted as going.
STORED_STAGES: tuple[str, ...] = (LIVE_STAGES[0], *RETIRED_PIPELINE_STAGES, *LIVE_STAGES[1:])


def _stage_check() -> CheckConstraint:
    """CHECK that a row names a rung the ladder has, or once had, and no other word."""
    return CheckConstraint(
        f"stage IN ({_quoted(STORED_STAGES)})",
        name="ck_vaultpipelinerun_stage_valid",
    )


def _outcome_check() -> CheckConstraint:
    """CHECK that a row names one state in the durable admission lifecycle."""
    return CheckConstraint(
        f"outcome IN ({_quoted(tuple(outcome.value for outcome in VaultPipelineOutcome))})",
        name="ck_vaultpipelinerun_outcome_valid",
    )


def _fragments_seen_check() -> CheckConstraint:
    """CHECK that the number of fragments a stage looked at is a count."""
    return CheckConstraint(
        f"fragments_seen >= {_MIN_FRAGMENTS}",
        name="ck_vaultpipelinerun_fragments_seen_range",
    )


def _fragments_touched_check() -> CheckConstraint:
    """CHECK that the number of fragments a stage acted on is a count."""
    return CheckConstraint(
        f"fragments_touched >= {_MIN_FRAGMENTS}",
        name="ck_vaultpipelinerun_fragments_touched_range",
    )


def _fragments_lost_check() -> CheckConstraint:
    """CHECK that the number of fragments a stage dropped is a count."""
    return CheckConstraint(
        f"fragments_lost >= {_MIN_FRAGMENTS}",
        name="ck_vaultpipelinerun_fragments_lost_range",
    )


def _praxis_marked_check() -> CheckConstraint:
    """CHECK that a praxis count is a count, and is kept on a classification row alone."""
    return CheckConstraint(
        f"praxis_marked IS NULL OR (stage = '{VaultPipelineStage.CLASSIFY.value}'"
        f" AND praxis_marked >= {_MIN_FRAGMENTS})",
        name="ck_vaultpipelinerun_praxis_marked_range",
    )


def _trigger_check() -> CheckConstraint:
    """CHECK the trigger when a new durable run records one."""
    return CheckConstraint(
        f"trigger IS NULL OR trigger IN ({_quoted(PIPELINE_TRIGGERS)})",
        name="ck_vaultpipelinerun_trigger_valid",
    )


def _follow_up_trigger_check() -> CheckConstraint:
    """CHECK the content-free scope requested by a write that joined this run."""
    return CheckConstraint(
        f"follow_up_trigger IS NULL OR follow_up_trigger IN ({_quoted(PIPELINE_TRIGGERS)})",
        name="ck_vaultpipelinerun_follow_up_trigger_valid",
    )


def _failure_code_check() -> CheckConstraint:
    """CHECK that a reason is a published code, and is recorded only on a failure."""
    codes = _quoted(tuple(code.value for code in VaultJobFailureCode))
    return CheckConstraint(
        f"failure_code IS NULL OR (outcome = 'failed' AND failure_code IN ({codes}))",
        name="ck_vaultpipelinerun_failure_code_valid",
    )


#: The outcomes recorded before any wire attempt: a promised follow-up, and a
#: stage the ladder deliberately did not send.
UNATTEMPTED_OUTCOMES: tuple[str, ...] = (
    VaultPipelineOutcome.QUEUED.value,
    VaultPipelineOutcome.DEFERRED.value,
)


def _attempt_count_check() -> CheckConstraint:
    """CHECK that only an unsent row -- queued or deferred -- has no wire attempt."""
    unattempted = _quoted(UNATTEMPTED_OUTCOMES)
    return CheckConstraint(
        f"(outcome IN ({unattempted}) AND attempt_count = 0) OR "
        f"(outcome NOT IN ({unattempted}) AND attempt_count >= {_MIN_ATTEMPTS})",
        name="ck_vaultpipelinerun_attempt_count_range",
    )


def _resume_claim_check() -> CheckConstraint:
    """CHECK that a startup lease always has both its owner and its clock."""
    return CheckConstraint(
        "(resume_claim_id IS NULL AND resume_claimed_at IS NULL) OR "
        "(resume_claim_id IS NOT NULL AND resume_claimed_at IS NOT NULL)",
        name="ck_vaultpipelinerun_resume_claim_complete",
    )


class VaultPipelineRun(SQLModel, table=True):
    """One logical run of one stage in the vault ontologization ladder.

    The three counts are the two pipeline responses read through one vocabulary,
    because the scheduler that writes them does not care which route answered.
    For a classification pass they are fragments visited, fragments whose
    frontmatter was rewritten, and zero — that pass loses nothing — plus
    ``praxis_marked``, the one count only that pass carries. For a linker
    stage they are fragments loaded, links (or eddies, or threads) emitted, and
    fragments dropped to noise because their cluster stayed oversized after the
    split budget was spent. For the voice pass (#3816) they are voice profiles
    written, register samples written, and stale samples removed -- copies whose
    fragment left the corpus.

    ``fragments_lost`` is the one worth reading twice. Creek publishes it rather
    than folding it away because a caller who cannot see it reads a lossy pass as
    a clean one, and it is kept here for the same reason: those fragments carry
    no link at all, and a corpus quietly missing some of its threads is exactly
    the failure this whole table exists to make visible.

    ``user_id`` and not a vault url, because the account is what the ladder is
    driven on behalf of and what the interval is measured per. It is also the
    only key that covers both kinds of vault this deployment can reach: an
    account with its own connection has a ``uservaultconfig`` row, and the owner
    of a deployment-wide vault has none, so a stamp hung off that table would
    silently exempt the second from every interval it defines.
    """

    __tablename__ = "vaultpipelinerun"

    # The read is always "this account's attempts at this stage, newest first",
    # so the index carries the filter, the discriminator and the ordering key and
    # answers it in one scan. ``user_id`` deliberately carries no index of its
    # own: the composite covers it as a prefix, and a second index over the same
    # column would be paid for on every insert to serve a query the first one
    # already serves. Declared here as well as in the migration so
    # ``alembic check`` sees no drift.
    __table_args__ = (
        Index("ix_vaultpipelinerun_user_id_stage_id", "user_id", "stage", "id"),
        Index("ix_vaultpipelinerun_outcome_id", "outcome", "id"),
        # The tick's one read: active rows whose check is due, oldest due first.
        # Partial, because a settled row is never due again and the table is
        # mostly settled history.
        Index(
            "ix_vaultpipelinerun_due_next_check_at",
            "next_check_at",
            postgresql_where=text(DUE_ROW_CONDITION),
            sqlite_where=text(DUE_ROW_CONDITION),
        ),
        Index(
            "ix_vaultpipelinerun_active_user_stage_unique",
            "user_id",
            "stage",
            unique=True,
            postgresql_where=text("outcome IN ('queued', 'attempted')"),
            sqlite_where=text("outcome IN ('queued', 'attempted')"),
        ),
        _stage_check(),
        _outcome_check(),
        _trigger_check(),
        _follow_up_trigger_check(),
        _attempt_count_check(),
        _failure_code_check(),
        _resume_claim_check(),
        _fragments_seen_check(),
        _fragments_touched_check(),
        _fragments_lost_check(),
        _praxis_marked_check(),
    )

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="user.id", ondelete="CASCADE")
    stage: str = Field(max_length=_STAGE_WIDTH)
    outcome: str = Field(max_length=_OUTCOME_WIDTH)
    trigger: str | None = Field(default=None, max_length=_TRIGGER_WIDTH)
    follow_up_trigger: str | None = Field(default=None, max_length=_TRIGGER_WIDTH)
    job_id: str | None = Field(default=None, max_length=_JOB_ID_WIDTH)
    #: Why a ``failed`` run failed, when the vault published a reason the writer
    #: can act on (a :class:`~domain.creek_vault.VaultJobFailureCode` value, Creek
    #: contract 0.26). A symbolic token, never vendor text; ``NULL`` on every
    #: other row. It is what lets Settings say a writer's key was refused.
    failure_code: str | None = Field(default=None, max_length=_FAILURE_CODE_WIDTH)
    attempt_count: int = Field(default=_MIN_ATTEMPTS, nullable=False)
    resume_claim_id: str | None = Field(default=None, max_length=_JOB_ID_WIDTH)
    resume_claimed_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    #: When the vault pass tick should next advance this row (#3879): read the
    #: job it holds, resubmit it after a cooldown, or submit it if it is queued.
    #: ``NULL`` on a row no tick has been handed -- one a request or an
    #: in-process continuation is still driving -- and meaningless once the row
    #: is settled. Zoned for the reason ``ran_at`` is.
    next_check_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    #: Whether an admission of this run went unanswered, so the vault may have
    #: landed it (#3879). The tick advances a run across many processes and
    #: cannot carry that doubt in memory between two steps, and it decides how
    #: a run that spends its attempts is closed: ``ambiguous``, never ``failed``.
    admission_unanswered: bool = Field(
        default=False,
        sa_column=Column(Boolean(), nullable=False, server_default=_NO_UNANSWERED_ADMISSION),
    )
    #: Whether this run's latest submit carried the writer's own provider key
    #: (#4156). Only such a run says anything about that key, so only it can
    #: clear the refused-key notice. False until a submit carries one, and on
    #: every linker row. ``NULL`` is a row recorded before the column: nobody
    #: noted it, and it is read as it always was, as if it had carried the key.
    keyed: bool | None = Field(default=False, sa_column=Column(Boolean(), nullable=True))
    fragments_seen: int = Field(nullable=False)
    fragments_touched: int = Field(nullable=False)
    fragments_lost: int = Field(nullable=False)
    #: Fragments a classification pass raised to a stronger praxis potential,
    #: as the model judged it (#3814). ``NULL`` on every linker row, on every
    #: row recorded before the column, and on a pass from a vault whose count
    #: may be keyword-made (:data:`~domain.vault_model_only.PRAXIS_BY_MODEL_SINCE_MINOR`).
    #: Zero is an answer: the model read the writing and marked nothing new.
    praxis_marked: int | None = Field(default=None, nullable=True)
    ran_at: datetime = Field(
        default_factory=lambda: datetime.now(UTC),
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
