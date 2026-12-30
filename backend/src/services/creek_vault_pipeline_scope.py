"""Which occasions drive the vault's ontologization ladder, and how far.

Split out of :mod:`services.creek_vault_pipeline` (#3773) so the vocabulary the
scheduler reasons over -- the ladder itself, the occasions that climb it, how
deep each occasion is and which rungs it may pay for -- reads in one place, and
the scheduler module keeps to scheduling. Everything here is a pure value or a
pure function over one; nothing reads a database or dials a vault.
"""

from __future__ import annotations

import enum
from collections.abc import Mapping
from datetime import datetime, timedelta

from sqlalchemy import case, or_
from sqlalchemy.sql.elements import ColumnElement
from sqlmodel import col

from domain.creek_vault import VaultPipelineStage
from models.vault_pipeline_run import VaultPipelineRun

#: The ladder, in the order Creek documents it. Classification first because the
#: thread stage reads the labels it writes; then the voice pass, which reads
#: the voice register classification writes and nothing the linkers make, so a
#: cold vector cache never holds it back (#3816); then the vectors both cluster
#: stages read; then the clusters. Every rung is a model's judgment (#3817):
#: Creek's ``temporal`` linker, which scored pairs by rule and wrote nothing,
#: is not one.
LADDER: tuple[VaultPipelineStage, ...] = (
    VaultPipelineStage.CLASSIFY,
    VaultPipelineStage.VOICE,
    VaultPipelineStage.EMBEDDINGS,
    VaultPipelineStage.EDDIES,
    VaultPipelineStage.THREADS,
)


class VaultPipelineTrigger(enum.StrEnum):
    """What occasioned a pass, and therefore how much of the ladder it may climb.

    Two triggers because there are two honest answers to "how long may this
    request take". A journal save is the most frequent write in the app and the
    one a person is waiting on with something they just wrote; a document import
    is deliberate, rare, and already a file upload, so a caller has different
    patience for each. The depth is a property of the occasion rather than of the
    caller, which is why it is an enum here and not a parameter.

    Attributes:
        JOURNAL_WRITE: The cheap half only — classification — under the
            adapter's standing deadline. Named for the journal save that used
            to occasion it; since #3859 a save drives no pipeline (a Finish
            classifies only its own entry, through
            :mod:`services.journal_finish_classify`), and the one caller left
            is a backlog sort's single nudge once its sends are done
            (:func:`services.corpus_vault_sort.nudge_vault_pipeline`).
        DOCUMENT_IMPORT: After a document was stored in the vault. The whole
            ladder, under a wall clock.
        BULK_IMPORT: Once, after a bulk upload drained (#3773). The whole ladder,
            every stage due whatever its window, handed straight to the durable
            background continuation rather than climbed inside any request.
        ON_DEMAND: The owner pressed "Try to fix now" on the Corpus dashboard
            (``POST /vault/pipeline/run``). The same window-free whole ladder
            as ``BULK_IMPORT``, recorded under its own name so a pass a person
            asked for is never mistaken for one an upload occasioned.
        ON_DEMAND_STAGE: The owner pressed one row's "Retry" or "Complete" on
            the Corpus dashboard (``POST /vault/pipeline/stages/{stage}/run``).
            Window-free, and exactly the rung the row names: the row is
            recorded for that stage, and nothing is climbed after it. A deeper
            occasion's intent already pending is left for that occasion's own
            pass (#3874).
    """

    JOURNAL_WRITE = "journal_write"
    DOCUMENT_IMPORT = "document_import"
    BULK_IMPORT = "bulk_import"
    ON_DEMAND = "on_demand"
    ON_DEMAND_STAGE = "on_demand_stage"


#: How deep each scope is, shallowest first. A joined or merged scope is the
#: deepest one any party asked for, so a bulk pass joined to a journal save's
#: classification keeps its whole, window-free ladder. A single pressed stage
#: is the shallowest there is: any other occasion joined to it still gets the
#: rungs that occasion earned.
TRIGGER_DEPTH: tuple[VaultPipelineTrigger, ...] = (
    VaultPipelineTrigger.ON_DEMAND_STAGE,
    VaultPipelineTrigger.JOURNAL_WRITE,
    VaultPipelineTrigger.DOCUMENT_IMPORT,
    VaultPipelineTrigger.BULK_IMPORT,
    VaultPipelineTrigger.ON_DEMAND,
)


