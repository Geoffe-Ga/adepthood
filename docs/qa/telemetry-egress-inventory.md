# Telemetry egress inventory

> **DRAFT. Owner review required.** This draft is for #3064. It lists every
> transport through which the backend or the app emits operational telemetry,
> and what each one carries **as the code at this commit enforces it**. It
> makes no claim about deployed configuration. Three things are left open:
> retention (B08 / #3063), who can read each sink (owner: needs the Sentry and
> Railway consoles), and the public no-content claim (B01 / #3057, B24 /
> #3076). Nothing here is privacy-policy copy.

## The invariant

No telemetry sink carries user content. An exception is described by its
class, its frame locations, and a static `safe_code` the class declares;
otherwise it reads `message_withheld`. A request is described by its method,
its matched **route template** (`/practices/share/{token}`, never the raw path
or its query string), its status and its latency.

`backend/tests/security/test_telemetry_sentinels.py` enforces this. Canaries
(short, 600-char, Unicode, multiline, RTL, emoji) are planted in exception
messages, chained causes, exception groups, pydantic `ValidationError`
input, path parameters, query strings and SDK-shaped keys. The tests assert
that none of them reaches the Sentry envelope, the root log stream, uvicorn's
handlers or the access record. `test_intimate_telemetry_failure_paths.py`, in
the same folder, starts from real requests instead. It fails saves, reflections,
file uploads and page reads the ways each can fail: in validation, in the
database, in middleware, at a provider or at a vault that quotes the writer
back. The frontend counterpart is
`frontend/src/observability/__tests__/sentryEnvelope.test.ts`.

The log formatter can withhold the message of an exception *object* only. Text
already taken out of one (`str(exc)`, an f-string, `exc.args`) is an ordinary
string by the time it is logged, so
`backend/tests/security/test_log_calls_take_no_exception_text.py` reads every
log call in `backend/src` and fails on one that is handed such text. One call is
allowed: `sentry.py` logs the SDK's `BadDsn` text, which describes
configuration, with the DSN redacted. The scan reads syntax, so it does not
follow text from one function into another's log call.

## Transports

This table is machine-read. The bold name in each row is a key in the privacy
sink registry (`backend/src/privacy/sinks.py`). If you add a row, add a sink
for it too, or `test_claim_coverage_manifest.py` fails. To attach a telemetry
test to claim C12, see `docs/privacy/claim-coverage.md`.

| # | Transport | What it may carry | Chokepoint (code) | Enforcing test | Retention | Who can read |
|---|---|---|---|---|---|---|
| 1 | **Backend Sentry** (only if `SENTRY_DSN` is set) | `event_id`, `timestamp`, `platform`, `level`, `environment`, `release`, `sdk{name,version}`, `tags.request_id`, `contexts.adepthood_request{request_id, request_path = route template, request_method}`, and per exception: `type`, `module`, `mechanism{type, handled}`, frames `{filename, function, lineno, in_app}`, and `value` = declared `safe_code` or `message_withheld`. No integrations are installed. | `sentry.scrub_event` (allowlist rebuild), `sentry.APPROVED_INTEGRATIONS` | `test_telemetry_sentinels.py` (Sentry sections), `test_error_monitoring.py`, `test_legal_documents.py` | TBD (B08) | TBD (owner) |
| 2 | **Frontend Sentry** (only if `EXPO_PUBLIC_SENTRY_DSN` is set) | `event_id`, `timestamp`, `platform`, `level`, `environment`, `release`, `exception.values[0] = {type: a name from a fixed list, else Error/UnknownError, value: message_withheld}`, `contexts.errorBoundary{boundary, name}` (both from fixed lists). Component stacks are dropped. | `observability/sentryEnvelope.ts` `buildEvent` | `sentryEnvelope.test.ts`, `sentry.test.ts`, `sentryPolicyDrift.test.ts`, `JournalEditorCrashEnvelope.test.tsx` | TBD (B08) | TBD (owner) |
| 3 | **Root log stream → stderr → Railway log collection** | Each record's static message and `[trace_id]`. Tracebacks render frames plus `Type: safe_code / message_withheld`. Exceptions passed as `%`-arguments or as the message are replaced by their label. A record that cannot be formatted becomes a fixed line. `extra=` fields are not printed, except the vault seam's closed-vocabulary ones (`capability`, `outcome`, `action`, `reason`, `code`) named per logger in `observability._RENDERED_FIELDS`, and those only when the value is a bare token. | `observability.ContentFreeFormatter` on the app handler | `test_telemetry_sentinels.py` (log-stream section) | TBD (B08; Railway plan) | TBD (owner; Railway project members) |
| 4 | **`adepthood.access`** (the app's own access record, on #3) | Rendered line: `request_completed method=… route=<template or <unmatched>> status=… elapsed_ms=…` plus `[trace_id]`. Extras: `http_method`, `http_path`, `http_status`, `elapsed_ms`, and `original_host` when the canonical-host layer replaced the authority | `middleware/logging.py`, `observability.route_template` | `test_share_token_never_reaches_the_access_log`, `test_an_unmatched_path_logs_the_marker`, `test_middleware_stack.py`; the nightly DAST evidence gate reads this line (`test_scan_evidence_reads_the_app_log.py`) | as #3 | as #3 |
| 5 | **`uvicorn` / `uvicorn.error`** (server's own handlers → stderr) | Server lifecycle lines. "Exception in ASGI application" tracebacks, rendered content-free. | `observability._harden_library_loggers` installs `ContentFreeFormatter` on them | `test_uvicorns_own_traceback_is_content_free` | as #3 | as #3 |
| 6 | **`uvicorn.access`** | **Nothing (disabled).** It used to carry the raw request line *with the query string* (journal `?search=`) and the client IP. | `--no-access-log` in `backend/Dockerfile` CMD; `uvicorn.access` disabled in `configure_logging` | `test_the_runtime_cmd_disables_uvicorns_access_log`, `test_uvicorns_access_logger_is_switched_off` | n/a | n/a |
| 7 | **`httpx` / `httpx2`** (outbound HTTP client loggers) | WARNING and above only. The INFO per-request line, which carries the outbound URL (a user's vault address and an entry id in its path), is suppressed. | `observability._OUTBOUND_CLIENT_LOGGERS` | `test_outbound_request_urls_stay_out_of_the_info_stream` | as #3 | as #3 |
| 7a | **`slowapi`** (rate limiter logger, on #3) | Its "limit exceeded" warning, reduced to the limit itself (`ratelimit 30 per 1 hour exceeded`). The throttle key (the caller's address) and the raw path (which can hold a share token) are dropped. Its storage warnings and errors are kept. | `observability.RateLimitRecordFilter` | `test_a_rate_limited_share_token_never_reaches_the_log` | as #3 | as #3 |
| 7b | **`alembic upgrade head`** (the runtime CMD's migration step → stderr, before uvicorn starts) | alembic's own lines in alembic.ini's `generic` format. A failing migration's traceback renders frames plus `Type: safe_code / message_withheld`; a database error's statement and bound parameters (row data) are withheld. | `migrations/env.py` calls `observability.make_cli_output_content_free` after `fileConfig`: `ContentFreeFormatter` on every configured handler, and a content-free `sys.excepthook` | `test_a_failing_migration_prints_its_type_but_not_the_row` (subprocess, real `env.py`), `test_cli_hardening_formats_every_configured_handler_content_free`, `test_cli_hardening_makes_the_uncaught_traceback_content_free` | as #3 | as #3 |
| 7c | **`threading.excepthook`** (a thread's unhandled exception → stderr, outside logging) | `Exception in thread <name>:` and the traceback rendered by `observability.render_exception`: frames plus `Type: safe_code / message_withheld`. Silent for `SystemExit`. | `configure_logging` replaces the interpreter's default hook (a hook the host installed on purpose is left in place) | `test_a_thread_dying_uncaught_prints_its_type_but_not_its_message`, `test_a_thread_exiting_via_system_exit_prints_nothing` | as #3 | as #3 |
| 8 | **Creek vault telemetry** (in-process tally plus one log line on #3) | Closed vocabulary only: `VaultTelemetryOutcome`, `CreekCapability` wire name, `VaultErrorCode` | `services/creek_vault_telemetry.py` | that module's own suite, `test_a_failing_vault_echoing_the_entry_ships_no_canary`, `test_a_vault_failing_an_upload_ships_no_canary` | in-process tally: process lifetime; log line: as #3 | as #3 |
| 9 | **LLM metering** (`LLMUsageLog` rows, Postgres) | Per-call usage accounting. Field review belongs to B08. | `models/llm_usage_log.py` | `test_usage_log_schema_stays_content_free`, `test_a_provider_echoing_the_prompt_as_its_model_ships_no_canary_to_the_usage_row` | TBD (B08) | TBD (owner; database access) |
| 10 | **Feedback correlation id** | A random per-session id the app generates, stored on a feedback report alongside the seven-field allowlisted context | `routers/feedback.py` | feedback suites | TBD (B08) | TBD (owner) |
| 11 | **Email relay** (transactional mail provider) | The outbound message itself (product function, not telemetry). Its log lines are static plus provider status. | `services/email.py` | email suites | provider-side: TBD (owner) | TBD (owner) |

## Open rows (not closed by this slice)

- **The uvicorn process's own `sys.excepthook`.** The migration step (#7b) and
  app threads (#7c) are closed (#3352). In the uvicorn process itself,
  `sys.excepthook` stays the interpreter's default: an exception that escapes
  before the app's lifespan runs (an import error while uvicorn loads
  `main:app`) is printed by uvicorn or the default hook, not by
  `ContentFreeFormatter`. Such a failure happens before any request is served,
  so it carries code, not a user's content. Follow-up: AC24.
- **Deployed configuration.** None of the following can be verified from the
  repository: Sentry project server-side scrubbing, IP storage, retention and
  member access; Railway log retention and drains; a future Fly host (B16),
  whose launcher must keep `--no-access-log`. All of these are owner
  escalations (#3064 AC18, AC19).
