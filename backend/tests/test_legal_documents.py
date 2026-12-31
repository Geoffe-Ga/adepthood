"""The published legal documents may say only what the code actually does.

A privacy policy is the one document in this repository that is *worse* than
absent when it is wrong: an absent policy blocks a store submission, an
overstated one is a false promise made to every person who writes something
private here. So the guarantees the policy makes are pinned from the code side,
the way ``test_account_deletion_policy`` pins ``docs/your-data.md``.

Five failure modes are guarded.

*A promise the code stops keeping.* The policy says production refuses to boot
without a journal-encryption key, that no journal body reaches the error
monitor, and that an entry marked Intimate never leaves for a vault. Each is
re-derived here by running the code, not by reading a comment about it.

*A promise whose breadth is only as true as the column set.* Thirteen columns
carry ciphertext today, and the policy now makes the broad claim -- what you
write is encrypted -- rather than the narrow one it shipped with. Dropping a
column quietly shrinks a published guarantee; adding one without widening the
policy leaves a reader believing they have less than they do. The set is pinned
and either direction fails here first.

That is not hypothetical, three times over. This guard was written naming two
columns; the ontologized corpus store landed ``corpusfragment.content`` as a
third while the policy was still in review, and the encryption sweep then took
it to eleven. The sweep looked for *copies* of journal text, which is why it
walked past the reflection and the insight a person writes after a practice --
original prose rather than a copy of anything -- and why those two arrived
separately, with the policy's plaintext carve-out narrowing as they did. Each
time the build caught the stale sentence rather than a reader.

*A promise that is only true because of a default.* The corpus is filled from
what somebody writes only if they turn it on, and the classification that
follows costs one provider call per entry. Both sentences are pinned to the
constants that make them true, so widening either is a rewrite of the document
before it is a change to the code.

*A promise that stopped covering what the app does.* The document is only
worth its banner while it is at least as wide as the code. Two claims narrowed
under it on one day: a person gained a Delete on a single page while the policy
still described account erasure as the only remedy, and ``POST /corpus/import``
gave the ``upload`` consent a writer while the corpus section still said the
only kind of material was writing composed here. Both are pinned from the code
side -- the delete by running it, the second kind of material by reading the
writers' own source constants -- so the policy narrows into a red build rather
than into a reader's wrong belief.

*A link that rots.* The in-app rows point at the documents by repository path.
A rename that leaves the rows behind gives a store reviewer, and a user, a 404
where a privacy policy should be.

Nothing here asserts prose quality; the claims, not the wording, are the
contract.
"""

from __future__ import annotations

import ast
import json
import re
from collections.abc import Iterator, Mapping
from datetime import UTC, datetime
from pathlib import Path
from types import MappingProxyType, SimpleNamespace
from typing import Final

import pytest
import sentry_sdk.utils as sentry_sdk_utils
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import SQLModel

from domain.account_deletion import POLICY, Disposition
from domain.data_export import MANIFEST, Included, Omitted
from domain.feedback_triage import DRAFT_METADATA_FIELDS, FORBIDDEN_DRAFT_FIELDS, DraftSource
from domain.frequencies import Frequency
from domain.resonance import PRIOR_DRAFT_LIMIT
from domain.retention import DETACHED_WITHDRAWAL_NOTE_RETENTION_DAYS, REDACT_INSTEAD_OF_DELETE
from main import validate_journal_encryption_config
from models.corpus_fragment import CorpusSource
from models.feedback import FEEDBACK_RETENTION_DAYS
from models.journal_entry import JournalClassification, JournalEntry
from models.user import User
from models.vault_activation import VaultCustodyMode
from routers.journal import delete_journal_entry
from schemas.feedback import ALLOWED_CONTEXT_KEYS
from sentry import scrub_event
from services import frequency_classification, journal_encryption
from services.corpus_backfill import backfill_after_consent
from services.corpus_consent import CONSENT_GRANTED_BY_DEFAULT, set_consent
from services.corpus_import import (
    IMPORT_SOURCE,
    VAULT_REQUIRED_RESULT,
    import_document,
    reaches_a_vault,
)
from services.corpus_ingest import (
    INGEST_SOURCE,
    ingest_journal_entry,
)
from services.corpus_store import (
    FragmentDraft,
    count_retrievable_fragments,
    record_fragment,
    retrieve_fragments,
)
from services.creek_vault_client import LocalFallbackCreekVaultClient
from services.creek_vault_upload import UploadedDocument
from services.creek_vault_write import VaultWriteStatus, store_and_classify
from services.email import EmailMessagePayload
from services.higher_self_grounding import GROUNDING_LIMIT, GroundingSource
from services.journal_encryption import is_encrypted_type
from services.reflection_boundary import ReflectionBoundary

_REPO_ROOT = Path(__file__).resolve().parents[2]
_BACKEND_SRC = _REPO_ROOT / "backend" / "src"
_LEGAL_DIR = _REPO_ROOT / "docs" / "legal"
_PRIVACY_POLICY = _LEGAL_DIR / "privacy-policy.md"
_TERMS_OF_SERVICE = _LEGAL_DIR / "terms-of-service.md"
_YOUR_DATA = _REPO_ROOT / "docs" / "your-data.md"
_MANAGED_VAULT_PILOT = _REPO_ROOT / "docs" / "managed-vault-pilot.md"
_MANAGED_VAULT_ADR = _REPO_ROOT / "docs" / "adr" / "0007-demand-provisioned-confidential-vaults.md"
_FULL_STACK_QA = _REPO_ROOT / "docs" / "qa" / "full-stack-qa-runbook.md"
_LEGAL_LINKS = _REPO_ROOT / "frontend" / "src" / "features" / "Settings" / "legalLinks.ts"
_RESONANCE_EXPLAINER_COPY = (
    _REPO_ROOT / "frontend" / "src" / "features" / "Journal" / "resonanceExplainerCopy.ts"
)

# The in-app rows address the documents through the repository's public web
# view, which is reachable with the application backend down -- the hosting
# constraint the issue sets. The path half is what this module resolves.
_REPO_URL_PATH = re.compile(r"https://github\.com/Geoffe-Ga/adepthood/blob/main/([\w./-]+)")

# Every column in the live schema that stores ciphertext, as ``table.column``.
# The policy's sentence about what is encrypted was written against exactly
# this set; see :func:`test_exactly_the_pinned_columns_are_encrypted`.
#
# All but the last two hold the account's own writing, or something derived
# from it. ``uservaultconfig.api_key`` and ``vaultclassificationkey.api_key``
# are different in kind and the policy says so: each is a credential the
# account supplied for a service of its own (its vault; its AI provider, kept
# for the vault's background sorting under R1-1), encrypted for the same reason
# but not a thing they wrote.
_ENCRYPTED_COLUMNS = frozenset(
    {
        "completionsuggestion.anchor_text",
        "completionsuggestion.label",
        "corpusfragment.content",
        "corpusfragment.embedding",
        "feedbacknote.body",
        "feedbackreport.actual",
        "feedbackreport.expected",
        "feedbackreport.intent",
        "feedbackreport.summary",
        "journalentry.message",
        "journalentry.praxis_shown",
        "journalentry.title",
        "journalentry.vault_tags",
        "marginalia.anchor_text",
        "marginalia.essay",
        "marginalia.essay_related",
        "marginalia.note",
        "marginalia.past_note",
        "practicesession.insight",
        "practicesession.reflection",
        "promotedquote.anchor_text",
        "promptresponse.response",
        "uservaultconfig.api_key",
        "vaultclassificationkey.api_key",
        # An operator's note to the writer on a request to read their vault
        # (#3887): prose about the account, encrypted like a triage note.
        "vaultoperatorgrantnote.note",
    }
)

# Claims a reader would take as a confidentiality guarantee against the
# operator. None of them is true of this deployment: the journal keys are the
# operator's own, so the encryption defends a stolen disk and not the party
# holding the key (ADR 0005 Decision 1(b)).
_FORBIDDEN_CLAIMS = (
    "end-to-end",
    "end to end",
    "zero-knowledge",
    "zero knowledge",
    "we cannot read",
    "we can never read",
    "only you can read",
    "nobody else can read",
)

# A body that could only have come from a user's journal.
_SENTINEL_BODY = "the thing I have never told anyone"


@pytest.fixture
def _restored_encryption_cache() -> Iterator[None]:
    """Drop the cached key registry before and after a test that changes the env.

    The registry is process-cached on purpose (rotation is a deploy-time
    operation), so a test that sets or clears ``JOURNAL_ENCRYPTION_KEYS``
    without this leaves every later test reading the wrong answer.
    """
    journal_encryption.reset_cache()
    yield
    journal_encryption.reset_cache()


def _read(document: Path) -> str:
    """Return one document's text, lowercased for claim matching."""
    return document.read_text(encoding="utf-8").lower()


def _prose(document: Path) -> str:
    """Return one document's text as unwrapped prose, for phrase matching.

    These documents are hard-wrapped, so a sentence a reader sees as one line
    is several in the file and a phrase can straddle two of them. Collapsing
    whitespace is what keeps a guard about *what the policy says* from turning
    into a guard about where an editor happened to break a line.
    """
    return " ".join(_read(document).split())


