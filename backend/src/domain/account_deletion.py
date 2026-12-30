"""What account deletion does to every table in the schema, stated once.

Apple App Store Review 5.1.1(v) and GDPR Art. 17 both ask the same question of
a deletion feature: *did it actually reach everything?* The failure mode is not
a broken endpoint, it is a table somebody added six months later that nobody
remembered to sweep. A hand-maintained list of tables answers the question on
the day it is written and quietly stops being true afterwards.

So the policy here is **total by construction**: every table in the ORM
metadata must carry an entry, and :func:`policy_gaps` reports the ones that do
not. A new model is a failing test, not a silent leak. Each entry says which of
three things happens to that table, and *why*:

* :attr:`Disposition.ERASE` — the account's rows are deleted outright.
* :attr:`Disposition.ANONYMISE` — the rows survive with the reference to the
  account cleared, because something other than the account depends on them
  (a financial record, a catalogue entry other users already assigned).
* :attr:`Disposition.RETAIN` — the table holds nothing that names the account.

This module is pure: it imports no model, no session, and no FastAPI. It reads
a :class:`sqlalchemy.MetaData` and returns findings; :mod:`services.account_deletion`
is what executes them.
"""

from __future__ import annotations

import enum
from collections.abc import Iterable, Mapping
from dataclasses import dataclass

from sqlalchemy import MetaData, Table

from domain.ownership import OwnedBy, OwnerKey

# The table the account itself lives in — the anchor every ownership predicate
# eventually resolves against.
USER_TABLE = "user"


class Disposition(enum.StrEnum):
    """What deletion does to one table's rows."""

    ERASE = "erase"
    ANONYMISE = "anonymise"
    RETAIN = "retain"


@dataclass(frozen=True)
class TablePolicy:
    """The deletion decision for one table, with the reason it was made."""

    disposition: Disposition
    rationale: str
    owned_by: OwnedBy | None = None
    clear_columns: tuple[str, ...] = ()
    ondelete_deviation: str | None = None

    def user_columns(self) -> frozenset[str]:
        """Columns of this table that this policy claims to handle.

        Used to prove that every declared foreign key onto ``user`` is
        accounted for. An ownership column reached ``through`` a parent is not
        one of them — that column points at the parent, not at the account.
        """
        named = set(self.clear_columns)
        if self.owned_by is not None and self.owned_by.through is None:
            named.add(self.owned_by.column)
        return frozenset(named)


def _erase(
    column: str,
    rationale: str,
    *,
    clear_columns: tuple[str, ...] = (),
    ondelete_deviation: str | None = None,
) -> TablePolicy:
    """Shorthand for the common case: rows keyed directly on ``user.id``."""
    return TablePolicy(
        disposition=Disposition.ERASE,
        rationale=rationale,
        owned_by=OwnedBy(column),
        clear_columns=clear_columns,
        ondelete_deviation=ondelete_deviation,
    )


def _retain(rationale: str) -> TablePolicy:
    """Shorthand for a table that holds nothing naming any account."""
    return TablePolicy(disposition=Disposition.RETAIN, rationale=rationale)


