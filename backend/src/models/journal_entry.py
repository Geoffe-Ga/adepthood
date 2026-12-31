import enum
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    Column,
    DateTime,
    Index,
    Integer,
    String,
    and_,
    event,
    text,
)
from sqlalchemy.engine import Connection
from sqlalchemy.orm import Mapper
from sqlalchemy.orm.attributes import get_history
from sqlmodel import Field, Relationship, SQLModel

from domain.constants import TOTAL_STAGES
from domain.reflection_hierarchy import ReflectionLevel
from security.idempotency import IDEMPOTENCY_DIGEST_COLUMN_WIDTH
from services.journal_encryption import EncryptedJSONList, EncryptedString

# The inclusive lower bound of a valid Aspect tag. The upper bound is
# ``TOTAL_STAGES`` (an Aspect == a stage 1..TOTAL_STAGES), so the range never
# drifts from the curriculum length.
ASPECT_MIN = 1

# Maximum length of a journal entry title. Shared with the write-boundary
# schemas (JournalEntryUpdate, PromptSubmit) so the DB column bound and the
# request validation can't drift.
JOURNAL_TITLE_MAX_LENGTH = 200
#: Width of an opaque vault-destination fingerprint (hex characters).
VAULT_DESTINATION_WIDTH = 32

# Bound at module scope so the partial unique index's ``*_where`` predicates can
# resolve these columns by name at table-creation time (mirrors
# :mod:`models.invitation_signal`). They are detached references used only by the
# predicate — the real columns are declared as ``Field``s on the model — so both
# Postgres and SQLite render the same ``IS NULL`` / ``IS NOT NULL`` form and the
# partial index stays drift-free against the migration.
_REFLECTION_SCOPE_COLUMN = Column("reflection_scope_key", String, nullable=True)
_DELETED_AT_COLUMN = Column("deleted_at", DateTime(timezone=True), nullable=True)
_IDEM_KEY_COLUMN = Column("idem_key", String(IDEMPOTENCY_DIGEST_COLUMN_WIDTH), nullable=True)

if TYPE_CHECKING:
    from .completion_suggestion import CompletionSuggestion
    from .marginalia import Marginalia
    from .promoted_quote import PromotedQuote
    from .user import User


class JournalTag(enum.StrEnum):
    """Extensible tag for journal entries.

    Stored as a plain string column so new values can be added without
    a database migration — the Python enum validates at the application layer.
    """

    FREEFORM = "freeform"
    STAGE_REFLECTION = "stage_reflection"
    PRACTICE_NOTE = "practice_note"
    HABIT_NOTE = "habit_note"
    # Weekly-prompt submissions share the journal stream but need a
    # distinct tag so stage-scoped aggregates (filtered by
    # ``STAGE_REFLECTION``) do not double-count them.
    WEEKLY_PROMPT = "weekly_prompt"
    # A review that closes a layer of the nested APTITUDE calendar (week,
    # stage, section, or course). Carries a ``reflection_level`` /
    # ``reflection_scope_key`` pair pinning which layer it summarizes.
    HIERARCHICAL_REFLECTION = "hierarchical_reflection"


class EntryStatus(enum.StrEnum):
    """Lifecycle of a long-form journal entry, backing ``JournalEntry.status``.

    ``draft`` while being written; ``finished`` once committed.
    """

    DRAFT = "draft"
    FINISHED = "finished"


class JournalClassification(enum.StrEnum):
    """Privacy tier of a journal entry — "you choose your depth" (issue #894).

    ``public`` may be shared; ``personal`` is the default private tier;
    ``intimate`` is the most sensitive tier (issue #895 will keep intimate
    entries away from cloud LLMs). Stored as a plain string column with a DB
    CHECK so the persisted set can't drift from this enum.
    """

    PUBLIC = "public"
    PERSONAL = "personal"
    INTIMATE = "intimate"


def _classification_check() -> CheckConstraint:
    """CHECK derived from ``JournalClassification`` so the DB set can't drift."""
    quoted = ", ".join(f"'{c.value}'" for c in JournalClassification)
    return CheckConstraint(
        f"classification IN ({quoted})",
        name="ck_journalentry_classification_valid",
    )