def _encrypted_columns() -> frozenset[str]:
    """Return every ``table.column`` in the live schema that stores ciphertext."""
    return frozenset(
        f"{table.name}.{column.name}"
        for table in SQLModel.metadata.tables.values()
        for column in table.columns
        if is_encrypted_type(column.type)
    )


def test_both_documents_exist() -> None:
    """The two documents the store submission needs are on disk."""
    assert _PRIVACY_POLICY.is_file(), f"missing {_PRIVACY_POLICY}"
    assert _TERMS_OF_SERVICE.is_file(), f"missing {_TERMS_OF_SERVICE}"


def test_the_app_links_to_both_documents() -> None:
    """The in-app rows address both documents, not just the privacy policy.

    App Store Review 5.1.1 asks for a reachable privacy policy; the terms are
    what the purchase and account language in the app rests on. Shipping one
    row and not the other is the failure this catches.
    """
    linked = set(_REPO_URL_PATH.findall(_LEGAL_LINKS.read_text(encoding="utf-8")))

    assert "docs/legal/privacy-policy.md" in linked
    assert "docs/legal/terms-of-service.md" in linked


def test_every_in_app_legal_url_resolves_to_a_file() -> None:
    """Each linked path names a file that exists, so no row opens a 404."""
    paths = _REPO_URL_PATH.findall(_LEGAL_LINKS.read_text(encoding="utf-8"))

    assert paths, "no repository-hosted legal URL found; the scan matched nothing"
    for path in paths:
        assert (_REPO_ROOT / path).is_file(), f"in-app legal link points at missing {path}"


@pytest.mark.usefixtures("_restored_encryption_cache")
def test_production_refuses_to_boot_unencrypted(monkeypatch: pytest.MonkeyPatch) -> None:
    """A production boot without a key raises, which is what the policy promises.

    The policy tells a reader that entries are encrypted in the database. That
    sentence is only true because an unkeyed production deployment cannot start;
    without this the same code would run happily and store plaintext.
    """
    monkeypatch.setenv("ENV", "production")
    monkeypatch.delenv(journal_encryption.KEYS_ENV_VAR, raising=False)
    journal_encryption.reset_cache()

    with pytest.raises(RuntimeError, match=journal_encryption.KEYS_ENV_VAR):
        validate_journal_encryption_config()


def test_exactly_the_pinned_columns_are_encrypted() -> None:
    """Ciphertext covers the journal, everything derived from it, and no more.

    The policy's promise is now the broad one -- what you write is encrypted --
    so this set is what makes that sentence true rather than aspirational.
    Dropping a column silently narrows a published guarantee, and adding one
    without widening the policy leaves a reader believing less protection than
    they have. Either direction is a rewrite before the schema change ships.
    """
    assert _encrypted_columns() == _ENCRYPTED_COLUMNS


# Columns derived from a person's writing that the schema stores in the clear,
# each mapped to the words the policy discloses it under. The owner chose to
# disclose rather than encrypt these (#3058 AC5, B01). The list is kept by
# hand: the test holds each listed column to the schema (still plaintext) and
# to the policy (still named), and does not discover a derived column nobody
# has added here.
_DERIVED_PLAINTEXT_DISCLOSURES: Final[Mapping[str, str]] = MappingProxyType(
    {
        "corpusfragment.frequency_weights": "**frequency weights**",
        "corpusfragment.overall_confidence": "overall confidence",
        "completionsuggestion.completed_units": "**detected amounts and dates**",
        "completionsuggestion.completed_on": "**detected amounts and dates**",
        "completionsuggestion.anchor_start": "where in the entry",
        "completionsuggestion.anchor_end": "where in the entry",
        # Named on 2026-10-14 (#3260, #3058 AC5): kept plaintext and disclosed.
        "journalentry.classification": "**an entry's tier**",
        "journalentry.tag": "**an entry's tag**",
        "journalentry.reflection_scope_key": "**an entry's reflection scope**",
        "corpusfragment.tier": "**a corpus passage's tier**",
    }
)

# Columns derived from a person's writing that the owner chose to encrypt
# rather than keep disclosing (#3263), each mapped to the words the policy
# names it under among the encrypted values. Held to the schema (encrypted) and
# to the policy (named before the unencrypted list begins), so neither the
# encryption nor the promise can lapse alone.
_ENCRYPTED_DERIVED_DISCLOSURES: Final[Mapping[str, str]] = MappingProxyType(
    {
        "corpusfragment.embedding": "**the embedding of each passage in the corpus**",
        "journalentry.vault_tags": "**the vault tags on an entry**",
    }
)

# The broad claim the policy made before it named those columns. True of the
# prose derived from an entry; false of the numbers and labels derived from it.
_RETIRED_DERIVED_CLAIMS: Final[tuple[str, ...]] = (
    "and so is everything derived from it",
    "there is no version of this service that quietly stores your writing",
)


def test_the_policy_discloses_the_derived_data_it_stores_unencrypted() -> None:
    """Each listed derived column stays unencrypted in the schema and named in the policy.

    Each is something about a person's writing rather than the writing itself,
    and each is plaintext in the schema, so the policy may neither call
    everything derived from an entry encrypted nor leave these unnamed.
    """
    prose = _prose(_PRIVACY_POLICY)
    encrypted = _encrypted_columns()

    every_column = {
        f"{table.name}.{column.name}"
        for table in SQLModel.metadata.tables.values()
        for column in table.columns
    }
    missing = sorted(set(_DERIVED_PLAINTEXT_DISCLOSURES) - every_column)
    assert not missing, f"no longer in the schema; update the disclosure: {missing}"
    still_encrypted = sorted(set(_DERIVED_PLAINTEXT_DISCLOSURES) & encrypted)
    assert not still_encrypted, f"now encrypted; narrow the disclosure: {still_encrypted}"
    undisclosed = sorted(
        column for column, name in _DERIVED_PLAINTEXT_DISCLOSURES.items() if name not in prose
    )
    assert not undisclosed, f"the policy does not name these derived columns: {undisclosed}"
    assert "stored unencrypted" in prose
    restated = [claim for claim in _RETIRED_DERIVED_CLAIMS if claim in prose]
    assert not restated, f"the policy still claims all derived data is encrypted: {restated}"


def test_the_policy_names_the_encrypted_derived_data_as_encrypted() -> None:
    """Embeddings and vault tags are ciphertext, and the policy says so before its plaintext list.

    The policy once named both among the derived values "stored unencrypted".
    Now that the schema encrypts them, naming them there would understate the
    protection, and dropping them altogether would leave a reader who read the
    old copy with no word on where they went.
    """
    prose = _prose(_PRIVACY_POLICY)
    encrypted = _encrypted_columns()
    plaintext_list_starts = prose.index("stored unencrypted")

    not_encrypted = sorted(set(_ENCRYPTED_DERIVED_DISCLOSURES) - encrypted)
    assert not not_encrypted, f"no longer encrypted; restore the disclosure: {not_encrypted}"
    for column, name in _ENCRYPTED_DERIVED_DISCLOSURES.items():
        assert name in prose, f"the policy does not name {column} as encrypted"
        assert prose.index(name) < plaintext_list_starts, f"{column} is named as unencrypted"
    for retired in ("**embeddings**", "**vault tags**"):
        assert retired not in prose[plaintext_list_starts:], f"still disclosed: {retired}"


# The one sentence in the policy that lists what is *not* encrypted, identified
# by the phrase it ends on. Everything it names must genuinely be plaintext, and
# nothing it names may be a column the schema encrypts -- the two halves of
# :func:`test_the_policy_names_the_prose_that_is_still_plaintext`.
_CARVE_OUT_TAIL = "stored as written"

# What the carve-out sentence has to keep naming: the user-authored strings the
# schema still holds in the clear. Each is a label or a target rather than
# composed prose, except a goal description, which can run long enough to be
# writing -- which is exactly why the policy has to name it rather than let the
# broad claim be read as covering it.
_PLAINTEXT_STRINGS_THE_POLICY_MUST_NAME = (
    "habit names",
    "goal titles and descriptions",
    "goal groups and practices",
)

# The table whose prose the carve-out used to confess. The negative half of the
# guard is scoped to it rather than to the whole encrypted set because the words
# for the rest -- "title", "note", "label" -- are ordinary English the sentence
# legitimately needs for the goal titles and habit labels it *does* name.
_SESSION_PROSE_PREFIX = "practicesession."


def _carve_out_sentence(prose: str) -> str:
    """Return the policy sentence that ends on :data:`_CARVE_OUT_TAIL`."""
    tail_at = prose.index(_CARVE_OUT_TAIL)
    end = tail_at + len(_CARVE_OUT_TAIL)
    start = prose.rfind(". ", 0, tail_at)
    return prose[start + 2 : end] if start != -1 else prose[:end]


