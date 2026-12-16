"""The content-free access record and its validator (#3888).

``docs/ops/access-record.json`` is public: it records each quarterly access
review, each break-glass use of a console or shell, and each break-glass
drill, for Railway, Fly, Sentry and GitHub. Creek-Vault's Fly runbook records
into the same file. The validator keeps it a closed index of dates, counts,
closed-vocabulary reasons and digests, so a well-meaning operator cannot paste
a member name, a host, a token id or a note into it.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import cast

import pytest

from scripts import access_record

_REPO_ROOT = Path(__file__).resolve().parents[3]
_BACKEND = _REPO_ROOT / "backend"
_RECORD = _REPO_ROOT / "docs" / "ops" / "access-record.json"
_PLATFORM_DOC = _REPO_ROOT / "docs" / "ops" / "platform-access.md"
_DIGEST = f"sha256:{'a' * 64}"
_OTHER_DIGEST = f"sha256:{'b' * 64}"


def _review(observed_at: str = "2027-01-04T17:00:00Z") -> dict[str, object]:
    return {
        "kind": "access_review",
        "platform": "railway",
        "observed_at": observed_at,
        "counts": {"members": 1, "admins": 1, "tokens": 2},
        "evidence": [_DIGEST],
    }


def _break_glass(
    observed_at: str = "2027-01-12T09:30:00Z", reason: str = "restore"
) -> dict[str, object]:
    return {
        "kind": "break_glass",
        "platform": "railway",
        "observed_at": observed_at,
        "reason": reason,
        "evidence": [_DIGEST],
    }


def _drill(observed_at: str = "2027-02-01T10:00:00Z") -> dict[str, object]:
    return {
        "kind": "drill",
        "platform": "fly",
        "observed_at": observed_at,
        "evidence": [_DIGEST, _OTHER_DIGEST],
    }


def _write(tmp_path: Path, document: object) -> Path:
    path = tmp_path / "access-record.json"
    path.write_text(json.dumps(document), encoding="utf-8")
    return path


# ---- the committed record ---------------------------------------------------


def test_the_committed_record_is_valid() -> None:
    assert access_record.main([str(_RECORD)]) == access_record.EXIT_VALID


def test_the_committed_record_starts_empty() -> None:
    assert json.loads(_RECORD.read_text(encoding="utf-8")) == []


def test_the_module_runs_as_a_script_on_the_committed_record() -> None:
    completed = subprocess.run(
        [sys.executable, "-m", "scripts.access_record", str(_RECORD)],
        cwd=_BACKEND,
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == access_record.EXIT_VALID, completed.stderr


def test_the_default_path_is_the_committed_record() -> None:
    assert access_record.DEFAULT_RECORD == _RECORD
    assert access_record.main([]) == access_record.EXIT_VALID


# ---- what an entry may hold ------------------------------------------------


def test_every_kind_of_entry_validates_in_time_order() -> None:
    entries = [_review(), _break_glass(), _drill()]
    assert access_record.validate(entries) == []


@pytest.mark.parametrize("reason", sorted(access_record.BREAK_GLASS_REASONS))
def test_every_break_glass_reason_is_accepted(reason: str) -> None:
    assert access_record.validate([_break_glass(reason=reason)]) == []


@pytest.mark.parametrize("platform", sorted(access_record.PLATFORMS))
def test_every_platform_is_accepted(platform: str) -> None:
    entry = _review()
    entry["platform"] = platform
    assert access_record.validate([entry]) == []


def test_the_vocabulary_is_the_one_the_runbooks_cite() -> None:
    assert frozenset({"access_review", "break_glass", "drill"}) == access_record.KINDS
    assert frozenset({"railway", "fly", "sentry", "github"}) == access_record.PLATFORMS
    expected_reasons = frozenset(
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
    assert expected_reasons == access_record.BREAK_GLASS_REASONS


def test_the_platform_document_names_every_reason() -> None:
    text = _PLATFORM_DOC.read_text(encoding="utf-8")
    for reason in access_record.BREAK_GLASS_REASONS:
        assert f"`{reason}`" in text, reason


def test_a_break_glass_or_drill_entry_may_be_recorded_before_its_evidence() -> None:
    """The reason is recorded first; the digest is added once the work is done."""
    first = _break_glass()
    first["evidence"] = []
    drill = _drill()
    drill["evidence"] = []
    assert access_record.validate([first, drill]) == []


# ---- what is refused -------------------------------------------------------


def _refused(entries: object) -> list[str]:
    errors = access_record.validate(entries)
    assert errors, "the record was accepted"
    return errors


def test_a_record_that_is_not_a_list_is_refused() -> None:
    _refused({"entries": []})


def test_an_entry_that_is_not_an_object_is_refused() -> None:
    _refused(["access_review"])


@pytest.mark.parametrize(
    "extra",
    [
        {"note": "restored after the bad migration"},
        {"member": "someone"},
        {"token_id": "tok-1"},
        {"host": "db.internal"},
    ],
)
def test_unknown_keys_and_free_text_are_refused(extra: dict[str, object]) -> None:
    errors = _refused([{**_break_glass(), **extra}])
    assert any("unknown key" in error for error in errors)
    assert not any(next(iter(extra)) in error for error in errors)


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("kind", "console"),
        ("platform", "heroku"),
        ("reason", "curiosity"),
        ("reason", "Restore"),
        ("observed_at", "2027-01-12T09:30:00+00:00"),
        ("observed_at", "2027-01-12 09:30:00Z"),
        ("observed_at", "2027-13-12T09:30:00Z"),
        ("observed_at", 1700000000),
        ("evidence", ["sha256:short"]),
        ("evidence", [f"sha1:{'a' * 40}"]),
        ("evidence", [_DIGEST, _DIGEST]),
        ("evidence", _DIGEST),
    ],
)
def test_a_value_outside_the_closed_shape_is_refused(field: str, value: object) -> None:
    entry = _break_glass()
    entry[field] = value
    _refused([entry])


def test_a_break_glass_entry_needs_a_reason() -> None:
    entry = _break_glass()
    del entry["reason"]
    _refused([entry])


@pytest.mark.parametrize("entry", [_review(), _drill()])
def test_only_a_break_glass_entry_carries_a_reason(entry: dict[str, object]) -> None:
    _refused([{**entry, "reason": "restore"}])


def test_only_an_access_review_carries_counts() -> None:
    _refused([{**_break_glass(), "counts": {"members": 1, "admins": 1, "tokens": 0}}])


@pytest.mark.parametrize(
    "counts",
    [
        {"members": 1, "admins": 1},
        {"members": 1, "admins": 1, "tokens": 2, "owners": 1},
        {"members": -1, "admins": 1, "tokens": 2},
        {"members": True, "admins": 1, "tokens": 2},
        {"members": "1", "admins": 1, "tokens": 2},
        [1, 1, 2],
    ],
)
def test_counts_are_exactly_three_non_negative_integers(counts: object) -> None:
    _refused([{**_review(), "counts": counts}])


def test_an_access_review_needs_counts_and_evidence() -> None:
    entry = _review()
    del entry["counts"]
    _refused([entry])
    _refused([{**_review(), "evidence": []}])


def test_entries_out_of_time_order_are_refused() -> None:
    _refused([_break_glass("2027-01-12T09:30:00Z"), _review("2027-01-04T17:00:00Z")])


def test_errors_name_the_entry_and_field_but_never_echo_a_value() -> None:
    entry = _break_glass()
    entry["note"] = "secret-canary-value"
    entry["reason"] = "another-canary-value"
    errors = access_record.validate([_review(), entry])
    text = "\n".join(errors)
    assert "entry 1" in text
    assert "secret-canary-value" not in text
    assert "another-canary-value" not in text


# ---- the command line ------------------------------------------------------


def test_main_reports_an_invalid_record(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    path = _write(tmp_path, [{**_break_glass(), "note": "canary-note"}])
    assert access_record.main([str(path)]) == access_record.EXIT_INVALID
    captured = capsys.readouterr()
    assert "canary-note" not in captured.out + captured.err


@pytest.mark.parametrize("content", ["{not json", ""])
def test_main_refuses_a_file_that_is_not_json(tmp_path: Path, content: str) -> None:
    path = tmp_path / "access-record.json"
    path.write_text(content, encoding="utf-8")
    assert access_record.main([str(path)]) == access_record.EXIT_INVALID


def test_main_refuses_a_missing_file(tmp_path: Path) -> None:
    assert access_record.main([str(tmp_path / "absent.json")]) == access_record.EXIT_INVALID


def test_main_accepts_a_full_valid_record(tmp_path: Path) -> None:
    path = _write(tmp_path, [_review(), _break_glass(), _drill()])
    assert access_record.main([str(path)]) == access_record.EXIT_VALID
    assert cast("list[object]", json.loads(path.read_text(encoding="utf-8")))
