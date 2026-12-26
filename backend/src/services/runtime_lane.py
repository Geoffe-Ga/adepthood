"""Whether this process may run a seam that exists only for test lanes.

Two seams must never front real people: the canned BotMason stub (#3096) and
the stand-in Clerk issuer (ADR 0016). Both ask the same question here, so
neither can grow a looser answer than the other.
"""

from __future__ import annotations

import os
from typing import Final

from services import journal_encryption

__all__ = ["in_explicit_test_lane"]

#: The only ``ENV`` values a test seam may run under, and only when set
#: explicitly: a laptop and the end-to-end lane. Everything else is, or may be,
#: in front of people.
_TEST_LANE_ENVIRONMENTS: Final = frozenset({"development", "e2e"})

_PLATFORM_ENV_VARS: Final = (
    *journal_encryption.PLATFORM_ENVIRONMENT_NAME_ENV_VARS,
    *journal_encryption.PLATFORM_MARKER_ENV_VARS,
)


def in_explicit_test_lane() -> bool:
    """Return whether this process has said, and not contradicted, that it is a test lane.

    Fails closed. ``ENV`` must be set *explicitly* to ``development`` or
    ``e2e`` -- an unset ``ENV`` cannot tell a laptop from an unlabelled host --
    and no platform variable may be present: any of them, whatever its value,
    means a deploy (production, staging or a preview).
    """
    if any(os.getenv(name, "").strip() for name in _PLATFORM_ENV_VARS):
        return False
    return os.getenv("ENV", "").strip().lower() in _TEST_LANE_ENVIRONMENTS