def test_the_policy_names_the_prose_that_is_still_plaintext() -> None:
    """The carve-out names everything in the clear, and nothing that is not.

    This assertion is deliberately pointed at the *weakest* claim in the
    document. Two ancestors of it have already gone stale in the direction a
    phrase match cannot see. The first asserted the policy said margin notes
    were stored as written -- true when written, false the moment margin notes
    were encrypted, and it would have kept passing on the phrase alone while
    guarding the opposite of the truth. The second named practice-session prose
    as plaintext, which was honest until the columns became ciphertext and then
    understated the protection by two columns.

    So the sentence is checked from both sides. Every string it names has to
    still be plaintext, and no column the schema encrypts may be named in it --
    the second half read out of ``_ENCRYPTED_COLUMNS``, which
    :func:`test_exactly_the_pinned_columns_are_encrypted` holds against the live
    schema, so an encryption that lands without narrowing the sentence fails
    here rather than shipping an out-of-date confession.
    """
    carve_out = _carve_out_sentence(_prose(_PRIVACY_POLICY))

    for named in _PLAINTEXT_STRINGS_THE_POLICY_MUST_NAME:
        assert named in carve_out, f"the carve-out stopped naming {named}: {carve_out!r}"

    still_confessed = sorted(
        column
        for column in _ENCRYPTED_COLUMNS
        if column.startswith(_SESSION_PROSE_PREFIX) and column.split(".")[-1] in carve_out
    )
    assert not still_confessed, (
        f"the carve-out calls {still_confessed} plaintext; the schema encrypts them: {carve_out!r}"
    )


# Spelled-out numbers, because the policy is written for a reader rather than a
# machine and says "up to three", never "up to 3".
_NUMBER_WORDS = {
    1: "one",
    2: "two",
    3: "three",
    4: "four",
    5: "five",
    6: "six",
    7: "seven",
    8: "eight",
    9: "nine",
}

# The policy closes the list with an ordinal -- "and no eighth" -- so the count
# assertion needs both forms of the same number rather than one of them bent to
# fit. Kept beside the cardinals for the reason those are spelled out at all:
# the document is written for a reader and never says "7".
_ORDINAL_WORDS = {7: "seventh", 8: "eighth", 9: "ninth", 10: "tenth"}


def test_the_policy_states_the_context_window_the_code_actually_sends() -> None:
    """The count of writing sent to the LLM provider as context is the code's own.

    This is the one number in the document describing what leaves the deployment
    for a third party, so a reader deciding whether to write something down is
    deciding on it. It shipped as "five" against a limit that has been three
    since the constant was introduced -- overstating rather than understating,
    which is the harmless direction, and still wrong in a document whose whole
    value is that a reader who believes it is not misled.

    Pinned to ``GROUNDING_LIMIT`` rather than to the literal ``three`` so that
    raising the limit fails here, where the policy is, instead of quietly
    widening what is shared. That constant moved out of the journal router when
    grounding gained a second source; it is still the single bound, and
    ``tests/services/test_higher_self_grounding.py`` is where both sources are
    held to it.
    """
    policy = _prose(_PRIVACY_POLICY)
    expected = _NUMBER_WORDS[GROUNDING_LIMIT]

    assert f"up to {expected}" in policy, (
        f"the policy must say 'up to {expected}' to match GROUNDING_LIMIT = {GROUNDING_LIMIT}"
    )
    wrong = {word for count, word in _NUMBER_WORDS.items() if count != GROUNDING_LIMIT}
    stale = sorted(word for word in wrong if f"up to {word}" in policy)
    assert not stale, f"the policy also claims 'up to {stale}', contradicting itself"


def test_the_resonance_disclosure_states_the_context_window_the_code_actually_sends() -> None:
    """The in-app explainer counts what a pass sends by the code's own bound (#2998).

    The explainer a writer reads before a resonance pass is the place they
    decide whether to send this entry at all, so its count of the *other*
    writing that rides along is held to ``GROUNDING_LIMIT`` exactly as the
    policy's is: raising the limit fails here, beside the policy pin, instead
    of quietly widening what the explainer promised.
    """
    copy = _RESONANCE_EXPLAINER_COPY.read_text(encoding="utf-8")
    expected = _NUMBER_WORDS[GROUNDING_LIMIT]

    assert f"up to {expected} other pieces of your own writing" in copy, (
        f"the resonance explainer must say 'up to {expected} other pieces of your own "
        f"writing' to match GROUNDING_LIMIT = {GROUNDING_LIMIT}"
    )
    wrong = {word for count, word in _NUMBER_WORDS.items() if count != GROUNDING_LIMIT}
    stale = sorted(word for word in wrong if f"up to {word} other pieces" in copy)
    assert not stale, f"the explainer also claims 'up to {stale}', contradicting itself"
    # Completion detection rides on the same pass and sends the habit and
    # practice names with their units (``build_detection_prompt``).
    assert "names and units of your habits and practices" in copy, (
        "the resonance explainer stopped disclosing the habit and practice names "
        "that completion detection sends"
    )


def test_the_policy_says_the_corpus_is_off_until_the_reader_turns_it_on() -> None:
    """The corpus is opt-in in the document because it is opt-in in the code.

    ADR 0005 leaves open whether ontologizing an entry written in this app is
    itself a consented act. It is answered conservatively — the corpus stays
    empty until somebody says otherwise — and this is where that answer is
    published. Flipping ``CONSENT_GRANTED_BY_DEFAULT`` would put every entry
    every existing account has written into an operator-readable store on the
    strength of a deploy, while the sentence below went on telling readers it
    had not, so the constant is asserted here rather than in a service test.
    """
    policy = _prose(_PRIVACY_POLICY)

    assert CONSENT_GRANTED_BY_DEFAULT is False, (
        "the policy promises the corpus is off until the reader turns it on; "
        "rewrite that promise before changing the default"
    )
    assert "unless you turn it on" in policy
    assert "off for every account until you say otherwise" in policy


def test_the_policy_says_entries_are_sorted_only_in_a_corpus() -> None:
    """A reader is told that Adepthood's own server sorts nothing (#4002).

    Since ADR 0009 phase (a) the corpus writers give the classifier no key, so a
    save or a sweep reaches no provider; ``tests/security/test_byok_only_cloud.py``
    pins that against the code. The policy used to promise "one call per entry"
    on every save, a send that cannot happen. What it must say now is where
    sorting does happen, and that without a vault the switch sends nothing.
    """
    policy = _prose(_PRIVACY_POLICY)

    assert "your entries are sorted only in your creek vault" in policy
    assert "never sends an entry to a language model to be sorted" in policy
    assert "turning the switch on sends nothing anywhere and sorts nothing" in policy
    assert "call per entry" not in policy, (
        "the policy still prices a save in provider calls Adepthood no longer makes"
    )


# The sentence in the policy that discloses each source the grounding can draw
# from. Keyed by the enum rather than listed loose, so a third source added to
# the code raises a KeyError here until somebody writes down what it exposes.
_GROUNDING_DISCLOSURES = {
    GroundingSource.RECENT_ENTRIES: "your recent entries",
    GroundingSource.CORPUS: "passages chosen out of the corpus of your own writing",
}


def test_the_policy_describes_every_source_the_context_can_come_from() -> None:
    """A reader is told what the context is, not only how much of it there is.

    The count did not change when grounding gained its second source, but what
    the count counts did: a passage the retrieval chose out of the account's
    ontologized corpus is not "one of your recent entries". A policy describing
    only the window would keep a true number over a false description, which is
    the direction that misleads -- the reader would picture something narrower
    than what is actually sent.
    """
    policy = _prose(_PRIVACY_POLICY)

    missing = sorted(
        source.value for source in GroundingSource if _GROUNDING_DISCLOSURES[source] not in policy
    )

    assert not missing, f"the policy does not disclose these grounding sources: {missing}"


def test_the_error_monitor_never_receives_a_journal_body() -> None:
    """Scrubbing removes the channels a journal body could ride out on.

    Driven through the real ``before_send`` hook with a body planted in every
    one of them -- including the exception message, the log entry, and a key no
    SDK has invented yet (#3079) -- so a channel that stopped being scrubbed
    fails here rather than in a vendor's dashboard.
    """
    event: dict[str, object] = {
        "request": {"data": {"message": _SENTINEL_BODY}},
        "extra": {"body": _SENTINEL_BODY},
        "breadcrumbs": [{"message": _SENTINEL_BODY}],
        "message": _SENTINEL_BODY,
        "logentry": {"formatted": _SENTINEL_BODY},
        "unknown_future_key": _SENTINEL_BODY,
        "exception": {
            "values": [
                {
                    "type": "RuntimeError",
                    "value": _SENTINEL_BODY,
                    "stacktrace": {"frames": [{"vars": {"body": _SENTINEL_BODY}}]},
                }
            ]
        },
    }

    scrubbed = json.dumps(scrub_event(event, {}))

    assert _SENTINEL_BODY not in scrubbed


def test_the_policy_says_monitoring_is_deployment_configured() -> None:
    """The policy names monitoring as optional, which the DSN gate makes true."""
    assert "sentry" in _read(_PRIVACY_POLICY)


# Each email this backend builds, by the function that builds it, and the
# policy's words for it. The relay paragraph once said it carried password
# resets "and nothing else", and stayed that way when the notices about support
# access (#3887) and the operator's own alerts began to go through the relay.
_RELAY_PARAGRAPH_OPENING: Final[str] = "**an email relay"
_RELAY_PARAGRAPH_CLOSING: Final[str] = "**google and apple**"
_EMAIL_WORDS: Final[Mapping[str, str]] = MappingProxyType(
    {
        "routers.auth._build_reset_email": "to reset your password",
        "routers.auth._build_change_notification_email": "your password was changed",
        "services.vault_operator_grants.GrantMailer._send": (
            "adepthood support has asked to look at your vault, or now can"
        ),
        "routers.vault_provisioning_internal._fleet_alert_email": "alerts to the operator",
    }
)


