"""The request and answer of ``POST /corpus/import/bundle`` (#3884).

A bundle is one ZIP of a folder's small documents and the paths it declares.
Every path is held to the rule a lone folder upload's ``source_relative_path``
is held to, and its last component to the lone upload's filename rule, so each
member is a document ``POST /corpus/import`` would have taken on its own. The
paths are forwarded spelled exactly as sent, because they must name the ZIP's
own entries; uniqueness is judged in the normal form each member's identity is
computed in, so no two members can address one fragment.

The transport is base64-in-JSON, as on ``POST /corpus/import`` and for the
same standing reason (:mod:`schemas.journal_upload`): bytes stay in
request-scoped memory and never touch disk.
"""

from __future__ import annotations

from typing import Annotated, Final

from pydantic import BaseModel, Field, field_validator

from domain.corpus_import import CorpusImportStatus, ImportDestination
from domain.creek_vault import VaultUploadStatus
from domain.upload_source import (
    MAX_SOURCE_NAMESPACE_LENGTH,
    MAX_SOURCE_RELATIVE_PATH_LENGTH,
    is_safe_source_namespace,
    is_safe_source_relative_path,
    normalize_source_text,
    source_basename,
)
from domain.vault_upload_bundle import MAX_BUNDLE_MEMBERS, VaultBundleMemberStatus
from models.journal_entry import JournalClassification
from schemas.journal_upload import (
    MAX_FILENAME_LENGTH,
    MAX_UPLOAD_RUN_LENGTH,
    MIN_UPLOAD_RUN_LENGTH,
    UPLOAD_RUN_PATTERN,
)
from schemas.journal_upload import _is_safe_filename as is_safe_filename

#: The answer's sentence when the vault answered for every member: each
#: member's own status says what became of it.
BUNDLE_ANSWERED_MESSAGE: Final = (
    "Your Corpus answered for every file in this bundle. Each file's own status says "
    "whether it was kept; send again any it didn't take yet."
)

_MEMBER_MESSAGE: Final = (
    "each member must be a relative path of plain names joined by '/', ending in a plain filename"
)
_DUPLICATE_MESSAGE: Final = "members must name distinct paths"
_NAMESPACE_MESSAGE: Final = "source_namespace must be a printable name without surrounding spaces"

_MemberPath = Annotated[str, Field(min_length=1, max_length=MAX_SOURCE_RELATIVE_PATH_LENGTH)]


def _is_admissible_member(path: str) -> bool:
    """Whether ``path`` is one a lone folder upload would carry, naming a plain file."""
    if not is_safe_source_relative_path(path):
        return False
    filename = source_basename(path)
    return len(filename) <= MAX_FILENAME_LENGTH and is_safe_filename(filename)


class UploadBundleRequest(BaseModel):
    """One ZIP of a folder's documents, and the paths inside it, for the vault to file.

    ``upload_run`` is required: a bundle is always part of a Seed run, so this
    route never drives a pipeline pass, and the run's one pass is pressed at
    ``POST /corpus/import/complete``. ``source_namespace`` is required because
    every member's identity is the folder's.
    """

    content_base64: str = Field(
        min_length=1,
        description="Base64-encoded ZIP holding exactly the declared members.",
        repr=False,
    )
    classification: JournalClassification = Field(
        description="The privacy tier the uploader chose for every member."
    )
    source_namespace: str = Field(
        min_length=1,
        max_length=MAX_SOURCE_NAMESPACE_LENGTH,
        description="The stable name of this folder import, by default the folder's name.",
        repr=False,
    )
    upload_run: str = Field(
        min_length=MIN_UPLOAD_RUN_LENGTH,
        max_length=MAX_UPLOAD_RUN_LENGTH,
        pattern=UPLOAD_RUN_PATTERN,
        description="The opaque id of the Seed run this bundle belongs to.",
    )
    members: list[_MemberPath] = Field(
        min_length=1,
        max_length=MAX_BUNDLE_MEMBERS,
        description=(
            "The ZIP's members in order: '/'-separated paths from the folder's root, each "
            "ending in its filename and spelled exactly as the ZIP spells it."
        ),
        repr=False,
    )

    @field_validator("source_namespace")
    @classmethod
    def _normalize_namespace(cls, value: str) -> str:
        """Admit a printable, unpadded import name, in NFC, as the lone upload does."""
        if not is_safe_source_namespace(value):
            raise ValueError(_NAMESPACE_MESSAGE)
        return normalize_source_text(value)

    @field_validator("members")
    @classmethod
    def _admit_distinct_documents(cls, value: list[str]) -> list[str]:
        """Admit only paths a lone upload would carry, none naming another's place.

        Static messages: no refused path is quoted back.
        """
        if not all(map(_is_admissible_member, value)):
            raise ValueError(_MEMBER_MESSAGE)
        if len({normalize_source_text(path) for path in value}) != len(value):
            raise ValueError(_DUPLICATE_MESSAGE)
        return value


class UploadBundleMemberResponse(BaseModel):
    """What became of one member, in the order it was declared."""

    relative_path: str = Field(description="The declared path, echoed.")
    stored: bool = Field(description="Whether the vault durably kept this member.")
    vault_status: VaultBundleMemberStatus | None = Field(
        default=None,
        description=(
            "This member's own outcome, when the vault answered for it: a lone upload's "
            "status, or deferred (nothing stored; send it again). Null when the bundle's "
            "vault_status answers for every member."
        ),
    )
    vault_ref: str | None = Field(
        default=None, description="The vault's fragment handle, present only when accepted."
    )


class UploadBundleResponse(BaseModel):
    """What became of one bundle, and of each of its members.

    The bundle-level fields are ``POST /corpus/import``'s. ``vault_status`` is
    ``accepted`` when the vault answered for every member, and otherwise the
    lone upload's status for the whole bundle -- ``capability_unsupported``
    tells the device to send the members one file per request.
    """

    destination: ImportDestination = Field(description="Which corpus the bundle reached.")
    vault_status: VaultUploadStatus | None = Field(
        default=None, description="What the vault did with the bundle, for a vault destination."
    )
    corpus_status: CorpusImportStatus | None = Field(
        default=None,
        description=(
            "Why no vault took the bundle, for a corpus destination: always vault_required."
        ),
    )
    retry_after_seconds: int | None = Field(
        default=None,
        ge=1,
        description=(
            "For the two waits only, vault_busy and vault_unresponsive: whole seconds to "
            "wait before sending the same bundle again."
        ),
    )
    vault_pass_running: bool = Field(
        default=False,
        description=(
            "For a vault destination: whether a pipeline pass is queued or running over "
            "this account's vault right now."
        ),
    )
    message: str = Field(description="Self-serve explanation for the person who imported it.")
    members: list[UploadBundleMemberResponse] = Field(
        description="One entry per declared member, in declared order."
    )