# --------------------------------------------------------------------------
# The policy itself. Ordering is alphabetical for review, not for execution --
# execution order is derived from the schema's own dependency graph.
# --------------------------------------------------------------------------
POLICY: Mapping[str, TablePolicy] = {
    "accountdeletionaudit": _retain(
        "The receipt of the deletion itself: surrogate id, timestamp and row "
        "counts. Erasing it would erase the evidence that erasure happened.",
    ),
    "adminbalanceadjustment": _erase(
        "target_user_id",
        "The account's wallet correction history goes with its wallet. Rows "
        "about another account survive if this admin leaves, with the actor "
        "and source address cleared so the target's financial trail remains "
        "intact without retaining the departed operator's identity.",
        clear_columns=("actor_admin_id",),
    ),
    "agent_grant": _erase(
        "user_id",
        "Which vault agents the account approved and what each may do. An "
        "approval that outlived its account would be a standing permission "
        "nobody can see or withdraw.",
    ),
    "authidentity": _erase(
        "user_id",
        "The links to Google / Apple sign-in and to a Workshop account. "
        "Removed, so the same identity can start a fresh account rather than "
        "resurrect this one. The Workshop account itself is untouched.",
    ),
    "completionsuggestion": _erase(
        "user_id",
        "Suggestions derived from the account's own journal entries.",
    ),
    "contentcompletion": _erase("user_id", "Which chapters the account marked read."),
    "corpusconsentevent": _erase(
        "user_id",
        "The account's decisions about what of its writing could be "
        "ontologized. The corpus those decisions governed goes with the "
        "account, so a log of permissions over writing that no longer exists "
        "is a record about nobody — and it names the account directly, which "
        "the deletion receipt deliberately does not.",
    ),
    "corpusinvitationstate": _erase(
        "user_id",
        "Whether and when the account set the corpus invitation aside, and how "
        "many reflections it had asked for. Nothing of the writing.",
    ),
    "corpusclassificationattempt": _erase(
        "user_id",
        "The count of classifications the app paid for on this account's behalf. "
        "It holds none of the writing, but it names the account directly and "
        "says how much it wrote — a shape of somebody's journalling survives a "
        "deletion that was asked to remove the journalling itself. The cost it "
        "evidences is already aggregated elsewhere, so nothing an operator "
        "needs goes with it.",
    ),
    "corpusfragment": _erase(
        "user_id",
        "The account's ontologized corpus — its own writing, classified into "
        "the ten frequencies. Derived from the journal rather than authored "
        "separately, so erasing the journal while leaving this would keep a "
        "readable copy of exactly what the deletion was asked to remove.",
    ),
    "corpussortrun": _erase(
        "user_id",
        "How far each of the account's background sorts got and why it "
        "stopped. The writing it sorted goes with the account, so a record of "
        "the sort is a record about nobody once the account is gone -- and it "
        "names the account directly.",
    ),
    "corpussweep": _erase(
        "user_id",
        "The counts of how much of its own writing each of the account's "
        "grants actually reached. The corpus goes with the account and so do "
        "the decisions, so a log of how much of a thing that no longer exists "
        "was reached is a record about nobody — and, like the consent log it "
        "points at, it names the account directly.",
    ),
    "coursestage": _retain("The shared 36-week curriculum. Identical for every account."),
    "energyplan": _erase("user_id", "The account's energy budget and its history."),
    "entitlement": _erase(
        "user_id",
        "The account's course access grant. The Gumroad sale that paid for it "
        "survives separately as the financial record.",
    ),
    "feedbackreport": _erase(
        "user_id",
        "What the account wrote about its own experience of the beta, plus the "
        "small diagnostic envelope naming the screen it was written from. The "
        "words are the account's own writing and go with it; the envelope only "
        "describes where those words were typed, so keeping it would leave a "
        "record of somebody being somewhere, saying something no longer here.",
    ),
    "feedbacknote": TablePolicy(
        disposition=Disposition.ERASE,
        rationale=(
            "An operator's private note on one of the account's beta reports. "
            "It describes the report, so it goes with the report. A note an "
            "administrator wrote on somebody ELSE's report stays, with its "
            "author cleared, when that administrator's own account is deleted."
        ),
        owned_by=OwnedBy("report_id", through="feedbackreport"),
        clear_columns=("author_admin_id",),
    ),
    "feedbacktriageevent": TablePolicy(
        disposition=Disposition.ERASE,
        rationale=(
            "The triage trail of one of the account's beta reports: content-free, "
            "but a record about a report that no longer exists is a record about "
            "nobody. Events an administrator recorded on other people's reports "
            "survive that administrator's deletion with the actor cleared."
        ),
        owned_by=OwnedBy("report_id", through="feedbackreport"),
        clear_columns=("actor_admin_id",),
    ),
    "generationslot": _erase(
        "user_id",
        "Transient leases on the account's in-flight generations (#623). They "
        "name the account and nothing else, and are meaningless once it is gone.",
    ),
    "goal": TablePolicy(
        disposition=Disposition.ERASE,
        rationale="Goals belong to a habit, and every habit belongs to one account.",
        owned_by=OwnedBy("habit_id", through="habit"),
    ),
    "goalcompletion": _erase("user_id", "Every check-in the account logged."),
    "goalcompletionspend": _erase(
        "user_id",
        "The account's hashed transport-retry receipts for signed check-ins.",
    ),
    "goalgroup": _erase(
        "user_id",
        "The account's own goal groupings. Shared community templates are a "
        "different thing entirely: they carry no user_id at all, so scoping by "
        "user_id cannot touch one.",
        ondelete_deviation=(
            "The column declares ON DELETE SET NULL, but nulling it is "
            "impossible for a personal group: ck_goalgroup_shared_template_user_id "
            "requires user_id IS NULL to mean shared_template, and a database-level "
            "SET NULL would either abort the delete or promote a private grouping "
            "into a community template. Deleting the rows here keeps that "
            "invariant true and never reaches the SET NULL."
        ),
    ),
    "goallogevent": _erase("user_id", "Every timestamped unit change the account logged."),
    "gumroadsale": TablePolicy(
        disposition=Disposition.ANONYMISE,
        rationale=(
            "A purchase receipt. The link to the account is cleared and the "
            "row itself stays: retention of a payment record is the ordinary "
            "GDPR Art. 17(3) carve-out. On every sale linked to the account "
            "(its licence binding or its token-pack credit), the buyer's "
            "email and Gumroad's raw payload are blanked and anonymised_at "
            "stamped, as the owner ratified (#3063 AC15); the licence key, "
            "not the address, is what reclaims a licence afterwards. A sale "
            "never linked to an account keeps its email, because that "
            "address is its only claim path. Nothing in the row points at an "
            "account any more."
        ),
        clear_columns=("token_pack_credited_user_id",),
    ),
    "habit": _erase("user_id", "Every habit the account created, and its goals with it."),
    "habitunlockevent": _erase(
        "user_id", "Each time one of the account's habits was unlocked or locked again."
    ),
    "invitationsignal": _erase("user_id", "Which invitations the account was shown or declined."),
    "journalentry": _erase(
        "user_id",
        "The writing. Encrypted at rest and erased outright — this is the "
        "single most important row in the sweep.",
    ),
    "journalwithdrawalnote": _retain(
        "A detached, content-free note that a deleted account's journal page "
        "still has an unconfirmed copy in a vault: the vault's opaque "
        "fingerprint, the entry id and the instant it was detached, and no "
        "column that names or reaches any account. Kept until that vault "
        "confirms the copy gone, for at most 97 days (owner decision "
        "2026-10-14, #3267).",
    ),
    "journalwithdrawalobligation": _erase(
        "user_id",
        "Content-free record that a journal page's vault copy is still owed a "
        "withdrawal, or was confirmed absent: ids, a closed state, an opaque "
        "destination fingerprint, timestamps. Erased with the account. An open "
        "one (``pending_delete``, ``unconfirmed`` or ``pending_withhold``) is first copied into a "
        "detached ``journalwithdrawalnote`` with no account link, so the record "
        "that a copy may remain outlives the account until the vault confirms, "
        "for at most 97 days (owner decision 2026-10-14, #3267). A confirmed one "
        "leaves nothing.",
    ),
    "lettersource": _erase(
        "user_id",
        "Which of the account's own pages each of its letters was read beside: ids "
        "only, erased with the pages and the letters.",
    ),
    "licensebinding": _erase(
        "user_id",
        "The claim tying a Gumroad sale to this account. Erased with the "
        "account so the same key can be redeemed by exactly one new account "
        "(ADR 0008 Decision 3); the sale receipt survives separately.",
    ),
    "llmusagelog": _erase(
        "user_id",
        "Per-request AI metering rows, each one tied to the account that spent it.",
    ),
    "loginattempt": TablePolicy(
        disposition=Disposition.ERASE,
        rationale=(
            "Failed and successful sign-in attempts, holding the address typed "
            "and the IP it came from. Keyed on the email rather than on user.id "
            "because rows are written before any account is resolved — which is "
            "exactly why a foreign-key-driven sweep would miss them."
        ),
        owned_by=OwnedBy("email", key=OwnerKey.EMAIL),
    ),
    "marginalia": _erase(
        "user_id",
        "Margin notes anchored to the account's own entries, holding the "
        "passage each one marks and the commentary written about it. Encrypted "
        "at rest like the entry itself, and erased outright with it.",
    ),
    "mettareturnarc": _erase("user_id", "The account's return arcs."),
    "mettareturnhabitrelease": _erase("user_id", "Habits the account released during an arc."),
    "mettareturnhabitrescore": _erase(
        "user_id", "Habits the account marked to re-weigh after an arc."
    ),
    "mettareturnofferdismissal": _erase("user_id", "Return offers the account waved away."),
    "mettareturnsit": _erase("user_id", "Daily Metta sits finished during an arc."),
    "oauth_authorization_code": _erase(
        "user_id",
        "Unspent one-time codes an agent was sent back with. Each names the "
        "account's vault as its audience, so none may survive to be exchanged.",
    ),
    "oauth_client": _retain(
        "The registry of vault agents. Registration is anonymous -- an agent "
        "registers before anybody signs in -- so no row names an account.",
    ),
    "oauth_refresh_token": _erase(
        "user_id",
        "Digests of the refresh tokens the account's agents hold. Each one could "
        "be traded for an access token to the account's vault, so none may "
        "outlive the account (#3533).",
    ),
    "passwordresettoken": _erase(
        "user_id",
        "Outstanding recovery tokens. Erased with the account so none can be "
        "redeemed against an address that is now free to re-register.",
    ),
    "practice": TablePolicy(
        disposition=Disposition.ANONYMISE,
        rationale=(
            "A practice this account contributed to the shared catalogue. "
            "Other accounts may already have it assigned, so the entry stays "
            "and its attribution becomes anonymous."
        ),
        clear_columns=("submitted_by_user_id",),
    ),
    "practicerecipe": _erase(
        "owner_user_id",
        "Recipes the account authored. System recipes carry no owner and are untouched.",
    ),
    "practicerecipestep": TablePolicy(
        disposition=Disposition.ERASE,
        rationale="The steps of the account's own recipes; meaningless without them.",
        owned_by=OwnedBy("recipe_id", through="practicerecipe"),
    ),
    "practicesession": _erase(
        "user_id",
        "Every sit the account logged, including the reflection and the "
        "insight written after it. Those two are encrypted at rest like the "
        "journal, and erased outright with the rest of the row.",
    ),
    "practicesessionspend": _erase("user_id", "Wallet spend records for the account's sessions."),
    "practicesharelink": TablePolicy(
        disposition=Disposition.ANONYMISE,
        rationale=(
            "A share link the account minted. Recipients may already hold the "
            "URL, so the link keeps working and stops naming its creator."
        ),
        clear_columns=("created_by_user_id",),
    ),
    "practicetag": _erase(
        "owner_user_id",
        "Tags the account defined. System tags carry no owner and are untouched.",
    ),
    "programpass": _erase(
        "user_id", "Each pass the account made through the stages, and how far it got."
    ),
    "promotedquote": _erase(
        "user_id", "Passages the account promoted from its entries, its letters, or the Course."
    ),
    "promptdismissal": _erase(
        "user_id",
        "Prompts the account set aside — a standing preference about what it "
        "wanted offered, meaningless once there is nobody to offer them to.",
    ),
    "promptresponse": _erase("user_id", "Answers to the weekly prompts."),
    "resourcecompletion": _erase("user_id", "Which Start Here resources the account marked read."),
    "restoremarker": _retain(
        "Content-free record that a restored database had its deletions "
        "reapplied: an operator restore id, a state and counts. It names no "
        "account, and it is what stops a completed restore being reapplied twice.",
    ),
    "revokedtoken": _retain(
        "Opaque JWT ids with an expiry and nothing else — no account column "
        "exists to sweep on, and the rows age out on their own.",
    ),
    "stagecontent": _retain("Shared curriculum chapters."),
    "stagedupload": _erase(
        "user_id",
        "Uploads a busy vault kept to file later, awaiting their job's end "
        "(#4006): filenames the account chose and opaque ids. They go with it.",
    ),
    "stageprogress": _erase(
        "user_id",
        "Where the account had reached in the 36 weeks, and the Course high-water mark.",
    ),
    "uploadreceipt": _erase(
        "user_id",
        "The account's record of which documents it sent to its vault and how "
        "each settled: filenames it chose and opaque refs. Filenames are the "
        "account's own words, so they go with it.",
    ),
    "user": TablePolicy(
        disposition=Disposition.ERASE,
        rationale=(
            "The account row itself: email, password hash, display name, "
            "wallet balances. Deleted last, once nothing references it."
        ),
        owned_by=OwnedBy("id"),
    ),
    "userdepthpreferences": _erase("user_id", "Which optional depths the account had chosen."),
    "userpractice": _erase("user_id", "The account's assigned practices and its customisations."),
    "useruiflags": _erase("user_id", "One-time interface state."),
    "uservaultconfig": _erase(
        "user_id",
        "The vault the account connected and the credential that opens it. "
        "The credential is a live secret belonging to a third-party service "
        "the account controls, so leaving the row behind would keep a working "
        "key to somebody else's system after they asked to be forgotten.",
    ),
    "vaultactivation": _erase(
        "user_id",
        "The content-free managed-vault provisioning handle. Its upstream job "
        "is copied into a detached teardown receipt before this account link is erased.",
    ),
    "vaultclassificationkey": _erase(
        "user_id",
        "The account's own AI provider key, kept encrypted so its vault could "
        "sort new writing after the request that carried it (R1-1). A live "
        "third-party secret: leaving it behind would keep a working key to "
        "somebody else's account after they asked to be forgotten.",
    ),
    "vaultbulkimportrun": _erase(
        "user_id",
        "How each of the account's bulk uploads was settled into its vault and "
        "why a pass stopped. The vault and the documents go with the account, "
        "so a record of their settling is a record about nobody once the "
        "account is gone -- and it names the account directly.",
    ),
    "vaultpipelinefollowup": _erase(
        "user_id",
        "A content-free scheduling marker saying the account's vault needs one "
        "classification pass after an in-flight snapshot. It has no meaning "
        "once the account and vault connection are gone.",
    ),
    "vaultaccesschainbreak": _erase(
        "user_id",
        "Content-free notes that a batch of the account's vault access log did "
        "not continue the stored chain: the vault's fingerprint, a sequence "
        "number and an instant. A record about nobody once the account is gone.",
    ),
    "vaultaccesscopy": _erase(
        "user_id",
        "When the account's vault access log was last copied and whether a copy "
        "is owed: instants and a count. Scheduling state about nobody once the "
        "account is gone.",
    ),
    "vaultaccessrow": _erase(
        "user_id",
        "The app's append-only copy of the account's vault access log: who "
        "reached the account's vault, when, and with what tool, never what was "
        "read. It exists for the account's owner, so it goes with the account -- "
        "the one sanctioned removal, made as the vault_access_eraser role.",
    ),
    "vaultoperatorgrantevent": _erase(
        "user_id",
        "The lifecycle of operator access to the account's vault: when it was "
        "asked for, opened and ended, and why, from a closed set. It exists for "
        "the account's owner, so it goes with the account -- made as the "
        "vault_access_eraser role, the one sanctioned removal.",
    ),
    "vaultoperatorgrantnote": _erase(
        "user_id",
        "An operator's note to the account's owner on a request to read their "
        "vault, stored encrypted. Written for that owner alone.",
    ),
    "vaultoperatorgrantnotice": _erase(
        "user_id",
        "The owner's in-app notices that operator access was asked for or "
        "opened. A record about nobody once the account is gone.",
    ),
    "vaultpipelinerun": _erase(
        "user_id",
        "When each stage of the account's vault ontologization last ran, and "
        "how many fragments it reached. The vault it describes belongs to the "
        "account, so a record of how far its classification got is a record "
        "about nobody once the account is gone -- and it names the account "
        "directly, which is what the counts alone would not.",
    ),
    "vaultteardownreceipt": _retain(
        "An opaque Creek job id and teardown state retained after the account "
        "is gone so operations can prove no billable allocation survived. It "
        "has no user id, content, endpoint, or credential.",
    ),
    "voicedraftretraction": _erase(
        "user_id",
        "Content-free bookkeeping of which of the account's essays were offered "
        "to its vault and whether their withdrawal is confirmed: ids, a closed "
        "state and failure code, an opaque destination fingerprint, timestamps. "
        "Erased with the account for now; whether remote cleanup should outlive "
        "erasure (which would mean retaining a destination credential) is an "
        "owner decision tracked by B08 / #3060.",
    ),
    "walletaudit": _erase(
        "user_id",
        "The account's own wallet ledger goes with the wallet. Rows recording "
        "what this account did to somebody ELSE's wallet stay, with the actor "
        "cleared, because that trail outlives the actor.",
        clear_columns=("actor_user_id",),
    ),
}


