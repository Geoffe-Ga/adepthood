"""Main FastAPI application instance."""

import asyncio
import ipaddress
import logging
import os
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime
from typing import Annotated, Final
from urllib.parse import urlparse

from fastapi import Depends, FastAPI, HTTPException, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from slowapi.errors import RateLimitExceeded
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from client_ip import (
    DEFAULT_IPV6_THROTTLE_PREFIX_LEN,
    IPV6_THROTTLE_PREFIX_ENV_VAR,
    MAX_IPV6_THROTTLE_PREFIX_LEN,
    MIN_IPV6_THROTTLE_PREFIX_LEN,
    TRUSTED_PROXIES_ENV_VAR,
    unusable_throttle_prefix_config,
)
from database import async_session_factory, get_session
from database import engine as database_engine
from database_schema import require_database_schema_current
from dependencies.creek_vault import (
    detached_vaults,
    resolve_creek_vault_client,
    resolved_vault_destination,
)
from error_responses import refusal_responses
from errors import install_exception_handlers
from middleware import (
    AmbientRateLimitMiddleware,
    CanonicalHostMiddleware,
    CorrelationIdMiddleware,
    ForwardedProtoMiddleware,
    RequestLoggingMiddleware,
    SecurityHeadersMiddleware,
    UnhandledExceptionMiddleware,
)
from observability import configure_logging
from privacy.recipients import (
    PROVIDER_BASE_URL_ENV_VARS,
    REGISTERED_PROVIDER_BASE_URLS,
    base_url_override_violations,
)
from rate_limit import declared_limit_retry_after, limiter, rate_limit_exceeded_response
from request_host import ALLOWED_HOSTS_ENV_VAR, allowed_hosts, unusable_host_entries
from routers.admin import router as admin_router
from routers.admin_feedback import router as admin_feedback_router
from routers.admin_vault_operator_grants import router as admin_vault_operator_grants_router
from routers.agent_habits import router as agent_habits_router
from routers.auth import router as auth_router
from routers.botmason import router as botmason_router
from routers.corpus import router as corpus_router
from routers.course import router as course_router
from routers.data_export import router as data_export_router
from routers.depth_preferences import router as depth_preferences_router
from routers.energy import router as energy_router
from routers.feedback import router as feedback_router
from routers.goal_completions import router as goal_completion_router
from routers.goal_groups import router as goal_groups_router
from routers.goal_groups import seed_goal_group_templates
from routers.goals import router as goals_router
from routers.gumroad import router as gumroad_router
from routers.habit_goblin import router as habit_goblin_router
from routers.habits import router as habits_router
from routers.invitations import router as invitations_router
from routers.journal import router as journal_router
from routers.metta_return import router as metta_return_router
from routers.metta_return_triage import router as metta_return_triage_router
from routers.oauth import router as oauth_router
from routers.oauth_tokens import router as oauth_tokens_router
from routers.practice_recipes import router as practice_recipes_router
from routers.practice_sessions import router as practice_sessions_router
from routers.practice_share import router as practice_share_router
from routers.practice_tags import router as practice_tags_router
from routers.practices import router as practices_router
from routers.progress import router as progress_router
from routers.promotions import router as promotions_router
from routers.prompts import router as prompts_router
from routers.reflections import router as reflections_router
from routers.stages import router as stages_router
from routers.transcription import router as transcription_router
from routers.ui_flags import router as ui_flags_router
from routers.user_practices import router as user_practices_router
from routers.users import router as users_router
from routers.vault_access_log import router as vault_access_log_router
from routers.vault_activation import router as vault_activation_router
from routers.vault_agents import router as vault_agents_router
from routers.vault_config import router as vault_config_router
from routers.vault_operator_grants import router as vault_operator_grants_router
from routers.vault_pipeline import router as vault_pipeline_router
from routers.vault_praxis import router as vault_praxis_router
from routers.vault_provisioning_internal import router as vault_provisioning_internal_router
from routers.workshop_link import router as workshop_link_router
from routers.workshop_sign_in import router as workshop_sign_in_router
from seed_content import seed_content
from seed_practice_recipes import seed_practice_recipes
from seed_practices import seed_practices
from seed_stages import seed_stages
from sentry import init_error_monitoring, shutdown_error_monitoring
from services import (
    app_links,
    clerk_sessions,
    email,
    journal_encryption,
    workshop_assertions,
)
from services.account_egress_barrier import load_egress_barrier_rollout, rollout_for
from services.botmason import STUB_SEAM_ENV_VAR, get_provider, stub_seam_armed
from services.content_repository import (
    ContentRepositoryError,
    content_version_info,
    get_content_repository,
)
from services.corpus_sort_run import close_corpus_sort_tasks, resume_corpus_sort_runs
from services.creek_provisioning import (
    reconcile_vault_teardowns,
    resume_vault_activations,
)
from services.creek_provisioning_client import (
    close_creek_provisioning_http_pool,
    get_creek_provisioning_client,
)
from services.creek_vault_client import (
    CREEK_VAULT_URL_ENV_VAR,
    close_creek_vault_http_pool,
    unusable_creek_vault_url,
)
from services.creek_vault_pipeline import (
    VAULT_PIPELINE_UNOWNED_GRACE,
    resume_vault_pipeline_runs,
)
from services.creek_vault_voice_drafts import resume_voice_draft_retractions
from services.habit_goblin_client import close_habit_goblin_http_pool
from services.journal_vault_landing_recovery import resume_journal_vault_landings
from services.journal_vault_resend import resend_owed_journal_entries
from services.journal_vault_write import close_deferred_journal_writes
from services.journal_withdrawal_note import resume_detached_withdrawal_notes
from services.managed_vault_rollout import (
    ManagedVaultRolloutState,
    load_managed_vault_rollout,
)
from services.privacy_suspension import log_suspension_state
from services.restore_suppression import assert_restore_reapplied
from services.runtime_lane import in_explicit_test_lane
from services.staged_uploads import settle_staged_uploads
from services.upload_run_sweep import finish_quiet_upload_runs
from services.vault_access_due import record_contacts
from services.vault_access_ingest import ingest_vault_access_logs
from services.vault_bulk_import_run import close_bulk_import_tasks, resume_bulk_import_runs
from services.vault_operator_grants import GrantMailer, advance_operator_grants
from services.vault_pass_tick import run_vault_pass_ticks

logger = logging.getLogger(__name__)

VALID_ENVIRONMENTS = {"development", "e2e", "staging", "production"}
_PROVISIONING_RECOVERY_INTERVAL_SECONDS: Final[float] = 30.0

# Local development origins.  ``localhost`` and ``127.0.0.1`` resolve to the
# same interface but are *different origins* to a browser, so every port has to
# be listed under both spellings: a port named only one way is CORS-refused for
# anyone who typed the other, and the browser tells JavaScript nothing about
# why, so the app blames the network instead (#2661).
# ``test_dev_origins_name_both_loopback_host_forms_on_every_port`` guards the
# symmetry so the next port added cannot reintroduce the gap.
DEV_ORIGINS = [
    "http://localhost:3000",
    "http://localhost:8080",
    "http://127.0.0.1:3000",
    "http://127.0.0.1:8080",
]


async def _recover_step(step: Awaitable[object], warning: str) -> None:
    """Run one recovery step; a fault reading its durable state is logged, never raised."""
    try:
        await step
    except (OSError, RuntimeError, SQLAlchemyError):
        logger.warning(warning)


