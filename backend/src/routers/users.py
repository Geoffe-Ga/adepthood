"""User profile endpoints.

``PUT /users/me/timezone`` lets a user correct the IANA timezone stored at
signup (issue #261) — needed when they travel, immigrate, or signed up on a
device whose clock / zone was wrong. Without it, streak and daily-completion
math would use the original zone forever, re-introducing the off-by-one
boundary bug PR #260 closed.

``DELETE /users/me`` is the in-app account-deletion path. Apple App Store
Review 5.1.1(v) requires one of any app that creates accounts, and GDPR
Art. 17 requires that it erase rather than deactivate. What it reaches, what
survives anonymised, and why, is declared once in
:mod:`domain.account_deletion` and executed by :mod:`services.account_deletion`.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import Annotated

from fastapi import Depends, status
from sqlalchemy.ext.asyncio import AsyncSession

from database import get_session
from dependencies.auth import get_current_user_model
from dependencies.creek_vault import account_has_configured_vault
from error_responses import build_router, refusal_responses
from errors import bad_request, service_unavailable
from models.user import User
from models.vault_activation import VaultActivationState
from schemas.account_deletion import (
    AccountDeletionReceipt,
    AccountDeletionRequest,
    VaultDisposition,
)
from schemas.timezone import TimezoneRead, TimezoneUpdate
from services.account_deletion import (
    Account,
    AccountVaultDisposition,
    DeletionReceipt,
    delete_account,
)
from services.account_egress_barrier import hold_account
from services.creek_provisioning import (
    load_vault_activation,
    request_vault_teardown,
)
from services.creek_provisioning_client import (
    FAILURE_PROVIDER_REJECTED,
    CreekProvisioningClient,
    get_creek_provisioning_client,
)
from services.habit_goblin_client import (
    HabitGoblinUnavailableError,
    HttpHabitGoblinClient,
    get_habit_goblin_client,
    habit_goblin_is_configured,
)

logger = logging.getLogger(__name__)

router = build_router(prefix="/users", tags=["users"])

# Deletion here is immediate and final: no grace period, no reversal window.
# A "deletion" that can be undone by logging back in is a deactivation, which
# is exactly what 5.1.1(v) refuses to accept — and a user who wanted a pause
# already has one, in simply not opening the app.
_ACCOUNT_DELETION_IS_RECOVERABLE = False

_CONFIRMATION_MISMATCH = "confirmation_email_mismatch"


async def _erase_authoritative_habits(
    client: HttpHabitGoblinClient | None,
    *,
    user_id: int,
) -> None:
    """Require authoritative Habit erasure before committing the local receipt."""
    if client is None:
        if habit_goblin_is_configured():
            raise service_unavailable("habit_goblin_unavailable")
        return
    try:
        await client.erase_account(user_id=user_id)
    except HabitGoblinUnavailableError:
        raise service_unavailable("habit_goblin_unavailable") from None


@router.put("/me/timezone", response_model=TimezoneRead)
async def update_my_timezone(
    payload: TimezoneUpdate,
    current_user: Annotated[User, Depends(get_current_user_model)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TimezoneRead:
    """Update the authenticated caller's IANA timezone.

    Validation mirrors signup (see :class:`~schemas.timezone.TimezoneUpdate`):
    an unknown or oversized name is rejected with 422 and blank input coerces
    to ``"UTC"``.  The dependency resolves the caller from their JWT, so only
    that user's own row is ever mutated.
    """
    previous = current_user.timezone
    current_user.timezone = payload.timezone
    session.add(current_user)
    await session.commit()
    logger.info(
        "timezone_changed",
        extra={
            "user_id": current_user.id,
            "old_timezone": previous,
            "new_timezone": payload.timezone,
        },
    )
    return TimezoneRead(timezone=payload.timezone)


def _confirms_own_address(typed: str, own_email: str) -> bool:
    """Whether the retyped address is the caller's own.

    Compared case-insensitively and with surrounding whitespace ignored, so a
    keyboard that capitalises the first letter cannot make a user who typed
    their address correctly look like they typed somebody else's.
    """
    return typed.strip().casefold() == own_email.strip().casefold()


def _to_receipt(receipt: DeletionReceipt) -> AccountDeletionReceipt:
    """Project the service's receipt onto the wire DTO."""
    return AccountDeletionReceipt(
        recoverable=_ACCOUNT_DELETION_IS_RECOVERABLE,
        rows_erased=receipt.rows_erased,
        erased=list(receipt.erased),
        anonymised=list(receipt.anonymised),
        retained=list(receipt.retained),
        vault=VaultDisposition(
            configured=receipt.vault_configured,
            purged=receipt.vault_disposition == "deleted",
            guidance=receipt.vault_guidance,
        ),
    )