def _user_foreign_keys(metadata: MetaData) -> Iterable[tuple[str, str, str | None]]:
    """Yield ``(table, column, declared ondelete)`` for every FK onto ``user``."""
    for table in metadata.sorted_tables:
        for column in table.columns:
            for foreign_key in column.foreign_keys:
                if foreign_key.column.table.name == USER_TABLE:
                    yield table.name, column.name, foreign_key.ondelete


def _unpoliced_tables(metadata: MetaData) -> list[str]:
    """Findings for tables the policy has never heard of."""
    return [
        f"table {name!r} has no deletion policy"
        for name in sorted(metadata.tables)
        if name not in POLICY
    ]


def _unnamed_user_columns(metadata: MetaData) -> list[str]:
    """Findings for user references a policed table does not claim to handle."""
    return [
        f"{table}.{column} references {USER_TABLE} but no policy names it"
        for table, column, _ in _user_foreign_keys(metadata)
        if table in POLICY and column not in POLICY[table].user_columns()
    ]


def policy_gaps(metadata: MetaData) -> tuple[str, ...]:
    """Report every table or user reference the policy fails to account for.

    An empty tuple is the only acceptable answer, and the reason this function
    exists is that it stops being empty on its own: adding a model, or adding a
    second user column to a model that already has one, produces a finding
    without anyone remembering to come back here.
    """
    return tuple(_unpoliced_tables(metadata) + _unnamed_user_columns(metadata))


