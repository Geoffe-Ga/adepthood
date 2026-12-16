"""Take one ZIP of a folder's small documents to the vault in a single request (#3884).

A folder import sent one document per ``POST /corpus/import``, and at the upload
rate limit a folder of 10,000 notes needed most of a day of open tab. A bundle
carries up to :data:`~domain.vault_upload_bundle.MAX_BUNDLE_MEMBERS` of the
folder's notes in one request, and Creek files each member exactly as a lone
upload of it would have been (contract 0.58).

**Nothing here is a second upload path.** Each member is addressed by the
:func:`~services.creek_vault_upload.upload_external_id` the lone upload computes
for the same account, namespace and path, so a note imported alone and later
inside a bundle is one fragment, and a re-import updates in place whichever way
it arrives. The tier rule, the handshake reuse of a Seed run, and the reading
of a failed call are the lone upload's own, imported rather than restated.

**The backend does not open the ZIP.** It forwards the bytes and the declared
members, and the vault checks that the archive holds exactly those members.

**A bundle-level answer speaks for every member.** A vault that does not offer
bundles, is busy, never answered, or failed outright stored none of the
members, so each one carries no status of its own and the bundle's status
answers for it -- in particular, ``capability_unsupported`` tells the device to
fall back to one file per request.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime
from typing import Final

from domain.creek_vault import (
    CreekCapability,
    CreekVaultClient,
    CreekVaultError,
    VaultTierCeiling,
    VaultUploadStatus,
    tier_ceiling_for,
)
from domain.upload_source import source_basename
from domain.vault_upload_bundle import (
    CreekVaultUploadBundleClient,
    VaultBundleMemberStatus,
    VaultUploadBundleMember,
    VaultUploadBundleRequest,
    VaultUploadBundleResult,
)
from services.corpus_import import VAULT_REQUIRED_RESULT, CorpusImportResult, reaches_a_vault
from services.creek_vault_upload import (
    FolderSource,
    VaultUploadOutcome,
    upload_external_id,
)
from services.creek_vault_upload import _degrade_fields as degrade_fields
from services.creek_vault_upload import _expressible_on_the_wire as expressible_on_the_wire
from services.creek_vault_upload import _failed_outcome_for as failed_outcome_for
from services.creek_vault_upload import _probe_timed_out as probe_timed_out
from services.upload_handshake_memo import UPLOAD_HANDSHAKE_MEMO

_LOGGER = logging.getLogger(__name__)

# The static log event a failed bundle emits. Only closed vocabularies travel
# in its fields: never a path, a filename, an id or a byte of the bundle.
_DEGRADED_EVENT: Final = "creek vault upload bundle degraded"

#: The statuses that keep a Seed run's probe, as on the lone upload: the vault
#: was reachable, only occupied or slow, so the resend need not ask it again.
_PROBE_KEEPING_STATUSES: Final = frozenset(
    {VaultUploadStatus.VAULT_BUSY, VaultUploadStatus.VAULT_UNRESPONSIVE}
)


@dataclass(frozen=True)
class BundledDocuments:
    """One bundle as the caller received it, before any vault vocabulary applies.

    ``relative_paths`` are the declared members, in order and spelled exactly as
    the ZIP spells them; each one's identity is computed in the normal form the
    lone upload uses. The bytes, the namespace and the paths stay out of
    ``repr()``: they are the writer's own words and documents.
    """

    owner_user_id: int
    content_base64: str = field(repr=False)
    classification: str
    created_at: datetime
    namespace: str = field(repr=False)
    relative_paths: tuple[str, ...] = field(repr=False)
    run_id: str

    def source_of(self, relative_path: str) -> FolderSource:
        """The folder identity one member would carry as a lone upload."""
        return FolderSource(namespace=self.namespace, relative_path=relative_path)

    def external_id_of(self, relative_path: str) -> str:
        """The id a lone upload of this member is addressed by, unchanged."""
        return upload_external_id(
            self.owner_user_id, source_basename(relative_path), self.source_of(relative_path)
        )


@dataclass(frozen=True)
class BundleMemberResult:
    """One member's fate: its own status, or ``None`` when the bundle's answers for it."""

    relative_path: str = field(repr=False)
    status: VaultBundleMemberStatus | None
    vault_ref: str | None = None

    @property
    def stored(self) -> bool:
        """Whether the vault durably kept this member."""
        return self.status is VaultBundleMemberStatus.ACCEPTED


@dataclass(frozen=True)
class VaultBundleImportResult:
    """The bundle's fate at the vault, and each member's, in declared order.

    ``status`` is :attr:`VaultUploadStatus.ACCEPTED` when the vault answered for
    every member, whatever each member's own answer was; any other status is
    the lone upload's for the whole bundle, with its wait where it names one.
    """

    status: VaultUploadStatus
    members: tuple[BundleMemberResult, ...]
    retry_after_seconds: int | None = None


#: What a bundle import answers with: the vault's answer, or that it needs one.
BundleImportResult = VaultBundleImportResult | CorpusImportResult


def _speaking_for_every_member(
    bundle: BundledDocuments, outcome: VaultUploadOutcome
) -> VaultBundleImportResult:
    """Answer the whole bundle with one outcome; no member has a status of its own."""
    return VaultBundleImportResult(
        status=outcome.status,
        members=tuple(BundleMemberResult(path, None) for path in bundle.relative_paths),
        retry_after_seconds=outcome.retry_after_seconds,
    )


def _the_whole_bundle(
    bundle: BundledDocuments, status: VaultUploadStatus
) -> VaultBundleImportResult:
    """Answer the whole bundle with a status that names no wait."""
    outcome = VaultUploadOutcome(status=status, vault_ref=None, tags=())
    return _speaking_for_every_member(bundle, outcome)


def _bundle_request(bundle: BundledDocuments, tier: VaultTierCeiling) -> VaultUploadBundleRequest:
    """Build the seam's request: every member at the tier its owner chose."""
    members = tuple(
        VaultUploadBundleMember(path=path, external_id=bundle.external_id_of(path))
        for path in bundle.relative_paths
    )
    return VaultUploadBundleRequest(
        content_base64=bundle.content_base64,
        tier=tier,
        tier_ceiling=tier,
        created_at=bundle.created_at,
        members=members,
    )