def _reflection_level_check() -> CheckConstraint:
    """CHECK derived from ``ReflectionLevel`` so the DB set can't drift from the enum."""
    quoted = ", ".join(f"'{level.value}'" for level in ReflectionLevel)
    return CheckConstraint(
        f"reflection_level IS NULL OR reflection_level IN ({quoted})",
        name="ck_journalentry_reflection_level_valid",
    )


def _reflection_scope_paired_check() -> CheckConstraint:
    """CHECK that ``reflection_level`` and ``reflection_scope_key`` are set (or unset) together."""
    return CheckConstraint(
        "(reflection_level IS NULL) = (reflection_scope_key IS NULL)",
        name="ck_journalentry_reflection_scope_paired",
    )


def _aspect_range_check(column: str, name: str) -> CheckConstraint:
    """CHECK that ``column`` is NULL or a valid Aspect (1..``TOTAL_STAGES``).

    The bound is derived from ``TOTAL_STAGES`` so the persisted range can't
    drift from the curriculum length. The migration installs the identical SQL.
    """
    return CheckConstraint(
        f"{column} IS NULL OR {column} BETWEEN {ASPECT_MIN} AND {TOTAL_STAGES}",
        name=name,
    )


def _chord_shape_check() -> CheckConstraint:
    """CHECK that a secondary Aspect requires a distinct primary Aspect.

    A secondary tag is only meaningful atop a primary, and a chord's two notes
    must differ — so a secondary with no primary, or one equal to the primary,
    is rejected. The migration installs the identical SQL.
    """
    return CheckConstraint(
        "secondary_aspect IS NULL "
        "OR (primary_aspect IS NOT NULL AND secondary_aspect != primary_aspect)",
        name="ck_journalentry_chord_shape",
    )