def deeper_than(trigger: VaultPipelineTrigger) -> tuple[VaultPipelineTrigger, ...]:
    """The scopes deeper than ``trigger``, deepest first."""
    return tuple(reversed(TRIGGER_DEPTH[TRIGGER_DEPTH.index(trigger) + 1 :]))


def strongest_trigger(*values: str | None) -> VaultPipelineTrigger:
    """Return the deepest valid scope represented by ``values``."""
    for trigger in reversed(TRIGGER_DEPTH):
        if trigger.value in values:
            return trigger
    return VaultPipelineTrigger.JOURNAL_WRITE


#: Which rungs each trigger is willing to pay for. The journal path's exclusion
#: of the voice, embedding and clustering stages is the single most load-bearing line
#: in this module: those stages run a local sentence-transformer pass over every uncached
#: fragment on a cold vault, which is minutes, and a journal save that could take
#: minutes is a broken journal however well it is bounded.
STAGES_BY_TRIGGER: Mapping[VaultPipelineTrigger, frozenset[VaultPipelineStage]] = {
    VaultPipelineTrigger.JOURNAL_WRITE: frozenset({VaultPipelineStage.CLASSIFY}),
    VaultPipelineTrigger.DOCUMENT_IMPORT: frozenset(LADDER),
    VaultPipelineTrigger.BULK_IMPORT: frozenset(LADDER),
    VaultPipelineTrigger.ON_DEMAND: frozenset(LADDER),
    # What a pressed classification climbs: itself. A pressed linker is
    # recorded on its own row and has nothing in here to climb after it, so a
    # single-stage run resumed after a restart stops where the press did.
    VaultPipelineTrigger.ON_DEMAND_STAGE: frozenset({VaultPipelineStage.CLASSIFY}),
}

#: The scopes no stage window stands down. A bulk upload's pass is pressed once
#: per drained upload run, rate-limited per account, and exists precisely so a
#: morning's import is clustered that morning rather than six hours after its
#: first document closed the window (#3773). An on-demand pass is a person
#: asking for the unfinished stages to be tried again now; a window that held
#: it back would answer their press with nothing -- and so would one that held
#: back the single stage a row's own button names.
WINDOW_FREE_TRIGGERS: frozenset[VaultPipelineTrigger] = frozenset(
    {
        VaultPipelineTrigger.BULK_IMPORT,
        VaultPipelineTrigger.ON_DEMAND,
        VaultPipelineTrigger.ON_DEMAND_STAGE,
    }
)


# How long a pass waits *inside* a run -- on a job still going, another pass in
# the way, a transient or lost failure, a vault unheard or unresolvable -- is
# not decided here. Every such wait is a row's ``next_check_at``, computed from
# the one table in :mod:`domain.vault_pass_waits` by stage and condition
# (#3996). What this module decides is which rungs a trigger may run at all,
# and the debounce below: how long a rung stands down *between* runs.


# How long a stage stands down for after an attempt, successful or not.
#
# The cheap window is minutes because classification is what makes new writing
# visible to everything downstream, and because the pass short-circuits on the
# fragments it already stamped — so a repeat costs the vault a walk over its own
# frontmatter rather than a reclassification. Fifteen is a compromise between
# "the entry I wrote this morning is in my wheel" and "forty entries in an hour
# is forty passes".
#
# The expensive window is hours because the two clustering stages are the ones
# that actually cost a vault something, and because what they produce — topic
# clusters and narrative currents over a whole corpus — does not meaningfully
# change between one document and the next. Six is chosen so a person importing
# a morning's worth of files pays for one clustering pass rather than one per
# file, while a corpus that grows over a week is re-clustered several times
# across it.
_CHEAP_STAGE_INTERVAL = timedelta(minutes=15)
_CLUSTERING_STAGE_INTERVAL = timedelta(hours=6)

#: How long each rung stands down for after an attempt. A table for the reason
#: :data:`LINK_STAGE_BY_PIPELINE_STAGE` is one: a stage added without an interval
#: should fail to be schedulable rather than inherit somebody else's by falling
#: through an ``else``.
_STAGE_INTERVAL: Mapping[VaultPipelineStage, timedelta] = {
    VaultPipelineStage.CLASSIFY: _CHEAP_STAGE_INTERVAL,
    # Two whole-corpus walks and every sample copied: as costly as clustering,
    # and an owner's voice does not change between one document and the next.
    VaultPipelineStage.VOICE: _CLUSTERING_STAGE_INTERVAL,
    VaultPipelineStage.EMBEDDINGS: _CLUSTERING_STAGE_INTERVAL,
    VaultPipelineStage.EDDIES: _CLUSTERING_STAGE_INTERVAL,
    VaultPipelineStage.THREADS: _CLUSTERING_STAGE_INTERVAL,
}


