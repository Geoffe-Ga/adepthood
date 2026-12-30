"""What this server says about a vault URL it was given and will not use.

Split out of :mod:`services.creek_vault_client` (#3513). The classification
itself belongs to :mod:`services.creek_vault_url`; this module holds what is
done with the answer: the environment variables' names, the static log events
and their structured fields, and the refusal the HTTP adapter's constructor
raises before a credential is bound to anything.
"""

from __future__ import annotations

import os
from collections.abc import Mapping

from services.creek_vault_url import VaultUrlDefect, VaultUrlFinding, classify_vault_url
from services.creek_vault_url_user import UserVaultUrlFinding

# Where the vault lives. Public, and the only one of this seam's variable names
# that is, because :mod:`main` names it in the boot record it emits about it --
# exactly as ``client_ip`` publishes the throttle-prefix variable name, and for
# the same reason: one spelling, so a check and the record announcing it can
# never name different variables.
CREEK_VAULT_URL_ENV_VAR = "CREEK_VAULT_URL"

# Which transport a *configured* vault is reached over, and the one value that
# selector still admits. It survives as a selector at all so a stale setting left
# in a deployment's environment is never silently reinterpreted as the transport
# it is not: whatever else adepthood does about one, it does not guess.
_PROTOCOL_ENV_VAR = "CREEK_VAULT_PROTOCOL"
_PROTOCOL_HTTP = "http"

# The one selector adepthood used to honour and no longer does. Named as its own
# constant because it is the one stale value whose *intent* is knowable -- this
# repository's own env template prescribed it until the MCP application transport
# was retired -- which is what lets :func:`build_creek_vault_client` treat it
# differently from a value it never supported.
_PROTOCOL_RETIRED_MCP = "mcp"

# The one static log event this module emits, and the fields that travel with it.
# Static for the same reason every record in this seam is: a message assembled
# from configuration is a message that can carry the vault URL or the bearer
# credential into a log. Both field values are this module's own constants rather
# than anything read from the environment, so there is nothing here to scrub. The
# message carries the remedy because a record naming only the fault would leave an
# operator to rediscover which selector is still honoured.
_RETIRED_PROTOCOL_EVENT = (
    "creek vault protocol selector is retired; using the local fallback -- "
    "unset CREEK_VAULT_PROTOCOL or set it to http"
)
# The same shape for a selector adepthood never supported. A second message
# rather than one shared with the retired value, because the two are different
# news: "the transport you asked for is gone" tells an operator their deployment
# has drifted, while "nobody has heard of this" almost always means a typo, and a
# record that conflated them would send half its readers looking for the wrong
# thing. The offending value travels as a structured field rather than in the
# message so the message stays the static, greppable constant every record in
# this seam is -- the value is the operator's own configuration, never a
# credential and never anything a user or a vault chose.
_UNKNOWN_PROTOCOL_EVENT = (
    "creek vault protocol selector is not recognized; using the local fallback -- "
    "unset CREEK_VAULT_PROTOCOL or set it to http"
)
# The third way a deployment lands on the local fallback with something wrong in
# its environment: the selector is honoured, but the URL it points at is one no
# transport can be built for. A third message rather than a share of either
# protocol one, because an operator reading a degrade needs to know *which
# variable* to go and look at, and a record that named the selector for a typo in
# the URL would send them to the wrong file. Static and value-free like its
# siblings: what was configured travels as structured fields, and the one field
# that could carry a value carries a component name instead -- see
# :func:`~services.creek_vault_url.classify_vault_url`. One message for all four
# defects, with the defect itself as a field, on the same reasoning
# :mod:`dependencies.creek_vault`'s
# ``binding`` field follows: a dashboard should be able to count "the vault URL
# is unusable" without unioning four filters, and still break it down when it
# wants to.
_UNUSABLE_URL_EVENT = (
    "creek vault URL is unusable; using the local fallback -- "
    "fix CREEK_VAULT_URL or unset it to run without a vault"
)
# The same defect on the per-user path, and a separate message because the
# remedy is a different person's. The deployment-wide record tells an operator
# which variable to edit; this one is about a vault somebody connected for
# themselves, which no operator can fix by editing an environment. Neither the
# URL nor the account is named: the URL is the field most likely to have a
# credential in it, and the account did nothing wrong -- an ordinary user whose
# vault moved is not an incident, and filing them in a warning stream by id
# would read as one.
_UNUSABLE_STORED_URL_EVENT = (
    "a connected creek vault URL is unusable; that user gets the local fallback -- "
    "they can reconnect their vault to fix it"
)
# The same degrade for a different reason: the URL is shaped fine and points
# somewhere this server must not dial. A separate message because it is separate
# news -- the first is a vault that cannot be described, this is one that can be
# described and must not be reached, and only the second is ever the shape of an
# attempt on the deployment's own network.
_FORBIDDEN_STORED_DESTINATION_EVENT = (
    "a connected creek vault URL names a destination this server must not dial; "
    "that user gets the local fallback -- they can reconnect their vault to fix it"
)