async def _recover_provisioning_until_shutdown() -> None:
    """Reconcile optional Creek work without ever delaying application startup."""
    client = get_creek_provisioning_client()
    while True:
        await _recover_step(
            resume_vault_activations(async_session_factory, client),
            "creek activation recovery could not read its durable state",
        )
        await _recover_step(
            reconcile_vault_teardowns(async_session_factory, client),
            "creek teardown recovery could not read its durable state",
        )
        await _recover_step(
            resume_voice_draft_retractions(
                async_session_factory,
                resolve_creek_vault_client,
                resolved_vault_destination,
            ),
            "voice draft withdrawal recovery could not read its durable state",
        )
        # A dialled journal ingest whose continuation a shutdown cancelled
        # (#3918 review): reconciled here, after its settle window.
        await _recover_step(
            resume_journal_vault_landings(async_session_factory, resolve_creek_vault_client),
            "journal vault landing recovery could not read its durable state",
        )
        await _recover_step(
            resume_detached_withdrawal_notes(async_session_factory, detached_vaults()),
            "detached withdrawal note recovery could not read its durable state",
        )
        # A vault pass whose task died while this process lived is taken back
        # here too (#3864), not only at the next process start. Connection
        # setup errors are not consistently wrapped by SQLAlchemy (an async
        # driver can surface OSError directly), and the durable rows stay
        # attempted for the next tick either way.
        # It is handed to the vault pass tick, due now, and advanced from its
        # row from there (#3879); nothing here dials a vault.
        await _recover_step(
            resume_vault_pipeline_runs(
                async_session_factory,
                unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE,
            ),
            "creek vault pipeline recovery could not read its run log",
        )
        # A sort whose driver died (a deploy, a crash) goes stale and is
        # finished here, without anybody pressing Sort again.
        await _recover_step(
            resume_corpus_sort_runs(async_session_factory, resolve_creek_vault_client),
            "corpus sort recovery could not read its durable state",
        )
        # Likewise a bulk upload's vault pass (#3773): a stale run is carried
        # on, and a batch queued behind a finished one gets its turn.
        await _recover_step(
            resume_bulk_import_runs(async_session_factory, resolve_creek_vault_client),
            "bulk import recovery could not read its durable state",
        )
        # An upload run whose client went away before pressing (a closed tab,
        # a reload) gets the same one pass once it has gone quiet (#3810).
        await _recover_step(
            finish_quiet_upload_runs(async_session_factory, resolve_creek_vault_client),
            "upload run sweep could not read its durable state",
        )
        # An upload a busy vault staged (#4006) is followed to its job's end
        # here, and its receipt written once it lands.
        await _recover_step(
            settle_staged_uploads(async_session_factory, resolve_creek_vault_client),
            "staged upload settlement could not read its durable state",
        )
        # A journal entry whose vault copy is missing or holds older text --
        # a send or an edit's re-send that did not land -- is re-sent here, a
        # small batch per account, with nobody pressing Sort (#3881).
        await _recover_step(
            resend_owed_journal_entries(async_session_factory, resolve_creek_vault_client),
            "journal vault re-send could not read its durable state",
        )
        # A vault's access log is copied into the app's append-only table,
        # chain-checked (#3886), only once something has reached that vault: a
        # vault nobody is using is never dialled, so it can sleep (#4151).
        await _recover_step(
            ingest_vault_access_logs(async_session_factory, resolve_creek_vault_client),
            "vault access log copy could not read its durable state",
        )
        # An operator's request opens 24 hours after it was made unless its
        # owner answered, and an open grant ends at its end time (#3887).
        await _recover_step(
            advance_operator_grants(
                async_session_factory,
                GrantMailer(sender=email.get_email_sender()),
                clock=lambda: datetime.now(UTC),
            ),
            "operator grant clock could not read its durable state",
        )
        await asyncio.sleep(_PROVISIONING_RECOVERY_INTERVAL_SECONDS)


# CORS — only the methods the API actually serves are allowed.  Listing them
# explicitly (BUG-INFRA-008) keeps the preflight surface tight.  PATCH is
# required: several endpoints (user-practices customize, journal, practice tags
# and recipes) are PATCH, and omitting it 400s their browser preflight so every
# save fails on the web app.  ``test_allowed_methods_cover_all_routes`` guards
# that this list stays a superset of the verbs the routers actually serve.
ALLOWED_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
# ``X-Request-ID`` is included so browser clients on a different origin
# can SET the header on outbound requests (otherwise the preflight
# strips it).  It is also exposed via ``EXPOSED_HEADERS`` below so the
# response copy survives the cross-origin filter and the AuthContext /
# logging adapter can correlate client-side telemetry with server logs.
# Both idempotency spellings are listed because both are read: ``POST
# /practice-sessions/`` declares ``Idempotency-Key`` (the IETF draft name the
# API client attaches) and ``POST /v1/energy/plan`` declares
# ``X-Idempotency-Key``.  A header a route reads but the preflight refuses is
# worse than one nobody reads: the browser blocks the request before it
# exists, so the write fails with nothing in the server log to diagnose from,
# and the client -- which treats an idempotency header as its signal that a
# POST is safe to retry -- retries the blocked request first.
# ``test_declared_request_headers_are_all_allowed_by_cors`` guards that this
# list stays a superset of the headers the routers declare.
ALLOWED_HEADERS = [
    "Authorization",
    "Content-Type",
    "Idempotency-Key",
    "X-Idempotency-Key",
    "X-LLM-API-Key",
    "X-Request-ID",
]
# Headers the browser is allowed to read from the response.  Without
# ``expose_headers`` the trace-id echoed by ``CorrelationIdMiddleware``
# is silently dropped by every cross-origin browser client and the PR's
# end-to-end correlation contract is broken (BUG-APP-001 follow-up).
# ``Retry-After`` is on every 429 (``rate_limit.rate_limit_exceeded_response``)
# and is not CORS-safelisted either, so without it a web client paced by a
# refusal -- a folder import (#3556) -- cannot read how long it was asked to wait.
EXPOSED_HEADERS = ["X-Request-ID", "Retry-After"]


_LOOPBACK_HOSTNAMES = frozenset({"localhost", "127.0.0.1", "::1"})


def _check_origin_hostname(origin: str, hostname: str | None) -> None:
    """Hostname-related slice of the CORS allow-list checks (BUG-APP-003).

    Split out so the parent ``_validate_prod_origin`` stays at xenon
    rank A; the IP-literal try/except plus the loopback set membership
    plus the empty-hostname guard add up to four branches that read
    cleaner here.
    """
    if not hostname:
        msg = f"PROD_DOMAIN entry has no hostname: '{origin}'"
        raise RuntimeError(msg)
    if hostname in _LOOPBACK_HOSTNAMES:
        msg = f"PROD_DOMAIN cannot point at loopback: '{origin}'"
        raise RuntimeError(msg)
    try:
        ipaddress.ip_address(hostname)
    except ValueError:
        # Hostname is not a bare IP literal -- this is the good case.
        return
    msg = f"PROD_DOMAIN cannot be a bare IP: '{origin}'"
    raise RuntimeError(msg)


def _validate_prod_origin(origin: str) -> None:
    """Reject obviously-wrong production origins (BUG-APP-003).

    The previous ``startswith("https://")`` check let through bare IPs,
    ``https://localhost``, embedded userinfo  # pragma: allowlist secret
    (``https://user@host`` style URLs with credentials in the netloc),
    wildcards (``https://*.example.com``), and trailing-slash typos --
    each of which silently broke or weakened the CORS allow-list.

    The strict ruleset:

    * Scheme must be ``https`` (already covered, kept).
    * Hostname must be set, must not be a literal IP address, must
      not be ``localhost`` / ``127.0.0.1``.
    * No wildcards (``*``) or userinfo (``@``) in the URL.

    A misconfigured deployment fails the readiness probe at startup
    rather than serving traffic with a hole in the allow-list.
    """
    parsed = urlparse(origin)
    if parsed.scheme != "https":
        msg = f"PROD_DOMAIN entries must use HTTPS, got '{origin}'"
        raise RuntimeError(msg)
    _check_origin_hostname(origin, parsed.hostname)
    if "*" in origin or "@" in origin:
        msg = f"PROD_DOMAIN cannot contain wildcard or userinfo: '{origin}'"
        raise RuntimeError(msg)


def _validate_https_origins(origins: list[str]) -> None:
    """Validate every origin against ``_validate_prod_origin``.

    Wraps the per-origin check so callers iterate once over the parsed
    list and the per-origin failure message is rich enough to identify
    which entry is bad.
    """
    for origin in origins:
        _validate_prod_origin(origin)


def _parse_prod_origins() -> list[str]:
    """Parse and validate PROD_DOMAIN for staging/production environments.

    Raises ``RuntimeError`` when PROD_DOMAIN is missing, empty, or contains
    non-HTTPS entries — the server should fail fast on bad config.
    """
    prod_domain = os.getenv("PROD_DOMAIN")
    if not prod_domain:
        raise RuntimeError("PROD_DOMAIN must be set in production/staging")

    origins = [d.strip() for d in prod_domain.split(",") if d.strip()]
    if not origins:
        raise RuntimeError("PROD_DOMAIN must not be empty")

    _validate_https_origins(origins)
    # BUG-INFRA-007: order-preserving dedup so duplicate entries in
    # PROD_DOMAIN don't produce duplicate Access-Control-Allow-Origin lines.
    return list(dict.fromkeys(origins))


def get_cors_origins(env: str | None = None) -> list[str]:
    """Build the CORS allowed-origins list based on the current environment.

    Raises ``RuntimeError`` for invalid configuration so the server fails fast
    rather than silently accepting bad requests.
    """
    if env is None:
        env = os.getenv("ENV", "development")

    if env not in VALID_ENVIRONMENTS:
        raise RuntimeError(
            f"Unknown ENV value '{env}'. Must be one of: {', '.join(sorted(VALID_ENVIRONMENTS))}"
        )

    if env in {"development", "e2e"}:
        # BUG-INFRA-006: warn loudly when PROD_DOMAIN is set in dev so
        # developers notice misconfiguration before staging rollout.
        if os.getenv("PROD_DOMAIN"):
            logger.warning(
                "PROD_DOMAIN is set but ENV=%s — production origins ignored. "
                "Set ENV=staging or ENV=production to honour PROD_DOMAIN.",
                env,
            )
        return list(DEV_ORIGINS)

    return _parse_prod_origins()


