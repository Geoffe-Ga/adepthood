"""Fast SQLite truth table for the lease a request step takes on one row (#3994)."""

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from tests.vault_pipeline_lease_contract import CLAIM_CASES, ClaimCase, assert_claim_contract


@pytest.mark.asyncio
@pytest.mark.parametrize("case", CLAIM_CASES, ids=lambda case: case.name)
async def test_claim_predicate_and_cas(db_session: AsyncSession, case: ClaimCase) -> None:
    """Lifecycle, cutoff and account/run identity control the real UPDATE."""
    await assert_claim_contract(db_session, case)
