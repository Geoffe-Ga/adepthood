"""The pictures in a course page, over HTTP.

A picture is served through the page that shows it, so it opens on exactly the
terms its page does: signed in, stage unlocked, chapter released.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from http import HTTPStatus
from pathlib import Path
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from content_config import content_ref
from models.course_stage import CourseStage
from models.stage_content import StageContent
from seed_stages import stage_definitions
from services.content_repository import (
    ContentRepository,
    reset_content_repository_for_tests,
    set_content_repository_for_tests,
)
from tests.support.course_pictures import jpeg_bytes, png_bytes

_WAVE = png_bytes(2090, 2202)
_TABLE = jpeg_bytes(1182, 1398)
_LATER = png_bytes(300, 200)

#: A release day the first day of a stage has not reached.
_NOT_YET = 9
_CHAPTER_COUNT = 10

_PAGES = {
    "markdown/01-beige/05-wave.md": "# Wave\n\n![The wave](assets/wave.png)\n\nWords.\n",
    "markdown/01-beige/10-late.md": "# Late\n\n![Later](assets/later.png)\n",
    "markdown/01-beige/00-intro.md": "# Hello\n\n![](../images/table.jpg)\n",
    "markdown/02-purple/00-intro.md": "# Purple\n\n![Later](../01-beige/assets/later.png)\n",
    "markdown/resources/about.md": "# About\n\n![](../images/table.jpg)\n",
}

_MANIFEST: dict[str, Any] = {
    "schema_version": "1.3.0",
    "chapters": [
        {
            "id": chapter_id,
            "stage": 1,
            "chapter": number,
            "slug": chapter_id,
            "title": chapter_id,
            "content_type": "chapter",
            "release_day": release_day,
            "order": number,
            "path": path,
        }
        for chapter_id, number, release_day, path in (
            ("beige-5", 5, 0, "markdown/01-beige/05-wave.md"),
            ("beige-10", 10, _NOT_YET, "markdown/01-beige/10-late.md"),
        )
    ],
    "site_resources": [
        {
            "slug": "about",
            "title": "About",
            "description": "What this is.",
            "path": "markdown/resources/about.md",
            "order": 1,
        }
    ],
    "stage_intros": [
        {
            "stage": stage,
            "id": f"intro-{stage}",
            "slug": f"intro-{stage}",
            "title": "Welcome",
            "path": path,
        }
        for stage, path in (
            (1, "markdown/01-beige/00-intro.md"),
            (2, "markdown/02-purple/00-intro.md"),
        )
    ],
}


@pytest.fixture(autouse=True)
def content_dir(tmp_path: Path) -> Iterator[Path]:
    """A content directory whose pages carry pictures, behind the real repository."""
    root = tmp_path / "content"
    files = {path: text.encode() for path, text in _PAGES.items()} | {
        "markdown/01-beige/assets/wave.png": _WAVE,
        "markdown/01-beige/assets/later.png": _LATER,
        "markdown/images/table.jpg": _TABLE,
        "manifest.json": json.dumps(_MANIFEST).encode(),
    }
    for path, data in files.items():
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    set_content_repository_for_tests(ContentRepository(root))
    yield root
    reset_content_repository_for_tests()


async def _reader(client: AsyncClient) -> dict[str, str]:
    """Sign up a reader on the first day of the first stage."""
    response = await client.post(
        "/auth/signup",
        json={
            "email": "reader@example.com",
            "password": "securepassword123",  # pragma: allowlist secret
        },
    )
    assert response.status_code == HTTPStatus.OK
    return {"Authorization": f"Bearer {response.json()['token']}"}


async def _seed(session: AsyncSession) -> tuple[int, int]:
    """Two stages, and an open and an unreleased chapter in the first; their ids."""
    stages = [
        CourseStage(**definition)
        for definition in stage_definitions()
        if definition["stage_number"] in {1, 2}
    ]
    session.add_all(stages)
    await session.flush()
    first = next(stage for stage in stages if stage.stage_number == 1)
    chapters = {0: "beige-5", _NOT_YET: "beige-10"}
    rows = [
        StageContent(
            course_stage_id=first.id,
            title=str(position),
            content_type="chapter",
            release_day=position,
            url=content_ref(chapters.get(position, f"filler-{position}")),
        )
        for position in range(_CHAPTER_COUNT)
    ]
    session.add_all(rows)
    await session.commit()
    open_id, late_id = rows[0].id, rows[_NOT_YET].id
    assert open_id is not None
    assert late_id is not None
    return open_id, late_id


@pytest.mark.asyncio
async def test_a_chapter_lists_its_pictures_and_serves_them(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    open_id, _late_id = await _seed(db_session)
    headers = await _reader(async_client)

    body = (await async_client.get(f"/course/content/{open_id}/body", headers=headers)).json()

    (image,) = body["images"]
    assert {key: image[key] for key in ("src", "width", "height")} == {
        "src": "assets/wave.png",
        "width": 2090,
        "height": 2202,
    }
    # The text still carries the reference, so saved highlights keep their place.
    assert "![The wave](assets/wave.png)" in body["body_markdown"]

    picture = await async_client.get(
        f"/course/content/{open_id}/images/{image['id']}", headers=headers
    )

    assert picture.status_code == HTTPStatus.OK
    assert picture.content == _WAVE
    assert picture.headers["content-type"] == "image/png"
    assert picture.headers["cache-control"] == "private, max-age=31536000, immutable"
    assert picture.headers["x-content-type-options"] == "nosniff"


@pytest.mark.asyncio
@pytest.mark.parametrize("page", ["/course/site-resources/about", "/course/stages/1/intro"])
async def test_resources_and_introductions_carry_pictures_too(
    async_client: AsyncClient, db_session: AsyncSession, page: str
) -> None:
    await _seed(db_session)
    headers = await _reader(async_client)

    (image,) = (await async_client.get(f"{page}/body", headers=headers)).json()["images"]
    picture = await async_client.get(f"{page}/images/{image['id']}", headers=headers)

    assert picture.content == _TABLE
    assert picture.headers["content-type"] == "image/jpeg"


@pytest.mark.asyncio
async def test_a_locked_page_keeps_its_picture(
    async_client: AsyncClient, db_session: AsyncSession, content_dir: Path
) -> None:
    open_id, late_id = await _seed(db_session)
    headers = await _reader(async_client)
    (later,) = ContentRepository(content_dir).read_body("beige-10").images

    responses = [
        await async_client.get(path, headers=headers)
        for path in (
            f"/course/content/{late_id}/images/{later.id}",
            # Not through a page the reader may open, either.
            f"/course/content/{open_id}/images/{later.id}",
            f"/course/site-resources/about/images/{later.id}",
            f"/course/stages/2/intro/images/{later.id}",
        )
    ]

    assert [response.status_code for response in responses] == [HTTPStatus.NOT_FOUND] * 4
    assert {response.json()["detail"] for response in responses} == {"content_not_found"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    [
        "/course/content/1/images/0123456789abcdef",
        "/course/site-resources/about/images/0123456789abcdef",
        "/course/stages/1/intro/images/0123456789abcdef",
    ],
)
async def test_a_picture_needs_a_signed_in_reader(async_client: AsyncClient, path: str) -> None:
    response = await async_client.get(path)

    assert response.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
@pytest.mark.parametrize("image_id", ["nope", "0123456789ABCDEF", "0" * 64, "..%2Fmanifest.json"])
async def test_only_a_picture_id_is_accepted(async_client: AsyncClient, image_id: str) -> None:
    headers = await _reader(async_client)

    response = await async_client.get(
        f"/course/site-resources/about/images/{image_id}", headers=headers
    )

    assert response.status_code in {HTTPStatus.UNPROCESSABLE_ENTITY, HTTPStatus.NOT_FOUND}
    assert "application/json" in response.headers["content-type"]