def _assert_credentials_safe(origins: list[str]) -> None:
    """Reject ``*`` in the CORS allow-list; require explicit origins.

    Originally guarded the spec-forbidden ``Access-Control-Allow-Origin: *`` +
    ``Access-Control-Allow-Credentials: true`` combo (BUG-INFRA-005). Credentials
    mode is now off, but a wildcard origin is still rejected as defense-in-depth:
    explicit origins keep fine-grained CORS control regardless of credentials.
    Failing closed at startup surfaces the misconfiguration immediately.
    """
    if "*" in origins:
        raise RuntimeError(
            "CORS allow-list contains '*'. Use explicit origins — a wildcard "
            "origin disables fine-grained CORS control regardless of credentials mode."
        )


# Both halves of the Gumroad integration: the outbound license-verification
# client needs the API token, the inbound ping webhook needs the shared secret.
_REQUIRED_GUMROAD_ENV_VARS = ("GUMROAD_API_TOKEN", "GUMROAD_WEBHOOK_SECRET")


def _missing_gumroad_env_vars() -> list[str]:
    """Return the Gumroad variable names that are unset or blank."""
    return [name for name in _REQUIRED_GUMROAD_ENV_VARS if not os.getenv(name)]


def validate_gumroad_config() -> None:
    """Enforce all-or-nothing Gumroad configuration in production.

    In development/staging the integration may be unconfigured: the webhook
    fails closed and license checks simply cannot succeed. In production the
    pair is treated as one unit so adoption stays distinguishable from
    misconfiguration. With neither variable set, Gumroad is merely inert
    (both the webhook and license-gated signup already reject), so boot
    proceeds behind one loud warning rather than taking the whole deploy
    down. With exactly one set, the operator meant to enable Gumroad and got
    it half-wired, which would silently drop real purchase events; that still
    refuses to boot, mirroring the ``_get_secret_key`` startup check
    (BUG-AUTH-011's "deploy never goes live" principle).

    The pair is only the credentials half of the integration: other Gumroad
    settings (notably the product allowlist) gate signup independently and
    are documented in ``backend/.env.example``, so setting these two alone
    is necessary but not sufficient for license-gated signup to succeed.
    """
    if os.getenv("ENV", "development") != "production":
        return
    missing = _missing_gumroad_env_vars()
    if not missing:
        return
    if len(missing) == len(_REQUIRED_GUMROAD_ENV_VARS):
        logger.warning(
            "gumroad_unconfigured: %s are unset, so license verification and "
            "sale webhooks are disabled and license-gated signup rejects every "
            "attempt; backend/.env.example documents the full Gumroad "
            "configuration",
            ", ".join(_REQUIRED_GUMROAD_ENV_VARS),
        )
        return
    msg = f"Missing required Gumroad configuration: {', '.join(missing)}"
    raise RuntimeError(msg)


# The one-liner an operator can paste to mint a key. A refusal that withholds
# the remedy just moves the outage to whoever has to go read the source.
JOURNAL_KEY_GENERATION_COMMAND = (
    'python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"'
)


def validate_journal_encryption_config() -> None:
    """Refuse a production boot that would store every journal in plaintext.

    Journal encryption is switched on by key presence alone -- honest, and
    exactly right on a laptop, where requiring a Fernet key to run the server or
    the suite would be friction with no security benefit. On a server the same
    default is the worst outcome this product has: entries save, the app looks
    healthy, and the column an operator believed was encrypted is readable by
    anyone who reaches the database. Nothing in the running system says so.

    So production requires the key and non-production does not. The gate is
    ``journal_encryption.production_in_force`` -- the same decision the codec
    itself uses to refuse a plaintext write -- which reads ``ENV`` *and* the
    environment name Railway injects. ``ENV`` is typed by a person and can be
    missing or wrong; the platform's own name for the environment cannot be
    forgotten, so either one saying production is enough, and a platform deploy
    that names no environment at all is treated as production. Staging is
    deliberately left with development: it is a deploy for material nobody has
    promised to protect, and taking one down over an unset variable would only
    teach operators to set it to a throwaway key that then rides to production.

    The order of the two checks matters and is tested. ``is_enabled`` is
    consulted first, so a configured-but-invalid key raises out of the
    encryption service in every environment, exactly as it did before this
    check existed. A typo in a key is not "encryption is off" and must never be
    absorbed into an environment gate.

    The failure names the variable and how to mint a value for it, and never
    renders the configured value: this is the one variable in the deployment
    whose contents decrypt every journal row in the database.
    """
    if journal_encryption.is_enabled():
        return
    if not journal_encryption.production_in_force():
        return
    msg = (
        f"{journal_encryption.KEYS_ENV_VAR} must be set in production. Without it "
        "journal entries are written to the database as plaintext and this deploy "
        "would silently store every user's writing in the clear. Generate a key "
        f"with: {JOURNAL_KEY_GENERATION_COMMAND} -- the variable is plural because "
        "keys are comma-separated for rotation (the first encrypts, every listed "
        "key can still decrypt). backend/.env.example and DEPLOYMENT.md document it."
    )
    raise RuntimeError(msg)


# The backends a production deploy may run, each mapped to the eager build that
# proves its own variables are present. One mapping decides both halves of the
# check -- what is accepted, and what is then built -- so a backend cannot be
# admitted here and left unverified, or verified for variables nothing reads.
# Declaration order is the order the refusal offers them, so ``resend`` --
# HTTPS on 443, which the hosting platform routes -- is named before ``smtp``,
# which that platform blocks below its Pro plan.
_PRODUCTION_EMAIL_SENDER_BUILDERS: Final[dict[str, Callable[[], email.EmailSender]]] = {
    email.BACKEND_RESEND: email.ResendEmailSender.from_env,
    email.BACKEND_SMTP: email.SmtpEmailSender.from_env,
}

# What each accepted backend costs an operator beyond the switch itself. Read
# out of the sender modules rather than restated, so a variable added to a
# sender cannot leave the refusal handing over a remedy shorter than the sender
# needs.
_PRODUCTION_EMAIL_BACKEND_VARIABLES: Final[dict[str, tuple[str, ...]]] = {
    email.BACKEND_RESEND: email.RESEND_ENV_VARS,
    email.BACKEND_SMTP: email.SMTP_RELAY_ENV_VARS,
}


def _email_backend_remedy(backend: str) -> str:
    """Render one accepted backend as the settings that would satisfy the check."""
    variables = ", ".join(_PRODUCTION_EMAIL_BACKEND_VARIABLES[backend])
    return f"{email.EMAIL_BACKEND_ENV_VAR}={backend} together with {variables}"


def _unconfigured_email_backend_message(backend: str) -> str:
    """Render the production refusal for a ``backend`` that only logs.

    Every accepted backend is offered, in the order an operator on the hosting
    platform should try them: ``resend`` reaches the provider over HTTPS on 443,
    which Railway routes, while ``smtp`` needs a network that permits outbound
    SMTP -- and Railway blocks it below the Pro plan, silently, so a relay
    configured there stalls until its connect timeout and the endpoint answers
    202 anyway.
    """
    remedies = " or ".join(
        _email_backend_remedy(name) for name in _PRODUCTION_EMAIL_SENDER_BUILDERS
    )
    return (
        f"{email.EMAIL_BACKEND_ENV_VAR} resolves to {backend!r} in production, so every "
        "password-reset email is written to the application log instead of being "
        "delivered while POST /auth/password-reset/request still answers 202: account "
        f"recovery is broken and nothing in the running system says so. Set {remedies}. "
        f"Prefer {email.BACKEND_RESEND} on a host that blocks outbound SMTP -- Railway "
        f"does below its Pro plan, so {email.BACKEND_SMTP} there hangs on every send "
        "rather than failing. backend/.env.example and DEPLOYMENT.md document them."
    )


