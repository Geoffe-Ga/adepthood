"""One ZIP of a folder's small documents, filed member by member (contract 0.58, #3884).

Creek's ``POST /v1/upload-bundles`` (Creek-Vault#2309) takes one ZIP and a list
of declared members, each a path inside the archive and its own
``external_id``, and files every member exactly as a lone ``POST /v1/uploads``
of it would have been. A member therefore keeps the identity it would have had
on its own: adepthood computes each ``external_id`` the way the lone upload
does, so a note imported alone and later inside a bundle is one fragment.

The vault answers one row per declared member, in declared order, and this
module is the vocabulary those rows are read into. Adepthood never opens the
ZIP. It forwards the bytes and the declared members, and the vault checks that
the archive holds exactly those members, refusing the whole bundle when it
does not.

**Gated on both halves of the handshake.** ``upload-bundle`` advertised *and*
0.58 listed, as every per-feature minor is (:data:`UPLOAD_BUNDLE_SINCE_MINOR`).
A vault that offers neither is sent nothing, and the caller falls back to one
file per request.

**No ``if_exists``.** A folder member's identity includes its path, so
replacing in place is the intent; Creek publishes no conflict choice on
bundles and none is sent.
"""

from __future__ import annotations

import enum
from dataclasses import dataclass, field
from datetime import datetime
from typing import Final, Protocol, runtime_checkable

from domain.creek_vault import (
    CreekCapability,
    CreekVaultClient,
    HandshakeResult,
    VaultErrorCode,
    VaultTierCeiling,
    VaultUploadStatus,
)

#: The contract minor that published ``POST /v1/upload-bundles`` (Creek-Vault#2309).
UPLOAD_BUNDLE_SINCE_MINOR: Final = "0.58"

#: Creek's ``MAX_BUNDLE_MEMBERS``: the most members one bundle may declare.
MAX_BUNDLE_MEMBERS: Final = 500


class VaultBundleMemberOutcome(enum.StrEnum):
    """What the vault did with one member: Creek's ``UploadBundleOutcome``, verbatim.

    ``REFUSED`` carries the code a lone upload of the member would have been
    answered with; ``DEFERRED`` is a member the bundle's time budget never
    reached, so nothing of it was written and it is sent again.
    """

    CREATED = "created"
    UPDATED = "updated"
    UNCHANGED = "unchanged"
    REFUSED = "refused"
    DEFERRED = "deferred"


#: The outcomes that are a durable fragment, exactly as a lone upload's actions are.
STORED_OUTCOMES: Final = frozenset(
    {
        VaultBundleMemberOutcome.CREATED,
        VaultBundleMemberOutcome.UPDATED,
        VaultBundleMemberOutcome.UNCHANGED,
    }
)


class VaultBundleMemberStatus(enum.StrEnum):
    """One member's fate, in the lone upload's words plus the one a bundle adds.

    Every value but ``DEFERRED`` is a :class:`~domain.creek_vault.VaultUploadStatus`
    spelled the same way, because a member is filed as a lone upload would be
    and the person reading the answer should hear the same sentence for the
    same outcome. ``DEFERRED`` is new: nothing of the member was written, and
    sending it again is the remedy.
    """

    ACCEPTED = "accepted"
    CAPABILITY_UNSUPPORTED = "capability_unsupported"
    DEGRADED = "degraded"
    UNSUPPORTED_SOURCE = "unsupported_source"
    DEFERRED = "deferred"


#: The receipt status each settled member earns; a deferred member earns none,
#: as a busy lone upload earns none, because the resend that settles is the receipt.
RECEIPT_STATUS_BY_MEMBER: Final = {
    VaultBundleMemberStatus.ACCEPTED: VaultUploadStatus.ACCEPTED,
    VaultBundleMemberStatus.CAPABILITY_UNSUPPORTED: VaultUploadStatus.CAPABILITY_UNSUPPORTED,
    VaultBundleMemberStatus.DEGRADED: VaultUploadStatus.DEGRADED,
    VaultBundleMemberStatus.UNSUPPORTED_SOURCE: VaultUploadStatus.UNSUPPORTED_SOURCE,
}

