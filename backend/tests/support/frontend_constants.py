"""Read the phone's mirrored timing constants out of the frontend API module.

Drift tests hold a frontend mirror of a backend deadline to the backend
constant itself, so either side changing alone fails a test. They need the
mirror's literal value, which lives in ``frontend/src/api/index.ts``.
"""

from __future__ import annotations

import re
from pathlib import Path

FRONTEND_API = Path(__file__).resolve().parents[3] / "frontend" / "src" / "api" / "index.ts"
MS_PER_SECOND = 1000


def frontend_constant(name: str) -> int:
    """Read one ``export const NAME = 12_345;`` integer from the frontend API module."""
    found = re.search(rf"export const {name} = ([\d_]+);", FRONTEND_API.read_text())
    assert found is not None, name
    return int(found.group(1).replace("_", ""))