def validate_email_config() -> None:
    """Refuse a production boot that would write password-reset mail to the log.

    The email backend defaults to the console adapter, which is exactly right on
    a laptop: reading the reset link out of terminal output is how development
    works here, and requiring a relay to run the server or the suite would be
    friction with no benefit. On a server the same default is silently
    catastrophic. The mail is logged instead of sent, yet
    ``POST /auth/password-reset/request`` still answers 202 -- deliberately, so
    it cannot be used to enumerate accounts -- so "delivered" and "the user is
    permanently locked out" are indistinguishable from outside. A real external
    tester was locked out by exactly that.

    Three of this module's startup checks only warn.
    ``validate_trusted_proxy_config``, ``validate_ipv6_throttle_prefix_config``
    and ``validate_creek_vault_url_config`` all describe degraded-but-serviceable
    states: an app with no proxy allowlist still serves every request, and an
    unusable vault URL still saves the entry to Postgres. An unconfigured email
    backend in production is not degraded service. It is a feature that reports
    success while failing, which is the shape of
    ``validate_journal_encryption_config``, so it takes that check's remedy and
    raises.

    The gate is "not a delivering backend" rather than "unset or console"
    because that is the set the factory routes to the console adapter.
    ``configured_backend`` is the one read and the one normalization, so a
    casing difference or a stray space cannot certify a boot whose mail then
    goes to the log anyway; a name this app does not implement is refused for
    the same reason.

    Two backends satisfy it, and which one an operator should reach for is not
    a free choice. Railway blocks outbound SMTP below its Pro plan, so a
    correctly configured relay there never connects: the send stalls for the
    adapter's connect timeout and the endpoint answers 202 regardless, which is
    this check's own failure mode with the variable set exactly as the runbook
    said. The refusal therefore offers both names -- a remedy naming only
    ``smtp`` would point a Railway operator at the transport that cannot work.

    Staging is deliberately left with development, as it is for journal
    encryption: taking a staging deploy down over an unset variable only teaches
    operators to set a throwaway value, and throwaway values ride to production.

    Unlike the journal-key check this one renders the value it was given. A
    backend name is a mode selector, not a credential, and echoing ``sendgrid``
    back turns a typo from a bisect into a one-line fix.

    The chosen sender is built eagerly, and only here. ``from_env`` otherwise
    raises on the first user to ask for a reset, which is the same "first user
    pays" cost that calling ``_get_secret_key`` at boot exists to convert into
    "deploy never goes live". Outside production the lazy raise is kept on
    purpose, so a developer pointing at a half-configured sender still gets a
    server and finds out when they send.
    """
    if os.getenv("ENV", "development") != "production":
        return
    backend = email.configured_backend()
    builder = _PRODUCTION_EMAIL_SENDER_BUILDERS.get(backend)
    if builder is None:
        raise RuntimeError(_unconfigured_email_backend_message(backend))
    # Built and discarded: the value is not needed here, only the failure it
    # raises when the switch is set and the sender behind it is not. What this
    # accepts is that boot and the first request each read ``os.environ``
    # afresh, so the object certified here is a twin of the one
    # ``get_email_sender`` later caches rather than that object itself --
    # priming the module singleton instead would outlive
    # ``reset_email_sender_for_tests`` and leak one test's sender into the next,
    # and nothing rewrites a running deploy's environment between the two reads.
    builder()


def _unusable_web_origin_message(origin: str) -> str:
    """Render the production refusal for an origin no mailed link can be followed to.

    Unset and set-but-unusable share one sentence because they are one outage:
    the mail is delivered, the endpoint answers 202, and the recipient has no
    link they can open. What separates them is only what the operator has to
    type next, so the observed state is stated and the remedy is the same.

    The value is echoed back the way the backend name is. An origin is a mode
    selector, not a credential, and quoting ``'app.aptitude.guru'`` back turns a
    bisect into a one-line fix.
    """
    observed = f"is set to {origin!r}" if origin else "is unset"
    return (
        f"{app_links.APP_BASE_URL_ENV_VAR} {observed}, which is not an origin an "
        "emailed link can be followed to. Password-reset emails carry an https link to "
        "the web app alongside the native deep link, and the web build is the only "
        "client that ships -- so every delivered reset email would offer nothing the "
        "recipient's browser resolves, while POST /auth/password-reset/request still "
        f"answers 202. Set {app_links.APP_BASE_URL_ENV_VAR} to the full origin the web "
        f"app is served from, starting {app_links.REQUIRED_WEB_BASE_URL_SCHEME} and with "
        "no trailing path: a bare hostname is not a link a mail client renders, and "
        "http:// would put the reset token on the wire in plaintext. "
        "backend/.env.example and DEPLOYMENT.md document it."
    )


def validate_app_base_url_config() -> None:
    """Refuse a production boot with nowhere followable for its emailed links to point.

    The reset email carries an ``https://`` link built from ``APP_BASE_URL``
    because the web build is the only client that ships: a body offering nothing
    but the ``adepthood://`` custom scheme is a link every real recipient's
    browser refuses. Unset in production, that is the console default's exact
    shape one step further along -- the send succeeds, the endpoint answers 202,
    and the user is still locked out with nothing in the running system saying
    so -- which is why it takes the same remedy and raises rather than warns.

    It runs after :func:`validate_email_config` on purpose. A deploy with
    neither variable set has an email problem before it has a link problem, and
    the first refusal an operator reads should be the first thing they need to
    fix.

    Configuration rather than the request is the whole point. ``Host`` and the
    ``X-Forwarded-*`` pair are chosen by whoever sent the request, so an origin
    derived from them would let an attacker who POSTs a reset for someone else's
    address decide where that person's reset link -- token included -- lands.

    Presence is not the bar -- ``app_links.is_usable_web_base_url`` is. A value
    the platform's variable editor accepts can still be one no mail client
    linkifies (a bare hostname, which is exactly the shape of ``PROD_DOMAIN``
    sitting a few rows above it) or one that carries a live bearer token in
    plaintext (``http://``). Both reproduce this refusal's own outage behind a
    green boot, so both are refused here rather than delivered.

    Outside production the value is optional: ``app_links.web_base_url`` falls
    back to the Expo web dev server, so a developer reading the link out of the
    console adapter's log still gets something a browser can open. The scheme
    rule is therefore not applied there -- the dev fallback is ``http://`` on
    localhost, where there is no wire to put a token on.
    """
    if os.getenv("ENV", "development") != "production":
        return
    origin = app_links.configured_web_base_url()
    if app_links.is_usable_web_base_url(origin):
        return
    raise RuntimeError(_unusable_web_origin_message(origin))


def validate_stub_seam_config() -> None:
    """Refuse a deployed boot while the canned-stub test seam is armed (#3096).

    The stub answers a request with a few text-replaced sentences presented as a
    reflection, letter or page. It exists for the backend suite and the
    end-to-end lane, and :data:`~services.botmason.STUB_SEAM_ENV_VAR` is the only
    way to reach it; a deployed process with that armed would hand canned text
    to real people, which is exactly what #3096 forbids.

    Fails closed: an armed seam boots only where
    :func:`services.runtime_lane.in_explicit_test_lane` holds.
    """
    if not stub_seam_armed():
        return
    if in_explicit_test_lane():
        return
    msg = (
        f"{STUB_SEAM_ENV_VAR} is armed, which lets the canned BotMason stub answer "
        "real requests with text-replaced sentences instead of refusing them. It is "
        "a test seam for the backend suite and the end-to-end lane. Unset "
        f"{STUB_SEAM_ENV_VAR} to boot; writers' own keys are the only way a cloud "
        "model answers them (ADR 0009 phase (a))."
    )
    raise RuntimeError(msg)


def validate_clerk_sessions_config() -> None:
    """Refuse a deployed boot that trusts the stand-in Clerk issuer; warn about a typo.

    :data:`~services.clerk_sessions.CLERK_ISSUER_URL_ENV_VAR` names whose word is
    taken for who a person is (ADR 0016). The test lanes point it at a loopback
    stand-in that signs whatever it is asked to, so a deployment that trusted one
    would let anybody be anybody: that never goes live.

    Any other unusable value only warns. Workshop sessions are optional and
    nobody needs one to sign in, so a typo leaves them off rather than taking
    down the sign-in people use. The value is never logged: a URL can carry a
    credential in its userinfo.
    """
    _refuse_a_stand_in_issuer(
        clerk_sessions.CLERK_ISSUER_URL_ENV_VAR,
        clerk_sessions.issuer_problem(),
        event="clerk_issuer_unusable",
        leaves_off="Workshop sessions",
    )


def validate_workshop_assertions_config() -> None:
    """Refuse a deployed boot that trusts the stand-in account service; warn about a typo.

    The same rule as :func:`validate_clerk_sessions_config`, for the issuer whose
    notes let Habit Goblin act for a person (ADR 0017).
    """
    _refuse_a_stand_in_issuer(
        workshop_assertions.WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR,
        workshop_assertions.account_service_problem(),
        event="workshop_assertion_issuer_unusable",
        leaves_off="Habit Goblin's use of habits",
    )


def _refuse_a_stand_in_issuer(
    variable: str, problem: clerk_sessions.IssuerProblem | None, *, event: str, leaves_off: str
) -> None:
    """Raise for a loopback stand-in a deployment names; warn for any other bad value."""
    if problem is None:
        return
    if problem is clerk_sessions.IssuerProblem.STAND_IN_OUTSIDE_TEST_LANE:
        msg = (
            f"{variable} names a plain-http loopback issuer, which only the test lanes' "
            f"stand-in is. Set it to the real https issuer, or unset it to leave "
            f"{leaves_off} off."
        )
        raise RuntimeError(msg)
    logger.warning(
        "%s variable=%s expected=an https origin with no path or trailing slash; %s stays off",
        event,
        variable,
        leaves_off,
    )