def _expected_ondelete(policy: TablePolicy, column: str) -> str | None:
    """The ``ondelete`` a column should declare, given what the policy does to it."""
    if column in policy.clear_columns:
        return "SET NULL"
    if policy.disposition is Disposition.ERASE:
        return "CASCADE"
    return None


def _ondelete_finding(table: str, column: str, declared: str | None) -> str | None:
    """Describe how one column's declared cascade contradicts the policy, if it does."""
    policy = POLICY.get(table)
    if policy is None or policy.ondelete_deviation is not None:
        return None
    expected = _expected_ondelete(policy, column)
    if expected is None or declared == expected:
        return None
    return (
        f"{table}.{column} declares ondelete={declared!r} "
        f"but the policy would {policy.disposition.value} it "
        f"(expected {expected!r})"
    )


def ondelete_disagreements(metadata: MetaData) -> tuple[str, ...]:
    """Report user foreign keys whose schema and policy tell different stories.

    The application never relies on the database's own ``ON DELETE`` behaviour
    — it issues the statements itself, so the two agree by choice rather than
    by necessity. That is precisely why they are worth checking: a column whose
    declared cascade contradicts the policy is a sign that one of the two was
    changed without the other, and an operator running a manual ``DELETE`` in
    psql would get the schema's answer, not this module's.

    A policy may opt out by supplying ``ondelete_deviation`` — a written reason
    the two must differ.
    """
    findings = (
        _ondelete_finding(table, column, declared)
        for table, column, declared in _user_foreign_keys(metadata)
    )
    return tuple(finding for finding in findings if finding is not None)


def erasure_order(metadata: MetaData) -> tuple[Table, ...]:
    """Tables to act on, children before parents.

    ``sorted_tables`` is SQLAlchemy's topological order — a table always
    follows the tables it references — so reversing it visits dependants first.
    That ordering is what lets the sweep delete rows one table at a time
    without tripping a restricting foreign key, and it puts ``user`` itself
    last without the policy having to say so.
    """
    return tuple(
        table
        for table in reversed(metadata.sorted_tables)
        if table.name in POLICY and POLICY[table.name].disposition is not Disposition.RETAIN
    )