class JournalEntry(SQLModel, table=True):
    """Stores a user's journal reflection, optionally paired with an AI resonance response.

    A ``sender`` of ``'bot'`` marks an AI resonance reply rather than a chat turn.

    Supports context tagging for stage reflections, practice notes, and
    habit-related thoughts.

    BUG-JOURNAL-007: hard delete is replaced with a soft-delete ``deleted_at``
    column so the ``LLMUsageLog.journal_entry_id`` FK is never orphaned.  All
    read endpoints filter ``deleted_at IS NULL`` and no recovery path is
    exposed.  There is no automatic retention window: a soft-deleted row and
    its derivatives persist until account deletion or an operator purge
    (#3063; the lifetime is declared in ``domain.retention``).
    """

    # ``ix_journalentry_deleted_at`` is created by migration ``a0b1c2d3e4f5``
    # (BUG-JOURNAL-007).  ``ix_journalentry_user_sender_deleted`` is created by
    # migration ``e3f4a5b6c7d8`` (issue #469): ``load_recent_conversation``
    # filters on ``(user_id, sender, deleted_at)`` and orders by ``id DESC``, so
    # this composite index covers that hot chat read.
    # ``ix_journalentry_user_timestamp_id`` is created by migration
    # ``f8a9b0c1d2e3``: the list endpoint orders by ``(timestamp DESC, id DESC)``
    # (so backdated entries sort by date, not insertion id), and this composite
    # index over ``(user_id, timestamp, id)`` covers that read.  All are declared
    # here so the model and migrations agree — ``alembic check`` otherwise reports
    # the indexes as drift and fails CI.
    __table_args__ = (
        Index("ix_journalentry_deleted_at", "deleted_at"),
        Index("ix_journalentry_vault_landing_at", "vault_landing_at"),
        Index("ix_journalentry_user_sender_deleted", "user_id", "sender", "deleted_at"),
        Index("ix_journalentry_user_timestamp_id", "user_id", "timestamp", "id"),
        _classification_check(),
        _aspect_range_check("primary_aspect", "ck_journalentry_primary_aspect_range"),
        _aspect_range_check("secondary_aspect", "ck_journalentry_secondary_aspect_range"),
        _chord_shape_check(),
        _reflection_level_check(),
        _reflection_scope_paired_check(),
        # At most one *live* entry may hold a given (user, scope) coordinate: a
        # partial unique index over live rows (``deleted_at IS NULL``) that
        # excludes NULL scopes, so soft-deleting an entry frees its scope for
        # reuse and freeform (scopeless) entries never collide. Both dialects
        # render the same predicate; the migration installs the identical index.
        Index(
            "ix_journalentry_user_reflection_scope",
            "user_id",
            "reflection_scope_key",
            unique=True,
            postgresql_where=and_(
                _REFLECTION_SCOPE_COLUMN.is_not(None),
                _DELETED_AT_COLUMN.is_(None),
            ),
            sqlite_where=and_(
                _REFLECTION_SCOPE_COLUMN.is_not(None),
                _DELETED_AT_COLUMN.is_(None),
            ),
        ),
        # One entry per (user, Idempotency-Key digest), so a create retried after
        # its answer was lost resolves to the row it already wrote (#2936). Unlike
        # the scope index this one is deliberately NOT partial on ``deleted_at``:
        # a key whose entry was since deleted stays spent, so a late retry can
        # neither resurrect the deleted writing nor quietly write it again.
        Index(
            "ix_journalentry_user_idem_key",
            "user_id",
            "idem_key",
            unique=True,
            postgresql_where=_IDEM_KEY_COLUMN.is_not(None),
            sqlite_where=_IDEM_KEY_COLUMN.is_not(None),
        ),
    )

    id: int | None = Field(default=None, primary_key=True)
    timestamp: datetime = Field(
        default_factory=lambda: datetime.now(UTC),
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    # Encrypted at rest via EncryptedString (audit-destub-05b). No Field
    # max_length here (it can't coexist with sa_column, and ciphertext exceeds
    # the plaintext so the column is Text): the 10k input cap is enforced at the
    # write boundary by JournalMessageCreate
    # (max_length=JOURNAL_MESSAGE_MAX_LENGTH) plus the router's sanitizer.
    message: str = Field(sa_column=Column(EncryptedString(), nullable=False))
    # Long-form page metadata: an optional title and a draft/finished lifecycle.
    # ``message`` remains the body. ``updated_at`` tracks the last edit.
    # Encrypted at rest alongside the body: a title is the user's own words about
    # the entry and is often the most disclosing line on the page, so leaving it
    # in the clear beside the ciphertext would give a stolen dump an index of
    # everything the body protects. Nothing filters or orders by it, so the cap
    # (enforced by the request schemas + the sanitizer) is all the column needs.
    title: str | None = Field(default=None, sa_column=Column(EncryptedString(), nullable=True))
    status: str = Field(default=EntryStatus.DRAFT, max_length=20)
    # Privacy tier; defaults to ``personal``. The DB CHECK in ``__table_args__``
    # pins the persisted value to the JournalClassification set.
    classification: str = Field(default=JournalClassification.PERSONAL, max_length=20)
    # Chord tagging: an optional primary Aspect (a stage 1..TOTAL_STAGES) and an
    # optional secondary. The CHECKs in ``__table_args__`` pin both to the valid
    # range and enforce the chord shape (a secondary requires a distinct primary).
    primary_aspect: int | None = Field(default=None)
    secondary_aspect: int | None = Field(default=None)
    sender: str = Field(max_length=10)  # 'user' or 'bot'
    user_id: int = Field(foreign_key="user.id", ondelete="CASCADE")
    tag: str = Field(default=JournalTag.FREEFORM, max_length=50)
    # Hierarchical-reflection scope: which calendar layer this entry closes and
    # its ``c{cycle}:{token}`` key. The paired CHECK keeps the two in lock-step.
    reflection_level: str | None = Field(default=None, max_length=20)
    reflection_scope_key: str | None = Field(default=None, max_length=30)
    practice_session_id: int | None = Field(default=None, foreign_key="practicesession.id")
    user_practice_id: int | None = Field(default=None, foreign_key="userpractice.id")
    # Creek Vault write-path linkage. ``vault_ref`` is the opaque handle a
    # successful vault ingest returns; ``vault_tags`` holds the Frequency /
    # Wavelength-phase tags the vault classified. Both stay NULL for entries never
    # sent to a vault and after Creek confirms withdrawal. A newly-intimate or
    # deleting row may retain both temporarily as its durable retry marker when
    # Creek is offline; the row is not hidden or deleted until that confirmation.
    # ``vault_ref`` is declared with no length to match the migration exactly
    # (drift-free). ``vault_tags`` says what the vault found in the writing, so
    # it is encrypted at rest like the writing (#3263): ``EncryptedJSONList``
    # stores the JSON of the labels as ``EncryptedString`` ciphertext. It is
    # only ever null-checked in Python, never queried inside in SQL. Both are
    # nullable so the write path is purely additive over existing rows.
    vault_ref: str | None = Field(default=None, sa_column=Column(String, nullable=True))
    vault_tags: list[str] | None = Field(
        default=None, sa_column=Column(EncryptedJSONList(), nullable=True)
    )
    # Which praxis pages a reflection or a letter showed beside this entry
    # (#4210): a mark each (:func:`services.entry_praxis.praxis_mark`), never a
    # title or an excerpt, so deleting the note a page came from leaves none of
    # its words here. Encrypted like everything read out of the writing.
    praxis_shown: list[str] | None = Field(
        default=None, sa_column=Column(EncryptedJSONList(), nullable=True)
    )
    # Opaque fingerprint of the vault this entry was offered to, written and
    # committed *before* the ingest is dialled. A withdrawal is trusted only
    # from that same destination: a replaced connection answering "unknown id,
    # withdrawn" proves nothing about the vault that actually holds the copy.
    # NULL for legacy rows and for entries never offered to a dialable vault.
    vault_destination: str | None = Field(
        default=None,
        max_length=VAULT_DESTINATION_WIDTH,
        nullable=True,
    )
    # A dialled ingest whose landing may still be in flight (#3905, #3918
    # review). Stamped under the entry's lock and committed *before* a save
    # dials an ingest its foreground budget may cut short; cleared once the save,
    # or the off-request continuation it hands the dial to, has reconciled the
    # answer. A stamp that outlives both -- a shutdown cancelled the
    # continuation and the process exited -- is worked by
    # :mod:`services.journal_vault_landing_recovery`. The stamp is also the
    # token a continuation clears only if no later dial replaced it.
    # ``vault_landing_destination`` is the vault that dial went to, kept apart
    # from ``vault_destination`` because a withdrawal confirmed meanwhile clears
    # that one. Content-free: a timestamp and an opaque fingerprint.
    vault_landing_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    vault_landing_destination: str | None = Field(
        default=None,
        max_length=VAULT_DESTINATION_WIDTH,
        nullable=True,
    )
    # Which text the vault holds (#3881). ``content_version`` is bumped each
    # time what a vault copy is made of -- the message or the tier -- changes
    # (:func:`_bump_content_version`), and ``vault_ingested_version`` records
    # the version the vault last ingested, written with ``vault_ref`` on a
    # landed send. An entry is owed a send when it has no ``vault_ref`` or its
    # ingested version is behind (:func:`services.corpus_vault_sort.vault_copy_owed`),
    # so a failed re-send after an edit is recorded rather than lost. A title
    # is not part of the copy and bumps nothing.
    content_version: int = Field(
        default=1,
        sa_column=Column(Integer, nullable=False, server_default=text("1")),
    )
    vault_ingested_version: int | None = Field(
        default=None, sa_column=Column(Integer, nullable=True)
    )
    # The ``content_version`` last checked for completed habits and practices
    # (#4160), so finishing the same words twice asks a model once. NULL: never
    # checked. Written by :mod:`services.completion_check_record`.
    completions_checked_version: int | None = Field(
        default=None, sa_column=Column(Integer, nullable=True)
    )
    # The entry's per-entry vault revision (Creek contract 0.52, #3917). Every
    # dial that replicates or withdraws the entry raises it by one under the
    # entry's lock and commits it before the dial, and sends it; Creek refuses a
    # write at or below the last revision it applied or withdrew. So a write
    # whose answer was lost can never land after a later withdrawal, and a
    # resend is N+1, never a replay of N. Zero means nothing revisioned has
    # been sent. BIGINT: Creek accepts up to 2**53 - 1. Content-free.
    vault_revision: int = Field(
        default=0,
        sa_column=Column(BigInteger, nullable=False, server_default=text("0")),
    )
    # When the consent backfill last *offered* this entry to the corpus writer,
    # whatever came of it. NULL means never offered. Not a record of success --
    # the fragment's own existence is that -- but of attention, and the sweep
    # orders on it: never-offered first, least-recently-offered next. Without
    # it, writing the classifier can place nowhere stays pending forever at the
    # head of a newest-first queue and every later grant re-selects the same
    # stuck rows, so an account whose recent entries are short or ambiguous
    # never has its older history reached at all. Ordering rather than
    # excluding, so a provider outage that touched everything is not a
    # permanent hole. See :mod:`services.corpus_backfill`; written by a
    # statement that restamps ``updated_at`` with its own value, because being
    # swept is not being edited.
    corpus_attempted_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    # SHA-256 digest of ``(user_id, Idempotency-Key)`` for a keyed create
    # (:func:`security.idempotency.hash_idem_key`); NULL for every unkeyed write,
    # including the weekly-prompt mirror, whose dedup lives on ``promptresponse``.
    # The raw header is never stored.
    idem_key: str | None = Field(
        default=None,
        sa_column=Column(String(IDEMPOTENCY_DIGEST_COLUMN_WIDTH), nullable=True),
    )
    # BUG-JOURNAL-007: soft-delete column.  ``None`` = live row; non-None = deleted.
    deleted_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    updated_at: datetime = Field(
        default_factory=lambda: datetime.now(UTC),
        sa_column=Column(
            DateTime(timezone=True),
            nullable=False,
            onupdate=lambda: datetime.now(UTC),
        ),
    )
    user: "User" = Relationship(back_populates="journals")
    marginalia: list["Marginalia"] = Relationship(
        back_populates="entry",
        sa_relationship_kwargs={
            "cascade": "all, delete-orphan",
            # A margin note may also name the page its past note is.
            "foreign_keys": "Marginalia.journal_entry_id",
        },
    )
    suggestions: list["CompletionSuggestion"] = Relationship(
        back_populates="entry",
        sa_relationship_kwargs={"cascade": "all, delete-orphan"},
    )
    # ``PromotedQuote`` carries two FKs back to ``journalentry`` (its source and,
    # optionally, the entry it was later folded into); this relationship binds
    # only the source side, so ``foreign_keys`` is required to disambiguate.
    promoted_quotes: list["PromotedQuote"] = Relationship(
        back_populates="source_entry",
        sa_relationship_kwargs={
            "cascade": "all, delete-orphan",
            "foreign_keys": "PromotedQuote.source_entry_id",
        },
    )


#: The columns a vault copy is made of: a change to either makes the copy stale.
_VAULT_COPY_FIELDS = ("message", "classification")


def _changed(entry: JournalEntry, field: str) -> bool:
    """Whether ``field`` holds a different value than the row did when loaded."""
    history = get_history(entry, field)
    return bool(history.added) and list(history.added) != list(history.deleted)


@event.listens_for(JournalEntry, "before_update")
def _bump_content_version(
    _mapper: Mapper[JournalEntry], _connection: Connection, entry: JournalEntry
) -> None:
    """Bump the entry's text version when its message or tier changes (#3881).

    In the ORM flush, so every writer of the text -- the journal routes, a
    folded quote, a photograph appended -- bumps it without remembering to.
    """
    if any(_changed(entry, field) for field in _VAULT_COPY_FIELDS):
        entry.content_version = (entry.content_version or 1) + 1
