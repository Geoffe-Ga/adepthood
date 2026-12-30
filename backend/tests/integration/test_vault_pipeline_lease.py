"""The identical step-lease SQL/CAS truth table on migrated live Postgres."""

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from tests.vault_pipeline_lease_contract import CLAIM_CASES, ClaimCase, assert_claim_contract

pytestmark = pytest.mark.integration


@pytest.mark.asyncio
@pytest.mark.parametrize("case", CLAIM_CASES, ids=lambda case: case.name)
async def test_claim_predicate_and_cas(pg_session: AsyncSession, case: ClaimCase) -> None:
    """Lifecycle, cutoff and account/run identity control the real UPDATE."""
    await assert_claim_contract(pg_session, case)