def _builders_in(scope: str, node: ast.AST) -> set[str]:
    """The dotted names of the scopes under ``node`` that build an outbound email."""
    found: set[str] = set()
    for child in ast.iter_child_nodes(node):
        inner = scope
        if isinstance(child, ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef):
            inner = f"{scope}.{child.name}"
        called = child.func if isinstance(child, ast.Call) else None
        if isinstance(called, ast.Name) and called.id == EmailMessagePayload.__name__:
            found.add(scope)
        found |= _builders_in(inner, child)
    return found


def _email_builders() -> set[str]:
    """Every function under ``backend/src`` that builds an outbound email."""
    found: set[str] = set()
    for path in sorted(_BACKEND_SRC.rglob("*.py")):
        module = ".".join(path.relative_to(_BACKEND_SRC).with_suffix("").parts)
        found |= _builders_in(module, ast.parse(path.read_text(encoding="utf-8")))
    return found


def test_the_policy_names_every_email_the_relay_carries() -> None:
    """A new kind of email fails here until the policy says what it is (#3065)."""
    assert _email_builders() == set(_EMAIL_WORDS)

    policy = _prose(_PRIVACY_POLICY)
    start = policy.index(_RELAY_PARAGRAPH_OPENING)
    paragraph = policy[start : policy.index(_RELAY_PARAGRAPH_CLOSING, start)]
    unsaid = sorted(words for words in _EMAIL_WORDS.values() if words not in paragraph)
    assert unsaid == [], f"the relay paragraph does not say: {unsaid}"
    assert "nothing else" not in paragraph


# The policy paragraph describing the error monitor, from its lead-in to the
# next party's.
_SENTRY_PARAGRAPH_OPENING: Final[str] = "**sentry**, if"
_SENTRY_PARAGRAPH_CLOSING: Final[str] = "**an email relay"

# What the paragraph said while the scrubber subtracted fields from the vendor's
# event and truncated the message (#3079 replaced that with a rebuild from an
# allowlist that never copies the message). Any of these back would describe a
# report the code no longer sends.
_RETIRED_SENTRY_CLAIMS: Final[tuple[str, ...]] = (
    "type and message and stack",
    "over-long exception message is truncated",
    "each is closed twice",
)

# Each field the scrubber keeps, at each level of an exception entry, and the
# policy's words for it. The rebuilt event must carry exactly these: a kept
# field missing here is undisclosed, and a word here for a field never sent
# describes a report the code does not make (#3116).
_ENTRY_FIELD_WORDS: Final[Mapping[str, str]] = MappingProxyType(
    {
        "type": "its type",
        "module": "the module it comes from",
        "value": "a fixed error code",
        "mechanism": "how it was caught",
        "stacktrace": "each stack frame",
    }
)
_MECHANISM_FIELD_WORDS: Final[Mapping[str, str]] = MappingProxyType(
    {"type": "how it was caught", "handled": "whether it was handled"}
)
_FRAME_FIELD_WORDS: Final[Mapping[str, str]] = MappingProxyType(
    {
        "filename": "file",
        "function": "function",
        "lineno": "line",
        "in_app": "whether that frame is in the app's own code",
    }
)


def _field(node: object, name: str) -> object:
    """Return ``node[name]``, asserting ``node`` is a mapping that has it."""
    assert isinstance(node, dict), node
    return node[name]


def _mappings(node: object) -> list[dict[str, object]]:
    """Return a non-empty list of mappings, asserting that is what ``node`` is."""
    assert isinstance(node, list), node
    assert node, node
    assert all(isinstance(item, dict) for item in node), node
    return node


# Every key the installed SDK puts on a stack frame (``serialize_frame`` plus
# the ``in_app`` flag the client adds while preparing the event), on an
# exception entry, and on an entry's mechanism (an exception group with a
# chained cause fills them all). The fixture below is built by the SDK itself;
# these pin that it really carries them, so a key the SDK fills cannot hide
# from the disclosure check by being absent.
_SDK_FRAME_KEYS: Final[frozenset[str]] = frozenset(
    {
        "filename",
        "abs_path",
        "function",
        "module",
        "lineno",
        "pre_context",
        "context_line",
        "post_context",
        "vars",
        "in_app",
    }
)
_SDK_ENTRY_KEYS: Final[frozenset[str]] = frozenset(
    {"type", "module", "value", "mechanism", "stacktrace"}
)
_SDK_MECHANISM_KEYS: Final[frozenset[str]] = frozenset(
    {"type", "handled", "exception_id", "parent_id", "source", "is_exception_group"}
)


class _AppDefinedError(RuntimeError):
    """An exception class of the app's own, so the SDK fills the entry's ``module``.

    A builtin's module is ``None`` on the wire; the app's own errors are not builtins.
    """


def _raise_with_body(body: str) -> None:
    """Raise with ``body`` in the message and in a frame local, as a real crash would."""
    raise KeyError(body)


def _raise_app_error(body: str) -> None:
    """Raise an app-defined error chained from a cause carrying ``body``."""
    try:
        _raise_with_body(body)
    except KeyError as cause:
        raise _AppDefinedError(body) from cause


def _raise_chained(body: str) -> None:
    """Raise an exception group around a chained cause, so every mechanism key is filled."""
    try:
        _raise_app_error(body)
    except _AppDefinedError as chained:
        raise ExceptionGroup(body, [chained]) from None


def _sdk_built_event() -> dict[str, object]:
    """Return the event the installed Sentry SDK builds for a real exception.

    ``event_from_exception`` serialises every entry with its mechanism and every
    frame with source context and locals; ``set_in_app_in_frames`` adds the
    ``in_app`` flag the client sets before ``before_send`` sees the event.
    Nothing is hand-written, so the fixture has every key a deployed SDK emits.
    """
    try:
        _raise_chained(_SENTINEL_BODY)
    except ExceptionGroup as exc:
        event, _ = sentry_sdk_utils.event_from_exception(exc)
    for entry in event["exception"]["values"]:
        sentry_sdk_utils.set_in_app_in_frames(
            entry["stacktrace"]["frames"], None, None, project_root=str(_REPO_ROOT)
        )
    return dict(event)


def _entries(event: object) -> list[dict[str, object]]:
    """Return an event's exception entries."""
    return _mappings(_field(_field(event, "exception"), "values"))


def _keys_of(nodes: list[dict[str, object]]) -> set[str]:
    """Every key any of ``nodes`` carries."""
    return {key for node in nodes for key in node}


def test_the_sdk_built_fixture_carries_every_key_the_sdk_fills() -> None:
    """The fixture is SDK-shaped: entries, mechanisms and frames carry every key the SDK fills."""
    entries = _entries(_sdk_built_event())

    assert all(set(entry) == _SDK_ENTRY_KEYS for entry in entries), entries
    assert _keys_of([_string_keyed(entry["mechanism"]) for entry in entries]) == _SDK_MECHANISM_KEYS
    for entry in entries:
        for frame in _mappings(_field(_field(entry, "stacktrace"), "frames")):
            assert set(frame) == _SDK_FRAME_KEYS


def _string_keyed(node: object) -> dict[str, object]:
    """Return ``node`` as a mapping, asserting that is what it is."""
    assert isinstance(node, dict), node
    return node


def test_the_policy_describes_the_error_report_the_scrubber_builds() -> None:
    """The Sentry paragraph names exactly what the rebuilt event carries, level by level.

    Re-derived by running ``scrub_event`` over the event the installed SDK
    builds for a real exception group -- message, mechanism ids, frame source,
    frame locals, module and ``in_app`` all present. At each level (entry,
    mechanism, frame) the keys the scrubber sends are exactly the keys the
    paragraph names, so nothing the SDK fills goes unsaid and nothing said is
    left unsent.
    """
    policy = _prose(_PRIVACY_POLICY)
    start = policy.index(_SENTRY_PARAGRAPH_OPENING)
    paragraph = policy[start : policy.index(_SENTRY_PARAGRAPH_CLOSING, start)]

    entries = _entries(scrub_event(_sdk_built_event(), {}))
    mechanisms = [_string_keyed(entry["mechanism"]) for entry in entries]
    frames = [
        frame
        for entry in entries
        for frame in _mappings(_field(_field(entry, "stacktrace"), "frames"))
    ]

    assert all(entry["value"] != _SENTINEL_BODY for entry in entries)
    assert _keys_of(entries) == set(_ENTRY_FIELD_WORDS)
    assert _keys_of(mechanisms) == set(_MECHANISM_FIELD_WORDS)
    assert _keys_of(frames) == set(_FRAME_FIELD_WORDS)
    assert "message is never sent" in paragraph
    for words in (_ENTRY_FIELD_WORDS, _MECHANISM_FIELD_WORDS, _FRAME_FIELD_WORDS):
        unnamed = [word for word in words.values() if word not in paragraph]
        assert not unnamed, f"the Sentry paragraph no longer names {unnamed}"
    restated = [claim for claim in _RETIRED_SENTRY_CLAIMS if claim in paragraph]
    assert not restated, f"the Sentry paragraph still describes the retired scrubber: {restated}"


