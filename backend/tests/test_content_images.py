"""Unit tests for the pictures a course page carries.

A body's images are found in its own Markdown and resolved beside its own
file, so the only pictures the app can serve are the ones a page shows.
"""

from __future__ import annotations

import struct
from pathlib import Path

import pytest

from domain.constants import TOTAL_STAGES
from services.content_images import images_in
from services.content_repository import ContentRepository
from tests.support.course_pictures import jpeg_bytes, png_bytes

_PAGE = "markdown/01-beige/05-wave.md"


@pytest.fixture
def root(tmp_path: Path) -> Path:
    """An empty content directory with one stage folder and its assets."""
    content = (tmp_path / "content").resolve()
    (content / "markdown/01-beige/assets").mkdir(parents=True)
    return content


def _asset(root: Path, rel_path: str, data: bytes) -> bytes:
    path = root / rel_path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return data


def test_a_png_beside_the_page_is_found_with_its_size(root: Path) -> None:
    data = _asset(root, "markdown/01-beige/assets/wave.png", png_bytes(2090, 2202))

    (image,) = images_in("Before.\n\n![The wave](assets/wave.png)\n", _PAGE, root)

    assert (image.src, image.width, image.height) == ("assets/wave.png", 2090, 2202)
    assert (image.media_type, image.data) == ("image/png", data)


def test_a_jpeg_reports_the_size_in_its_frame_header(root: Path) -> None:
    _asset(root, "markdown/images/table.jpg", jpeg_bytes(1182, 1398))

    (image,) = images_in("![](../images/table.jpg)", _PAGE, root)

    assert (image.width, image.height, image.media_type) == (1182, 1398, "image/jpeg")


def test_alt_text_may_hold_brackets_parentheses_and_quotes(root: Path) -> None:
    _asset(root, "markdown/01-beige/assets/wave.png", png_bytes(10, 20))
    alt = "Inhabit (Do). Rising: OD “Over” [too much], Rx (enough)."

    images = images_in(f"![{alt}](assets/wave.png 'A title')", _PAGE, root)

    assert [image.src for image in images] == ["assets/wave.png"]


def test_a_picture_shown_twice_is_listed_once(root: Path) -> None:
    _asset(root, "markdown/01-beige/assets/wave.png", png_bytes(10, 20))

    images = images_in("![a](assets/wave.png)\n\n![b](assets/wave.png)", _PAGE, root)

    assert len(images) == 1


def test_an_id_names_the_bytes_so_a_new_drawing_gets_a_new_address(root: Path) -> None:
    page = "![a](assets/wave.png)"
    _asset(root, "markdown/01-beige/assets/wave.png", png_bytes(10, 20))
    (before,) = images_in(page, _PAGE, root)
    _asset(root, "markdown/01-beige/assets/wave.png", png_bytes(10, 21))
    (after,) = images_in(page, _PAGE, root)

    assert before.id != after.id
    assert len(before.id) == len(after.id) == 16


@pytest.mark.parametrize(
    "target",
    ["https://example.com/a.png", "http://example.com/a.png", "data:image/png;base64,AAAA"],
)
def test_an_outside_address_is_not_the_courses_picture(root: Path, target: str) -> None:
    assert images_in(f"![a]({target})", _PAGE, root) == ()


def test_a_path_out_of_the_content_directory_is_refused(root: Path) -> None:
    _asset(root.parent, "outside.png", png_bytes(10, 20))

    assert images_in("![a](../../../outside.png)", _PAGE, root) == ()


def test_a_symlink_out_of_the_content_directory_is_refused(root: Path) -> None:
    _asset(root.parent, "outside.png", png_bytes(10, 20))
    (root / "markdown/01-beige/assets/link.png").symlink_to(root.parent / "outside.png")

    assert images_in("![a](assets/link.png)", _PAGE, root) == ()


@pytest.mark.parametrize(
    ("name", "data"),
    [
        ("drawing.svg", b"<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"),
        ("renamed.png", b"<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"),
        ("empty.png", b""),
        ("cut.png", png_bytes(10, 20)[:18]),
        ("flat.png", png_bytes(10, 0)),
        ("cut.jpg", jpeg_bytes(10, 20)[:8]),
        ("ends.jpg", b"\xff\xd8\xff\xd9"),
        ("stuck.jpg", b"\xff\xd8\xff\xe0" + struct.pack(">H", 0) + b"\x00" * 32),
        ("noise.jpg", b"\xff\xd8\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"),
    ],
)
def test_only_a_readable_png_or_jpeg_counts_as_a_picture(
    root: Path, name: str, data: bytes
) -> None:
    _asset(root, f"markdown/01-beige/assets/{name}", data)

    assert images_in(f"![a](assets/{name})", _PAGE, root) == ()


def test_a_missing_file_costs_the_picture_and_is_logged(
    root: Path, caplog: pytest.LogCaptureFixture
) -> None:
    _asset(root, "markdown/01-beige/assets/wave.png", png_bytes(10, 20))

    images = images_in("![a](assets/gone.png)\n\n![b](assets/wave.png)", _PAGE, root)

    assert [image.src for image in images] == ["assets/wave.png"]
    assert [record.message for record in caplog.records] == ["content_image_unusable"]


def test_every_picture_the_vendored_course_shows_can_be_served() -> None:
    """The real pin: no page names a picture the reader would have to skip."""
    repository = ContentRepository(Path(__file__).resolve().parents[1] / "content")
    pages = (
        [repository.read_body(chapter.id) for chapter in repository.list_chapters()]
        + [repository.read_resource_body(page.slug) for page in repository.list_resources()]
        + [
            repository.read_intro_body(stage)
            for stage in range(1, TOTAL_STAGES + 1)
            if repository.get_stage_intro(stage) is not None
        ]
    )

    shown = {page.title: (page.body.count("!["), len(page.images)) for page in pages}

    assert {title: counts for title, counts in shown.items() if counts[0] != counts[1]} == {}
    assert sum(served for _named, served in shown.values()) > 0