#: A refused member's code, read as the lone upload path reads the same code.
#: Any other code -- or none -- degrades, as an uncoded lone refusal does.
_STATUS_BY_REFUSAL_CODE: Final = {
    VaultErrorCode.UNSUPPORTED_SOURCE: VaultBundleMemberStatus.UNSUPPORTED_SOURCE,
    VaultErrorCode.UNSUPPORTED_CAPABILITY: VaultBundleMemberStatus.CAPABILITY_UNSUPPORTED,
    VaultErrorCode.INCOMPATIBLE_VERSION: VaultBundleMemberStatus.CAPABILITY_UNSUPPORTED,
}


def _refused_status(code: VaultErrorCode | None) -> VaultBundleMemberStatus:
    """A refused member's status: by its code, as the lone upload reads it, else degraded."""
    if code is None:
        return VaultBundleMemberStatus.DEGRADED
    return _STATUS_BY_REFUSAL_CODE.get(code, VaultBundleMemberStatus.DEGRADED)


@dataclass(frozen=True)
class VaultUploadBundleMember:
    """One declared member: its path inside the ZIP and its own idempotency key.

    ``path`` is out of ``repr()``: a note's path is the writer's own words about
    how they file their life, as private as the bytes.
    """

    path: str = field(repr=False)
    external_id: str


@dataclass(frozen=True)
class VaultUploadBundleRequest:
    """One bundle handed to the vault: the ZIP's bytes and the members it declares.

    ``tier`` and ``tier_ceiling`` are the uploader's own tier, as on
    :class:`~domain.creek_vault.VaultUploadRequest`, so every member is filed at
    exactly the depth the writer chose. ``content_base64`` stays out of
    ``repr()`` for the reason it does there.
    """

    content_base64: str = field(repr=False)
    tier: VaultTierCeiling
    tier_ceiling: VaultTierCeiling
    created_at: datetime
    members: tuple[VaultUploadBundleMember, ...]


@dataclass(frozen=True)
class VaultUploadBundleMemberResult:
    """The vault's row for one member, already checked against what was declared.

    ``fragment_id`` is set only for a stored outcome whose id is storable;
    ``code`` only for a refusal whose code adepthood recognizes.
    """

    outcome: VaultBundleMemberOutcome
    fragment_id: str | None = None
    code: VaultErrorCode | None = None

    @property
    def status(self) -> VaultBundleMemberStatus:
        """The member's fate in the lone upload's vocabulary.

        A stored outcome without a storable fragment id is degraded rather than
        accepted, as a lone upload's answer without one is: coercing an id
        would fabricate a ref the vault never issued.
        """
        if self.outcome is VaultBundleMemberOutcome.DEFERRED:
            return VaultBundleMemberStatus.DEFERRED
        if self.outcome is VaultBundleMemberOutcome.REFUSED:
            return _refused_status(self.code)
        if self.fragment_id is None:
            return VaultBundleMemberStatus.DEGRADED
        return VaultBundleMemberStatus.ACCEPTED


@dataclass(frozen=True)
class VaultUploadBundleResult:
    """The vault's answer: one row per declared member, in declared order."""

    members: tuple[VaultUploadBundleMemberResult, ...]


def upload_bundle_offered(handshake: HandshakeResult) -> bool:
    """Whether a vault's handshake offers bundles at a minor it will answer.

    Both halves are needed: ``upload-bundle`` advertised, and 0.58 listed.
    """
    return CreekCapability.UPLOAD_BUNDLE in handshake.capabilities and handshake.serves_minor(
        UPLOAD_BUNDLE_SINCE_MINOR
    )


@runtime_checkable
class CreekVaultUploadBundleClient(CreekVaultClient, Protocol):
    """The client surface a bundle upload needs: the vault's, plus one call (0.58, #3884).

    Separate from :class:`~domain.creek_vault.CreekVaultClient` so the doubles
    that only upload one document need not grow a method they never call. A
    client without it is one the bundle route answers
    ``capability_unsupported``, exactly as it answers a vault that does not
    offer the call: nothing is sent, and the device falls back to one file per
    request.
    """

    async def upload_bundle(self, request: VaultUploadBundleRequest, /) -> VaultUploadBundleResult:
        """File every member of one bundle, answering one row per member in order.

        Fails as :meth:`~domain.creek_vault.CreekVaultClient.upload` does, and
        a vault that does not offer ``upload-bundle`` at 0.58 raises
        :class:`~domain.creek_vault.CreekCapabilityUnsupportedError` before any
        request is built. An answer whose rows do not name the declared members
        in order is refused whole as
        :class:`~domain.creek_vault.CreekVaultPayloadError`.
        """
