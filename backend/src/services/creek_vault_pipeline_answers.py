"""How a batch-pipeline response becomes a job, a set of counts, or a refusal.

Split out of :mod:`services.creek_vault_client` (#3513). The strict parsers
live in :mod:`services.creek_vault_payload`; each function here gives one of
them the ceiling adepthood is willing to accept and turns an unreadable answer
into the static schema fault.
"""

from __future__ import annotations

from collections.abc import Mapping
from http import HTTPStatus

import httpx

from domain.creek_vault import (
    CreekCapability,
    CreekVaultPayloadError,
    VaultClassificationPass,
    VaultLinkPass,
    VaultLinkStage,
    VaultPipelineJob,
    VaultPipelineStage,
    VaultTierCeiling,
    VaultVoicePass,
    wire_ceiling_for,
)
from services.creek_vault_failures import _PIPELINE_UNREADABLE_MESSAGE, _read_failure
from services.creek_vault_payload import (
    _parse_classification_pass,
    _parse_link_pass,
    _parse_pipeline_job_accepted,
    _parse_pipeline_job_status,
)
from services.creek_vault_telemetry import VaultTelemetryOutcome, record_vault_outcome

# The privacy ceiling adepthood presents when it drives the batch pipeline, and
# the same value in the vocabulary the header speaks. ``personal`` for the reason
# :data:`_WHEEL_TIER_CEILING` gives at length and one more besides: creek ranks
# unclassified content with personal, and a pass that ran at ``open`` would
# silently decline to classify every not-yet-classified fragment -- which is the
# entire population this pass exists for, so an ``open`` ceiling here would make
# the call a no-op that looked like work. Nothing above personal is reachable:
# intimate content never crosses this seam in either direction, and Creek caps a
# network consumer below it independently.
#
# Read twice for one reason, as the wheel's is: outbound it is *declared*, in
# :data:`_CEILING_HEADER`; inbound it is the widest ceiling adepthood is willing
# to **accept**, which the parsers verify the vault's echo against.
_PIPELINE_TIER_CEILING = VaultTierCeiling.PERSONAL
_PIPELINE_WIRE_CEILING = wire_ceiling_for(_PIPELINE_TIER_CEILING)


def _classification_answer(
    response: httpx.Response,
) -> VaultClassificationPass | VaultPipelineJob:
    """Read one classification answer: a durable job, counts, or a normalized failure.

    Shared by the whole-corpus and the scoped pass, which differ only in their
    body, so the two cannot drift into two ideas of what Creek answered.
    """
    if not response.is_success:
        raise _read_failure(CreekCapability.PIPELINE, response) from None
    payload = _pipeline_payload(response)
    if response.status_code == HTTPStatus.ACCEPTED:
        record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.PIPELINE)
        return _accepted_pipeline_job(payload, VaultPipelineStage.CLASSIFY)
    result = _classification_pipeline_result(payload)
    record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.PIPELINE)
    return result


def _decoded_object(response: httpx.Response) -> Mapping[str, object] | None:
    """Return a response body decoded as a JSON object, or ``None`` if it is neither.

    Answers ``None`` rather than raising, so the caller's refusal is raised
    *outside* this ``except``. An exception raised inside it would carry the JSON
    decoder's own message -- which quotes the vault's bytes -- as its
    ``__context__`` into every traceback that renders it, which is exactly the
    leak the static messages elsewhere exist to prevent.
    """
    try:
        decoded = response.json()
    except ValueError:
        return None
    return decoded if isinstance(decoded, Mapping) else None


def _pipeline_payload(response: httpx.Response) -> Mapping[str, object]:
    """Return one successful pipeline document or raise the static schema fault."""
    payload = _decoded_object(response)
    if payload is None:
        raise CreekVaultPayloadError(_PIPELINE_UNREADABLE_MESSAGE)
    return payload


def _admitted_voice_job(response: httpx.Response) -> VaultPipelineJob:
    """Read a voice submit's admission: always a job, the voice stage's own."""
    return _accepted_pipeline_job(_pipeline_payload(response), VaultPipelineStage.VOICE)


def _accepted_pipeline_job(
    payload: Mapping[str, object], stage: VaultPipelineStage
) -> VaultPipelineJob:
    """Read one 202 admission as the stage-correlated opaque handle it is."""
    job = _parse_pipeline_job_accepted(payload, stage)
    if job is None:
        raise CreekVaultPayloadError(_PIPELINE_UNREADABLE_MESSAGE)
    return job


def _classification_pipeline_result(
    payload: Mapping[str, object],
) -> VaultClassificationPass:
    """Read one synchronous semantic classification result."""
    result = _parse_classification_pass(payload, _PIPELINE_TIER_CEILING)
    if result is None:
        raise CreekVaultPayloadError(_PIPELINE_UNREADABLE_MESSAGE)
    return result


def _link_pipeline_result(payload: Mapping[str, object], stage: VaultLinkStage) -> VaultLinkPass:
    """Read one synchronous linker result correlated to ``stage``."""
    result = _parse_link_pass(payload, stage, _PIPELINE_TIER_CEILING)
    if result is None:
        raise CreekVaultPayloadError(_PIPELINE_UNREADABLE_MESSAGE)
    return result


def _durable_pipeline_result(
    payload: Mapping[str, object], job: VaultPipelineJob
) -> VaultClassificationPass | VaultLinkPass | VaultVoicePass | VaultPipelineJob:
    """Read one status response correlated to its opaque job and accepted ceiling."""
    result = _parse_pipeline_job_status(payload, job, _PIPELINE_TIER_CEILING)
    if result is None:
        raise CreekVaultPayloadError(_PIPELINE_UNREADABLE_MESSAGE)
    return result