@pytest.mark.asyncio
async def test_an_intimate_entry_never_reaches_a_vault() -> None:
    """An intimate entry short-circuits before any vault call is made.

    The policy states this without qualification, so it is re-derived here
    rather than inherited from the write path's own suite.
    """
    outcome = await store_and_classify(
        LocalFallbackCreekVaultClient(),
        entry_id=1,
        body=_SENTINEL_BODY,
        classification="intimate",
        created_at=datetime(2026, 8, 21, tzinfo=UTC),
    )

    assert outcome.status is VaultWriteStatus.SKIPPED_INTIMATE
    assert outcome.vault_ref is None


# What both documents must say about a purchase receipt after deletion (#3063
# AC15): the receipt stays, the address on a sale linked to the account is
# blanked, and only a sale never linked to any account keeps its address.
_RECEIPT_FACTS: Final[tuple[str, ...]] = (
    "purchase receipt",
    "on a purchase linked to your account",
    "the email address is blanked",
    "a purchase never linked to any account keeps its email address",
)
# What the documents once said: that every receipt keeps the address.
_RECEIPT_OVERCLAIMS: Final[tuple[str, ...]] = (
    "stays with the email address on it",
    "and so does the email address on it",
    "deliberately outlives a deletion",
    "address appears nowhere but the purchase receipt",
)


@pytest.mark.parametrize("document", [_PRIVACY_POLICY, _YOUR_DATA], ids=lambda path: path.name)
def test_the_purchase_receipt_outlives_deletion_without_its_address(document: Path) -> None:
    """The policy and ``your-data.md`` agree with the code on what survives.

    ``gumroadsale`` is anonymised, not erased: deletion blanks the buyer's
    email (and Gumroad's raw payload) on every sale linked to the account and
    keeps the receipt (``services.account_deletion._anonymise_linked_sales``).
    A sale never linked to an account keeps its email, its only claim path.
    The copy says exactly that, and no longer says every receipt keeps it.
    """
    assert POLICY["gumroadsale"].disposition is Disposition.ANONYMISE
    assert "email" in REDACT_INSTEAD_OF_DELETE["gumroadsale"]
    copy = _prose(document)

    missing = [fact for fact in _RECEIPT_FACTS if fact not in copy]
    assert not missing, f"{document.name} does not say: {missing}"
    restated = [claim for claim in _RECEIPT_OVERCLAIMS if claim in copy]
    assert not restated, f"{document.name} still says the receipt keeps the address: {restated}"


def test_the_terms_permit_a_gift_and_still_forbid_resale() -> None:
    """The terms say what ADR 0008 makes true: a licence may be given, not resold.

    Decision 5 in prose form. The old "do not create one for someone else"
    sentence prohibited the ordinary gift the code now supports, so it must be
    gone; the prohibitions that survive — resale and simultaneous sharing —
    must still be there, in the words a reader will look for.
    """
    terms = _prose(_TERMS_OF_SERVICE)

    assert "do not create one for someone else" not in terms
    assert "gift for someone else" in terms
    assert "one licence unlocks one account at a time" in terms
    assert "no reselling access to it" in terms
    assert "no sharing one licence across several accounts at once" in terms


def test_the_policy_and_your_data_describe_the_licence_binding() -> None:
    """Both documents describe the binding the code keeps and the key it does not.

    The privacy policy names the new record (which account a redeemed licence
    is bound to, keyed by the sale identifier) and says the key itself is
    never stored — the one claim in this area a reader can hold against the
    schema. ``your-data.md`` says what deletion does to it: released, so one
    new account may redeem the key, with access alone transferring.
    """
    policy = _prose(_PRIVACY_POLICY)
    your_data = _prose(_YOUR_DATA)

    assert "which account it is bound to" in policy
    assert "the licence key itself is never stored" in policy
    assert "erased with the account" in your_data
    assert "redeemed by exactly one new account" in your_data
    assert "access is all that transfers" in your_data


def test_the_policy_claims_no_confidentiality_the_code_lacks() -> None:
    """No phrase in the policy reads as a guarantee against the operator.

    ADR 0005 Decision 1(b) is explicit that per-user scoping is isolation and
    that operator-held keys defend a stolen disk, not the key holder. Any of
    these phrases would tell a reader otherwise.
    """
    text = _read(_PRIVACY_POLICY)

    for claim in _FORBIDDEN_CLAIMS:
        assert claim not in text, f"privacy policy overclaims: {claim!r}"


def test_the_policy_names_managed_vault_custody_and_intimate_exclusion() -> None:
    """The legal promise follows the closed launch mode and both egress guards."""
    policy = _prose(_PRIVACY_POLICY)

    assert VaultCustodyMode.PROVIDER_MANAGED.value == "provider_managed"
    assert "provider-managed and operator-readable" in policy
    assert "fly and privileged adepthood or creek operators can access its stored bytes" in policy
    assert "there is no user-held recovery key" in policy
    assert "an intimate document is refused before a vault" in policy
    assert "non-intimate documents you upload" in policy
    assert "documents you upload at any tier" not in policy
    assert "intimate included" not in policy


def test_operator_and_qa_docs_name_only_the_reachable_managed_vault_recovery() -> None:
    """Rollback and native QA cannot prescribe the retired ceremony surface."""
    pilot = _prose(_MANAGED_VAULT_PILOT)
    adr = _prose(_MANAGED_VAULT_ADR)
    qa = _prose(_FULL_STACK_QA)

    assert "finish its key ceremony" not in pilot
    assert "key ceremony, export" not in adr
    assert "native export and recovery-key save" not in qa

    assert "authenticated handoff" in pilot
    assert "provider-managed custody" in pilot
    assert "status polling, idempotent retry, authenticated handoff" in adr
    assert "export, revocation, and deletion remain reachable" in adr
    assert "activated managed vaults" in adr
    assert "activated private vaults" not in adr
    assert "native export invokes the system share sheet" in qa


def test_the_terms_do_not_promise_a_service_level() -> None:
    """The terms disclaim availability rather than committing to a number.

    Nothing in this deployment measures or defends an availability target, so
    a percentage or an agreement named here would be a commitment with no
    mechanism behind it. Saying "as is" is the claim the code can carry.
    """
    text = _read(_TERMS_OF_SERVICE)

    assert '"as is"' in text
    assert "service level agreement" not in text
    assert "99." not in text


# Every consent source the consent screen offers a switch for, read off the
# backend's own named constants rather than off the enum. ``INGEST_SOURCE`` is
# written under; ``IMPORT_SOURCE`` has had no writer since #3016 (a document
# goes to a vault or nowhere) but its switch is still offered, so the policy
# still owes a reader an account of what that switch does -- which today is
# nothing, and the policy has to say so.
_SOURCES_WITH_A_SWITCH: Final[frozenset[CorpusSource]] = frozenset({INGEST_SOURCE, IMPORT_SOURCE})

# What the policy must call each of those kinds, in the words the consent
# screen offers the switch under. Keyed by the enum member, so a writer that
# moves to a source nobody has written down (``POST /corpus/import`` deciding
# to collect under ``import`` rather than ``upload``, say) leaves a switch the
# policy does not explain and fails here.
_CORPUS_SOURCE_DISCLOSURES: Final[Mapping[CorpusSource, str]] = MappingProxyType(
    {
        CorpusSource.JOURNAL: "what you write in adepthood itself",
        CorpusSource.UPLOAD: "documents you bring in",
    }
)

# Stands in for a source with no disclosure written for it. A control character
# cannot occur in the prose, so an undisclosed source is reported by name
# instead of raising a ``KeyError`` from inside a comprehension.
_NO_DISCLOSURE_WRITTEN: Final[str] = "\x00"

# The claim the corpus section shipped with, true while ``journal`` was the
# only source with a switch and false the moment a second one was offered.
_SINGLE_SOURCE_CLAIM: Final[str] = "the only kind"


def test_the_policy_names_every_kind_of_material_the_corpus_can_hold() -> None:
    """Each source the consent screen offers a switch for is described, by name.

    The consent switch is per source, so each offered source is a permission a
    reader can be asked for -- and one the policy has to have explained before
    they are, including a switch that currently lets nothing in.

    Both halves are derived. The population is the backend's named constants,
    so a third source fails here until somebody writes down what it collects,
    and the count is what retires the "only kind" sentence rather than a
    reviewer remembering it exists.
    """
    policy = _prose(_PRIVACY_POLICY)

    undisclosed = sorted(
        source.value
        for source in _SOURCES_WITH_A_SWITCH
        if _CORPUS_SOURCE_DISCLOSURES.get(source, _NO_DISCLOSURE_WRITTEN) not in policy
    )

    assert not undisclosed, (
        f"a consent switch is offered for {undisclosed}, and the policy "
        f"describes no such kind of material"
    )
    assert len(_SOURCES_WITH_A_SWITCH) == 1 or _SINGLE_SOURCE_CLAIM not in policy, (
        f"{len(_SOURCES_WITH_A_SWITCH)} sources have switches; the policy still "
        f"tells a reader there is only one kind of material"
    )


# What the policy promises about a document brought in with no vault ready,
# and about the corpus section's switch for documents. Both are re-derived
# below from the import path itself rather than paraphrased from its docstring.
_NO_VAULT_PROMISE: Final[str] = "has nowhere to go"
_NO_DOCUMENT_IN_THE_CORPUS: Final[str] = "no document reaches this corpus"

