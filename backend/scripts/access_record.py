"""Validate the content-free platform access record (#3888).

``docs/ops/access-record.json`` is the one record, for Adepthood and
Creek-Vault alike, of every quarterly access review, every break-glass use of
a console or shell, and every break-glass drill on Railway, Fly, Sentry and
GitHub (``docs/ops/platform-access.md``). It is public, so it is a closed
index: dates, counts, a reason from a closed vocabulary, and ``sha256:``
digests of artifacts kept privately. There is no field a member name, host,
token id, connection string or note could be pasted into.

The schema is closed rather than extensible, as in
:mod:`scripts.managed_vault_pilot_evidence`. Each entry holds exactly:

* ``kind``: ``access_review``, ``break_glass`` or ``drill``;
* ``platform``: ``railway``, ``fly``, ``sentry`` or ``github``;
* ``observed_at``: a UTC time, ``YYYY-MM-DDTHH:MM:SSZ``;
* ``reason`` (``break_glass`` only, required): one of :data:`BREAK_GLASS_REASONS`;
* ``counts`` (``access_review`` only, required): exactly ``members``,
  ``admins`` and ``tokens``, each a non-negative integer;
* ``evidence``: distinct ``sha256:`` digests. A review needs at least one. A
  break-glass use or a drill is recorded *before* the work, so its list may be
  empty until the digest is added afterwards.

Entries are in non-decreasing ``observed_at`` order. Errors name the entry's
position and the field, never a value, so a rejected record never echoes what
was pasted into it.

Usage::

    cd backend
    python -m scripts.access_record [../docs/ops/access-record.json]

Exit codes:
    0 -- the record is valid.
    2 -- the record is unreadable or breaks the closed schema.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Final

EXIT_VALID: Final[int] = 0
EXIT_INVALID: Final[int] = 2

# The committed record, used when no path is given.
DEFAULT_RECORD: Final[Path] = (
    Path(__file__).resolve().parents[2] / "docs" / "ops" / "access-record.json"
)

ACCESS_REVIEW: Final[str] = "access_review"
BREAK_GLASS: Final[str] = "break_glass"
DRILL: Final[str] = "drill"

KINDS: Final[frozenset[str]] = frozenset({ACCESS_REVIEW, BREAK_GLASS, DRILL})
PLATFORMS: Final[frozenset[str]] = frozenset({"railway", "fly", "sentry", "github"})
# Why a console or shell was opened. ``release_convergence`` is Creek's (#2208).
BREAK_GLASS_REASONS: Final[frozenset[str]] = frozenset(
    {
        "restore",
        "key_rotation",
        "data_repair",
        "security_incident",
        "owner_requested_support",
        "release_convergence",
        "one_time_hardening",
    }
)

COUNT_FIELDS: Final[frozenset[str]] = frozenset({"members", "admins", "tokens"})

_COMMON_KEYS: Final[frozenset[str]] = frozenset({"kind", "platform", "observed_at", "evidence"})
_KEYS_BY_KIND: Final[Mapping[str, frozenset[str]]] = {
    ACCESS_REVIEW: _COMMON_KEYS | {"counts"},
    BREAK_GLASS: _COMMON_KEYS | {"reason"},
    DRILL: _COMMON_KEYS,
}
_MIN_EVIDENCE_BY_KIND: Final[Mapping[str, int]] = {ACCESS_REVIEW: 1, BREAK_GLASS: 0, DRILL: 0}

_UTC_SECONDS: Final[re.Pattern[str]] = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
_UTC_FORMAT: Final[str] = "%Y-%m-%dT%H:%M:%SZ"
_DIGEST: Final[re.Pattern[str]] = re.compile(r"sha256:[0-9a-f]{64}")


def _observed_at(value: object) -> datetime | None:
    """Return ``value`` as a UTC time, or ``None`` when it is not exactly one."""
    if not isinstance(value, str) or _UTC_SECONDS.fullmatch(value) is None:
        return None
    try:
        return datetime.strptime(value, _UTC_FORMAT).replace(tzinfo=UTC)
    except ValueError:
        return None


def _is_count(value: object) -> bool:
    """Return whether ``value`` is a non-negative integer (a bool is not one)."""
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _counts_valid(value: object) -> bool:
    """Return whether ``value`` is exactly the three non-negative counts."""
    if not isinstance(value, dict) or set(value) != COUNT_FIELDS:
        return False
    return all(_is_count(count) for count in value.values())


def _is_digest(value: object) -> bool:
    """Return whether ``value`` is one ``sha256:`` digest."""
    return isinstance(value, str) and _DIGEST.fullmatch(value) is not None


def _evidence_valid(value: object, minimum: int) -> bool:
    """Return whether ``value`` is a list of at least ``minimum`` distinct digests."""
    if not isinstance(value, list) or len(value) < minimum:
        return False
    return all(map(_is_digest, value)) and len(set(value)) == len(value)


def _field_errors(entry: Mapping[str, object], kind: str) -> list[str]:
    """Return the names of the fields of a known-kind entry that are invalid."""
    checks = {
        "platform": entry.get("platform") in PLATFORMS,
        "observed_at": _observed_at(entry.get("observed_at")) is not None,
        "evidence": _evidence_valid(entry.get("evidence"), _MIN_EVIDENCE_BY_KIND[kind]),
    }
    if kind == BREAK_GLASS:
        checks["reason"] = entry.get("reason") in BREAK_GLASS_REASONS
    if kind == ACCESS_REVIEW:
        checks["counts"] = _counts_valid(entry.get("counts"))
    return [name for name, valid in checks.items() if not valid]


def _key_errors(label: str, keys: set[str], kind: str) -> list[str]:
    """Return errors for unknown and missing keys, never naming an unknown one."""
    expected = _KEYS_BY_KIND[kind]
    errors = [f"{label}: unknown key"] if keys - expected else []
    return errors + [f"{label}: missing {name}" for name in sorted(expected - keys)]


def _value_errors(label: str, entry: Mapping[str, object], kind: str) -> list[str]:
    """Return errors for present fields whose values are invalid (a missing one is not)."""
    present = set(entry) & _KEYS_BY_KIND[kind]
    return [f"{label}: invalid {name}" for name in _field_errors(entry, kind) if name in present]


def _entry_errors(position: int, entry: object) -> list[str]:
    """Return every error in one entry, naming its position and fields only."""
    label = f"entry {position}"
    if not isinstance(entry, dict):
        return [f"{label}: is not an object"]
    kind = entry.get("kind")
    if kind not in KINDS:
        return [f"{label}: kind is not one of {sorted(KINDS)}"]
    return _key_errors(label, set(entry), kind) + _value_errors(label, entry, kind)


def _goes_back(previous: datetime | None, current: datetime | None) -> bool:
    """Return whether two valid times are out of order (an invalid one never is)."""
    if previous is None or current is None:
        return False
    return current < previous


def _order_errors(entries: Sequence[object]) -> list[str]:
    """Return an error for each entry observed earlier than the one before it."""
    times = [
        _observed_at(entry.get("observed_at")) if isinstance(entry, dict) else None
        for entry in entries
    ]
    return [
        f"entry {position}: observed_at is earlier than the entry before it"
        for position in range(1, len(times))
        if _goes_back(times[position - 1], times[position])
    ]


def validate(document: object) -> list[str]:
    """Return every reason ``document`` is not a valid access record.

    Args:
        document: The parsed JSON of the record.

    Returns:
        Content-free error lines; empty when the record is valid.
    """
    if not isinstance(document, list):
        return ["the record is not a JSON list"]
    errors = [
        error for index, entry in enumerate(document) for error in _entry_errors(index, entry)
    ]
    return errors + _order_errors(document)


def _load(path: Path) -> tuple[object, str | None]:
    """Read and parse ``path``, returning a content-free error instead of raising."""
    try:
        return json.loads(path.read_text(encoding="utf-8")), None
    except OSError:
        return None, "the record cannot be read"
    except json.JSONDecodeError:
        return None, "the record is not valid JSON"


def main(argv: Sequence[str] | None = None) -> int:
    """Validate the record at the given path, or the committed one.

    Args:
        argv: Command-line arguments; ``None`` reads ``sys.argv``.

    Returns:
        :data:`EXIT_VALID` or :data:`EXIT_INVALID`.
    """
    parser = argparse.ArgumentParser(description="Validate the platform access record.")
    parser.add_argument("record", nargs="?", type=Path, default=DEFAULT_RECORD)
    args = parser.parse_args(argv)
    document, load_error = _load(args.record)
    errors = [load_error] if load_error is not None else validate(document)
    for error in errors:
        sys.stderr.write(f"access record: {error}\n")
    if errors:
        return EXIT_INVALID
    sys.stdout.write("access record: valid\n")
    return EXIT_VALID


if __name__ == "__main__":
    sys.exit(main())
