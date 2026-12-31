"""What a data export carries out of the database, and what it leaves behind.

GDPR Art. 20 asks for portability. A journal-first product owes the same thing
for a reason that predates the regulation: a journal you cannot get back out is
not yours. So the question this module answers is "which of the forty tables in
this schema hold writing the account made, and which hold something else".

The answer is **total by construction**, like the deletion policy it sits
beside. Every table in the ORM metadata must carry a rule — :class:`Included`
with the collection name it appears under, or :class:`Omitted` with the reason
it does not — and :func:`manifest_gaps` reports the ones that do not. A model
added later without a rule is a failing test rather than a silent hole, which
matters more here than almost anywhere: a missing export rule does not break
the endpoint, it just quietly stops handing back part of somebody's journal.

Two principles decide which side a table falls on.

*Include what the account authored or chose*, and what was derived directly
from it — the ontologized corpus is the account's own sentences, reclassified,
so leaving it out would be leaving out the journal in a different shape.

*Omit what the system recorded about the account's use of the product*:
metering, security telemetry, interface state, shared catalogue content the
account did not write, and — emphatically — live credentials. An export is a
plaintext file that ends up on a laptop, in a cloud drive, in an email. A
working key to a third-party service does not belong in one.

Ownership is not restated here: :mod:`domain.ownership` holds the one predicate
both this and the deletion sweep use, so the two can never disagree about which
rows are whose.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from typing import TYPE_CHECKING

from domain.ownership import OwnedBy
from models.agent_grant import AgentGrant
from models.completion_suggestion import CompletionSuggestion
from models.content_completion import ContentCompletion
from models.corpus_consent import CorpusConsentEvent
from models.corpus_fragment import CorpusFragment
from models.corpus_invitation_state import CorpusInvitationState
from models.corpus_sweep import CorpusSweep
from models.energy_plan import EnergyPlan
from models.feedback import FeedbackReport
from models.goal import Goal
from models.goal_completion import GoalCompletion
from models.goal_group import GoalGroup
from models.goal_log_event import GoalLogEvent
from models.habit import Habit
from models.habit_unlock_event import HabitUnlockEvent
from models.journal_entry import JournalEntry
from models.marginalia import Marginalia
from models.metta_return_arc import MettaReturnArc
from models.metta_return_habit_release import MettaReturnHabitRelease
from models.metta_return_habit_rescore import MettaReturnHabitRescore
from models.metta_return_offer_dismissal import MettaReturnOfferDismissal
from models.metta_return_sit import MettaReturnSit
from models.practice import Practice
from models.practice_recipe import PracticeRecipe, PracticeRecipeStep
from models.practice_session import PracticeSession
from models.practice_tag import PracticeTag
from models.program_pass import ProgramPass
from models.promoted_quote import PromotedQuote
from models.prompt_dismissal import PromptDismissal
from models.prompt_response import PromptResponse
from models.resource_completion import ResourceCompletion
from models.stage_progress import StageProgress
from models.staged_upload import StagedUpload
from models.upload_receipt import UploadReceipt
from models.user import User
from models.user_depth_preferences import UserDepthPreferences
from models.user_practice import UserPractice
from models.user_ui_flags import UserUiFlags

if TYPE_CHECKING:
    from sqlalchemy import MetaData
    from sqlmodel import SQLModel

# The archive's self-description. A file found on a disk three years from now
# has to be able to say what it is without the app that wrote it.
EXPORT_FORMAT = "adepthood-export"
EXPORT_FORMAT_VERSION = 1

# Rows read per round trip. Small enough that the first bytes leave before a
# long corpus has been read at all (which is what keeps a gateway from timing
# out on a decade of journalling), large enough that a full export is not a
# thousand queries.
EXPORT_PAGE_SIZE = 100

# Every Python type an exported column is allowed to present. The first six
# are what JSON has literals for; the last three are what the archive's
# serialiser renders. The rows are streamed, so a type outside this tuple does
# not fail the request -- the 200 is already sent -- it truncates the file
# mid-write. Pinning the manifest to this tuple moves that failure to the
# suite, where it is a red test rather than a half-written archive.
EXPORTABLE_TYPES: tuple[type, ...] = (
    str,
    int,
    float,
    bool,
    list,
    dict,
    datetime,
    date,
    Decimal,
)


@dataclass(frozen=True)
class Included:
    """A table whose rows go into the archive, under ``key``.

    ``drop_columns`` names what is stripped from each row: credentials, and
    machine-internal values (an embedding vector, a monthly-usage counter) that
    mean nothing outside the system that produced them. The ownership column
    itself is dropped automatically — the whole file belongs to one account, so
    repeating its id on every row is noise.
    """

    key: str
    owned_by: OwnedBy
    model: type[SQLModel]
    rationale: str
    drop_columns: tuple[str, ...] = ()

    def dropped(self) -> frozenset[str]:
        """Every column withheld from this table's rows, ownership included."""
        withheld = set(self.drop_columns)
        if self.owned_by.through is None:
            withheld.add(self.owned_by.column)
        return frozenset(withheld)