# The routing claims the policy made while a document with no vault was sorted
# into the account's own corpus (#2232, retired by #3016). Any of them back in
# the policy would tell a reader their document is kept where it is not.
_RETIRED_DOCUMENT_ROUTES: Final[tuple[str, ...]] = (
    "it can instead enter adepthood's corpus",
    "a document reaches this corpus only when",
    "when that document is going to your own corpus here",
)


@pytest.mark.asyncio
async def test_a_document_has_nowhere_to_go_without_a_vault() -> None:
    """The routing rule the policy states is the import path's own answer.

    The policy tells a reader that a document they bring in goes to their vault
    or nowhere: with no vault ready for their account it is not read, sorted or
    stored (#3015, #3016). That sentence is a promise about where their writing
    ends up, so it is re-derived by running
    :func:`services.corpus_import.import_document` against the client the
    resolver hands an account with no vault, rather than paraphrased from the
    module that documents it.
    """
    policy = _prose(_PRIVACY_POLICY)
    document = UploadedDocument(
        owner_user_id=1,
        filename="notes.md",
        content_base64="bm90ZXM=",
        classification=JournalClassification.PERSONAL.value,
        created_at=datetime.now(UTC),
    )

    result = await import_document(LocalFallbackCreekVaultClient(), document)

    assert reaches_a_vault(LocalFallbackCreekVaultClient()) is False
    assert result is VAULT_REQUIRED_RESULT, (
        "an account with no vault now has its document taken somewhere; "
        "the policy describes the routing rule and must be rewritten with it"
    )
    assert result.stored is False
    assert _NO_VAULT_PROMISE in policy
    assert _NO_DOCUMENT_IN_THE_CORPUS in policy
    restated = [claim for claim in _RETIRED_DOCUMENT_ROUTES if claim in policy]
    assert not restated, f"the policy still routes a document into the corpus: {restated}"


# What the policy promises about documents the retired local import sorted
# into a corpus before #3016: still stored, never used, purged by the switch.
# Owner decision on #3015 (2026-10-02): exclude them and say so.
_LEGACY_DOCUMENTS_INERT: Final[str] = (
    "documents sorted into your corpus before this change stay stored there but "
    "are no longer used for reflections or sent to any language model"
)
_LEGACY_DOCUMENTS_PURGED: Final[str] = 'turning off "documents you bring in" deletes them'
_LEGACY_ACCOUNT: Final[int] = 3016


@pytest.mark.asyncio
async def test_documents_sorted_before_the_change_are_kept_but_never_used(
    db_session: AsyncSession,
) -> None:
    """The policy's sentence about legacy documents is the store's own behaviour.

    A fragment the retired import wrote under ``upload`` is still a row, but no
    retrieval returns it and no count includes it -- every reflection and every
    provider call reads through those two -- and turning the documents switch
    off deletes it.
    """
    policy = _prose(_PRIVACY_POLICY)
    db_session.add(
        User(
            id=_LEGACY_ACCOUNT,
            email="legacy-documents@example.com",
            password_hash=_NEVER_VERIFIED_HASH,
        )
    )
    await db_session.commit()
    await set_consent(db_session, user_id=_LEGACY_ACCOUNT, source=IMPORT_SOURCE, granted=True)
    await record_fragment(
        db_session,
        user_id=_LEGACY_ACCOUNT,
        draft=FragmentDraft(
            content="an essay the retired import sorted",
            tier=JournalClassification.PERSONAL,
            source=IMPORT_SOURCE,
            classification=frequency_classification.FrequencyClassification(
                weights=MappingProxyType({Frequency.F5: 0.9}),
                overall_confidence=0.9,
                source=frequency_classification.ClassificationSource.OPERATOR,
            ),
        ),
    )
    await db_session.commit()

    assert await retrieve_fragments(db_session, user_id=_LEGACY_ACCOUNT) == []
    assert await count_retrievable_fragments(db_session, user_id=_LEGACY_ACCOUNT) == 0
    change = await set_consent(
        db_session, user_id=_LEGACY_ACCOUNT, source=IMPORT_SOURCE, granted=False
    )
    await db_session.commit()
    assert change.event is not None
    assert change.event.fragments_removed == 1
    assert _LEGACY_DOCUMENTS_INERT in policy
    assert _LEGACY_DOCUMENTS_PURGED in policy


# The policy section describing the deletion of a single entry, addressed by
# its heading. Scoped rather than matched across the whole document, because
# account deletion is immediate and irreversible and the words for that are
# exactly the ones this section may not borrow.
_SINGLE_PAGE_HEADING: Final[str] = "## deleting one page"

# Promises stronger than the schema keeps. The row is stamped, not removed, so
# any of these in that section would tell a reader their page is gone from the
# database when it is gone from the app.
_OVERSTATED_ERASURE: Final[tuple[str, ...]] = (
    "permanently",
    "shredded",
    "wiped",
    "expunged",
    "beyond recovery",
)

# A reply the classifier's parser accepts, naming one position on the ontology.
_CLASSIFIED_REPLY: Final[str] = json.dumps(
    {"weights": {Frequency.F5.value: 0.9}, "overall_confidence": 0.9}
)

# The account the deletion guard runs as. Any id; the promise is about
# behaviour, not about whose row it is.
_DELETING_ACCOUNT: Final[int] = 1
# Nothing authenticates as this account; the row only has to exist.
_NEVER_VERIFIED_HASH: Final[str] = "not-a-real-hash"  # pragma: allowlist secret


def _section(document: Path, heading: str) -> str:
    """Return one ``##`` section of a document, as collapsed prose."""
    text = _read(document)
    start = text.index(heading)
    following = text.find("\n## ", start + len(heading))
    return " ".join(text[start : len(text) if following == -1 else following].split())


def test_the_policy_describes_deleting_one_page_without_overstating_it() -> None:
    """The single-page section exists and promises only what the row does.

    A soft delete described as an erasure is the failure mode this section is
    most exposed to: the honest sentence and the reassuring one differ by a
    word, and the reassuring one is wrong. The in-app confirmation is already
    careful -- "there is no way back to it from inside the app" -- and a
    published policy may not be looser than the dialog it follows.
    """
    assert _SINGLE_PAGE_HEADING in _read(_PRIVACY_POLICY), (
        "the policy describes no single-page deletion; the journal shelf ships one"
    )
    section = _section(_PRIVACY_POLICY, _SINGLE_PAGE_HEADING)

    overstated = sorted(claim for claim in _OVERSTATED_ERASURE if claim in section)
    assert not overstated, f"the single-page section promises {overstated}: {section!r}"
    assert "corpus" in section, "the section does not say the corpus copy goes with the page"


def test_the_policy_discloses_the_detached_withdrawal_note() -> None:
    """Account deletion keeps a note for an unconfirmed vault copy; the policy says so (#3267).

    The note outlives the account on purpose, so the account section must say
    what it holds, that it names nobody, and the bound the purge enforces --
    read from the constant, so changing the bound reopens this sentence.
    """
    section = _section(_PRIVACY_POLICY, "## deleting your account")

    assert "an opaque vault identifier and an entry number, not linked to you" in section
    assert (
        f"until the vault confirms the copy is gone or for "
        f"{DETACHED_WITHDRAWAL_NOTE_RETENTION_DAYS} days at most"
    ) in section
    assert POLICY["journalwithdrawalnote"].disposition is Disposition.RETAIN


