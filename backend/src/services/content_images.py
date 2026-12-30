"""The pictures a course page carries, found in the page itself.

Chapters point at pictures with a path beside their own file
(``![alt](assets/wave.png)``, the content repo's CONTENT_FORMAT.md section 6).
A page's Markdown is the allowlist: only a file one of its image links resolves
to can be served, and only to someone who may read that page. No caller supplies
a path, so there is none to traverse with.

PNG and JPEG alone count, judged by the file's own bytes rather than its name.
An SVG is a document that can carry script, so it is never served.
"""

from __future__ import annotations

import hashlib
import logging
import re
import struct
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final

logger = logging.getLogger(__name__)

#: A Markdown image, up to the end of its address. Alt text may hold brackets
#: and parentheses, so it runs to the first ``](`` on the line.
_MARKDOWN_IMAGE: Final = re.compile(r"!\[[^\n]*?\]\(\s*<?(?P<src>[^\s<>()]+)")

#: ``https:``, ``data:`` and the like: an address outside the course.
_URL_SCHEME: Final = re.compile(r"[a-z][a-z0-9+.-]*:", re.IGNORECASE)

_PNG_SIGNATURE: Final = b"\x89PNG\r\n\x1a\n"
#: Width and height open the IHDR chunk, after its length and name.
_PNG_SIZE_AT: Final = 16
_PNG_SIZE: Final = struct.Struct(">II")

_JPEG_START: Final = b"\xff\xd8"
_JPEG_MARKER: Final = 0xFF
_JPEG_SEGMENT: Final = struct.Struct(">BBH")
#: A frame header's sample precision, height and width.
_JPEG_FRAME: Final = struct.Struct(">BHH")
#: SOF0-SOF15 without DHT, JPG and DAC, which share the range but carry no size.
_JPEG_FRAME_MARKERS: Final = frozenset(range(0xC0, 0xD0)) - {0xC4, 0xC8, 0xCC}
#: A segment's length counts its own two bytes, so nothing real is shorter.
_JPEG_MIN_SEGMENT_LENGTH: Final = 2
_JPEG_MARKER_BYTES: Final = 2

#: Hex digits of the content hash that name a picture in its address.
IMAGE_ID_LENGTH: Final = 16


@dataclass(frozen=True)
class ContentImage:
    """One picture as a page references it, with what a reader needs to place it."""

    #: Names the bytes, so a redrawn picture gets a new address and a cached
    #: copy is never stale.
    id: str
    #: The address exactly as the page's Markdown writes it.
    src: str
    width: int
    height: int
    media_type: str
    data: bytes = field(repr=False)


def _png_size(data: bytes) -> tuple[int, int]:
    """Width and height from a PNG's IHDR chunk."""
    width, height = _PNG_SIZE.unpack_from(data, _PNG_SIZE_AT)
    return width, height


def _jpeg_size(data: bytes) -> tuple[int, int]:
    """Width and height from a JPEG's frame header, walking its segments."""
    offset = len(_JPEG_START)
    while True:
        marker, kind, length = _JPEG_SEGMENT.unpack_from(data, offset)
        if marker != _JPEG_MARKER or length < _JPEG_MIN_SEGMENT_LENGTH:
            msg = "not a JPEG segment"
            raise ValueError(msg)
        if kind in _JPEG_FRAME_MARKERS:
            _precision, height, width = _JPEG_FRAME.unpack_from(data, offset + _JPEG_SEGMENT.size)
            return width, height
        offset += _JPEG_MARKER_BYTES + length


#: Each kind served: how its bytes open, its media type, and where its size is.
_KINDS: Final = (
    (_PNG_SIGNATURE, "image/png", _png_size),
    (_JPEG_START, "image/jpeg", _jpeg_size),
)


def _measure(data: bytes) -> tuple[str, int, int]:
    """Media type, width and height; ``ValueError`` unless a readable PNG or JPEG."""
    for signature, media_type, size_of in _KINDS:
        if data.startswith(signature):
            return media_type, *_checked_size(size_of, data)
    msg = "neither a PNG nor a JPEG"
    raise ValueError(msg)


def _checked_size(size_of: Callable[[bytes], tuple[int, int]], data: bytes) -> tuple[int, int]:
    """The size ``size_of`` reads, or ``ValueError`` when the file is cut short or flat."""
    try:
        width, height = size_of(data)
    except struct.error as exc:
        msg = "the picture ends before its size"
        raise ValueError(msg) from exc
    if not (width and height):
        msg = "the picture has no area"
        raise ValueError(msg)
    return width, height


def _load(src: str, page_dir: Path, content_dir: Path) -> ContentImage:
    """Read one referenced picture, or raise ``ValueError`` / ``OSError``."""
    resolved = (page_dir / src).resolve()
    if not resolved.is_relative_to(content_dir):
        msg = "the path leaves the content directory"
        raise ValueError(msg)
    data = resolved.read_bytes()
    media_type, width, height = _measure(data)
    return ContentImage(
        id=hashlib.sha256(data).hexdigest()[:IMAGE_ID_LENGTH],
        src=src,
        width=width,
        height=height,
        media_type=media_type,
        data=data,
    )


def images_in(markdown: str, rel_path: str, content_dir: Path) -> tuple[ContentImage, ...]:
    """Every course picture ``markdown`` shows, in order and once each.

    ``rel_path`` is the page's own path under ``content_dir`` (already
    resolved); addresses resolve beside it. A picture that is missing or
    unreadable is a content fault that must not cost the reader the page, so it
    is logged and left out.
    """
    page_dir = (content_dir / rel_path).parent
    sources = dict.fromkeys(match["src"] for match in _MARKDOWN_IMAGE.finditer(markdown))
    images = []
    for src in sources:
        if _URL_SCHEME.match(src):
            continue
        try:
            images.append(_load(src, page_dir, content_dir))
        except (OSError, ValueError) as exc:
            logger.warning(
                "content_image_unusable",
                extra={"page": rel_path, "src": src, "reason": type(exc).__name__},
            )
    return tuple(images)
