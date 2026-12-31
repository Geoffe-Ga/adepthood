from datetime import UTC, datetime
from typing import TYPE_CHECKING, Optional

from sqlalchemy import Boolean, Column, DateTime, String
from sqlmodel import Field, Relationship, SQLModel

from domain.dates import compute_next_reset

if TYPE_CHECKING:
    from .habit import Habit
    from .journal_entry import JournalEntry
    from .prompt_response import PromptResponse
    from .stage_progress import StageProgress
    from .user_depth_preferences import UserDepthPreferences
    from .user_ui_flags import UserUiFlags
    from .user_vault_config import UserVaultConfig


def _default_reset_date() -> datetime:
    """Initial ``monthly_reset_date`` for a newly created user — first-of-next-month UTC."""
    return compute_next_reset(datetime.now(UTC))


# IANA timezone fallback used both as the column default and as the runtime
# default in ``domain.dates`` when a user row was created before the
# timezone column existed (legacy rows backfilled to ``"UTC"``).
DEFAULT_USER_TIMEZONE = "UTC"

# Ceiling on the human-readable name shown beside a user's shared content.
# Generous enough for a full legal name in any script, short enough that the
# value stays renderable in a single line of UI — and, because it is enforced
# at the request boundary too, an over-long name is refused rather than
# silently truncated into a name its owner never chose.
DISPLAY_NAME_MAX_LENGTH = 120


class User(SQLModel, table=True):
    """Represents a user account.

    Tracks relationships to habits, journal entries, weekly responses,
    and APTITUDE stage progress.

    AI resonance access uses a two-bucket wallet:

    * ``monthly_messages_used`` / ``monthly_reset_date`` — a free monthly
      allocation (see ``BOTMASON_MONTHLY_CAP``) that resets on the first of
      every month.
    * ``offering_balance`` — purchased or gifted credits that never expire
      and are only drawn down once the monthly allocation is exhausted.

    The ``timezone`` column stores the user's IANA timezone (e.g.
    ``"America/Los_Angeles"``).  It defaults to ``"UTC"`` so legacy rows
    and new signups that decline to share their timezone keep working;
    the frontend sends the browser's resolved zone on signup.  Streak and
    daily-completion math reads this column via :mod:`domain.dates` to
    avoid the UTC/local boundary drift family of bugs (BUG-STREAK-002,
    BUG-HABIT-006, BUG-GOAL-004).
    """

    id: int | None = Field(default=None, primary_key=True)
    is_admin: bool = Field(default=False, nullable=False)
    offering_balance: int = Field(default=0)
    monthly_messages_used: int = Field(default=0)
    monthly_reset_date: datetime = Field(
        default_factory=_default_reset_date,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    email: str = Field(unique=True, index=True, max_length=254)
    # BUG-AUTH-018: ``password_hash`` previously defaulted to ``""`` so a
    # row could (in test fixtures, badly-written admin scripts, or a future
    # signup-flow regression) be persisted without a real hash.  An empty
    # string is not a valid bcrypt digest -- ``_verify_password`` would
    # raise on it -- but the column itself was happy to accept it.  Drop
    # the default so SQLModel forces every caller to supply a hash and a
    # blank-password account becomes impossible at the schema level.
    password_hash: str = Field(min_length=1)
    # The name the user goes by, when they have supplied one.  Written once, at
    # account creation, from whatever the sign-in path knew: a social provider's
    # verified ``name`` claim, or (for Sign in with Apple, which never puts the
    # name in the token) the name the client forwarded on the first
    # authorization.  ``None`` is the ordinary steady state -- password signups
    # supply no name -- so every reader must carry a fallback.  Nullable with no
    # server default so existing rows need no backfill.
    display_name: str | None = Field(default=None, max_length=DISPLAY_NAME_MAX_LENGTH)
    timezone: str = Field(
        default=DEFAULT_USER_TIMEZONE,
        sa_column=Column(
            String(64),
            nullable=False,
            server_default=DEFAULT_USER_TIMEZONE,
        ),
    )
    created_at: datetime = Field(
        default_factory=lambda: datetime.now(UTC),
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    # BUG-MODEL-001: account-state flags so the auth + admin layers
    # have a soft-disable / verification surface without hard-deleting
    # rows.  All three default to "active fresh user" so existing
    # signups keep working without a backfill.
    #
    # ``is_active`` -- false means the account is soft-disabled (banned,
    # paused, awaiting moderation).  Auth helpers consult this to
    # reject login on a row that exists but is gated.
    #
    # ``email_verified`` -- false until the user clicks the
    # verification link.  Reserved for the verification-flow phase:
    # routers that gate sensitive actions (wallet top-up, BotMason,
    # etc.) will consult this once the verification UX ships.  No
    # auth helper currently reads it, so existing signups continue
    # to authenticate exactly as before.
    #
    # ``deleted_at`` -- reserved soft-delete timestamp.  Nothing writes
    # it today: account deletion hard-deletes the row
    # (``services.account_deletion``), and no retention window exists
    # for an account (#3063).  Auth helpers still treat a non-NULL value
    # as gone (login fails, lookups filter it out), so a future pause
    # feature would be honoured without a schema change.
    is_active: bool = Field(
        default=True,
        sa_column=Column(Boolean(), nullable=False, server_default="1"),
    )
    email_verified: bool = Field(
        default=False,
        sa_column=Column(Boolean(), nullable=False, server_default="0"),
    )
    deleted_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    # Password recovery (SPEC §R7 option a): a successful
    # ``/auth/password-reset/confirm`` advances this timestamp so every
    # token minted before the reset is rejected by
    # ``_decode_token_payload``'s ``iat`` check.  This is the
    # "log out everywhere" lever -- one column update revokes the
    # entire outstanding-JWT fleet without having to enumerate
    # individual ``jti`` rows.  ``NULL`` means "no reset has happened",
    # which is the existing-user steady state and disables the gate
    # entirely so legacy tokens keep working.
    password_changed_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    # When this person last signed out everywhere (Settings). Every session made
    # at or before it is refused, the same lever as ``password_changed_at``
    # without a new password. ``NULL`` means they never have.
    signed_out_everywhere_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    habits: list["Habit"] = Relationship(back_populates="user")
    journals: list["JournalEntry"] = Relationship(back_populates="user")
    responses: list["PromptResponse"] = Relationship(back_populates="user")
    stage_progress: Optional["StageProgress"] = Relationship(back_populates="user")
    depth_preferences: Optional["UserDepthPreferences"] = Relationship(
        back_populates="user",
        sa_relationship_kwargs={"passive_deletes": True},
    )
    ui_flags: Optional["UserUiFlags"] = Relationship(
        back_populates="user",
        sa_relationship_kwargs={"passive_deletes": True},
    )
    vault_config: Optional["UserVaultConfig"] = Relationship(
        back_populates="user",
        sa_relationship_kwargs={"passive_deletes": True},
    )