def validate_llm_base_url_config() -> None:
    """Refuse a production boot whose provider base URL leaves the recipient register.

    Both provider SDKs read their own variable -- ``OPENAI_BASE_URL`` and
    ``ANTHROPIC_BASE_URL`` -- whenever a client is built without an explicit
    ``base_url``, and nothing else in this app mentions either one. So one
    deployment setting could redirect every journal body, prior letter and
    transcription photograph to whatever host it named, with no code change and
    nothing in the running system saying so. The register
    (:mod:`privacy.recipients`) names the one host each provider may be; this
    is the boot half of holding the deployment to it, and the dial in
    :mod:`services.botmason` pins the same URL so a value set after boot is
    never read either.

    The production predicate is ``journal_encryption.production_in_force``, the
    one the encryption refusal uses, so a platform deploy with ``ENV`` unset is
    held to it. Outside production the variables are the end-to-end lane's way
    of pointing the real SDK clients at a loopback fake, and are left alone.

    The refusal names the variable and the registered host and never renders
    the value: a URL can carry a credential in its userinfo.
    """
    if not journal_encryption.production_in_force():
        return
    violations = base_url_override_violations(os.environ)
    if not violations:
        return
    registered = ", ".join(
        f"{PROVIDER_BASE_URL_ENV_VARS[p]} -> {url}"
        for p, url in REGISTERED_PROVIDER_BASE_URLS.items()
    )
    msg = (
        f"{', '.join(violations)} points a language-model SDK at a host the recipient "
        "register does not list. The SDK reads that variable implicitly, so every "
        "journal body, prior letter and photograph sent for a reflection would leave "
        f"for that host instead. The registered endpoints are: {registered}. Unset "
        "the variable to boot; a gateway is a new recipient and is added to "
        "backend/src/privacy/recipients.py only after owner review (#3065)."
    )
    raise RuntimeError(msg)


def validate_trusted_proxy_config() -> None:
    """Announce a production boot that trusts no reverse proxy.

    An unconfigured allowlist is a degraded state, not a broken one, so this
    never raises on any path: with ``TRUSTED_PROXY_CIDRS`` unset the app is
    perfectly serviceable, it simply cannot tell one client behind the ingress
    from another.  Every control that keys on an address -- the per-route rate
    limiter, the hourly invalid-license throttle, the login and password-reset
    audit rows -- then sees the ingress itself, so one bucket and one audited
    address cover the whole internet.  The same variable gates
    :class:`ForwardedProtoMiddleware`, so ``X-Forwarded-Proto`` is untrusted too
    and the app believes it is serving http, which downgrades redirects and any
    absolute URL it builds.  The runtime image disables uvicorn's own
    proxy-header layer outright, so this one variable really is the whole
    forwarding policy.

    Nothing else surfaces this: the degraded behaviour looks like ordinary
    operation until a brute-forcer is throttled alongside honest traffic or an
    audit row names the proxy.  Outside production an unset value is the normal
    local case (there is no proxy to trust) and stays silent, mirroring
    ``validate_gumroad_config``'s treatment of a wholly unconfigured pair.
    """
    if os.getenv("ENV", "development") != "production":
        return
    if os.getenv(TRUSTED_PROXIES_ENV_VAR, "").strip():
        return
    logger.warning(
        "trusted_proxies_unconfigured: %s is unset, so X-Forwarded-For is "
        "ignored and every client behind the ingress shares one rate-limit "
        "bucket and one audited IP address; the app ignores X-Forwarded-Proto from "
        "every peer too, so redirects and absolute URLs stay http://. Set it to "
        "the platform's ingress range -- backend/.env.example documents the format",
        TRUSTED_PROXIES_ENV_VAR,
    )


def _unusable_allowed_hosts_message(entries: list[str]) -> str:
    """Build the refusal for allowlist entries that name no authority."""
    quoted = ", ".join(repr(entry) for entry in entries)
    return (
        f"{ALLOWED_HOSTS_ENV_VAR} contains {len(entries)} value(s) that do not name a "
        f"host: {quoted}. Each entry must be a bare hostname with an optional port "
        "-- 'api.example.com' or 'localhost:8000' -- with no scheme, path, userinfo "
        "or wildcard. A wildcard is refused rather than supported: this variable also "
        "names the authority a non-matching request is settled onto, and a pattern has "
        "no single host to substitute. Entries that name no host are dropped at "
        f"request time, so a value refused here would leave {ALLOWED_HOSTS_ENV_VAR} "
        "looking set while settling nothing. backend/.env.example and DEPLOYMENT.md "
        "document the format."
    )


def validate_allowed_hosts_config() -> None:
    """Refuse an allowlist that names no host, and announce production having none.

    Two findings, two very different remedies, because they fail in opposite
    directions.  A *malformed* value is refused on every environment: entries
    that name no authority are dropped at request time, so a typo in the only
    entry leaves an operator with a variable that reads as set, a control that
    settles nothing, and no signal anywhere that the two disagree.  That is the
    silent-disarm shape, and boot is the only place it can be caught.

    An *absent* value only warns, and must never raise.  Unset is the status
    quo -- every request keeps its own ``Host``, exactly as before this control
    existed -- so refusing the boot over it would take down every deploy that
    predates this variable the first time the change ships, to fix a weakness
    those deploys already had.  Production is told, because there the degraded
    state is worth naming; outside production it is the ordinary local case and
    stays silent, mirroring :func:`validate_trusted_proxy_config`.
    """
    unusable = unusable_host_entries()
    if unusable:
        raise RuntimeError(_unusable_allowed_hosts_message(unusable))
    if os.getenv("ENV", "development") != "production" or allowed_hosts():
        return
    logger.warning(
        "allowed_hosts_unconfigured: %s is unset, so the Host header a caller "
        "sends is the authority of every absolute URL this app mints -- most "
        "visibly the router's trailing-slash 307, which is answered before any "
        "auth check runs and can therefore be pointed anywhere by anyone. Set it "
        "to the hostname(s) this deploy answers as, canonical one first -- "
        "backend/.env.example documents the format",
        ALLOWED_HOSTS_ENV_VAR,
    )


def validate_ipv6_throttle_prefix_config() -> None:
    """Announce a throttle prefix length the runtime read and could not use.

    The per-request path degrades to the default in silence, and it has to:
    it runs on every IPv6 request, so a typo that logged there would arrive at
    request rate.  Boot is the one place the finding can be stated once, which
    makes this the only signal an operator who typed ``4 8`` for ``48`` will
    ever get -- the app otherwise looks perfectly healthy while throttling on a
    prefix nobody asked for.

    Unlike ``validate_trusted_proxy_config`` this is not gated on ``ENV``.  That
    check warns about an *unset* variable, which is the normal local state; this
    one warns about a value that was typed wrong, and a value typed wrong in
    staging is wrong there too -- staging, hand-tuned, is exactly where it gets
    typed.  Never raises: a mistuned bucket is a degraded state, not a broken
    one, and taking a deploy down over a fallback that already worked would be
    a worse outage than the typo.
    """
    raw = unusable_throttle_prefix_config()
    if raw is None:
        return
    logger.warning(
        "ipv6_throttle_prefix_unusable: %s is set to %r, which is not an "
        "integer in [%d, %d], so the configured value is ignored and IPv6 "
        "throttle keys group on the default /%d prefix instead of the one you "
        "asked for. The value is a prefix length in bits, so a smaller number "
        "covers a larger delegation and %d restores exact per-address keying "
        "-- backend/.env.example documents the format",
        IPV6_THROTTLE_PREFIX_ENV_VAR,
        raw,
        MIN_IPV6_THROTTLE_PREFIX_LEN,
        MAX_IPV6_THROTTLE_PREFIX_LEN,
        DEFAULT_IPV6_THROTTLE_PREFIX_LEN,
        MAX_IPV6_THROTTLE_PREFIX_LEN,
    )