@dataclass(frozen=True)
class Omitted:
    """A table the archive deliberately leaves out, with the reason it does."""

    rationale: str


ExportRule = Included | Omitted


def _include(
    key: str,
    model: type[SQLModel],
    rationale: str,
    *,
    column: str = "user_id",
    drop_columns: tuple[str, ...] = (),
) -> Included:
    """Shorthand for the common case: rows keyed directly on ``user.id``."""
    return Included(
        key=key,
        owned_by=OwnedBy(column),
        model=model,
        rationale=rationale,
        drop_columns=drop_columns,
    )


# --------------------------------------------------------------------------
# The manifest itself. Alphabetical for review; the order rows are written in
# is derived from the collection names, not from this dict.
# --------------------------------------------------------------------------
MANIFEST: Mapping[str, ExportRule] = {
    "accountdeletionaudit": Omitted(
        "Content-free receipts of account deletions. By the time one exists "
        "the account it describes is gone, so it can never be anybody's to "
        "take with them.",
    ),
    "adminbalanceadjustment": Omitted(
        "Operator accounting for wallet corrections. The wallet owner can see "
        "their current balance; internal admin identity and source-address "
        "evidence are not part of a portable account archive.",
    ),
    "agent_grant": _include(
        "vault_agents",
        AgentGrant,
        "Which vault agents the account approved, what each may do, and when "
        "each was last used or revoked: the account's own decisions. The vault "
        "address each grant is for is left out, because for a managed vault "
        "that is an internal allocation the account is never shown.",
        drop_columns=("resource",),
    ),
    "authidentity": Omitted(
        "Opaque Google / Apple / Workshop account identifiers. They are "
        "credentials for somebody else's system and mean nothing outside this "
        "one.",
    ),
    "completionsuggestion": _include(
        "completion_suggestions",
        CompletionSuggestion,
        "Passages the app spotted in the account's own entries and offered as "
        "check-ins, with the account's answer.",
    ),
    "contentcompletion": _include(
        "chapters_read",
        ContentCompletion,
        "Which chapters of the course the account marked read.",
    ),
    "corpusconsentevent": _include(
        "corpus_consent_history",
        CorpusConsentEvent,
        "Every decision the account made about letting a source into the "
        "corpus, and when. The corpus itself is exported, so the record of "
        "what was agreed to -- and of a revocation, and how many fragments it "
        "removed -- belongs with it; an archive that shows the writing but not "
        "the consent behind it answers half the question a person asks when "
        "they ask what is held. What a grant reached rather than removed is in "
        "corpus_sweep_history, a row per sweep, because a grant reaches in "
        "more than one pass.",
    ),
    "corpusfragment": _include(
        "corpus_fragments",
        CorpusFragment,
        "The ontologized corpus: the account's own writing, classified into "
        "the ten frequencies. Derived from the journal rather than authored "
        "separately, which is exactly why leaving it out would be leaving out "
        "the journal in another shape.",
        drop_columns=("embedding",),
    ),
    "corpusclassificationattempt": Omitted(
        "A tally of how many times your writing was sorted, and when. Bookkeeping "
        "about usage, not anything you wrote \u2014 it holds a date and nothing else "
        "from the entry it was spent on. What your archive does carry is the "
        "result: every sorted fragment travels with your corpus.",
    ),
    "corpusinvitationstate": _include(
        "corpus_invitation",
        CorpusInvitationState,
        "Whether the account asked not to be offered the corpus decision "
        "again, and when it last set the question aside -- a choice the "
        "account made about being asked, not a measurement taken of it. The "
        "pass counters travel with it because they are what the cooldown is "
        "computed from; they count moments, not the writing.",
    ),
    "corpussortrun": Omitted(
        "Scheduling state for one press of Sort: whether the background run is "
        "going, how far it got and why it stopped. It describes this app's "
        "housekeeping rather than anything the account wrote; what a sort "
        "actually reached travels as corpus_sweep_history, and the corpus "
        "itself as the account's fragments.",
    ),
    "corpussweep": _include(
        "corpus_sweep_history",
        CorpusSweep,
        "How much of the account's own writing each grant actually reached, "
        "one row per pass. The archive already carries the corpus and the "
        "decisions that admitted it; this is what joins them -- what was "
        "considered, what was ontologized, what was still waiting, and which "
        "decision authorised the pass. ``consent_event_id`` is kept for that "
        "last part: without it a reach names no permission.",
    ),
    "coursestage": Omitted(
        "The shared 36-week curriculum, identical for every account. Nobody "
        "wrote it here and nobody takes it away.",
    ),
    "energyplan": _include(
        "energy_plans",
        EnergyPlan,
        "The account's energy budget and how it moved.",
    ),
    "entitlement": Omitted(
        "The course-access grant. An operational record of a purchase rather "
        "than something the account wrote; the receipt lives with the seller.",
    ),
    "feedbackreport": _include(
        "feedback_reports",
        FeedbackReport,
        "Every private beta report the account filed: what it said was broken, "
        "confusing, worth building or worth praising, in its own words. Writing "
        "the account did about this product, which is still writing the account "
        "did -- an archive that carried the journal but not this would be "
        "answering a narrower question than the one a person asks.",
        # ``status`` and ``duplicate_of_id`` are the operator's triage of the
        # report, not anything the account wrote; the archive answers "what
        # did I say", and an operator's working state is not part of that.
        drop_columns=("idem_key", "status", "duplicate_of_id"),
    ),
    "feedbacknote": Omitted(
        "An operator's private working note about a beta report. The report "
        "itself is exported in the account's own words; a note is somebody "
        "else's reading of them, written for triage, and putting it in the "
        "reporter's archive would turn a private note into a message.",
    ),
    "feedbacktriageevent": Omitted(
        "The operator audit trail of a beta report — status changes, duplicate "
        "links, notes added — recorded about the report by an administrator. "
        "Content-free operational history, not writing the account did.",
    ),
    "generationslot": Omitted(
        "A transient operational lease on an in-flight generation, deleted when "
        "the generation ends. It holds no content the account wrote.",
    ),
    "goal": Included(
        key="goals",
        owned_by=OwnedBy("habit_id", through="habit"),
        model=Goal,
        rationale="Goals belong to a habit, and every habit belongs to one account.",
    ),
    "goalcompletion": _include(
        "goal_completions",
        GoalCompletion,
        "Every check-in the account logged — the raw material of every streak.",
    ),
    "goalcompletionspend": Omitted(
        "A receipt that stops one check-in from being counted twice if the app "
        "has to retry. It holds nothing you wrote; the check-in itself is in "
        "goal_completions.",
    ),
    "goalgroup": _include(
        "goal_groups",
        GoalGroup,
        "The account's own groupings of its goals. Shared community templates "
        "carry no user_id, so scoping by it cannot reach one.",
    ),
    "goallogevent": _include(
        "goal_log_events",
        GoalLogEvent,
        "Each actual check-in change, its signed amount, source and logging time.",
    ),
    "gumroadsale": Omitted(
        "A payment record, carrying processor identifiers that mean nothing "
        "outside the checkout that issued them. Retained under GDPR Art. "
        "17(3) and available from the seller, not from here.",
    ),
    "habit": _include(
        "habits",
        Habit,
        "Every habit the account built, and its goals with it.",
    ),
    "habitunlockevent": _include(
        "habit_unlock_events",
        HabitUnlockEvent,
        "Each time a program habit was unlocked or locked again: when, which "
        "writer did it, the pass it happened in, and the habit's number then.",
    ),
    "invitationsignal": Omitted(
        "Which invitations the interface showed and how they were dismissed. "
        "Bookkeeping about what the app showed, not anything you wrote.",
    ),
    "journalentry": _include(
        "journal_entries",
        JournalEntry,
        "The writing. Encrypted at rest and decrypted on the way out, because "
        "an archive of ciphertext the account cannot read is not a copy of "
        "anything. This is the row the whole feature exists for.",
        # ``idem_key`` is the digest of the retry token a create was sent under:
        # transport bookkeeping, withheld exactly as ``feedbackreport``'s is.
        drop_columns=(
            "vault_ref",
            "vault_tags",
            "praxis_shown",
            "idem_key",
            "vault_landing_at",
            "vault_landing_destination",
            "vault_revision",
            "completions_checked_version",
        ),
    ),
    "journalwithdrawalnote": Omitted(
        "A detached note left after an account is deleted: an opaque "
        "fingerprint of where a copy was kept and an entry id with no account "
        "reference. It belongs to no live account, so no export can reach it.",
    ),
    "journalwithdrawalobligation": Omitted(
        "Content-free bookkeeping of which pages still owe a withdrawal of the "
        "copy kept outside Adepthood, and whether the storage holding it "
        "confirmed: a page being deleted, or a review whose copy holds words it "
        "may no longer carry. The writing itself is exported or deleted on its "
        "own; this is housekeeping, as voicedraftretraction is.",
    ),
    "lettersource": Omitted(
        "Content-free bookkeeping of which pages each letter was read beside, so "
        "that deleting a page removes the letters that saw it. The pages and the "
        "letters themselves are exported.",
    ),
    "licensebinding": Omitted(
        "The processor's sale identifier for the licence this account "
        "redeemed — an operational record the account did not write; the "
        "receipt itself is already omitted.",
    ),
    "llmusagelog": Omitted(
        "A tally of what each AI request cost. Bookkeeping about usage, not anything you wrote.",
    ),
    "loginattempt": Omitted(
        "Sign-in attempts and the IP addresses they came from. Security "
        "telemetry, kept to defend the account rather than to describe it — "
        "and keyed on a typed address, so it is not reliably even this "
        "account's.",
    ),
    "marginalia": _include(
        "margin_notes",
        Marginalia,
        "AI margin notes on the account's entries, and the passages they anchor to.",
    ),
    "mettareturnarc": _include(
        "return_arcs",
        MettaReturnArc,
        "The account's returns after a lapse — its own record of coming back.",
    ),
    "mettareturnhabitrelease": _include(
        "released_habits",
        MettaReturnHabitRelease,
        "Habits the account chose to let go of during a return.",
    ),
    "mettareturnhabitrescore": _include(
        "habits_marked_for_rescore",
        MettaReturnHabitRescore,
        "Habits the account chose to re-weigh when a return ends.",
    ),
    "mettareturnofferdismissal": _include(
        "declined_return_offers",
        MettaReturnOfferDismissal,
        "Returns the account was offered and declined — a choice it made, "
        "not a measurement taken of it.",
    ),
    "mettareturnsit": _include(
        "return_sits",
        MettaReturnSit,
        "The days the account finished its Return's daily Metta sit, and for how long.",
    ),
    "oauth_authorization_code": Omitted(
        "Unspent one-time codes waiting for an agent to exchange them, gone "
        "within a minute. A code's digest is a credential's shadow, not "
        "anything the account wrote or chose beyond the approval itself, "
        "which the vault_agents collection already carries.",
    ),
    "oauth_client": Omitted(
        "The anonymous registry of agents that asked to work with somebody's Corpus: "
        "what each agent said about itself when it registered. No row names an "
        "account.",
    ),
    "oauth_refresh_token": Omitted(
        "Digests of the refresh tokens the account's agents hold, and when each "
        "was rotated or revoked. A credential's shadow, not a decision: the "
        "decisions \u2014 which agents, which grants, when each was last used \u2014 are "
        "in the vault_agents collection (#3533).",
    ),
    "passwordresettoken": Omitted(
        "Live recovery credentials. Anything that can be redeemed for a "
        "session has no business in a file that lands on a laptop.",
    ),
    "practice": Included(
        key="practices_you_contributed",
        owned_by=OwnedBy("submitted_by_user_id"),
        model=Practice,
        rationale=(
            "Practices the account wrote and gave to the shared catalogue. "
            "Deletion anonymises these rather than erasing them, because "
            "other people use them — but the account still authored them, so "
            "an export hands them back."
        ),
    ),
    "practicerecipe": _include(
        "practice_recipes",
        PracticeRecipe,
        "Recipes the account composed. System recipes carry no owner.",
        column="owner_user_id",
    ),
    "practicerecipestep": Included(
        key="practice_recipe_steps",
        owned_by=OwnedBy("recipe_id", through="practicerecipe"),
        model=PracticeRecipeStep,
        rationale="The steps of the account's own recipes; meaningless without them.",
    ),
    "practicesession": _include(
        "practice_sessions",
        PracticeSession,
        "Every sit the account logged, with what it noted about it.",
    ),
    "practicesessionspend": Omitted(
        "Wallet debits behind logged sessions. Accounting for the offering "
        "balance, not a record of the practice itself.",
    ),
    "practicesharelink": Omitted(
        "Share links the account minted. The token in each row is a live "
        "capability: anyone holding it can read what it points at.",
    ),
    "practicetag": _include(
        "practice_tags",
        PracticeTag,
        "Tags the account defined. System tags carry no owner.",
        column="owner_user_id",
    ),
    "programpass": _include(
        "program_passes",
        ProgramPass,
        "Each pass the account made through the stages: the day it began and "
        "ended, how it began, and the stage and week it reached.",
    ),
    "promotedquote": _include(
        "promoted_passages",
        PromotedQuote,
        "Passages the account lifted to carry into a review, each anchored to an "
        "entry, a letter, or a Course chapter.",
    ),
    "promptdismissal": _include(
        "prompts_set_aside",
        PromptDismissal,
        "Prompts the account chose to set aside — a preference it stated "
        "about what to be offered, not a measurement taken of what it wrote.",
    ),
    "promptresponse": _include(
        "prompt_responses",
        PromptResponse,
        "Answers to the weekly prompts — the account's writing, in reply to "
        "the curriculum's question.",
        # The retry token's digest, not something the account wrote (see
        # ``journalentry`` above).
        drop_columns=("idem_key",),
    ),
    "resourcecompletion": _include(
        "resources_read",
        ResourceCompletion,
        "Which Start Here resources of the course the account marked read.",
    ),
    "restoremarker": Omitted(
        "Operator bookkeeping for a database restore: a restore id, a state and "
        "counts. It names no account.",
    ),
    "revokedtoken": Omitted(
        "Expired JWT identifiers with no owner column at all. Nothing here "
        "names an account, and the rows age out on their own.",
    ),
    "stagecontent": Omitted("Shared curriculum chapters, identical for every account."),
    "stagedupload": _include(
        "staged_uploads",
        StagedUpload,
        "Each document the account sent while its vault was busy that the vault "
        "kept to file later and has not finished yet: the name it gave the file "
        "and the batch it came in. Once the vault answers it becomes an upload "
        "receipt.",
    ),
    "stageprogress": _include(
        "stage_progress",
        StageProgress,
        "Where the account had reached in the 36 weeks, how many times round it had "
        "been, and how far its Course reading is held open (its lifetime high-water mark).",
    ),
    "uploadreceipt": _include(
        "upload_receipts",
        UploadReceipt,
        "A receipt for each document the account sent to its vault: the name "
        "it gave the file, the batch it came in, and how the vault answered. "
        "The account's own record of what it handed over; the documents "
        "themselves come back through GET /users/me/export/vault.",
    ),
    "user": Included(
        key="account",
        owned_by=OwnedBy("id"),
        model=User,
        rationale=(
            "The account itself: the address it signs in with, the name it "
            "chose, the zone its days are counted in, and when it started."
        ),
        drop_columns=(
            # A credential. Never, under any circumstances, in the archive.
            "password_hash",
            # Operational counters and flags: metering, moderation, and the
            # lifecycle bookkeeping that describes the row rather than the
            # person who owns it.
            "is_admin",
            "offering_balance",
            "monthly_messages_used",
            "monthly_reset_date",
            "password_changed_at",
            "signed_out_everywhere_at",
            "deleted_at",
        ),
    ),
    "userdepthpreferences": _include(
        "depth_preferences",
        UserDepthPreferences,
        "Which optional depths the account chose to open. You choose your "
        "depth, so the choices are yours.",
    ),
    "userpractice": _include(
        "assigned_practices",
        UserPractice,
        "The practices the account took on, and how it customised them.",
    ),
    "useruiflags": _include(
        "writing_timer",
        UserUiFlags,
        "The habit the account linked its writing timer to (#2861) -- a choice "
        "it made, exported as that habit's id in this archive's ``habits``. "
        "The one-time interface flags on the same row (which tips have been "
        "seen) are the app's memory of a session, not the account, and stay "
        "behind.",
        drop_columns=(
            "has_seen_welcome",
            "energy_scaffolding_archived",
            "screen_chooser_pending",
        ),
    ),
    "uservaultconfig": Omitted(
        "What the account connected to keep its Corpus, and the key that opens "
        "it. The key is a live secret for a system this export has no business "
        "copying into a plaintext file. What the account's Corpus holds "
        "— imported documents, attachments and their fragments, every tier "
        "— is exported separately, by GET /users/me/export/vault, so this "
        "archive still downloads when that storage is asleep.",
    ),
    "vaultactivation": Omitted(
        "Provisioning state for managed storage, and opaque control-plane handles. "
        "They describe application housekeeping, not anything the account wrote.",
    ),
    "vaultclassificationkey": Omitted(
        "The account's own AI provider key, kept encrypted only so its Corpus "
        "can sort new writing in the background (R1-1). It is a live secret "
        "for the account's own provider account, which this export has no "
        "business copying into a plaintext file; the account already holds "
        "the key on its own device.",
    ),
    "vaultbulkimportrun": Omitted(
        "Scheduling state for the pass over the account's Corpus that follows "
        "one bulk upload: whether the background run is going, how it ended and "
        "why it stopped. It describes this app's housekeeping rather than "
        "anything the account wrote; the documents and the ontology the pass "
        "produced are in the account's Corpus, whose contents "
        "GET /users/me/export/vault exports.",
    ),
    "vaultaccesschainbreak": Omitted(
        "Content-free notes that your Corpus's own access record stopped "
        "continuing the app's copy of it. You see them in Settings; they hold no "
        "writing.",
    ),
    "vaultaccesscopy": Omitted(
        "Scheduling state: when the record of who reached the account's Corpus "
        "was last copied, and whether it is due again. It describes this app's "
        "housekeeping and holds no writing.",
    ),
    "vaultaccessrow": Omitted(
        "The app's copy of who reached the account's Corpus and when: audit "
        "stamps, tool names and digests, never writing. The owner reads it in "
        "Settings under Who has read your Corpus.",
    ),
    "vaultoperatorgrantevent": Omitted(
        "When support access to your Corpus was asked for, opened and ended, "
        "and why. You see it in Settings under Support access; it holds no writing.",
    ),
    "vaultoperatorgrantnote": Omitted(
        "A note support wrote to you when asking to look at your Corpus. You read "
        "it in Settings under Support access.",
    ),
    "vaultoperatorgrantnotice": Omitted(
        "Bookkeeping that you were told when support access was asked for or opened.",
    ),
    "vaultpipelinefollowup": Omitted(
        "Content-free scheduling state saying newer writing in the Corpus needs one "
        "post-snapshot classification pass. It is application housekeeping, "
        "not part of the account's writing.",
    ),
    "vaultpipelinerun": Omitted(
        "Scheduling state: when adepthood last asked the account's Corpus to "
        "classify and link itself. It describes this app's housekeeping "
        "rather than anything the account wrote, and the ontology the passes "
        "produced is in the account's Corpus, whose contents "
        "GET /users/me/export/vault exports.",
    ),
    "vaultteardownreceipt": Omitted(
        "Content-free post-deletion reconciliation state. It has no account "
        "reference and belongs to operations, not to an export.",
    ),
    "voicedraftretraction": Omitted(
        "Content-free bookkeeping of which essays were mirrored to where the "
        "account's Corpus is kept and whether their withdrawal was confirmed. The essays "
        "themselves are exported with their notes; this is housekeeping.",
    ),
    "walletaudit": Omitted(
        "The offering-balance ledger. Operational accounting, and rows about "
        "other accounts' wallets are not this account's to take.",
    ),
}


def included_rules() -> Mapping[str, Included]:
    """Every table the archive carries, keyed by table name."""
    return {name: rule for name, rule in MANIFEST.items() if isinstance(rule, Included)}


def omitted_rules() -> Mapping[str, str]:
    """Every table the archive leaves out, mapped to the reason it does.

    Written into the archive itself: a file that lists what it does *not*
    contain, and why, is one a reader can trust about what it does.
    """
    return {name: rule.rationale for name, rule in MANIFEST.items() if isinstance(rule, Omitted)}


def manifest_gaps(metadata: MetaData) -> tuple[str, ...]:
    """Report every table the manifest fails to account for, in either direction.

    An empty tuple is the only acceptable answer, and the reason this function
    exists is that it stops being empty on its own: adding a model produces a
    finding without anyone remembering to come back here.
    """
    live = set(metadata.tables)
    ruled = set(MANIFEST)
    missing = [f"table {name!r} has no export rule" for name in sorted(live - ruled)]
    stale = [
        f"export rule {name!r} names a table the schema no longer has"
        for name in sorted(ruled - live)
    ]
    return tuple(missing + stale)