def _answered(bundle: BundledDocuments, answer: VaultUploadBundleResult) -> VaultBundleImportResult:
    """Project the vault's rows onto the declared paths, one for one and in order."""
    members = tuple(
        BundleMemberResult(path, row.status, row.fragment_id)
        for path, row in zip(bundle.relative_paths, answer.members, strict=True)
    )
    return VaultBundleImportResult(status=VaultUploadStatus.ACCEPTED, members=members)


async def _bundling_client(
    client: CreekVaultClient, bundle: BundledDocuments
) -> CreekVaultUploadBundleClient | VaultBundleImportResult:
    """Probe the vault, answering the client that may take the bundle or what stops it.

    The lone upload's probe, reused for the Seed run the bundle belongs to. A
    client with no bundle call, or a vault that did not advertise one, is
    answered ``capability_unsupported`` without a byte leaving.
    """
    await UPLOAD_HANDSHAKE_MEMO.prepare(
        client, owner_user_id=bundle.owner_user_id, run_id=bundle.run_id
    )
    if not client.is_available():
        if probe_timed_out(client):
            return _the_whole_bundle(bundle, VaultUploadStatus.VAULT_UNRESPONSIVE)
        return _the_whole_bundle(bundle, VaultUploadStatus.VAULT_UNAVAILABLE)
    if not isinstance(client, CreekVaultUploadBundleClient) or not client.supports(
        CreekCapability.UPLOAD_BUNDLE
    ):
        return _the_whole_bundle(bundle, VaultUploadStatus.CAPABILITY_UNSUPPORTED)
    return client


async def _send(
    client: CreekVaultUploadBundleClient,
    bundle: BundledDocuments,
    request: VaultUploadBundleRequest,
) -> VaultBundleImportResult:
    """Send the bundle, reading a failed call exactly as a failed lone upload."""
    try:
        answer = await client.upload_bundle(request)
    except CreekVaultError as error:
        fields = degrade_fields(error)
        _LOGGER.warning(
            _DEGRADED_EVENT,
            extra={"capability": CreekCapability.UPLOAD_BUNDLE.value, **fields},
        )
        outcome = failed_outcome_for(error)
        if outcome.status not in _PROBE_KEEPING_STATUSES:
            UPLOAD_HANDSHAKE_MEMO.forget(
                client, owner_user_id=bundle.owner_user_id, run_id=bundle.run_id
            )
        return _speaking_for_every_member(bundle, outcome)
    return _answered(bundle, answer)


async def import_bundle(client: CreekVaultClient, bundle: BundledDocuments) -> BundleImportResult:
    """Take one bundle to this account's vault, or answer that it needs one.

    Two things propagate rather than degrade, as on the lone upload: a
    ``ValueError`` for an unknown classification, and
    :class:`~services.creek_vault_upload_limits.ManagedUploadTooLargeError` for
    a managed bundle over the replay ceiling, which the router answers ``413``.

    The order is the lone upload's: no vault, then the tier, then the probe,
    then the call. An intimate bundle never reaches the probe.
    """
    if not reaches_a_vault(client):
        return VAULT_REQUIRED_RESULT
    tier = tier_ceiling_for(bundle.classification)
    if not expressible_on_the_wire(tier):
        return _the_whole_bundle(bundle, VaultUploadStatus.CAPABILITY_UNSUPPORTED)
    bundling = await _bundling_client(client, bundle)
    if isinstance(bundling, VaultBundleImportResult):
        return bundling
    return await _send(bundling, bundle, _bundle_request(bundle, tier))
