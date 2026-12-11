"""Keeping a receipt for each document an account sends to its vault (#3775).

``POST /corpus/import`` calls :func:`record_upload_receipt` with the answer it
is about to render, inside the transaction it already commits, so a receipt
exists exactly when the import's own answer does. The receipt is the answer
persisted -- filename, the digest id the upload was addressed by, the vault's
ref and status -- and never a byte of the document.

**The folder's name is not kept.** A folder import's namespace and paths are
the writer's own words about how they file their life, which is why the import
path never logs them (``tests/test_folder_upload_identity.py``); persisting the
namespace would put it in every statement log a database driver writes. A
receipt carries :func:`batch_digest` instead: the same opaque value for every
document of one import, which is all grouping needs.

A ``keep_both`` import that landed under a sibling name (#3869) is listed
under that name and its own id, so the dashboard shows ``notes (2).md``.

A name conflict (``name_conflict``, #3869) earns none either: it stored nothing
and waits on the writer, and the name's identity still belongs to the
different document already there.

Three more imports earn no receipt. A busy vault (``vault_busy``, #3770) is a wait,
not an answer: it kept nothing and the client sends the same document again, so
the resend that settles is the receipt and the refusal before it is not. An
account with no vault was answered ``vault_required`` and nothing was sent
anywhere. An Intimate document is withheld from the vault by construction, and
its name is the writer's own words about something they chose to keep closest;
keeping it here as a "receipt" for a send that never happened would store the
one thing the tier exists to keep put.
"""

from __future__ import annotations

import hashlib
from typing import Final

from sqlalchemy.ext.asyncio import AsyncSession

from domain.corpus_import import ImportDestination
from domain.creek_vault import VaultUploadStatus
from domain.privacy_tier import admits_egress
from domain.upload_source import normalize_source_text, source_basename
from domain.vault_upload_bundle import RECEIPT_STATUS_BY_MEMBER
from models.upload_receipt import UNSETTLED_VAULT_STATUSES, UploadReceipt
from services.corpus_import import DocumentImportResult, VaultImportResult
from services.corpus_import_bundle import (
    BundledDocuments,
    BundleImportResult,
    BundleMemberResult,
    VaultBundleImportResult,
)
from services.creek_vault_upload import FolderSource, UploadedDocument, upload_external_id

#: How many hex characters of the batch digest a receipt keeps: enough that two
#: of one account's imports do not collide, short enough to name nothing.
BATCH_DIGEST_CHARS: Final = 16

#: Separates the account from the namespace in the digest's pre-image, so no
#: pair of (account, namespace) can be spelled two ways.
_BATCH_DOMAIN: Final = b"adepthood-upload-batch\x00"
_BATCH_SEPARATOR: Final = b"\x1f"


def batch_digest(owner_user_id: int, source: FolderSource | None) -> str | None:
    """An opaque value shared by every document of one folder import, or ``None``.

    Keyed on the account as well as the normalized namespace, so two accounts'
    identically named imports do not share a value. ``None`` for a single file.
    """
    if source is None:
        return None
    pre_image = b"".join(
        (
            _BATCH_DOMAIN,
            str(owner_user_id).encode(),
            _BATCH_SEPARATOR,
            normalize_source_text(source.namespace).encode(),
        )
    )
    return hashlib.sha256(pre_image).hexdigest()[:BATCH_DIGEST_CHARS]


def record_upload_receipt(
    session: AsyncSession, document: UploadedDocument, result: DocumentImportResult
) -> UploadReceipt | None:
    """Stage a receipt for one settled vault import, or nothing when none is owed.

    Adds the row to ``session`` without committing: the caller owns the
    transaction, and commits it with the rest of the import. Only the
    document's names are read; its content is never touched.
    """
    if not isinstance(result, VaultImportResult):
        return None
    if result.status in UNSETTLED_VAULT_STATUSES:
        return None
    if not admits_egress(document.classification):
        return None
    # A kept-both document is listed under the sibling name it landed on (#3869).
    filename = result.stored_as or document.filename
    receipt = UploadReceipt(
        user_id=document.owner_user_id,
        filename=filename,
        batch=batch_digest(document.owner_user_id, document.source),
        external_id=upload_external_id(document.owner_user_id, filename, document.source),
        vault_ref=result.vault_ref,
        destination=ImportDestination.VAULT.value,
        vault_status=result.status.value,
        upload_run=document.run_id,
    )
    session.add(receipt)
    return receipt


def record_bundle_receipts(
    session: AsyncSession, bundle: BundledDocuments, result: BundleImportResult
) -> list[UploadReceipt]:
    """Stage one receipt per settled member of a bundle, exactly as a lone upload would (#3884).

    Each receipt carries the fields a lone upload of the member records: its
    basename as the filename, the folder import's batch digest, the id it was
    addressed by, the vault's ref and the member's status. A member the vault
    deferred earns none, as a busy lone upload earns none: the resend that
    settles is the receipt. A bundle the vault did not answer for member by
    member -- busy, unresponsive, unreachable, or unable to take bundles --
    earns none at all, because the device sends those members again, in a
    bundle or one by one, and that send is the one that settles them.
    """
    if not admits_egress(bundle.classification):
        return []
    receipts = [
        _member_receipt(bundle, member, status) for member, status in _settled_members(result)
    ]
    session.add_all(receipts)
    return receipts


def _settled_members(
    result: BundleImportResult,
) -> list[tuple[BundleMemberResult, VaultUploadStatus]]:
    """Each member the vault settled, with the status its receipt records.

    None for a bundle the vault did not answer member by member, and none for
    a deferred member.
    """
    statuses = ((member, _receipt_status(member)) for member in _answered_members(result))
    return [(member, status) for member, status in statuses if status is not None]


def _answered_members(result: BundleImportResult) -> tuple[BundleMemberResult, ...]:
    """The members of a bundle the vault answered member by member, else none."""
    if isinstance(result, VaultBundleImportResult) and result.status is VaultUploadStatus.ACCEPTED:
        return result.members
    return ()


def _receipt_status(member: BundleMemberResult) -> VaultUploadStatus | None:
    """The status a member's receipt records, or ``None`` when it earns none."""
    if member.status is None:
        return None
    return RECEIPT_STATUS_BY_MEMBER.get(member.status)


def _member_receipt(
    bundle: BundledDocuments, member: BundleMemberResult, status: VaultUploadStatus
) -> UploadReceipt:
    """The receipt a lone upload of ``member`` would have recorded."""
    return UploadReceipt(
        user_id=bundle.owner_user_id,
        filename=source_basename(member.relative_path),
        batch=batch_digest(bundle.owner_user_id, bundle.source_of(member.relative_path)),
        external_id=bundle.external_id_of(member.relative_path),
        vault_ref=member.vault_ref,
        destination=ImportDestination.VAULT.value,
        vault_status=status.value,
    )