def validate_creek_vault_url_config() -> None:
    """Announce a configured vault URL no transport can be built for.

    ``CREEK_VAULT_URL`` is read by a *per-request* dependency, and a value the
    transport cannot use degrades that request onto the local fallback.  That
    path says so, but it says so at request rate and to whoever happens to be
    reading logs under load.  Boot is the one place the finding can be stated
    once, before any traffic, which makes this the operator's first and best
    chance to notice that their vault is configured and inert -- a deployment
    with a typo here looks perfectly healthy to everything except this record,
    because the entries keep saving and nothing ever reaches the vault.

    Never raises, on any defect, and not gated on ``ENV`` -- the same two
    choices ``validate_ipv6_throttle_prefix_config`` makes, for the same kind of
    setting.  A vault is an optional capability layered over a deployment that
    works without it, so refusing to boot over a typo in it would be a worse
    outage than the typo; and a value typed wrong in staging is wrong there too,
    staging being exactly where it gets typed.  Unset and blank stay silent,
    since running without a vault is this product's supported floor.

    The record names the variable and the defect, and renders neither the
    configured value nor any credential: a vault URL sits next to
    ``CREEK_VAULT_API_KEY`` in every deployment's configuration and can carry
    userinfo that is a credential in its own right.
    """
    finding = unusable_creek_vault_url()
    if finding is None:
        return
    logger.warning(
        "creek_vault_url_unusable: %s is set to a value the vault transport "
        "cannot use (%s: %s), so this deployment replicates no journal entry to "
        "the vault, consults no vault reflection, and reads no vault wheel; "
        "entries still save to Postgres, which is the system of record. Correct "
        "the value or unset %s to run without a vault -- backend/.env.example "
        "documents the format",
        CREEK_VAULT_URL_ENV_VAR,
        finding.defect.value,
        finding.detail,
        CREEK_VAULT_URL_ENV_VAR,
    )


def validate_managed_vault_rollout_config() -> None:
    """Make disabled, incomplete, and fully configured rollout states explicit."""
    rollout = load_managed_vault_rollout()
    if rollout.state is ManagedVaultRolloutState.READY:
        logger.info(
            "managed_vault_activation_config_state=ready eligible_accounts=%d",
            len(rollout.eligible_user_ids),
        )
        return
    if rollout.state is ManagedVaultRolloutState.DISABLED:
        logger.info("managed_vault_activation_config_state=disabled")
        return
    logger.warning(
        "managed_vault_activation_config_state=incomplete defective_settings=%s; "
        "new managed-vault activations are disabled",
        ",".join(rollout.defects),
    )


def _rate_limit_exceeded_handler(request: Request, exc: Exception) -> JSONResponse:
    """Return a JSON 429 response with Retry-After header when rate limit is exceeded.

    The signature widens ``exc`` to :class:`Exception` so it conforms
    to FastAPI's ``add_exception_handler`` callable shape (without
    needing a ``# type: ignore``).  ``add_exception_handler`` only ever
    routes ``RateLimitExceeded`` instances here — the wider type is a
    contract concession, not a runtime hazard.

    The wait is computed by ``rate_limit.declared_limit_retry_after`` from the
    bucket that actually refused, because ``RateLimitExceeded`` carries no
    ``retry_after`` of its own to read: it defines ``limit`` and nothing else,
    so the old ``getattr(exc, "retry_after", 60)`` here answered a flat minute
    to every refusal, hourly limits included.

    The envelope itself is built by ``rate_limit.rate_limit_exceeded_response``,
    which is also what the ambient floor answers with, so the two layers cannot
    drift apart (#2909). This handler serves the *decorator* path only: those
    limits raise ``RateLimitExceeded`` from inside the router, where Starlette
    can still route the exception to a handler. The floor is a middleware and
    must never raise -- an exception escaping a user middleware is served by
    ``ServerErrorMiddleware`` above the whole stack and reaches the client as a
    500 -- so it builds this same response and returns it.
    """
    return rate_limit_exceeded_response(declared_limit_retry_after(request, exc))


async def _seed_startup_data(session: AsyncSession) -> None:
    """Run the idempotent seeders, with isolation and a stages prerequisite.

    Each dependent seeder (``seed_practices``, ``seed_practice_recipes``,
    ``seed_content``, ``seed_goal_group_templates``) reads from the seeded
    ``CourseStage`` rows, so a ``seed_stages`` failure must short-circuit
    — otherwise the dependents run against an empty stages table and log
    a misleading ``seed_complete inserted=0``. The dependents are
    independent of each other, so each is isolated in its own try/except:
    a failure in one (e.g. a new mode landing in a CHECK constraint before
    the seed list catches up) must not starve the others. Successes log the
    inserted count so a quiet deploy is still verifiable from the boot log.
    """
    try:
        inserted = await seed_stages(session)
        # Name and count ride in the message itself — ``extra`` fields
        # don't render through a plain formatter, and the deploy-verify
        # contract (docs/content.md) reads the boot log text.
        logger.info("seed_complete seeder=%s inserted=%d", "stages", inserted)
    except Exception:
        logger.exception("seed_failed seeder=%s", "stages", extra={"seeder": "stages"})
        await session.rollback()
        return

    for name, seeder in (
        ("practices", seed_practices),
        ("practice_recipes", seed_practice_recipes),
        ("content", seed_content),
        ("goal_group_templates", seed_goal_group_templates),
    ):
        try:
            inserted = await seeder(session)
            logger.info("seed_complete seeder=%s inserted=%d", name, inserted)
        except Exception:
            logger.exception("seed_failed seeder=%s", name, extra={"seeder": name})
            await session.rollback()


def _log_egress_barrier_rollout() -> None:
    """Report the per-account egress barrier's cross-worker state at boot.

    The state alone distinguishes a barrier an operator switched off from one
    that cannot reach the PostgreSQL it needs, and ``defects`` names the setting
    or condition responsible. No setting value is read out: the loader reports
    names only.
    """
    rollout = load_egress_barrier_rollout(database_engine.dialect.name)
    logger.info(
        "egress_barrier state=%s defects=%s",
        rollout.state.value,
        ",".join(rollout.defects) or "none",
    )


def _log_botmason_provider() -> None:
    """Report the configured LLM provider at boot (issue #402), and an unused server key.

    Under ADR 0009 phase (a) (#3067) no request carrying a person's content is
    answered on the app's own account: without the writer's own key every
    app-provider request is refused 402 ``llm_key_required``, whatever
    ``BOTMASON_PROVIDER`` names. Nothing reads ``LLM_API_KEY`` any more, so a
    deployment still carrying one is told so once, by name only.
    """
    provider = get_provider()
    logger.info("botmason_provider provider=%s", provider)
    if os.getenv("LLM_API_KEY", "").strip():
        logger.warning(
            "llm_api_key_unused: LLM_API_KEY is set, but no request is paid for "
            "with the server's own key (ADR 0009 phase (a)); a cloud model is "
            "reached only with a writer's own key. It can be removed from this "
            "deployment."
        )


def _log_content_status() -> None:
    """Report the vendored content state at boot — loud on failure.

    A missing or invalid content directory must never silently degrade to
    a blank Course screen (issue #397): the error log names the problem
    and the fix.  On success, the live pin is logged for observability.
    """
    try:
        chapter_count = len(get_content_repository().list_chapters())
    except ContentRepositoryError:
        logger.exception(
            "content_missing_or_invalid — Course screens will be empty "
            "until a content pin is vendored (see docs/content.md)"
        )
        return
    version = content_version_info() or {}
    logger.info(
        "content_loaded sha=%s chapters=%d",
        version.get("sha", "unknown"),
        chapter_count,
    )


