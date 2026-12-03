"""A seed the owner may hold only one of at a time shares one object across its cells.

``POST /vault/operator-grants`` refuses a second grant while one stands (#3887).
Seeding afresh per cell would leave the cross-user cell's grant standing, so the
next cell's create answers 409, the route reads as unseedable, and the matrix
fails it UNCOVERED. A route whose seed chain makes such an object must instead
seed it once and let the owner's control, which runs last, be the only cell that
can end it.
"""

from __future__ import annotations

from http import HTTPStatus

import pytest
from httpx import AsyncClient

from main import app
from scripts.dast.discovery import discover_routes
from scripts.dast.policy import DEFAULT_ALLOWLIST_PATH, Coverage, classify_route, load_allowlist
from scripts.dast.seeds import (
    SEED_REGISTRY,
    SHARED_SEED_ROUTES,
    create_bodies,
    render_text,
    seed_order,
    seed_succeeded,
)
from scripts.dast.verdict import CELL_ORDER, Cell

_STOP_ROUTE = ("POST", "/vault/operator-grants/{grant_id}/stop")
_PASSWORD = "securepassword123"  # pragma: allowlist secret


def test_the_operator_grant_seed_is_a_singleton() -> None:
    """The owner may hold one standing grant, so the seed says so."""
    assert SEED_REGISTRY["grant_id"].singleton


def test_every_route_seeding_a_singleton_shares_one_object_across_its_cells() -> None:
    """Per-cell seeding of a one-at-a-time object would be refused from the second cell on.

    Only a route the matrix seeds counts: an allow-listed one is never probed.
    """
    allowlist = load_allowlist(DEFAULT_ALLOWLIST_PATH)
    for spec in discover_routes(app.openapi()):
        coverage = classify_route(spec, seed_registry=SEED_REGISTRY, allowlist=allowlist)
        if coverage is not Coverage.COVERED:
            continue
        chain = seed_order(spec.params, SEED_REGISTRY)
        if any(SEED_REGISTRY[key].singleton for key in chain):
            assert (spec.method, spec.path) in SHARED_SEED_ROUTES, (
                f"{spec.method} {spec.path} seeds a singleton per cell"
            )


def test_the_owner_control_runs_last_so_no_earlier_cell_can_end_the_shared_grant() -> None:
    """Only the owner may stop the grant, and the owner's cell is the last one sent."""
    assert _STOP_ROUTE in SHARED_SEED_ROUTES
    assert CELL_ORDER[-1] is Cell.POSITIVE_CONTROL


@pytest.mark.asyncio
async def test_a_second_grant_is_refused_while_the_first_stands(
    async_client: AsyncClient,
) -> None:
    """The refusal that makes the seed a singleton, pinned so the flag cannot drift from it."""
    signup = await async_client.post(
        "/auth/signup", json={"email": "singleton-seed@example.com", "password": _PASSWORD}
    )
    assert signup.status_code == HTTPStatus.OK, signup.text
    owner = {"Authorization": f"Bearer {signup.json()['token']}"}
    values: dict[str, object] = {"unique": "singleton"}
    for key in seed_order(["grant_id"], SEED_REGISTRY):
        spec = SEED_REGISTRY[key]
        body, form = create_bodies(spec, values)
        response = await async_client.request(
            spec.create_method,
            render_text(spec.create_path, values),
            headers=owner,
            json=body,
            data=form,
        )
        assert seed_succeeded(spec, response.status_code), (key, response.text)
        values[key] = key
    spec = SEED_REGISTRY["grant_id"]
    again = await async_client.request(
        spec.create_method, spec.create_path, headers=owner, json=create_bodies(spec, values)[0]
    )
    assert again.status_code == HTTPStatus.CONFLICT