#: The rungs a vault runs only when its handshake says it can (#3816). Every
#: other rung needs only the pipeline itself; the voice pass needs Creek's
#: model-judged ``voice-profiles`` (:mod:`domain.vault_voice_profiles`), and a
#: vault without it records no voice row at all rather than a failed one.
CAPABILITY_GATED_RUNGS: frozenset[VaultPipelineStage] = frozenset({VaultPipelineStage.VOICE})


def offered_rungs(
    stages: tuple[VaultPipelineStage, ...], *, voice: bool
) -> tuple[VaultPipelineStage, ...]:
    """``stages`` less the gated rungs this vault does not offer, order kept.

    ``voice`` is whether the vault offers the model-judged voice pass. A pure
    filter, so whatever asked the vault decides once and every plan reads it.
    """
    return tuple(stage for stage in stages if voice or stage not in CAPABILITY_GATED_RUNGS)


def _due(stage: VaultPipelineStage, stamps: Mapping[str, datetime], now: datetime) -> bool:
    """Whether this stage's own window has reopened."""
    last = stamps.get(stage.value)
    return last is None or now - last >= _STAGE_INTERVAL[stage]


def due_stages(
    trigger: VaultPipelineTrigger, stamps: Mapping[str, datetime], now: datetime
) -> tuple[VaultPipelineStage, ...]:
    """The rungs this trigger may pay for whose own windows have reopened.

    Walks :data:`LADDER` rather than the permitted set, so the answer comes back
    in the order Creek documents the passes in rather than in whatever order a
    set happens to iterate. A window-free scope (:data:`WINDOW_FREE_TRIGGERS`)
    finds every permitted rung due.
    """
    permitted = STAGES_BY_TRIGGER[trigger]
    window_free = trigger in WINDOW_FREE_TRIGGERS
    return tuple(
        stage
        for stage in LADDER
        if stage in permitted and (window_free or _due(stage, stamps, now))
    )


def stages_to_run(
    trigger: VaultPipelineTrigger,
    stamps: Mapping[str, datetime],
    now: datetime,
    *,
    classification_landed: bool,
) -> tuple[VaultPipelineStage, ...]:
    """Which rungs this pass may climb, in ladder order.

    Three filters, and the third is what makes the ordering safe to rely on: the
    trigger's depth, each stage's own window, and the requirement that a
    classification pass has landed at some point -- in this run or an earlier
    one. Without the third, a vault whose classification window is still closed
    would have its clustering stages run over labels that were never written.
    """
    due = due_stages(trigger, stamps, now)
    if classification_landed or VaultPipelineStage.CLASSIFY in due:
        return due
    return ()


def stronger_scope_expression(
    trigger: VaultPipelineTrigger,
) -> str | ColumnElement[str]:
    """Build the SQL expression merging requested, original, and joined scope.

    Deepest first: a row already carrying a deeper scope than ``trigger`` --
    as its own trigger or as a joined follow-up -- keeps that scope, and
    otherwise the requested one is written.
    """
    requested = trigger.value
    deeper = deeper_than(trigger)
    if not deeper:
        return requested
    return case(
        *(
            (
                or_(
                    col(VaultPipelineRun.trigger) == scope.value,
                    col(VaultPipelineRun.follow_up_trigger) == scope.value,
                ),
                scope.value,
            )
            for scope in deeper
        ),
        else_=requested,
    )


def kept_or_deeper(
    stored: ColumnElement[str], trigger: VaultPipelineTrigger
) -> str | ColumnElement[str]:
    """Merge ``trigger`` into a stored scope column: keep a deeper one, else write this one.

    The follow-up intent row's upsert: a journal save arriving after a
    document import's intent must not shallow it, and a bulk import's intent
    outranks both.
    """
    deeper = [scope.value for scope in deeper_than(trigger)]
    if not deeper:
        return trigger.value
    return case((stored.in_(deeper), stored), else_=trigger.value)
