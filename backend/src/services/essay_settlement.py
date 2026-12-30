"""How a kept letter is settled: its charge, its one settlement line, and its cache write.

Shared by both letter sources the essay route has -- the app provider and, for a
vault-bound writer, the vault itself (#3203) -- so a letter from either is
cached, stamped and billed under one rule (#623, #3062).
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy.ext.asyncio import AsyncSession

from models.marginalia import Marginalia
from models.wallet_audit import REASON_REFUND_DEMO, REASON_REFUND_NO_ESSAY
from services.inference_provenance import is_demo, stamp_letter
from services.llm_usage import (
    GenerationFeature,
    GenerationKey,
    GenerationOutcome,
    GenerationSettlement,
    GenerationUsage,
    log_generation_settled,
    record_llm_usage,
)
from services.marginalia import BotmasonResonanceLLM, InferenceReceipt, receipt_since
from services.wallet import SpendResult, log_committed_refund, refund_one_message

logger = logging.getLogger(__name__)

# An essay is one dial: ``generate_essay`` has no corrective retry.
ESSAY_ATTEMPTS = 1


@dataclass(frozen=True, slots=True)
class EssayCharge:
    """A first letter's deduction (``None`` when nobody paid) and its generation."""

    spent: SpendResult | None
    key: GenerationKey


def log_settled_essay(
    note: Marginalia, charge: EssayCharge, usage: GenerationUsage, outcome: GenerationOutcome
) -> None:
    """Write a committed essay's one settlement line (#623 PR3)."""
    log_generation_settled(
        GenerationSettlement(
            feature=GenerationFeature.ESSAY,
            user_id=note.user_id,
            key=charge.key,
            bucket=None if charge.spent is None else charge.spent.bucket,
            outcome=outcome,
            attempts=ESSAY_ATTEMPTS,
            usage=usage,
        )
    )


async def keep_letter(
    session: AsyncSession,
    note: Marginalia,
    essay: str,
    receipt: InferenceReceipt | None,
    charge: EssayCharge,
) -> GenerationOutcome:
    """Cache the letter with its source; hand a demo letter's unit back in the same commit.

    The letter's source is stamped beside the letter itself, so the two can
    never be committed apart. A stub letter is still cached -- the writer asked
    for it and sees it labelled as a demo -- but it is never billed (#3062).
    Returns the outcome the settlement line reports.
    """
    note.essay = essay
    note.essay_generated_at = datetime.now(UTC)
    stamp_letter(note, receipt)
    demo = is_demo(receipt)
    refund = None
    if demo and charge.spent is not None:
        refund = await refund_one_message(
            session, note.user_id, charge.spent, reason=REASON_REFUND_DEMO
        )
    await session.commit()
    log_committed_refund(refund)
    return GenerationOutcome.REFUNDED_DEMO if demo else GenerationOutcome.KEPT


async def settle_letter(
    session: AsyncSession,
    note: Marginalia,
    essay: str | None,
    llm: BotmasonResonanceLLM,
    charge: EssayCharge,
) -> None:
    """Meter the call, then cache the letter or refund the non-letter; commit.

    Metered either way: the call happened and its tokens were spent, so a
    refused completion still owes the ledger a row. Stub responses are skipped
    inside ``record_llm_usage`` (zero real tokens), as they always were. The
    refund for a non-letter is staged beside that row and committed with it --
    a rollback here would erase our only record of what the provider charged.
    """
    usage = await record_llm_usage(
        session,
        user_id=note.user_id,
        journal_entry_id=note.journal_entry_id,
        responses=llm.usage,
        generation=charge.key,
    )
    if essay is None:
        refund = None
        if charge.spent is not None:
            refund = await refund_one_message(
                session, note.user_id, charge.spent, reason=REASON_REFUND_NO_ESSAY
            )
        await session.commit()
        log_committed_refund(refund)
        log_settled_essay(note, charge, usage, GenerationOutcome.REFUSED)
        # Counted, never quoted: the refused text is the prompt (or something
        # else unpublishable), and logging it would leak exactly what the
        # refusal exists to withhold.
        logger.warning(
            "marginalia_essay_refused",
            extra={"user_id": note.user_id, "id": note.id},
        )
        return
    outcome = await keep_letter(session, note, essay, receipt_since(llm.usage), charge)
    log_settled_essay(note, charge, usage, outcome)