# What the per-user degrade record says the configuration came from, in place of
# the environment variable name its deployment-wide sibling carries. A field
# rather than prose so the two records stay countable together on ``url_defect``
# while still being separable by where the bad value was stored.
_STORED_VAULT_SOURCE = "user_vault_connection"


def _protocol_fields(protocol: str) -> Mapping[str, str]:
    """Build the structured fields both unhonoured-selector records carry.

    One builder rather than two literals so the two branches cannot drift apart
    on a key name: a dashboard filtering on ``protocol`` should find the retired
    selector and the unrecognized one in the same query, since to an operator
    they are the same question ("what did my deployment ask for, and what will it
    actually do?") asked of two different answers.
    """
    return {"protocol": protocol, "supported_protocol": _PROTOCOL_HTTP}


# What the constructor says about each defect, keyed rather than branched so the
# refusal is a lookup and the four wordings sit where they can be read together.
# The environment variable's name is prefixed at the raise site rather than
# written into each clause, so no future member can be added that forgets to name
# the variable an operator has to go and fix. The forbidden-components and
# insecure-transport wordings are the ones this seam has always used and are
# preserved verbatim: they are in runbooks.
_REFUSAL_CLAUSES: Mapping[VaultUrlDefect, str] = {
    VaultUrlDefect.UNPARSEABLE: "is unusable: {detail}",
    VaultUrlDefect.FORBIDDEN_COMPONENTS: "must not carry these URL components: {detail}",
    VaultUrlDefect.MALFORMED: "is missing required URL components: {detail}",
    VaultUrlDefect.INSECURE_TRANSPORT: "must use https for a non-loopback host ({detail})",
}


def unusable_creek_vault_url() -> VaultUrlFinding | None:
    """Return what the runtime cannot use about the configured vault URL, else ``None``.

    Exists so a caller that *can* log once -- boot -- can say what the
    per-request path would otherwise only ever say at request rate, mirroring
    :func:`client_ip.unusable_throttle_prefix_config` for the same kind of
    setting.

    Unset and blank both answer ``None``. ``backend/.env.example`` ships
    ``CREEK_VAULT_URL`` present and empty, so treating blank as a fault would
    fire on every stock boot and teach operators to scroll past the finding that
    matters -- and running with no vault is this product's supported floor, not a
    misconfiguration. :func:`build_creek_vault_client` asks the same question the
    same way, deliberately: a variable holding nothing but a stray space would
    otherwise be unset to this check and configured-but-broken to the factory,
    which is the worst pairing available -- silence at boot, where an operator is
    actually looking, and a WARNING on every request, where it costs the most.
    """
    raw = os.getenv(CREEK_VAULT_URL_ENV_VAR)
    if raw is None or not raw.strip():
        return None
    return classify_vault_url(raw)