@asynccontextmanager
async def lifespan(_application: FastAPI) -> AsyncIterator[None]:
    """Startup/shutdown lifecycle for the application."""
    # First thing on boot: give the root logger a real handler.  Uvicorn
    # only configures its own ``uvicorn.*`` loggers, so without this every
    # app record below WARNING — including every ``seed_complete`` /
    # ``content_loaded`` line this very function emits — is silently
    # dropped, and a production seeding failure looks identical to a
    # successful boot.
    configure_logging()
    # Immediately after the logger, and before anything that can fail: an
    # exception thrown by the rest of boot belongs in the operator inbox too.
    # Returns False (having said so once) when no DSN is configured, which is a
    # fully supported way to run -- the local logs below are unaffected either
    # way, so degrading here loses the inbox, never the diagnosis.
    init_error_monitoring()
    # Deliberate lazy imports: ``models`` registers every SQLModel table
    # with the metadata exactly once at startup (the unused name is the
    # point), and ``_get_secret_key`` would import-cycle at module load.
    # The F401/PLC0415 exceptions are scoped per-file in pyproject.toml
    # (issue #272) instead of inline noqa comments.
    import models
    from routers.auth import _get_secret_key

    # Make the journal-encryption state observable per worker (each uvicorn
    # worker caches its own key registry) without reading source (audit-destub-05b).
    logger.info("journal_encryption_enabled=%s", journal_encryption.is_enabled())
    # Which operator privacy suspensions this worker booted under, by name (#3075).
    log_suspension_state()
    if journal_encryption.is_enabled():
        # Non-secret: the operator sweep refuses to write under any other key0
        # (``--primary-fingerprint``), so this is the value it is checked against.
        logger.info(
            "journal_encryption_primary_fingerprint=%s",
            journal_encryption.primary_key_fingerprint(),
        )

    # ...and in production, refuse the boot outright: an unset key there is a
    # deploy that stores every user's journal in plaintext, which the log line
    # above states but nothing else in the running system ever would.
    validate_journal_encryption_config()

    # BUG-AUTH-011: validate ``SECRET_KEY`` once at startup so a misconfigured
    # deployment fails the orchestrator's health probe immediately rather than
    # silently serving traffic and crashing on the first auth request.  The
    # underlying check is the same lazy guard ``_get_secret_key`` already does;
    # invoking it here turns "first user pays" into "deploy never goes live".
    _get_secret_key()

    # All-or-nothing: a half-wired Gumroad pair fails the deploy at boot rather
    # than dropping purchase webhooks later, while a wholly unset pair only
    # warns: that is the pre-adoption state, and the endpoints fail closed.
    validate_gumroad_config()

    # Last of the refusals, and ahead of the warn-only trio: a production deploy
    # whose password-reset mail goes to the log answers 202 to every reset
    # request while nobody can recover an account, so it must never go live.
    validate_email_config()

    # An emailed link nobody can open is the same silent shape as an email
    # nobody sends, so the origin those links point at is refused on the same
    # terms -- after the backend check, because a deploy missing both has an
    # email problem before it has a link problem.
    validate_app_base_url_config()

    # The SDKs' own redirect: a provider base URL off the
    # recipient register would send every reflection's journal content to an
    # unlisted host, so a production deploy carrying one never goes live.
    validate_llm_base_url_config()

    # A production boot with no proxy allowlist still serves traffic, but every
    # client behind the ingress shares one throttle bucket and one audit IP --
    # a state only this warning makes visible.
    validate_trusted_proxy_config()

    # The authority half of the same question, checked immediately after the
    # scheme half: an entry that names no host is dropped on every request, so a
    # typo would leave the allowlist looking set while settling nothing.  Unset
    # is the status quo and only warns; malformed refuses the boot.
    validate_allowed_hosts_config()

    # A prefix length that is not a prefix length is discarded silently on every
    # request, so boot is the only place a typo in it can be said out loud.
    validate_ipv6_throttle_prefix_config()

    # A vault URL nothing can be built for degrades every write onto the local
    # fallback in a per-request warning; said once here, it reaches the operator
    # before the first entry rather than at request rate.
    validate_creek_vault_url_config()

    # A managed vault is optional, so an incomplete pilot never takes down the
    # journal. Say the exact operator state once and fail new activation closed.
    validate_managed_vault_rollout_config()

    # The canned stub is a test seam: a seam that answers real people with
    # text-replaced sentences never goes live (#3096).
    # Last of the refusals, so each earlier one still names its own problem.
    validate_stub_seam_config()

    # Whose word is taken for who a person is: a deployment that trusts the test
    # lanes' stand-in issuer never goes live, and a typo only leaves the feature off.
    validate_clerk_sessions_config()
    validate_workshop_assertions_config()

    # A model import proves what this process expects, not what its database
    # actually contains. Refuse before seeding and before the lifespan yields so
    # a stale checkout fails at boot with the Alembic remedy instead of serving
    # healthy routes until the first journal write reaches a missing column.
    await require_database_schema_current(database_engine)
    # Default off. When an operator turns it on after a restore, refuse to serve
    # until that restore's deletions were reapplied (#3063, DEPLOYMENT.md).
    await assert_restore_reapplied(async_session_factory)

    # ritual-practice ops: on every boot, seed the catalog (stages, presets,
    # course content) so a fresh database is immediately usable.
    # Opt-out via ``SKIP_STARTUP_SEED=1`` for tests and contexts where the
    # database is intentionally empty (e.g. integration suites mounting a
    # mocked alembic chain). A seeder failure is logged and swallowed — the
    # orchestrator should still be able to take the pod live so an operator
    # can SSH in and run ``alembic upgrade head`` if migrations are missing.
    if os.getenv("SKIP_STARTUP_SEED") != "1":
        try:
            async with async_session_factory() as session:
                await _seed_startup_data(session)
        except Exception:
            logger.exception("startup seed failed; continuing without seeded catalog")

    # Issue #397: surface a bad content deploy at boot, not at first
    # chapter open.  Loud log rather than crash — the app's non-content
    # features must stay serviceable, mirroring the seeder policy above.
    _log_content_status()
    # Issue #402: make the active LLM provider observable at startup.
    _log_botmason_provider()
    # Issue #2642: an operator has to be able to tell a *disabled* egress
    # barrier from a *broken* one, and the difference is invisible from
    # behaviour alone -- both order writes inside a worker and neither orders
    # them across workers.
    _log_egress_barrier_rollout()

    # Vault pass recovery is no longer awaited here (#3864): it is the recovery
    # loop's first step, so it still runs at startup but cannot hold the boot
    # behind one vault handshake per resumable pass.
    provisioning_recovery = asyncio.create_task(
        _recover_provisioning_until_shutdown(),
        name="creek-provisioning-recovery",
    )
    # Every vault pass still going is advanced from its durable row, one step a
    # tick, by whichever worker reaches it (#3879): a deploy cancels nothing a
    # pass depends on.
    vault_pass_ticks = asyncio.create_task(
        run_vault_pass_ticks(async_session_factory, resolve_creek_vault_client),
        name="creek-vault-pass-tick",
    )

    yield

    for loop in (provisioning_recovery, vault_pass_ticks):
        loop.cancel()
        with suppress(asyncio.CancelledError):
            await loop

    # A vault pass holds nothing in this process: a step cancelled with the tick
    # above keeps its durable row, and the next tick in any worker carries on
    # from it (#3994). Sort drivers are cancelled rather than failed, so their rows stay
    # running and the next lifespan's recovery loop resumes them.
    await close_corpus_sort_tasks()
    await close_bulk_import_tasks()
    # A journal save's off-request replication (#3856): cancelled, and the entry
    # stays saved. A continuation still waiting on an ingest the save had
    # dialled does not cancel that dial, and Creek may apply it after a later
    # withdrawal (#3905); the entry's durable landing stamp, written before the
    # dial, is what the next recovery loop reconciles -- withdrawn again if the
    # entry is Intimate or deleted by then, sent again if it is still owed.
    await close_deferred_journal_writes()
    # After everything that dials a vault has stopped: the contacts this worker
    # noted since its last tick, so another worker takes the copies they owe.
    await _recover_step(
        record_contacts(async_session_factory),
        "vault contacts could not be recorded at shutdown",
    )

    # The pooled Creek Vault connection must not outlive the app: closing it on
    # shutdown releases its sockets deterministically instead of leaving an open
    # httpx client to be reclaimed during interpreter teardown. A no-op when no
    # vault was ever contacted, since the pool builds lazily.
    await close_creek_vault_http_pool()
    await close_creek_provisioning_http_pool()
    await close_habit_goblin_http_pool()

    # Switching off the SDK's default integrations also switched off its atexit
    # flush, so the queue has to be drained here -- otherwise the report for the
    # exception that prompted the restart is the one most likely to be dropped.
    # Bounded wait: a slow vendor must not hold a rollover open.
    shutdown_error_monitoring()


app = FastAPI(lifespan=lifespan)

# Attach the rate limiter to the app so slowapi can find it
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

# BUG-OBS-002 / -003: install the global exception handlers BEFORE the
# routers are mounted so any unhandled exception during route execution
# (or in the middleware stack itself) is caught, logged with the
# request ID, reported to Sentry, and returned as a stable JSON envelope
# instead of leaking exception messages to the client.
install_exception_handlers(app)

