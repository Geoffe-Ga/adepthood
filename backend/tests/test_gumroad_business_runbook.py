"""The Gumroad business runbook matches the code it configures (#1938, #1940).

Gumroad has no API for creating a product, so a person sets the token packs up by
hand from ``prompts/github-issues/phase-6-00-gumroad-business-setup.md``. What
they paste into the platform is money: a pack whose size is wrong credits the
wrong amount, and one whose size is missing credits nothing. So the example the
runbook gives is run through the real parser, and every variable, route and log
line it tells them to look for must exist.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Final

import pytest

from domain import entitlements
from main import app

_REPO: Final = Path(__file__).resolve().parents[2]
_RUNBOOK: Final = _REPO / "prompts" / "github-issues" / "phase-6-00-gumroad-business-setup.md"
_DEPLOYMENT: Final = _REPO / "DEPLOYMENT.md"
_SRC: Final = _REPO / "backend" / "src"

#: The owner's packs, decided on 2026-09-05: price in dollars to offerings.
_PACKS: Final = {5: 50, 10: 125, 20: 300}
_PACK_ROW: Final = re.compile(r"^\| An? [^|]* \| \$(\d+) \| (\d+) \|$", re.MULTILINE)
_ASSIGNMENT: Final = re.compile(r"^ +(GUMROAD_[A-Z_]+)=(\S+)$", re.MULTILINE)
_CODE_WORD: Final = re.compile(r"`(gumroad_[a-z_]+|token_pack_[a-z_]+|unknown_product)`")
_ROUTE: Final = re.compile(r"`(GET|POST) (/[^`?\s]*)")


@pytest.fixture(scope="module")
def runbook() -> str:
    """The whole runbook."""
    return _RUNBOOK.read_text(encoding="utf-8")


def test_the_packs_are_the_owners(runbook: str) -> None:
    """Names, prices and sizes as he gave them."""
    packs = {int(price): int(size) for price, size in _PACK_ROW.findall(runbook)}
    assert packs == _PACKS
    for price, size in packs.items():
        assert f"— {size} Adepthood offerings | ${price} |" in runbook


def test_the_example_configuration_credits_the_owners_sizes(
    runbook: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Pasted as written, with real ids in place of the examples, each pack credits its size."""
    example = dict(_ASSIGNMENT.findall(runbook))
    assert set(example) == {
        entitlements.TOKEN_PACK_PRODUCT_IDS_ENV_VAR,
        entitlements.TOKEN_PACK_SIZES_ENV_VAR,
    }
    for name, value in example.items():
        monkeypatch.setenv(name, value)

    products = example[entitlements.TOKEN_PACK_PRODUCT_IDS_ENV_VAR].split(",")
    assert all(entitlements.is_token_pack_product_id(product) for product in products)
    sizes = [entitlements.token_pack_size(product) for product in products]
    assert sizes == list(_PACKS.values())


def test_everything_the_operator_looks_for_exists(runbook: str) -> None:
    """Each log word and field name is in the code, and each route is served."""
    source = "\n".join(path.read_text(encoding="utf-8") for path in _SRC.rglob("*.py"))
    words = set(_CODE_WORD.findall(runbook))
    assert words
    assert sorted(word for word in words if not re.search(rf"\b{word}\b", source)) == []

    paths: dict[str, dict[str, object]] = app.openapi()["paths"]
    routes = set(_ROUTE.findall(runbook))
    assert routes
    assert sorted(p for method, p in routes if method.lower() not in paths.get(p, {})) == []


def test_the_deployment_guide_leads_to_the_runbook() -> None:
    """An operator reads DEPLOYMENT.md first; it names both variables and the runbook."""
    guide = _DEPLOYMENT.read_text(encoding="utf-8")
    assert _RUNBOOK.relative_to(_REPO).as_posix() in guide
    assert f"`{entitlements.TOKEN_PACK_PRODUCT_IDS_ENV_VAR}`" in guide
    assert f"`{entitlements.TOKEN_PACK_SIZES_ENV_VAR}`" in guide