def _require_secure_vault_url(url: str) -> None:
    """Reject a vault URL that is unsafe to bind a credential to, failing closed.

    Guards the configured transport, :class:`HttpCreekVaultClient`, which sends
    the ``CREEK_VAULT_API_KEY`` bearer credential over the wire on every request
    -- so any future transport must keep calling it too. It is a free function
    rather than a method for exactly that reason: the rule belongs to the
    credential, not to whichever adapter happens to be carrying it today.

    It raises where :func:`build_creek_vault_client` degrades, and the asymmetry
    is the design rather than an oversight. The factory sits behind a per-request
    dependency, so a raise there costs the writer their entry over an optional
    capability. This constructor does not: a caller reaching it with a URL nobody
    classified is a programming error, and letting that through would bind the
    bearer credential to an endpoint no check approved. So it stays loud.

    The message names the variable an operator has to go and fix, repeats the
    finding's detail, and carries nothing else -- never the API key, never
    userinfo, never the configured value.

    ``from None`` is not decoration. The classifier
    (:func:`~services.creek_vault_url.classify_vault_url`) has already
    discarded the parser's exception, so nothing is being suppressed here today;
    the clause states the invariant at the boundary that must never regress,
    because the object it keeps out is the one guaranteed to quote a netloc --
    userinfo included -- into whatever traceback a 500 handler renders.
    :func:`_refuse_unratified` cuts its chain for the same reason.
    """
    finding = classify_vault_url(url)
    if finding is None:
        return
    clause = _REFUSAL_CLAUSES[finding.defect].format(detail=finding.detail)
    raise ValueError(f"{CREEK_VAULT_URL_ENV_VAR} {clause}") from None


def _url_defect_fields(finding: VaultUrlFinding) -> Mapping[str, str]:
    """Build the structured fields the unusable-URL degrade record carries.

    A builder rather than a literal at the call site, for the reason
    :func:`_protocol_fields` is one: the key names are what a dashboard groups
    on, so they belong in one place. Three fields and no fourth -- the variable,
    the defect, and the defect's value-free detail. What is deliberately absent
    is the configured URL itself: it is the one setting most likely to have a
    credential pasted into it, and this record is emitted on the writer's request
    path, at request rate, into whatever aggregator the deployment ships to.
    """
    return {
        "env_var": CREEK_VAULT_URL_ENV_VAR,
        "url_defect": finding.defect.value,
        "url_detail": finding.detail,
    }


def _stored_url_defect_fields(finding: VaultUrlFinding) -> Mapping[str, str]:
    """Build the structured fields the per-user unusable-URL degrade carries.

    The same two defect fields as :func:`_url_defect_fields`, so one dashboard
    filter counts "the vault URL is unusable" across both paths, and
    ``config_source`` in place of ``env_var`` because there is no variable to
    name -- the value came out of a row. What is absent is the same in both:
    the configured URL, which is the setting most likely to have a credential
    pasted into it, and here also the account, which is nobody an operator
    should be reading about in a warning stream for having a vault that moved.
    """
    return {
        "config_source": _STORED_VAULT_SOURCE,
        "url_defect": finding.defect.value,
        "url_detail": finding.detail,
    }


def _stored_destination_fields(finding: UserVaultUrlFinding) -> Mapping[str, str]:
    """Build the structured fields the per-user forbidden-destination degrade carries.

    The same three keys :func:`_stored_url_defect_fields` uses, deliberately, so
    one dashboard filter still counts "this user's vault could not be dialled"
    across both reasons while ``url_defect`` keeps them separable. Only the
    vocabulary behind ``url_defect`` differs, because the two questions have
    different answers: :class:`~services.creek_vault_url.VaultUrlDefect` says
    what is wrong with the URL's shape, and
    :class:`~services.creek_vault_url_user.UserVaultUrlDefect` says what is wrong
    with where it points.

    Absent here is what is absent there and one thing more: not the URL, which is
    the value most likely to have a credential in it; not the account, which is
    nobody an operator should read about for having a vault that moved; and not
    the host, which is the part of the URL this record would be most tempted to
    quote and is exactly the part a stranger chose.
    """
    return {
        "config_source": _STORED_VAULT_SOURCE,
        "url_defect": finding.defect.value,
        "url_detail": finding.detail,
    }