async def _resolve_account_vault_disposition(
    session: AsyncSession,
    user_id: int,
    provisioning: CreekProvisioningClient,
) -> AccountVaultDisposition:
    """Resolve external erasure truth before the local sweep removes its rows."""
    activation = await load_vault_activation(session, user_id)
    if activation is not None:
        # Account erasure owns this teardown. Clear the managed-recovery marker
        # before dialing Creek so a concurrent poll or process restart can
        # never replace the allocation being erased with a fresh generation.
        activation.state = VaultActivationState.DELETING.value
        activation.recovery_requested_at = None
        activation.updated_at = datetime.now(UTC)
        session.add(activation)
        await session.commit()
        teardown = await request_vault_teardown(session, activation, provisioning)
        if teardown is not None:
            return AccountVaultDisposition.provisioned(teardown.state)
    if await account_has_configured_vault(session, user_id):
        return AccountVaultDisposition.manual()
    return AccountVaultDisposition.unconfigured()


async def _release_vault_after_failed_account_sweep(
    session: AsyncSession,
    user_id: int,
) -> None:
    """Leave a surviving account with an explicit, safe vault next step.

    Account erasure clears the managed-recovery marker before dialing Creek so
    neither a concurrent request nor restart can replace an allocation the user
    is deleting. If the later local sweep fails, that durable erasure claim must
    not become a dead end. A known Creek job returns to the terminal recovery
    choice, whose first action is another idempotent confirmed delete; a row that
    never acquired an upstream job can simply be removed for a clean restart.
    """
    await session.rollback()
    activation = await load_vault_activation(session, user_id)
    if (
        activation is None
        or activation.state != VaultActivationState.DELETING.value
        or activation.recovery_requested_at is not None
    ):
        await session.commit()
        return
    if activation.creek_job_id is None:
        await session.delete(activation)
    else:
        activation.state = VaultActivationState.FAILED.value
        activation.retryable = False
        activation.failure_reason = FAILURE_PROVIDER_REJECTED
        activation.updated_at = datetime.now(UTC)
        session.add(activation)
    await session.commit()


@router.delete(
    "/me",
    response_model=AccountDeletionReceipt,
    responses=refusal_responses((status.HTTP_503_SERVICE_UNAVAILABLE,)),
)
async def delete_my_account(
    payload: AccountDeletionRequest,
    current_user: Annotated[User, Depends(get_current_user_model)],
    session: Annotated[AsyncSession, Depends(get_session)],
    provisioning: Annotated[
        CreekProvisioningClient,
        Depends(get_creek_provisioning_client),
    ],
    habit_goblin: Annotated[
        HttpHabitGoblinClient | None,
        Depends(get_habit_goblin_client),
    ],
) -> AccountDeletionReceipt:
    """Erase the authenticated caller's account and personal data, irreversibly.

    The subject is resolved from the JWT alone — there is no ``user_id`` in the
    path or the body — so this route cannot be pointed at anybody else. The
    caller retypes their own email address as confirmation; a mismatch is a 400
    and touches nothing.

    The response enumerates the tables erased, the ones that survive with the
    account's name cleared off them, and what a user with a Creek Vault still
    has to purge themselves. Nothing here calls the vault, so an unreachable
    one cannot delay or block the erasure. When the independently deployed
    Habit Goblin is configured, however, it owns those records and must confirm
    their erasure before Adepthood commits its own content-free receipt.

    Erasure now also waits for this account's own in-flight outbound writes
    (:mod:`services.account_egress_barrier`), so no content is handed outward
    after the receipt. It is taken with ``on_unavailable="proceed"``: a lock
    connection that will not open refuses *egress* everywhere else, and must
    never refuse *this*, because erasure only ever reduces exposure.
    """
    if not _confirms_own_address(payload.confirm_email, current_user.email):
        raise bad_request(_CONFIRMATION_MISMATCH)
    user_id = current_user.id
    if user_id is None:  # pragma: no cover - a persisted row always has an id
        raise bad_request("account_not_persisted")
    async with hold_account(session, user_id, on_unavailable="proceed"):
        try:
            await _erase_authoritative_habits(habit_goblin, user_id=user_id)
            vault_disposition = await _resolve_account_vault_disposition(
                session,
                user_id,
                provisioning,
            )
            receipt = await delete_account(
                session,
                Account(user_id=user_id, email=current_user.email),
                vault_disposition=vault_disposition,
            )
        except Exception:
            try:
                await _release_vault_after_failed_account_sweep(session, user_id)
            except Exception:
                await session.rollback()
                logger.exception(
                    "account_deletion_vault_release_failed",
                    extra={"user_id": user_id},
                )
            raise
    return _to_receipt(receipt)