@pytest.mark.asyncio
async def test_deleting_one_page_keeps_the_row_and_takes_the_corpus_copy(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Both halves of that section, re-derived by running the delete.

    The policy makes two claims about one action, and they pull in opposite
    directions: the row survives, and the copy of it the reflections read does
    not. Reading either off a docstring would leave the document describing an
    intention. So an entry is written, ontologized, and then deleted through
    the endpoint the shelf's Delete calls.
    """

    async def classified(**_kwargs: object) -> SimpleNamespace:
        return SimpleNamespace(text=_CLASSIFIED_REPLY)

    monkeypatch.setattr(frequency_classification, "generate_response", classified)
    # The handler takes this account's egress barrier and refuses an account
    # that does not exist, so the row the fabricated id names has to be real.
    db_session.add(
        User(
            id=_DELETING_ACCOUNT,
            email="deleting-one-page@example.com",
            password_hash=_NEVER_VERIFIED_HASH,
        )
    )
    await db_session.commit()
    await set_consent(db_session, user_id=_DELETING_ACCOUNT, source=INGEST_SOURCE, granted=True)
    entry = JournalEntry(
        user_id=_DELETING_ACCOUNT,
        sender="user",
        message=_SENTINEL_BODY,
        classification=JournalClassification.PERSONAL.value,
        timestamp=datetime.now(UTC),
    )
    db_session.add(entry)
    await db_session.commit()
    await db_session.refresh(entry)
    await ingest_journal_entry(db_session, entry, boundary=ReflectionBoundary.APP_PROVIDER)
    await db_session.commit()
    assert await retrieve_fragments(db_session, user_id=_DELETING_ACCOUNT), (
        "the entry never reached the corpus, so the withdrawal below proves nothing"
    )

    await delete_journal_entry(
        current_user=_DELETING_ACCOUNT,
        session=db_session,
        entry=entry,
        vault_client=LocalFallbackCreekVaultClient(),
    )

    assert entry.deleted_at is not None, "the delete did not mark the row"
    assert await db_session.get(JournalEntry, entry.id) is not None, (
        "the row was removed; the policy says it is kept until the account goes"
    )
    assert await retrieve_fragments(db_session, user_id=_DELETING_ACCOUNT) == [], (
        "the corpus copy outlived the delete and can still be read back as context"
    )


# The sentence disclosing that a grant is retrospective. Named rather than
# inlined, because the behaviour below is what makes it true and a reader
# should find both in one place.
_BACKWARD_REACH = "it reaches back over what you have already written"

# The account whose history a grant sweeps. Any id; the promise is about
# behaviour, not about whose row it is.
_CONSENTING_ACCOUNT: Final[int] = 2


def test_the_policy_says_turning_the_corpus_on_reaches_what_is_already_there() -> None:
    """A grant sends writing the reader had already saved, and the page says so.

    Left unsaid, this is the least expected thing the switch does: every other
    sentence about the corpus describes what happens to an entry *as it is
    saved*, which invites reading the switch as forward-only. Somebody with a
    year of journal deciding whether to turn it on is deciding about that year.
    """
    policy = _prose(_PRIVACY_POLICY)

    assert _BACKWARD_REACH in policy, (
        "the policy describes the corpus switch as forward-only; granting "
        "consent sorts the entries that were already there"
    )


@pytest.mark.asyncio
async def test_granting_consent_sorts_the_writing_that_was_already_there(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The sentence above, re-derived by granting rather than read off a doc.

    The entry is written *before* the decision, which is the whole difference:
    a write-time gate leaves it out of the corpus forever, and the policy's
    claim about a year of journal would be false for every account that had
    one.
    """

    async def classified(**_kwargs: object) -> SimpleNamespace:
        return SimpleNamespace(text=_CLASSIFIED_REPLY)

    monkeypatch.setattr(frequency_classification, "generate_response", classified)
    # Every dial the sweep makes is inside this account's egress barrier, and the
    # first statement inside it refuses an account that does not exist, so the row
    # the fabricated id names has to be real.
    db_session.add(
        User(
            id=_CONSENTING_ACCOUNT,
            email="granting-consent@example.com",
            password_hash=_NEVER_VERIFIED_HASH,
        )
    )
    await db_session.commit()
    entry = JournalEntry(
        user_id=_CONSENTING_ACCOUNT,
        sender="user",
        message=_SENTINEL_BODY,
        classification=JournalClassification.PERSONAL.value,
        timestamp=datetime.now(UTC),
    )
    db_session.add(entry)
    await db_session.commit()
    assert await retrieve_fragments(db_session, user_id=_CONSENTING_ACCOUNT) == [], (
        "the entry was ontologized before consent existed; the grant below proves nothing"
    )

    change = await set_consent(
        db_session, user_id=_CONSENTING_ACCOUNT, source=INGEST_SOURCE, granted=True
    )
    await backfill_after_consent(
        db_session,
        user_id=_CONSENTING_ACCOUNT,
        change=change,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )
    await db_session.commit()

    stored = await retrieve_fragments(db_session, user_id=_CONSENTING_ACCOUNT)
    assert [fragment.content for fragment in stored] == [_SENTINEL_BODY], (
        "the grant left the account's existing writing out of its own corpus"
    )


def test_the_policy_discloses_the_prior_letters_the_code_actually_sends() -> None:
    """A reader is told the app sends its own earlier letters back to the provider.

    Issue #2574 gave the reflection prompts a fourth thing to carry: at most
    :data:`~domain.resonance.PRIOR_DRAFT_LIMIT` of the letters the app has
    already written this account, so a new note does not repeat an observation
    already made. Those letters quote and paraphrase the entries they were
    written about, so sending them is sending the account's own writing --
    a category the "who else receives your data" section did not enumerate.

    Nothing already in this module fails when that clause is missing: the
    context-window pin reads ``GROUNDING_LIMIT`` and the source-disclosure pin
    is keyed by ``GroundingSource``, which prior letters correctly sit outside.
    So the code half could ship, the build stay green, and "Five parties, and
    nothing else" quietly become an understatement of what one of the five
    receives. This is the pin that closes that gap, which is why it is keyed to
    the constant the SQL ``LIMIT`` and the prompt slice both read.

    The phrasing is deliberately "at most", never "up to":
    ``test_the_policy_states_the_context_window_the_code_actually_sends``
    forbids any ``up to <word>`` but the grounding limit's own, so "up to two"
    here would redden that unrelated-looking guard instead of this one.
    """
    policy = _prose(_PRIVACY_POLICY)
    expected = _NUMBER_WORDS[PRIOR_DRAFT_LIMIT]

    assert f"at most {expected}" in policy, (
        f"the policy must say 'at most {expected}' to match PRIOR_DRAFT_LIMIT = {PRIOR_DRAFT_LIMIT}"
    )
    assert "reflections it has already written you" in policy, (
        "the policy must say what these are -- letters this app wrote about "
        "this account's own entries -- not merely how many of them go"
    )
    wrong = {word for count, word in _NUMBER_WORDS.items() if count != PRIOR_DRAFT_LIMIT}
    stale = sorted(word for word in wrong if f"at most {word}" in policy)
    assert not stale, f"the policy also claims 'at most {stale}', contradicting itself"


# What the policy's beta-feedback section owes, read off the code rather than
# transcribed. A policy sentence about an allowlist is only worth anything if
# the allowlist it describes is the one the server enforces, and the way that
# sentence goes stale is that somebody widens the allowlist and never opens this
# document.
_FEEDBACK_SECTION_HEADING = "## beta feedback"

# The one paragraph that enumerates the envelope, and the paragraph that follows
# it. The search is scoped to the first of the two on purpose: the second names
# the shapes a report may *never* carry -- "a stack trace, a request or response
# body, a header map" -- so a whole-section substring search would be satisfied
# by a forbidden field's own name appearing in the sentence that forbids it,
# which is the opposite of what this test claims to check.
_ENVELOPE_PARAGRAPH_OPENING = "**what the app attaches.**"
_ENVELOPE_PARAGRAPH_CLOSING = "that list is an allowlist"

# Each envelope field is named in **bold** in the enumerating paragraph. Matching
# the emphasis rather than the bare words is what makes this a check on the
# enumeration instead of on English: "screen", "control" and "platform" are
# ordinary words the paragraph uses in prose for other reasons, so a substring
# search for them is satisfied by text that enumerates nothing at all.
_EMPHASISED = re.compile(r"\*\*(.+?)\*\*")


def _envelope_paragraph(policy: str) -> str:
    """The policy paragraph that enumerates the diagnostic envelope."""
    start = policy.index(_ENVELOPE_PARAGRAPH_OPENING)
    end = policy.index(_ENVELOPE_PARAGRAPH_CLOSING, start)
    return policy[start:end]


def _enumerated_fields(paragraph: str) -> list[str]:
    """The bolded field names the paragraph enumerates, minus its own lead-in."""
    lead_in = _ENVELOPE_PARAGRAPH_OPENING.strip("*")
    return [term for term in _EMPHASISED.findall(paragraph) if term != lead_in]


def test_the_policy_enumerates_exactly_the_fields_the_allowlist_admits() -> None:
    """The document's list and the code's allowlist are the same list, both ways.

    Two claims, because the previous two versions of this test each passed for an
    accidental reason. The first searched the whole section, and the sentence that
    *forbids* a stack trace contains the words "stack trace", so a widened
    allowlist did not move it. The second searched the enumerating paragraph for
    each key as bare text, which ordinary English satisfies -- that paragraph says
    "screen" and "control" whatever it enumerates -- and checked nothing in the
    other direction at all, so removing a field from the code would have left the
    document claiming it forever.

    So: the count of bolded field names equals the size of the allowlist, and each
    allowlisted key is named by exactly one of them. Adding a field to either side,
    or removing one, breaks the count.
    """
    paragraph = _envelope_paragraph(_prose(_PRIVACY_POLICY))
    enumerated = _enumerated_fields(paragraph)

    assert len(enumerated) == len(ALLOWED_CONTEXT_KEYS), (
        f"the policy enumerates {enumerated}, the code allows {sorted(ALLOWED_CONTEXT_KEYS)}"
    )
    for key in ALLOWED_CONTEXT_KEYS:
        spoken = key.replace("_", " ")
        naming = [term for term in enumerated if spoken in term]
        assert len(naming) == 1, f"the policy names {key} {len(naming)} times: {enumerated}"


def test_the_policy_states_the_number_of_envelope_fields_the_code_allows() -> None:
    """The closing count is read off the allowlist rather than transcribed.

    The sentence a reader trusts most in that paragraph is the count, because it
    is the one that says the list is closed. Widening the allowlist without
    reopening the document makes that sentence a lie, and this is where it fails.
    """
    paragraph = _envelope_paragraph(_prose(_PRIVACY_POLICY))
    allowed = len(ALLOWED_CONTEXT_KEYS)

    assert f"{_NUMBER_WORDS[allowed]} fields, and no {_ORDINAL_WORDS[allowed + 1]}" in paragraph


def test_the_policy_states_the_retention_window_the_code_enforces() -> None:
    """The number of days is the constant the sweeper runs on, not a transcription.

    Changing the retention window without reopening the policy is the exact
    drift this catches: the document tells a reporter how long their words are
    held, and that sentence is a promise the code has to keep.
    """
    policy = _prose(_PRIVACY_POLICY)

    assert f"kept for **{FEEDBACK_RETENTION_DAYS} days**" in policy


def test_the_policy_says_feedback_is_exported_and_erased() -> None:
    """Both halves of the lifecycle, named where the reporter will look for them."""
    policy = _prose(_PRIVACY_POLICY)
    export_rule = MANIFEST["feedbackreport"]

    assert isinstance(export_rule, Included)
    assert export_rule.key in policy
    assert "beta feedback reports" in policy
    assert POLICY["feedbackreport"].disposition is Disposition.ERASE


def test_your_data_states_the_same_retention_window_the_code_enforces() -> None:
    """The companion document carries the number too, and it is the same number.

    ``docs/your-data.md`` is where the policy sends a reader who wants the longer
    answer about deletion, so a retention window changed in the code and updated
    in only one of the two documents leaves the other quietly wrong. The policy
    half is pinned by
    :func:`test_the_policy_states_the_retention_window_the_code_enforces`; this is
    the other half.
    """
    your_data = _prose(_YOUR_DATA)

    assert f"older than {FEEDBACK_RETENTION_DAYS} days" in your_data


# What the policy owes about the operator's side of a report (#2900). Each is a
# promise the code keeps somewhere named in the test that pins it.
_OPERATOR_DISCLOSURES = (
    "**triage status**",
    "**duplicate**",
    "**private notes**",
    "**audit trail**",
    "**not included in your export**",
    "**summary draft**",
)


def test_the_policy_discloses_what_the_operator_adds_and_where_it_goes() -> None:
    """Notes, status, links and the trail are named, and so is their exclusion from export.

    The disclosure is only true while the manifests say the same thing: the two
    triage tables omitted from the archive, the two triage columns dropped from
    the report rows, and both tables erased with the report they hang off.
    """
    policy = _prose(_PRIVACY_POLICY)
    for phrase in _OPERATOR_DISCLOSURES:
        assert phrase in policy, phrase
    assert "operator notes are encrypted in the database" in policy

    report_rule = MANIFEST["feedbackreport"]
    assert isinstance(report_rule, Included)
    assert {"status", "duplicate_of_id"} <= set(report_rule.drop_columns)
    for table in ("feedbacknote", "feedbacktriageevent"):
        assert isinstance(MANIFEST[table], Omitted), table
        policy_entry = POLICY[table]
        assert policy_entry.disposition is Disposition.ERASE
        assert policy_entry.owned_by is not None
        assert policy_entry.owned_by.through == "feedbackreport"


# The paragraph that says what may reach the public issue tracker (#2900
# finding [5], owner ruling: the reporter's words are never published).
_PUBLIC_PARAGRAPH_OPENING = "**what may be posted publicly.**"
_PUBLIC_PARAGRAPH_CLOSING = "**how long it is kept.**"

# The policy's words for each metadata field a draft may carry, mapped to the
# DraftSource field it names. Written out here, independently of both sides.
_POLICY_LABEL_TO_DRAFT_FIELD = {
    "category": "category",
    "impact": "impact",
    "canonical screen": "screen",
    "control or error code": "control",
    "build family": "build_family",
    "platform": "platform",
    "viewport class": "viewport_class",
    "locale": "locale",
}

# DraftSource's fields that are not metadata: the references, and the operator's
# own writing. Nothing of the reporter's is allowed to join this set.
_DRAFT_NON_METADATA_FIELDS = frozenset(
    {"public_id", "related_public_ids", "operator_title", "operator_summary", "notes"}
)


def _public_paragraph(policy: str) -> str:
    start = policy.index(_PUBLIC_PARAGRAPH_OPENING)
    end = policy.index(_PUBLIC_PARAGRAPH_CLOSING, start)
    return policy[start:end]


def test_the_policy_promises_the_reporters_words_are_never_published() -> None:
    """The promise, the operator-words rule, and the identity exclusion, verbatim."""
    paragraph = _public_paragraph(_prose(_PRIVACY_POLICY))
    assert "your report's words are never published." in paragraph
    assert "in the operator's own words" in paragraph
    assert "your account identity and your own text are never included" in paragraph
    assert "nothing is sent anywhere automatically" in paragraph
    assert "not published" in _prose(_PRIVACY_POLICY)
    assert {"user_id", "email", "correlation_id"} <= FORBIDDEN_DRAFT_FIELDS
    assert {"summary", "intent", "expected", "actual"} <= FORBIDDEN_DRAFT_FIELDS


def test_the_policy_lists_exactly_the_metadata_a_draft_can_carry() -> None:
    """The bolded list in the policy and the DraftSource allowlist are one list, both ways."""
    paragraph = _public_paragraph(_prose(_PRIVACY_POLICY))
    lead_in = _PUBLIC_PARAGRAPH_OPENING.strip("*")
    named = [
        term for term in _EMPHASISED.findall(paragraph) if term not in {lead_in, "summary draft"}
    ]

    assert sorted(named) == sorted(_POLICY_LABEL_TO_DRAFT_FIELD), named
    assert {_POLICY_LABEL_TO_DRAFT_FIELD[term] for term in named} == set(DRAFT_METADATA_FIELDS)
    draft_fields = set(DraftSource.__dataclass_fields__)
    assert draft_fields - set(DRAFT_METADATA_FIELDS) == _DRAFT_NON_METADATA_FIELDS
    assert set(DRAFT_METADATA_FIELDS) <= draft_fields


def test_your_data_says_operator_triage_goes_with_the_report() -> None:
    """The deletion document names the operator's additions and their exclusion."""
    your_data = _prose(_YOUR_DATA)
    assert "the operator's private notes" in your_data
    assert "are not in your export" in your_data
    assert "they do not outlive the report they describe" in your_data
    assert "your report's words are never published" in your_data


# The owner's own-key wording (2026-10-14, #3260, #3067 B01). Page reading goes
# from the device straight to the vendor, which sees the device's address; the
# other features still cross Adepthood's server. The policy says both, names the
# provider by the saved key rather than by deployment configuration, and drops
# the sentence that sent every key through Adepthood.
_OWN_KEY_PROMISES: Final[tuple[str, ...]] = (
    "the provider whose key you saved",
    "page reading goes directly from your device to the provider you chose",
    "which sees your device's ip address and browser or app details",
    "request carries neither the key nor the page",
    "every other feature that uses the key still passes through adepthood's server",
    "including resonance notes, letters and completion checks",
)
_RETIRED_OWN_KEY_CLAIMS: Final[tuple[str, ...]] = (
    "depending on how the deployment is configured",
    "anthropic or openai",
    "if you bring your own key, the production app sends it over https",
)


def test_the_policy_says_where_an_own_key_travels_for_each_feature() -> None:
    """Page reading is device-to-vendor; everything else crosses Adepthood (#3260)."""
    prose = _prose(_PRIVACY_POLICY)

    missing = [promise for promise in _OWN_KEY_PROMISES if promise not in prose]
    assert not missing, f"the policy drops the owner's own-key wording: {missing}"
    restated = [claim for claim in _RETIRED_OWN_KEY_CLAIMS if claim in prose]
    assert not restated, f"the policy still makes a retired own-key claim: {restated}"


# The stored copy of a managed-vault writer's key (R1-1, ADR 0009 amendment
# 2026-11-01). It is server-decryptable, so the policy must say the operator can
# read it, and must name every way it is deleted; and the old absolute "never
# persisted" sentence may not stand without the exception in front of it.
_STORED_KEY_PROMISES: Final[tuple[str, ...]] = (
    "adepthood keeps one encrypted copy of your key",
    "not against the operator: adepthood can technically read it",
    "never returned by a screen or api, included in your export, written to a log",
    "deleted when you remove or replace the key in settings",
    "when you disconnect the vault",
    "when your provider turns the key down",
    "the ai provider key your managed vault sorts your writing with",
)
_RETIRED_STORED_KEY_CLAIMS: Final[tuple[str, ...]] = (
    "for that call. the key is used for that one call and is never persisted",
)


def test_the_policy_discloses_the_stored_provider_key_and_who_can_read_it() -> None:
    """The R1-1 copy is disclosed as operator-readable, with every way it is deleted."""
    prose = _prose(_PRIVACY_POLICY)

    missing = [promise for promise in _STORED_KEY_PROMISES if promise not in prose]
    assert not missing, f"the policy drops the stored-key disclosure: {missing}"
    restated = [claim for claim in _RETIRED_STORED_KEY_CLAIMS if claim in prose]
    assert not restated, f"the policy still says the key is never persisted: {restated}"


# The off-host backup copy the owner retired on 2026-10-14 (#3260): "No off-host
# copy; rely on Railway's 6-day backups." No public document may still promise it.
_RETIRED_OFFHOST_CLAIMS: Final[tuple[str, ...]] = (
    "30-day off-host",
    "off-host backups",
    "kept off the hosting platform",
    "once a week the operator copies the whole database",
    "kept off the platform for 30 days",
)


def test_no_public_document_promises_an_off_host_backup() -> None:
    """The retired off-host leg is promised nowhere a reader looks."""
    for document in (_PRIVACY_POLICY, _TERMS_OF_SERVICE, _YOUR_DATA):
        prose = _prose(document)
        restated = [claim for claim in _RETIRED_OFFHOST_CLAIMS if claim.lower() in prose]
        assert not restated, f"{document.name} still promises an off-host copy: {restated}"