# BUG-APP-001: Starlette's ``add_middleware`` is LIFO — the LAST class added
# becomes the OUTERMOST layer.  We register innermost-first so the actual
# request flow becomes:
#
#   ForwardedProtoMiddleware  (outermost; settles scope["scheme"])
#   -> CanonicalHostMiddleware  (settles the Host header's authority)
#      -> RequestLoggingMiddleware  (always emits an access record)
#         -> CorrelationIdMiddleware  (mints / honours X-Request-ID)
#            -> SecurityHeadersMiddleware  (CSP / HSTS / Referrer-Policy / etc.)
#               -> CORSMiddleware  (preflight handling + ACAO / ACAC)
#                  -> UnhandledExceptionMiddleware  (500 envelope, below CORS)
#                     -> AmbientRateLimitMiddleware  (rate-limit floor; innermost
#                        so 429s carry CORS and security headers)
#                        -> route handler
#
# Putting CORS *inside* SecurityHeaders means preflight (BUG-APP-002) and
# rate-limited responses inherit the security-header set; putting trace-id
# outside CORS means even preflight responses echo ``X-Request-ID``.
#
# UnhandledExceptionMiddleware has to be *below* CORS and nowhere else.  A
# handler registered against the base ``Exception`` is served by Starlette's
# ``ServerErrorMiddleware``, which sits above every layer here, so its 500
# never passes back through CORS and a browser reads it as a network failure
# rather than a server error -- the app then tells the user they are offline
# while this process is up and answering.  Sitting above the rate-limit layer
# costs nothing (it builds and returns its own 429 rather than raising) and
# covers a panic in the limiter too.
#
# The innermost slot used to hold ``SlowAPIMiddleware`` and now holds
# ``AmbientRateLimitMiddleware`` (#2909). The slot is unchanged and the reason
# for it is unchanged; what changed is that the layer no longer tries to resolve
# the request to a route before enforcing. slowapi's did, ``app.routes`` holds
# ``_IncludedRouter`` wrappers under FastAPI 0.141 that expose no ``.endpoint``,
# and a handler it could not resolve was treated as exempt -- so the ambient
# limit reached 3 of 144 mounted routes and the suite never noticed. See
# ``middleware/rate_limit.py`` for the full account and the invariant.
#
# Forwarded-proto has to be outermost of all: Starlette's ``Router`` builds the
# trailing-slash 307's ``Location`` from ``scope["scheme"]``, so the scheme has
# to be settled before anything routes, and settling it above every other layer
# means any of them that later reads the scheme sees the client-facing one
# rather than the ingress hop's.
#
# Canonical-host sits immediately inside it, and the pairing is the point: that
# same ``Location`` is built from ``scope["scheme"]`` *and* the ``Host`` header,
# so settling one half and leaving the other client-authored is half an
# invariant.  It goes below rather than above because forwarded-proto's
# outermost position is a stated invariant with a test pinning it, and nothing
# here needs to be outside: both settle scope on the way in, neither reads the
# other's value, so their relative order has no observable consequence.  Both
# are above the router, which is the only ordering either of them requires.
origins = get_cors_origins()
_assert_credentials_safe(origins)

app.add_middleware(AmbientRateLimitMiddleware)
app.add_middleware(UnhandledExceptionMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    # The API authenticates with ``Authorization: Bearer`` tokens and sets no
    # cookies, so credentials mode is unnecessary; disabling it shrinks the CORS
    # attack surface and avoids the ``*``-origin restriction (audit §5.3).
    allow_credentials=False,
    allow_methods=ALLOWED_METHODS,
    allow_headers=ALLOWED_HEADERS,
    expose_headers=EXPOSED_HEADERS,
)
app.add_middleware(SecurityHeadersMiddleware)
app.add_middleware(CorrelationIdMiddleware)
app.add_middleware(RequestLoggingMiddleware)
app.add_middleware(CanonicalHostMiddleware)
app.add_middleware(ForwardedProtoMiddleware)

# Register feature routers
app.include_router(admin_router)
app.include_router(admin_feedback_router)
app.include_router(auth_router)
app.include_router(workshop_link_router)
app.include_router(workshop_sign_in_router)
app.include_router(botmason_router)
app.include_router(course_router)
app.include_router(practices_router)
app.include_router(practice_share_router)
app.include_router(practice_recipes_router)
app.include_router(practice_tags_router)
app.include_router(user_practices_router)
app.include_router(practice_sessions_router)
app.include_router(progress_router)
app.include_router(habits_router)
app.include_router(habit_goblin_router)
app.include_router(agent_habits_router)
app.include_router(journal_router)
app.include_router(transcription_router)
app.include_router(reflections_router)
app.include_router(promotions_router)
app.include_router(prompts_router)
app.include_router(energy_router)
app.include_router(goal_completion_router)
app.include_router(goal_groups_router)
app.include_router(goals_router)
app.include_router(gumroad_router)
app.include_router(stages_router)
app.include_router(users_router)
app.include_router(data_export_router)
app.include_router(depth_preferences_router)
app.include_router(ui_flags_router)
app.include_router(invitations_router)
app.include_router(metta_return_router)
app.include_router(metta_return_triage_router)
app.include_router(vault_config_router)
app.include_router(vault_agents_router)
app.include_router(vault_pipeline_router)
app.include_router(vault_praxis_router)
app.include_router(vault_access_log_router)
app.include_router(vault_operator_grants_router)
app.include_router(admin_vault_operator_grants_router)
app.include_router(vault_activation_router)
app.include_router(vault_provisioning_internal_router)
app.include_router(corpus_router)
app.include_router(feedback_router)
app.include_router(oauth_router)
app.include_router(oauth_tokens_router)


# BUG-APP-004: separate liveness from readiness so the orchestrator can
# distinguish "process is up" from "process can serve traffic".  A
# liveness probe that fails the way a readiness probe should (DB hiccup,
# slow query, etc.) restarts the container; a readiness probe that
# fails takes the pod out of rotation without restarting it, which is
# what we actually want during a transient DB blip.  Combined ``/health``
# kept for backwards compatibility (Railway / existing dashboards) --
# behaves like the readiness probe so a healthy old-style monitor is
# still meaningful.
_DB_PROBE_TIMEOUT_SECONDS = 2.0


async def _probe_db(session: AsyncSession, *, log_event: str, detail: str) -> None:
    """Run the bounded ``SELECT 1`` readiness probe, raising 503 on failure.

    Shared by ``readiness`` and ``health_check`` so the timeout window, the
    caught-exception tuple, and the 503 contract live in one place -- the single
    seam behind the BUG-APP-004 liveness/readiness split.  ``log_event`` and
    ``detail`` let each caller keep its own log-event name and 503 ``detail``
    (``"not_ready"`` vs. the legacy ``"Database unavailable"``) while sharing the
    probe body.

    Session lifecycle is owned by ``Depends(get_session)`` -- we don't open or
    close the session here, so a failed ``SELECT 1`` cannot leak a connection.
    """
    try:
        async with asyncio.timeout(_DB_PROBE_TIMEOUT_SECONDS):
            await session.execute(text("SELECT 1"))
    except (TimeoutError, OSError, SQLAlchemyError) as exc:
        logger.exception(log_event)
        raise HTTPException(status_code=503, detail=detail) from exc


# The probes answer under the ambient rate-limit floor like every other route,
# and the two that touch the database answer 503 when it does not respond in
# time. Declared here because these three are the only operations mounted on the
# application itself rather than through the router factory, so nothing else
# would say so. Until #2909 that distinction was load-bearing rather than
# incidental: these three were the *only* routes the floor actually reached.
_LIVENESS_RESPONSES = refusal_responses((status.HTTP_429_TOO_MANY_REQUESTS,))
_DB_PROBE_RESPONSES = refusal_responses(
    (status.HTTP_429_TOO_MANY_REQUESTS, status.HTTP_503_SERVICE_UNAVAILABLE)
)


@app.get("/health/live", responses=_LIVENESS_RESPONSES)
async def liveness() -> dict[str, str]:
    """Liveness probe: process is responsive (no DB dependency).

    Always returns ``{"status": "alive"}`` 200 as long as the event
    loop can dispatch a request.  An orchestrator restart on this
    failing means the *process* is wedged -- restart is the right
    response.  A DB outage should NOT trip this probe.
    """
    return {"status": "alive"}


@app.get("/health/ready", responses=_DB_PROBE_RESPONSES)
async def readiness(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> dict[str, str]:
    """Readiness probe: app + DB are both serving traffic.

    Bounded by ``_DB_PROBE_TIMEOUT_SECONDS`` so a slow database does
    not hang the probe forever and silently keep an unhealthy pod in
    rotation.  Failures (timeout or query error) return 503 so the
    orchestrator drops the pod from the load-balancer pool until the
    next successful probe.

    Session lifecycle is owned by ``Depends(get_session)`` -- we don't
    open or close the session here, so a failed ``SELECT 1`` cannot
    leak a connection.  The dependency's ``async with`` (in
    ``database.py``) guarantees ``close()`` runs even when the handler
    raises.
    """
    await _probe_db(session, log_event="readiness_check_failed", detail="not_ready")
    return {
        "status": "ready",
        "database": "connected",
        # Reported rather than gated: a barrier that cannot order across workers
        # still orders inside each one, so it is a degraded deployment and not an
        # unready pod. An operator reading a failing deploy reads the probe.
        "egress_barrier": rollout_for(session).state.value,
    }


@app.get("/health", responses=_DB_PROBE_RESPONSES)
async def health_check(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> dict[str, str]:
    """Combined probe (legacy): mirrors ``/health/ready`` for back-compat.

    Existing Railway / dashboard probes hit this path; rather than
    breaking them, the response shape is preserved (``status: healthy``
    + ``database: connected``).  New deployments should hit
    ``/health/live`` and ``/health/ready`` directly so liveness and
    readiness can be configured independently (BUG-APP-004).
    """
    await _probe_db(session, log_event="health_check_failed", detail="Database unavailable")
    # Surface the live content pin so dashboards can alert on an unexpected
    # value after a deploy. "none" = nothing vendored yet.
    content_version = (content_version_info() or {}).get("sha", "none")
    return {"status": "healthy", "database": "connected", "content_version": content_version}
