"""Course content response schemas."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel

from schemas._base import OwnedResourcePublic


class ContentItemResponse(BaseModel):
    """A single course content item with drip-feed and read status."""

    id: int
    title: str
    content_type: str
    release_day: int
    url: str | None
    is_locked: bool
    is_read: bool


#: What a "Read next" target points at: a Start Here resource or a stage chapter.
NextUnreadKind = Literal["resource", "chapter"]


class NextUnreadResponse(BaseModel):
    """The reader's next unread page: Start Here first, then chapters (#3147, #3234).

    While any Start Here resource the current pin ships is unread, the
    target is the lowest-``order`` one (``kind="resource"``, keyed by
    ``slug``, with ``content_id`` and ``stage_number`` null).  After that
    it is the earliest unlocked, unread chapter across every open stage
    (``kind="chapter"``, with ``slug`` null).  The Course screen's "Read
    next" button opens it; the endpoint answers ``null`` instead when
    every page the drip has opened is already read.
    """

    kind: NextUnreadKind
    slug: str | None
    content_id: int | None
    stage_number: int | None
    title: str


class CourseProgressResponse(BaseModel):
    """Aggregate read-progress for a stage's content."""

    total_items: int
    read_items: int
    progress_percent: float
    next_unlock_day: int | None


class ContentCompletionResponse(OwnedResourcePublic):
    """Response after marking content as read.

    ``user_id`` is intentionally excluded (BUG-T7): the completion is
    always created for ``current_user``, so echoing it back is redundant
    and aids enumeration.
    """

    id: int
    content_id: int
    completed_at: datetime


class ContentImageResponse(BaseModel):
    """One of the course's own pictures, as a page's Markdown references it.

    ``src`` is the address exactly as ``body_markdown`` writes it, so the reader
    can match the two; ``id`` is what the page's ``/images/{image_id}`` route
    takes. The size lets the reader hold the space before the picture arrives,
    so text does not move under someone already reading.
    """

    id: str
    src: str
    width: int
    height: int


class ContentBodyResponse(BaseModel):
    """Raw Markdown body + metadata for native in-app rendering.

    Issue #393 replaced the legacy CMS proxy fields: ``body_html`` and
    the "Open original" ``url`` are gone; ``body_markdown`` is vendored
    Markdown served verbatim from local content (no server-side
    rendering), and ``content_type`` lets the reader pick a layout.  The
    frontend Markdown renderer lands in the follow-up issue (#394).
    ``title`` comes from the manifest; the client should prefer it over
    ``ContentItemResponse.title``, which is what the backend seeded.
    ``images`` lists the course pictures the Markdown shows; one the server
    cannot read is left out, and the reader skips it.
    """

    title: str
    content_type: str
    body_markdown: str
    images: list[ContentImageResponse]


class SiteResourceResponse(BaseModel):
    """One entry in the always-available Start Here ("Site Resources") list.

    ``order`` is the manifest's 1-based reading position (the list is served
    sorted by it) and ``is_read`` is the caller's own read mark (#3148).
    """

    slug: str
    title: str
    description: str
    url: str
    order: int
    is_read: bool


class ResourceCompletionResponse(OwnedResourcePublic):
    """Response after marking a Start Here site resource as read (#3148).

    Keyed by ``slug`` because resources are manifest entries, not rows.
    ``user_id`` is excluded for the same reason as on
    :class:`ContentCompletionResponse`.
    """

    id: int
    slug: str
    completed_at: datetime


class StageIntroResponse(BaseModel):
    """Metadata for a stage's course introduction (body fetched separately)."""

    stage: int
    id: str
    slug: str
    title: str
    summary: str | None
