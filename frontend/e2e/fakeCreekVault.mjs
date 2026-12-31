import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

/**
 * A Creek Vault that takes documents and journal replicas on the real wire.
 *
 * The lane's accounts have never had a vault to seed into, so the one outcome
 * `seed.upload-document` is about -- a document accepted by the vault, with a
 * ref to show for it -- was unreachable from any spec. A spec written anyway
 * would have asserted `vault_unavailable` forever and registered as coverage
 * while proving its own outcome never happens.
 *
 * So this process speaks Creek's published `/v1` surface and adepthood reaches
 * it through its own production `CREEK_VAULT_URL` / `CREEK_VAULT_API_KEY`
 * settings. Nothing is patched, injected or rebound: the server builds its real
 * `HttpCreekVaultClient`, negotiates the real capability document, and posts a
 * real `UploadRequest` over a real socket. That is the point -- a stubbed client
 * would prove the routing and assume the protocol, and the protocol is the half
 * only a live server can exercise.
 *
 * **It advertises eight capabilities by default.** The upload journey needs
 * `capabilities` and `upload`; the withdrawal journey needs `journal-upsert`,
 * `journal-withdraw`, `voice-drafts`, `reflections` and `letters` -- the bound
 * owner is vault-bound (#3061), so its resonance pass and its first letter are
 * answered by this vault or not at all (#3203), and a vault that never
 * advertised either is a refunded 503, never a quiet hand-off to the app's
 * model provider. The deployment binding still keeps
 * every other lane account on Adepthood's local fallback, so only the two specs
 * that deliberately log in as the bound owner can send traffic here.
 * Classification is enabled only by its own journey through an authenticated
 * control route; its opaque job handles and counts never retain a provider key.
 *
 * Shapes come from the vendored bundle at `backend/tests/fixtures/creek_v1/`:
 * capability, upload, journal upsert/withdrawal, Voice Draft upsert/deletion,
 * reflection, letter, and error envelopes. The refusals are real refusals -- a missing
 * contract-version header is a 409, an unrecognised bearer is a 401, a field
 * adepthood invented is a 400 -- so a mis-wired lane fails loudly instead of
 * quietly serving something that looks like success.
 *
 * `POST /__lane/escalate-next-letter` arms one care escalation: the next letter
 * request is answered with Creek's own published `letters` care-escalation cell
 * (read verbatim from the vendored bundle, never written here) and stores no
 * Voice Draft, as Creek's acute-distress guard answers instead of writing.
 * `GET /__lane/letter-care-escalation` hands a journey that same cell, so it can
 * prove none of Creek's prose reached the writer without reading backend files.
 *
 * `POST /__lane/answer-model-calls` with `{as}` sets how every reflection and
 * letter is answered until it is called with `{as: 'served'}` again: `down` is
 * Creek's published `unavailable-service` cell, `capped` its `429 rate_limited`
 * with `Retry-After: 60`, and `empty` (reflections only) its published cell
 * for a vault with nothing to add. One setting covers both routes, as one model
 * budget covers both in Creek. Each such call is recorded with the setting as
 * its `action`.
 *
 * `POST /__lane/relate-next-reflection` arms one reflection to carry the related
 * pages Creek publishes beside its notes: the next `/v1/reflections` answer
 * adds the `related_praxis` and `related_eddies` of Creek's own `reflections`
 * success cell (read verbatim from the vendored bundle, never written here) --
 * one compiled praxis page and one recurring eddy. Every other reflection
 * answers both collections empty, as a vault that recognised nothing does.
 * `GET /__lane/related-pages` hands a journey those same pages, so it can prove
 * what the writer was shown without reading backend files.
 *
 * `GET /v1/agent-activity` (contract 0.22, #3535) answers Creek's published
 * `AgentActivityResponse` from an audit log this process keeps. The lane has no
 * `/mcp` surface, so no agent can call this vault; a journey stands in for the
 * calls one would have made with `POST /__lane/record-agent-call` (a consumer
 * stamp, a tool name and an outcome -- the four audited fields, `at` stamped
 * here) and can arm one off-schema answer with `POST /__lane/leak-next-activity`,
 * which adds an argument summary and prose to the next answer exactly as a
 * vault breaking the content-free promise would. Neither is ever recorded in
 * the ledger: they are reads of the audit, not traffic adepthood sent.
 *
 * **A lone `.json` is decided by what it holds** (Creek-Vault#2148, #3797), as
 * Creek's upload route decides it above its extension table: a ChatGPT
 * `conversations.json` (a list whose first entry carries `mapping`), a Claude
 * export (an object with `conversations`, or with `messages` and an id) or a
 * Discord channel's `messages.json` (a list whose first entry carries a whole
 * message signature) is stored like any other upload and answered with the
 * export's `source_type`. Any other `.json`, and one of those shapes with
 * nothing in it, is answered `415 unsupported_source`, stores nothing, and is
 * recorded with `action: 'refused'`. Nothing has to be armed: the bytes decide.
 *
 * `POST /__lane/fail-upload` arms one refusal for the upload whose content
 * digest it names: that `POST /v1/uploads` is answered `503 unavailable` -- a
 * real outage, not the retryable `temporarily_unavailable` a busy vault answers
 * (#3770) -- and stores nothing, and is recorded with `action: 'failed'`, so the
 * folder-import journey can fail one document of several and prove its retry
 * keeps the same identity.
 *
 * `POST /__lane/busy-uploads` makes this vault busy for the next `count`
 * uploads, whatever their digest (#3770): each is answered `503
 * temporarily_unavailable` with `Retry-After: retry_after_seconds` and stores
 * nothing, as Creek answers while a classify or link pass holds its
 * content-mutation lock, and is recorded with `action: 'busy'`. The count runs
 * down one per upload, so a journey can prove a run waited the vault out
 * rather than settling its documents as failed.
 *
 * `POST /__lane/lose-upload-reply` arms the opposite case for the upload whose
 * digest it names (#3229): that `POST /v1/uploads` is stored exactly as any
 * other -- the fragment is created or edited and the ledger records its real
 * action -- and only then is its reply spoiled, answered 200 with a body that
 * is not JSON (a proxy error page served as success). The ledger entry carries
 * `reply: 'unreadable'`, so a journey can prove the vault kept a document the
 * server could not confirm.
 *
 * `POST /__lane/refuse-next-classification` arms one shed admission (#3647): the
 * next `POST /v1/classifications` is answered `503 temporarily_unavailable` and
 * admits no job, and its ledger entry carries `refused: true`. Adepthood then
 * retries that admission off-request, which is how the stored-key journey drives
 * a background classification submit without stubbing anything in the server.
 *
 * `GET /v1/export` (contract 0.27, Creek-Vault#2033, #3579) is the owner's paged
 * export, and it is opt-in like classification: by default this vault predates
 * it. `POST /__lane/advertise-export` names `export` and lists 0.27, as a vault
 * on the merged image does; `POST /__lane/advertise-export-unserved` names
 * `export` but lists 0.26 at most, as a vault whose handshake overstated itself
 * does; `POST /__lane/withdraw-export` restores the default. While served, the
 * read answers two fixed, synthetic pages joined by a minted `next_cursor`: a
 * staged canary document whose base64 bytes match its own `sha256` and
 * `size_bytes`, and fragments including one `intimate` canary. Every item is
 * built over the published `export` success cell (read verbatim from the
 * vendored 0.27 bundle and checked key-for-key at startup), so a drifted
 * contract fails the lane at boot. `GET /__lane/export-pages` hands a journey
 * those same two pages, so it can prove the saved file is exactly what the
 * vault held without reading backend files.
 *
 * `GET /v1/pipeline/status` (contract 0.34, Creek-Vault#2124, #3775) is opt-in
 * the same way, because the deployed vaults predate it: by default neither of
 * its minors is listed and adepthood's dashboard reports the vault needs an
 * update. `POST /__lane/advertise-pipeline-status` lists 0.34 and 0.37 and
 * serves Creek's published success cell (read verbatim from the vendored slice
 * of the minor the call declares), with its one document re-addressed to every
 * upload this vault holds so a receipt can be matched to the folder it landed
 * in. A call declaring 0.37 (Creek-Vault#2147, #3795) also gets `totals`,
 * counted over those same uploads; one declaring 0.34 gets the 0.34 body, which
 * has no such key. `POST /__lane/withdraw-pipeline-status` restores the
 * default. A read declaring any other minor is a 409.
 *
 * The owner's own voice and the related threads (contracts 0.35/0.36,
 * Creek-Vault#2126/#2127, #3778) are opt-in the same way, because the deployed
 * vaults predate them: by default 0.36 is not listed and reflections and
 * letters answer as before. `POST /__lane/advertise-own-voice` lists 0.36;
 * a reflection or letter that then declares 0.36 is answered with `voice:
 * "owner"`, a letter with the `related_praxis`, `related_eddies` and
 * `related_threads` of Creek's vendored 0.36 `letters` success cell, and an
 * armed reflection (`relate-next-reflection`) adds the `related_threads` of the
 * 0.36 `reflections` cell beside its praxis and eddies. Unarmed, a 0.36
 * reflection omits every related key, as Creek does when nothing qualifies.
 * `GET /__lane/own-voice-pages` hands a journey those pages;
 * `POST /__lane/withdraw-own-voice` restores the default. A call declaring 0.36
 * to a vault not listing it is a 409.
 *
 * `GET /v1/praxis` and `GET /v1/praxis/{praxis_id}` (contract 0.49,
 * Creek-Vault#2184, #3908) are opt-in the same way: by default neither
 * `praxis` is advertised nor 0.49 listed, and Your Corpus shows no Praxis
 * list. `POST /__lane/advertise-praxis` names `praxis` and lists 0.49; the
 * listing then answers Creek's published `praxis` success cell (read verbatim
 * from the vendored 0.49 slice) -- one model-made Daily page and one
 * keyword-made Situational page -- with the model-made page's source
 * re-addressed to the newest journal entry this vault holds, as Creek names a
 * source by the external id the caller upserted it under. A page read answers
 * that page with a lane-sentinel markdown body; any other id is Creek's
 * published `403 privacy_refused` cell. A read declaring any other minor is a
 * 409. `POST /__lane/withdraw-praxis` restores the default.
 *
 * `POST /__lane/fail-corpus-reads` makes the pipeline status read and the praxis
 * reads answer `503 unavailable` while the handshake goes on answering -- a
 * vault that is there and cannot say what it holds (#4209) -- and
 * `POST /__lane/answer-corpus-reads` restores the default.
 *
 * `POST /v1/voice-profiles` (contract 0.45, model-judged from 0.50,
 * Creek-Vault#2153/#2161, #3816) is opt-in too: by default `voice-profiles` is
 * not advertised and 0.50 is not listed, so the server climbs no voice rung
 * and the dashboard has no Voice line. `POST /__lane/advertise-voice-profiles`
 * names it and lists 0.50; it is served only while the pipeline is. A submit
 * declaring 0.50 with no body is admitted as a durable job whose result is
 * Creek's vendored 0.50 voice cell, verbatim; any other minor is a 409 and a
 * body a 400. A writer key the submit carried lands on the `keyed` ledger by
 * digest. `POST /__lane/withdraw-voice-profiles` restores the default.
 *
 * `GET /v1/access-log` (contracts 0.53/0.54, Creek-Vault#2210/#2213, #3886) is
 * opt-in too: by default `access-log` is not advertised and neither minor is
 * listed. `POST /__lane/advertise-access-log` names it, lists 0.53 and 0.54,
 * and serves Creek's published `access-log` success cell (read verbatim from
 * the vendored 0.54 slice): four chained rows, the last under an operator
 * grant, paged by `after` and `limit`. `POST /__lane/rewrite-access-log` then
 * serves the same log with row 2 removed and every later row re-chained -- a
 * history rewritten after it was copied. A read declaring a minor below 0.53
 * is a 409. `POST /__lane/withdraw-access-log` restores the default.
 *
 * `POST /v1/completion-checks` (contract 0.66, Creek-Vault#2392, #4159) is
 * opt-in too: by default `completion-checks` is not advertised and 0.66 is not
 * listed, so a vault-bound writer's entry is not checked for habits. `POST
 * /__lane/advertise-completion-checks` names it and lists 0.66; a check then
 * answers Creek's published success cell (read verbatim from the vendored 0.66
 * slice), with its one hit re-addressed to the candidate counted in the cell's
 * own unit, or no hits when none is sent. A check declaring any other minor is
 * a 409. `POST /__lane/withdraw-completion-checks` restores the default.
 *
 * `POST /__lane/refuse-journal-ingest` makes every journal PUT answer `503
 * temporarily_unavailable` and store nothing (the ledger records it with action
 * `refused`) until `POST /__lane/accept-journal-ingest`; the vault-bound sort
 * journey uses it to leave writing the vault does not have (#3663).
 *
 * An upload's `if_exists` (contract 0.57, Creek-Vault#2308, #3869/#3992) is
 * opt-in the same way, because a loose file asking before it replaces would
 * change what every other journey's same-named re-send does: by default 0.57 is
 * not listed, and adepthood sends no `if_exists`. `POST
 * /__lane/advertise-upload-if-exists` lists 0.57; an upload that then declares
 * 0.57 may carry `if_exists`, and one saying `refuse` whose id already holds
 * different bytes is answered Creek's `409 document_exists`, storing nothing
 * (the ledger records it with action `exists`). Identical bytes are still
 * `unchanged`, as Creek answers them. `if_exists` under any other declaration
 * is a 422 `invalid_request`. `POST /__lane/withdraw-upload-if-exists` restores
 * the default.
 *
 * Bundles (contract 0.58, Creek-Vault#2309, #3884/#3993) are opt-in too,
 * because a folder run that can bundle sends its notes in one request rather
 * than one each, which would change what every other folder journey's ledger
 * shows: by default `upload-bundle` is not named and 0.58 is not listed, so
 * adepthood answers every bundle `capability_unsupported` without calling here
 * and the run goes one file per request. `POST /__lane/advertise-upload-bundle`
 * names it and lists 0.58; `POST /v1/upload-bundles` then opens the ZIP,
 * refuses it whole (`422 invalid_request`) unless its entries are exactly the
 * declared member paths, and files each member exactly as a lone upload of it
 * would be -- the same `fragments` ledger, keyed by the same external id, and
 * one `received` row per member at path `/v1/upload-bundles` with the
 * member's digest and its `bundle` sequence number. `POST
 * /__lane/defer-bundle-members` with `{count}` makes the next bundle answer
 * its last `count` members `deferred`, writing nothing of them, as Creek does
 * when a bundle's time budget runs out. `POST /__lane/withdraw-upload-bundle`
 * restores the default and disarms any deferral.
 *
 * Staged uploads (contract 0.59, Creek-Vault#2129, #4006/#4074) are opt-in as
 * well, because adepthood declares 0.59 on every single-file upload to a vault
 * that lists it: by default 0.59 is not listed. `POST
 * /__lane/advertise-upload-staged` lists it, and `POST
 * /__lane/hold-content-lock` stands in for a classify or link pass holding the
 * content lock. While it is held, an upload declaring 0.59 is kept as a queued
 * job and answered `202 staged` with its job id, writing nothing (the ledger
 * records it with action `staged` and its `jobId`); one declaring an earlier
 * minor is refused `503 temporarily_unavailable`. `GET /v1/jobs/{job_id}`
 * answers that job `queued` until `POST /__lane/release-content-lock` (a JSON
 * body, `{}` or `{failure_code}`) lets go: each queued job then ends `failed`
 * with the named 0.59 upload code, or, with none named, is filed exactly as a
 * lone upload of it would be and ends `succeeded` with its `UploadResponse`
 * (the ledger records the filing with method `FILE` at the job's path).
 * Both answers are held to the vendored 0.59 schemas. `POST
 * /__lane/withdraw-upload-staged` restores the default and lets go of the
 * lock.
 *
 * `GET /__lane/uploads` reports what actually arrived: every `/v1` request in
 * order, and the fragments the ledger holds. Requests are recorded by shape and
 * by a digest of the bytes, never by the bytes -- which is what lets a spec
 * prove both halves of the privacy guarantee at once. An intimate document adds
 * no request and its digest never appears; and because the personal one's does,
 * "nothing arrived" cannot be satisfied by a fake nobody ever reached.
 */

const READY_PREFIX = 'FAKE_VAULT_READY port=';
const LOOPBACK_HOST = '127.0.0.1';
/**
 * How long an idle keep-alive socket stays open. A journey's `fetch` (undici)
 * reuses idle connections, and a control sent on one that sat quiet through a
 * Python arrange raced Node's 5 s default closing it, failing as "other side
 * closed" (#3647's lane run). `tests/e2e/server.py` holds its own idle sockets
 * open for the same reason; teardown still drops every one of them first.
 */
const IDLE_KEEP_ALIVE_MS = 300_000;

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_INCOMPATIBLE_VERSION = 409;
/** Creek 0.57's `document_exists`: the same status, a different code. */
const HTTP_CONFLICT = 409;
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;
const HTTP_SERVICE_UNAVAILABLE = 503;
/** The production client makes one call plus two bounded idempotent retries. */
const ADEPTHOOD_DELETE_ATTEMPTS = 3;

/** The contract this vault serves, and the minor a caller must declare to use it. */
const CONTRACT_VERSION = '0.22.0';
const CONTRACT_MINOR = '0.22';
const READING_MINOR = '0.25';
/** The minor whose failed job names why (Creek contract 0.26, Creek-Vault#1877). */
const FAILURE_CODE_MINOR = '0.26';
/**
 * The minor Creek published each job failure code at: a poll declaring an
 * older minor is served `null` for that failure (Creek's `_served_failure_code`).
 * `busy` arrived in 0.29 (Creek-Vault#2090); this vault never lists 0.29.
 */
const FAILURE_CODE_SINCE_MINOR = new Map([
  ['request_key_rejected', FAILURE_CODE_MINOR],
  ['busy', '0.29'],
]);
let readingsAdvertised = false;
/** The minor of Creek's owner export (contract 0.27, Creek-Vault#2033, #3579). */
const EXPORT_MINOR = '0.27';
/** What a vault that names `export` but predates it lists at most. */
const PRE_EXPORT_MINOR = '0.26';
/**
 * How this vault answers for the owner export: `absent` (the default -- a vault
 * on an image before 0.27), `served` (names `export` and lists 0.27), or
 * `unserved` (names `export` but lists only 0.26, so it may not be asked).
 */
let exportMode = 'absent';
/** The control route that sets each {@link exportMode}. */
const EXPORT_CONTROLS = new Map([
  ['/__lane/advertise-export', 'served'],
  ['/__lane/advertise-export-unserved', 'unserved'],
  ['/__lane/withdraw-export', 'absent'],
]);
/** The minor of Creek's pipeline status read (contract 0.34, Creek-Vault#2124, #3775). */
const PIPELINE_STATUS_MINOR = '0.34';
/** The minor whose status answer carries whole-corpus `totals` (contract 0.37, #3795). */
const PIPELINE_TOTALS_MINOR = '0.37';
/**
 * Contract 0.40 (Creek-Vault#2182): `POST /v1/classifications` may name the
 * caller's own journal entries in `journal_external_ids`. Listed whenever the
 * pipeline is advertised, so a journal Finish's scoped pass (#3859) is served.
 */
const CLASSIFICATION_SCOPE_MINOR = '0.40';
/**
 * Contract 0.43 (Creek-Vault#2158): a classification's `praxis_marked` counts the
 * model's verdicts alone, so adepthood keeps it and the dashboard shows "Read
 * for praxis" (#3814). Listed whenever the pipeline is advertised: this vault's
 * passes are all the model's.
 */
const PRAXIS_BY_MODEL_MINOR = '0.43';
/** What every classification job here marked for praxis: its one fragment. */
const PRAXIS_MARKED = 1;
/** The most journal ids one scoped pass may name, as Creek publishes it. */
const MAX_SCOPED_JOURNAL_IDS = 100;
/** Whether this vault lists 0.34 and 0.37 and answers `GET /v1/pipeline/status`. */
let pipelineStatusServed = false;
/** The minor of Creek's owner voice and related threads (contracts 0.35/0.36, #3778). */
const OWN_VOICE_MINOR = '0.36';
/** Whether this vault lists 0.36 and answers its reflections and letters in the owner's voice. */
let ownVoiceServed = false;
/** The minor of Creek's praxis reads (contract 0.49, Creek-Vault#2184, #3908). */
const PRAXIS_MINOR = '0.49';
/** Whether this vault names `praxis`, lists 0.49 and answers `GET /v1/praxis`. */
let praxisServed = false;
/** Whether Your Corpus's two reads fail while the handshake still answers (#4209). */
let corpusReadsFail = false;
/** The minor whose voice pass is a model's judgment (contract 0.50, Creek-Vault#2161, #3816). */
const VOICE_PROFILES_MINOR = '0.50';
const VOICE_PROFILES_PATH = '/v1/voice-profiles';
/** Whether this vault names `voice-profiles`, lists 0.50 and answers `POST /v1/voice-profiles`. */
let voiceProfilesServed = false;
/** The minor that checks an entry for completed habits (contract 0.66, #4159). */
const COMPLETION_CHECKS_MINOR = '0.66';
const COMPLETION_CHECKS_PATH = '/v1/completion-checks';
/** The exact top-level fields of Creek's published `CompletionCheckRequest`. */
const COMPLETION_CHECK_FIELDS = ['candidates', 'content', 'tier'];
/** Whether this vault names `completion-checks`, lists 0.66 and answers a check. */
let completionChecksServed = false;
/** The minors of Creek's access log (contracts 0.53/0.54, #3886). */
const ACCESS_LOG_MINORS = ['0.53', '0.54'];
/** Whether this vault names `access-log`, lists 0.53/0.54 and serves its log; and how. */
let accessLogMode = 'absent';
/** The minor that published an upload's `if_exists` (contract 0.57, #3992). */
const UPLOAD_IF_EXISTS_MINOR = '0.57';
/** The two `if_exists` values Creek 0.57 publishes. */
const IF_EXISTS_VALUES = ['replace', 'refuse'];
/** Whether this vault lists 0.57 and honours an upload's `if_exists`. */
let uploadIfExistsServed = false;
/** The minor that published `POST /v1/upload-bundles` (contract 0.58, #3993). */
const UPLOAD_BUNDLE_MINOR = '0.58';
/** Whether this vault names `upload-bundle`, lists 0.58 and takes bundles. */
let uploadBundlesServed = false;
/** How many trailing members of the next bundle are deferred; zero by default. */
let bundleMembersToDefer = 0;
/** How many bundles have been filed, so the ledger can say which members went together. */
let bundlesFiled = 0;
/** Creek's `MAX_BUNDLE_MEMBERS`. */
const MAX_BUNDLE_MEMBERS = 500;
/** The request fields Creek's `UploadBundleRequest` publishes; `timestamp` is optional. */
const UPLOAD_BUNDLE_FIELDS = ['content_base64', 'members', 'tier', 'timestamp'];
const CONTRACT_HEADER = 'x-creek-contract-version';
const CEILING_HEADER = 'x-creek-tier-ceiling';

/**
 * Everything this vault says it can do.
 *
 * Eight default names; the separate classification journey opts into pipeline:
 * adepthood consults this list before every capability call, so a name added
 * here is a new class of traffic aimed at this process from journeys that have
 * nothing to do with seeding.
 */
const ADVERTISED_CAPABILITIES = [
  'capabilities',
  'upload',
  'journal-upsert',
  'journal-withdraw',
  'voice-drafts',
  'reflections',
  'letters',
  'agent-activity',
];

/** The only two tiers `/v1` can express; anything else is not a tier, it is a leak. */
const ADMITTED_TIERS = ['open', 'personal'];

/** Exactly the fields `UploadRequest` publishes; the shape forbids any other. */
const UPLOAD_REQUEST_FIELDS = ['filename', 'content_base64', 'external_id', 'timestamp', 'tier'];
const JOURNAL_REQUEST_FIELDS = ['content', 'timestamp', 'tier'];
const VOICE_DRAFT_REQUEST_FIELDS = ['content', 'tier'];
/** `ReflectionRequest` as adepthood sends it: inline content and a note budget, nothing else. */
const REFLECTION_REQUEST_FIELDS = ['content', 'max_notes'];
/** What this vault says about the writer's words; a lane sentinel, never real advice. */
const LANE_REFLECTION_NOTE = 'The lane vault reads this line back to you.';
/** `LetterRequest` as adepthood sends it: the entry, the note, and the tier -- no title. */
const LETTER_REQUEST_FIELDS = ['content', 'note', 'tier'];
const LETTER_NOTE_FIELDS = ['anchor_text', 'kind', 'note'];
/** The letter this vault writes; a lane sentinel, so no writer prose is ever held here. */
const LANE_LETTER = 'The lane vault wrote this letter back to you.';
/**
 * Creek's published `letters` care-escalation cell, verbatim from the vendored
 * bundle: the care guard's 200 answer *instead of* a letter. Adepthood drops
 * its prose at the adapter, so a journey can prove none of it is shown.
 */
const LETTER_CARE_ESCALATION = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        '../../backend/tests/fixtures/creek_v1/examples/letters/care-escalation.json',
        import.meta.url,
      ),
    ),
    'utf8',
  ),
);
/**
 * The related pages of Creek's published `reflections` success cell, verbatim
 * from the vendored bundle: one compiled praxis page and one eddy. A journey
 * arms them onto a single reflection with `POST /__lane/relate-next-reflection`.
 */
const REFLECTION_SUCCESS = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        '../../backend/tests/fixtures/creek_v1/examples/reflections/success.json',
        import.meta.url,
      ),
    ),
    'utf8',
  ),
);
const RELATED_PAGES = {
  related_eddies: REFLECTION_SUCCESS.related_eddies,
  related_praxis: REFLECTION_SUCCESS.related_praxis,
};
/** Read one `praxis` cell of Creek's vendored 0.49 slice (#3908), verbatim. */
function praxisCell(name) {
  return JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL(
          `../../backend/tests/fixtures/creek_praxis_v049/examples/praxis/${name}.json`,
          import.meta.url,
        ),
      ),
      'utf8',
    ),
  );
}
const PRAXIS_SUCCESS = praxisCell('success');
/**
 * Creek's vendored 0.50 voice result (#3816), verbatim: counts only -- 4
 * profiles, 37 register samples written, 2 stale ones removed.
 */
const VOICE_PROFILES_SUCCESS = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        '../../backend/tests/fixtures/creek_voice_profiles_v050/examples/voice-profiles/success.json',
        import.meta.url,
      ),
    ),
    'utf8',
  ),
);

/** Creek's published `access-log` success cell (0.54, #3886), verbatim. */
const ACCESS_LOG_SUCCESS = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        '../../backend/tests/fixtures/creek_access_log_v054/examples/access-log/success.json',
        import.meta.url,
      ),
    ),
    'utf8',
  ),
);
const PRAXIS_REFUSAL = praxisCell('refusal');
/** The body a page read answers; a lane sentinel, so no writer prose is ever held here. */
const LANE_PRAXIS_MARKDOWN =
  'The lane vault keeps this practice.\n\n- Sit for ten minutes\n- Before the phone\n';
/** Read one cell of Creek's vendored 0.36 slice (#3778), verbatim. */
function ownVoiceCell(name) {
  return JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL(
          `../../backend/tests/fixtures/creek_related_voice_v036/examples/${name}/success.json`,
          import.meta.url,
        ),
      ),
      'utf8',
    ),
  );
}
const OWN_VOICE_LETTER = ownVoiceCell('letters');
const OWN_VOICE_REFLECTION = ownVoiceCell('reflections');
/** What a 0.36 letter publishes beside itself: one praxis, one eddy, one thread. */
const LETTER_PAGES = {
  related_eddies: OWN_VOICE_LETTER.related_eddies,
  related_praxis: OWN_VOICE_LETTER.related_praxis,
  related_threads: OWN_VOICE_LETTER.related_threads,
};
/** The voice Creek's 0.36 cells name: the owner's own. */
const OWNER_VOICE = OWN_VOICE_LETTER.voice;
if (OWNER_VOICE !== 'owner' || OWN_VOICE_REFLECTION.voice !== 'owner') {
  throw new Error('the vendored 0.36 cells no longer name the owner voice');
}
/** What a reflection that recognised no compiled page publishes beside its notes. */
const NO_RELATED_PAGES = { related_eddies: [], related_praxis: [] };
/** One reflection a journey armed to carry {@link RELATED_PAGES}. */
let relatedPagesArmed = false;
/**
 * Creek's published `export` success cell, verbatim from the vendored 0.27
 * bundle. Its items are the shape every page item below is built over.
 */
const EXPORT_SUCCESS = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        '../../backend/tests/fixtures/creek_export_v027/examples/export/success.json',
        import.meta.url,
      ),
    ),
    'utf8',
  ),
);

/** Creek's published pipeline-status success cell, verbatim from one vendored slice. */
function publishedPipelineStatus(slice) {
  return JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL(
          `../../backend/tests/fixtures/${slice}/pipeline-status/success.json`,
          import.meta.url,
        ),
      ),
      'utf8',
    ),
  );
}

/**
 * The published success cell of each minor that serves the status read. Its
 * folders, job and document shape are what a call declaring that minor is
 * answered; only the 0.37 cell carries `totals`.
 */
const PIPELINE_STATUS_SUCCESS = new Map([
  [PIPELINE_STATUS_MINOR, publishedPipelineStatus('creek_pipeline_status_v034')],
  [PIPELINE_TOTALS_MINOR, publishedPipelineStatus('creek_pipeline_status_v037')],
]);

/** One item over a published cell's own keys: a key it lacks, or one more, refuses to boot. */
function shapedLike(cell, values) {
  const published = Object.keys(cell).sort().join();
  if (Object.keys(values).sort().join() !== published) {
    throw new Error(`a lane export item drifted from the published shape: ${published}`);
  }
  return { ...cell, ...values };
}

/** The minor that stages a busy upload (contract 0.59, Creek-Vault#2129, #4006/#4074). */
const UPLOAD_STAGED_MINOR = '0.59';
/** Whether this vault lists 0.59, so adepthood declares it on every single-file upload. */
let uploadStagedServed = false;
/**
 * Whether a classify or link pass holds this vault's content lock. While it
 * does, an upload declaring 0.59 is kept and answered `202 staged`, and one
 * declaring an earlier minor is refused `503 temporarily_unavailable`, as
 * Creek answers both. Set only by `POST /__lane/hold-content-lock`.
 */
let contentLockHeld = false;
/**
 * Each staged upload's job, by its id: what was sent (by digest, never the
 * bytes past filing), and how it ended once the lock was released.
 */
const uploadJobs = new Map();
/** The `JobFailureCode` members 0.59 published for a staged upload. */
const UPLOAD_JOB_FAILURE_CODES = [
  'privacy_refused',
  'document_exists',
  'unsupported_source',
  'invalid_request',
  'purged',
];
for (const code of UPLOAD_JOB_FAILURE_CODES)
  FAILURE_CODE_SINCE_MINOR.set(code, UPLOAD_STAGED_MINOR);

/** One vendored 0.59 schema, verbatim: what a staged answer and its job's status are held to. */
function stagedSchema(model) {
  return JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL(
          `../../backend/tests/fixtures/creek_upload_staged_v059/schemas/${model}.schema.json`,
          import.meta.url,
        ),
      ),
      'utf8',
    ),
  );
}

const STAGED_SCHEMA = stagedSchema('UploadStagedResponse');
const JOB_STATUS_SCHEMA = stagedSchema('JobStatusResponse');

/** The published `JobState` and `JobFailureCode` vocabularies. */
const JOB_STATES = JOB_STATUS_SCHEMA.$defs.JobState.enum;
const JOB_FAILURE_CODES = JOB_STATUS_SCHEMA.$defs.JobFailureCode.enum;
for (const code of UPLOAD_JOB_FAILURE_CODES) {
  if (!JOB_FAILURE_CODES.includes(code)) {
    throw new Error(`the vendored 0.59 JobFailureCode no longer names ${code}`);
  }
}

/**
 * `body`, once its keys are exactly within the schema's properties and hold
 * every required one; anything else is drift, and throws rather than serve it.
 */
function publishedAs(schema, model, body) {
  const allowed = Object.keys(schema.properties);
  const keys = Object.keys(body);
  const drifted =
    keys.some((key) => !allowed.includes(key)) ||
    schema.required.some((key) => !keys.includes(key));
  if (drifted) throw new Error(`a lane ${model} drifted from the vendored 0.59 schema`);
  return body;
}

/**
 * The staged canary document: synthetic bytes held only by this vault, never
 * sent to it by any journey, so finding them in an export proves the vault is
 * where they came from.
 */
const EXPORT_CANARY_BYTES = Buffer.from(
  'Lane canary document. Synthetic text this vault holds and nothing else does.\n',
  'utf8',
);
const EXPORT_CANARY_DOCUMENT_ID = 'adepthood-upload-lanecanary3579.md';
const EXPORT_DOCUMENT = shapedLike(EXPORT_SUCCESS.documents[0], {
  content_base64: EXPORT_CANARY_BYTES.toString('base64'),
  content_included: true,
  document_id: EXPORT_CANARY_DOCUMENT_ID,
  sha256: createHash('sha256').update(EXPORT_CANARY_BYTES).digest('hex'),
  size_bytes: EXPORT_CANARY_BYTES.length,
});

/** A fragment file as Creek stores it: frontmatter, then the synthetic body. */
function fragmentFile(fragmentId, tier, body) {
  return `---\ntype: fragment\nid: ${fragmentId}\nprivacy_tier: ${tier}\n---\n${body}\n`;
}

function exportFragment(fragmentId, tier, labels, body) {
  return shapedLike(EXPORT_SUCCESS.fragments[0], {
    content_included: true,
    document_id: labels.documentId,
    fragment_id: fragmentId,
    frequency: labels.frequency,
    markdown: fragmentFile(fragmentId, tier, body),
    phase: labels.phase,
    source_platform: labels.sourcePlatform,
    tier,
  });
}

/** The cursor page one mints for page two: `f-` and a SHA-256 order key, never a name. */
const EXPORT_SECOND_CURSOR = `f-${createHash('sha256').update('lane-export-page-2').digest('hex')}`;

/**
 * The two pages this vault's owner export answers: the canary document and the
 * fragment classified from it, then -- behind the cursor -- an Intimate canary
 * and an open fragment. Synthetic text only.
 */
const EXPORT_PAGES = [
  shapedLike(EXPORT_SUCCESS, {
    documents: [EXPORT_DOCUMENT],
    fragments: [
      exportFragment(
        'frag-lane-export-0001',
        'personal',
        {
          documentId: EXPORT_CANARY_DOCUMENT_ID,
          frequency: 'F3',
          phase: 'rising',
          sourcePlatform: 'document',
        },
        'Lane canary fragment, classified from the canary document.',
      ),
    ],
    next_cursor: EXPORT_SECOND_CURSOR,
    skipped: 0,
    status: 'ok',
  }),
  shapedLike(EXPORT_SUCCESS, {
    documents: [],
    fragments: [
      exportFragment(
        'frag-lane-export-0002',
        'intimate',
        { documentId: null, frequency: 'F7', phase: 'rising', sourcePlatform: 'journal' },
        'Lane intimate canary. Synthetic text only its owner may take back.',
      ),
      exportFragment(
        'frag-lane-export-0003',
        'open',
        { documentId: null, frequency: 'unclassified', phase: 'rising', sourcePlatform: 'journal' },
        'Lane open fragment on the second page.',
      ),
    ],
    next_cursor: null,
    skipped: 0,
    status: 'ok',
  }),
];
/** The query `ExportQuery` publishes, and nothing else. */
const EXPORT_QUERY_FIELDS = ['cursor', 'limit'];

/** Creek's content-free placeholder title for a Voice Draft stored without one. */
const VOICE_DRAFT_TITLE = 'Voice draft';

const ONTOLOGY_VERSION = 'aptitude-wavelength/2026-05-23';

/**
 * The audit log `GET /v1/agent-activity` projects, oldest first, as Creek's
 * chain is: each entry exactly `{consumer, tool, at, outcome}`.
 */
const auditLog = [];
/** One answer a journey armed to carry more than the four published fields. */
let activityLeakArmed = false;
/** The published bounds on `limit` (`AgentActivityQuery`), and its default. */
const ACTIVITY_MIN_LIMIT = 1;
const ACTIVITY_MAX_LIMIT = 200;
const ACTIVITY_DEFAULT_LIMIT = 50;
/** The only outcomes the closed enum names. */
const ACTIVITY_OUTCOMES = ['admitted', 'refused'];
/** What an off-schema answer smuggles: the shape of an argument summary. */
const LEAKED_PROSE = 'The lane vault leaked this sentence.';
const HTTP_UNPROCESSABLE = 422;
const HTTP_TOO_MANY_REQUESTS = 429;
/** The advisory wait Creek publishes with a capped model call (contract 0.21). */
const CAPPED_RETRY_AFTER_SECONDS = 60;
const MODEL_ANSWERS = ['served', 'down', 'capped', 'empty'];
/** How reflections and letters are answered; set by `POST /__lane/answer-model-calls`. */
let modelAnswer = 'served';

/** Creek's own published cell for a model-backed capability, verbatim. */
function publishedCell(capabilityName, cell) {
  return JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL(
          `../../backend/tests/fixtures/creek_v1/examples/${capabilityName}/${cell}.json`,
          import.meta.url,
        ),
      ),
      'utf8',
    ),
  );
}

/**
 * Answer a model-backed call the way {@link modelAnswer} says, unless it is
 * `served`, which leaves the ordinary answer to the caller. Records no prose.
 */
function answeredWithoutAModel(response, call, capabilityName) {
  const nothingToAdd = modelAnswer === 'empty';
  if (modelAnswer === 'served' || (nothingToAdd && capabilityName !== 'reflections')) return false;
  received.push({ method: 'POST', externalId: null, tier: null, ...call, action: modelAnswer });
  if (nothingToAdd) {
    send(response, HTTP_OK, publishedCell(capabilityName, 'empty'));
    return true;
  }
  if (modelAnswer === 'capped') {
    refuse(response, HTTP_TOO_MANY_REQUESTS, 'rate_limited', {
      'Retry-After': String(CAPPED_RETRY_AFTER_SECONDS),
    });
    return true;
  }
  const { code } = publishedCell(capabilityName, 'unavailable-service');
  refuse(response, HTTP_SERVICE_UNAVAILABLE, code);
  return true;
}

/** Every `/v1` request served, in arrival order, by shape and digest only. */
const received = [];

/** Fragments this vault holds, keyed by the consumer's own stable id. */
const fragments = new Map();

/**
 * Content digests whose next upload this vault refuses once, armed only by the
 * folder-import journey (#3557) so one named document fails while its siblings
 * land. A digest, never the bytes: the journey computes it from its own fixture.
 */
const uploadFailuresArmed = new Set();
/**
 * Content digests whose next upload this vault stores and then answers with
 * {@link UNREADABLE_REPLY}, armed only by the unconfirmed-upload journey (#3229).
 */
const uploadReplyLossesArmed = new Set();
/** A 2xx body adepthood cannot decode: what a proxy error page served as 200 looks like. */
const UNREADABLE_REPLY = '<html>proxy error page</html>';

/**
 * How many more uploads this vault refuses as busy, and the wait it names (#3770).
 * Zero by default; set only by `POST /__lane/busy-uploads`.
 */
let busyUploadsRemaining = 0;
let busyUploadRetryAfterSeconds = 1;
/** The most uploads one arming may refuse, so a mis-armed lane cannot wedge. */
const MAX_BUSY_UPLOADS = 100;
/** One deterministic transport fault, armed only by the withdrawal journey. */
let voiceDraftDeleteFailuresRemaining = 0;
/** Held until a journey releases it, so retained copies can be observed directly. */
let journalWithdrawalsHeld = false;
/**
 * While set, every journal PUT is answered 503 ``temporarily_unavailable`` and
 * stores nothing -- a vault shedding writes, seen from adepthood as a dropped
 * (DEGRADED) save. It is how a journey makes writing the vault does not have
 * through the public API, for the vault-bound sort to hand over (#3663).
 */
let journalIngestsRefused = false;
/** An authenticated journey can model a vault that lacks letters. */
let lettersHeld = false;
/** One letter request a journey armed to meet the vault's care guard instead. */
let letterEscalationArmed = false;
/**
 * A journey can model a managed vault (Creek-Vault ADR-0015, #3437): one that lists
 * the vendors whose writer key it will spend in `request_key_providers`. Off by
 * default, so every other journey sees a self-connected vault, which (since contract
 * 0.18) lists none and is never sent a key.
 */
let requestKeysAdvertised = false;
/** Classification traffic is enabled only by its own journey, never by default. */
let pipelineAdvertised = false;
/** Keep the job non-terminal until its journey has observed the journal reply. */
let pipelineJobsHeld = false;
/** Opaque handles and counts only; no request key survives the admitting call. */
const pipelineJobs = new Map();
/**
 * A journey can model a vendor that refuses the writer's key (#3595): this vault
 * then lists 0.26, and a keyed classification admitted meanwhile ends `failed`
 * -- with `failure_code` only for a poll that declares 0.26 or later, as Creek answers.
 */
let requestKeysRejected = false;
/** Handles whose keyed pass the vendor refused. Opaque ids only. */
const rejectedJobs = new Set();
/**
 * A journey can model Creek's managed rules floor (Creek-Vault#1982), which a
 * vault on a contract before Creek-Vault#2156 still answers with: an `llm`
 * classification admitted meanwhile finishes `complete: true` with
 * `method: 'rules'`. The server must refuse that answer (#3817): the run is
 * recorded failed for want of a model, never as a sort partly done.
 */
let classifyWithRules = false;
/**
 * A journey can model the model's own pass skipping some fragments (#3577): an
 * `llm` classification admitted meanwhile finishes `method: 'llm'` with
 * `complete: false`, which the server reads as a sort not yet finished.
 */
let classifyPartially = false;
/**
 * One classification admission a journey armed this vault to shed (#3647): the
 * next `POST /v1/classifications` is answered `503 temporarily_unavailable`, as
 * Creek's concurrency limits shed, and admits no job. The admission is not
 * stored, so adepthood's bounded detached retry submits it again after the
 * request that queued it has answered. Consumed by the one admission it refuses,
 * and cleared whenever the pipeline is switched, so it cannot reach another
 * journey.
 */
let classificationRefusalArmed = false;
/** The vendors a managed Creek vault spends a writer's own key for. */
const REQUEST_KEY_PROVIDERS = ['anthropic', 'openai'];
const PROVIDER_HEADER = 'x-creek-provider';
const PROVIDER_KEY_HEADER = 'x-creek-provider-key';
/**
 * Every request that carried a writer's key, by route, vendor and a digest of
 * the key -- never the key itself -- so a journey can prove which call the key
 * rode, and that it was exactly the writer's, without this process holding it.
 */
const keyed = [];

function requiredFile(name) {
  const path = process.env[name];
  if (!path) throw new Error(`${name} is unset`);
  const value = readFileSync(path, 'utf8').trim();
  if (!value) throw new Error(`${name} is empty`);
  return value;
}

const apiKey = requiredFile('FAKE_VAULT_API_KEY_FILE');

function send(response, status, payload) {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'X-Creek-Contract-Version': CONTRACT_MINOR,
  });
  response.end(JSON.stringify(payload));
}

function refuse(response, status, code, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'X-Creek-Contract-Version': CONTRACT_MINOR,
    ...headers,
  });
  response.end(JSON.stringify({ code, message: code, request_id: `req-lane-${received.length}` }));
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** A content-free fingerprint of the bytes, so a spec can trace them without holding them. */
function digestOf(contentBase64) {
  return createHash('sha256').update(String(contentBase64), 'utf8').digest('hex');
}

/** The minors the owner export adds to the handshake, by {@link exportMode}. */
function exportMinors() {
  if (exportMode === 'served') return [EXPORT_MINOR];
  return exportMode === 'unserved' ? [PRE_EXPORT_MINOR] : [];
}

function capabilities(response) {
  const minors = [CONTRACT_MINOR]
    .concat(readingsAdvertised ? [READING_MINOR] : [])
    .concat(requestKeysRejected ? [FAILURE_CODE_MINOR] : [])
    .concat(exportMinors())
    .concat(pipelineStatusServed ? [PIPELINE_STATUS_MINOR, PIPELINE_TOTALS_MINOR] : [])
    .concat(pipelineAdvertised ? [CLASSIFICATION_SCOPE_MINOR, PRAXIS_BY_MODEL_MINOR] : [])
    .concat(ownVoiceServed ? [OWN_VOICE_MINOR] : [])
    .concat(praxisServed ? [PRAXIS_MINOR] : [])
    .concat(voiceProfilesServed ? [VOICE_PROFILES_MINOR] : [])
    .concat(completionChecksServed ? [COMPLETION_CHECKS_MINOR] : [])
    .concat(accessLogMode === 'absent' ? [] : ACCESS_LOG_MINORS)
    .concat(uploadIfExistsServed ? [UPLOAD_IF_EXISTS_MINOR] : [])
    .concat(uploadBundlesServed ? [UPLOAD_BUNDLE_MINOR] : [])
    .concat(uploadStagedServed ? [UPLOAD_STAGED_MINOR] : []);
  send(response, HTTP_OK, {
    capabilities: ADVERTISED_CAPABILITIES.filter((name) => !lettersHeld || name !== 'letters')
      .concat(pipelineAdvertised ? ['pipeline'] : [])
      .concat(readingsAdvertised ? ['reading-recommendations'] : [])
      .concat(exportMode === 'absent' ? [] : ['export'])
      .concat(praxisServed ? ['praxis'] : [])
      .concat(voiceProfilesServed ? ['voice-profiles'] : [])
      .concat(completionChecksServed ? ['completion-checks'] : [])
      .concat(accessLogMode === 'absent' ? [] : ['access-log'])
      .concat(uploadBundlesServed ? ['upload-bundle'] : []),
    contract_minor: readingsAdvertised ? READING_MINOR : CONTRACT_MINOR,
    contract_version: readingsAdvertised ? '0.25.0' : CONTRACT_VERSION,
    ...(readingsAdvertised ? { keyless_inference: true } : {}),
    ontology_version: ONTOLOGY_VERSION,
    request_key_providers: requestKeysAdvertised ? REQUEST_KEY_PROVIDERS : [],
    status: 'ok',
    supported_contract_minors: [...new Set(minors)],
    tier_model: { ceilings: ADMITTED_TIERS, default: 'open', intimate_never_egresses: true },
    vault: { available: true },
  });
}

/** Whether the body is exactly the published shape, and nothing adepthood invented. */
function malformed(body, fields) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return true;
  const keys = Object.keys(body).sort();
  if (keys.join() !== [...fields].sort().join()) return true;
  return !ADMITTED_TIERS.includes(body.tier);
}

/** Record the write and say what it did: a new fragment, an edit, or nothing at all. */
function store(kind, externalId, digest) {
  const key = `${kind}:${externalId}`;
  const held = fragments.get(key);
  if (held === undefined) {
    const fresh = {
      kind,
      externalId,
      fragmentId: `frag-lane-${fragments.size + 1}`,
      digest,
      writes: 1,
    };
    fragments.set(key, fresh);
    return { fragment: fresh, action: 'created' };
  }
  held.writes += 1;
  if (held.digest === digest) return { fragment: held, action: 'unchanged' };
  held.digest = digest;
  return { fragment: held, action: 'updated' };
}

/** The extension of a loose conversation export (Creek's `LOOSE_JSON_SUFFIX`). */
const LOOSE_JSON_SUFFIX = '.json';

/**
 * The keys one Discord message carries, in each schema Creek's ingestor reads
 * (`_DISCORD_MESSAGE_SIGNATURES`, creek/ingest/archive.py).
 */
const DISCORD_MESSAGE_SIGNATURES = [
  ['ID', 'Timestamp', 'Contents'],
  ['id', 'timestamp', 'content'],
];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Which export one parsed JSON document is, or null: Creek's
 * `detect_document_export_type` (creek/ingest/archive.py), restated. The three
 * shapes are disjoint, so the order decides nothing.
 */
function looseExportType(document) {
  if (Array.isArray(document)) {
    const first = document[0];
    if (!isRecord(first)) return null;
    if ('mapping' in first) return 'chatgpt';
    return DISCORD_MESSAGE_SIGNATURES.some((keys) => keys.every((key) => key in first))
      ? 'discord'
      : null;
  }
  if (!isRecord(document)) return null;
  if ('conversations' in document) return 'claude';
  return 'messages' in document && ('conversation_id' in document || 'uuid' in document)
    ? 'claude'
    : null;
}

/** Whether a recognised export holds nothing Creek could make a fragment from. */
function isEmptyExport(document) {
  if (Array.isArray(document)) return false;
  const held = document.conversations ?? document.messages;
  return Array.isArray(held) && held.length === 0;
}

/**
 * What this vault does with an upload named `filename`: `{ sourceType }` when it
 * ingests it, or null when it answers `415 unsupported_source`. Only a `.json`
 * is ever refused here; every other name is ingested as before.
 */
function uploadRouting(filename, contentBase64) {
  if (!String(filename).toLowerCase().endsWith(LOOSE_JSON_SUFFIX))
    return { sourceType: 'markdown' };
  let document;
  try {
    document = JSON.parse(Buffer.from(contentBase64, 'base64').toString('utf8'));
  } catch {
    return null;
  }
  const sourceType = looseExportType(document);
  return sourceType === null || isEmptyExport(document) ? null : { sourceType };
}

/** Whether an upload declares a minor this vault answers uploads under. */
function declaresUploadMinor(declared) {
  return (
    declared === CONTRACT_MINOR ||
    (uploadIfExistsServed && declared === UPLOAD_IF_EXISTS_MINOR) ||
    (uploadStagedServed && declared === UPLOAD_STAGED_MINOR)
  );
}

/** Whether a declaration may carry `if_exists`: 0.57, or 0.59, which serves every 0.57 field. */
function declaresIfExists(declared) {
  return declared === UPLOAD_IF_EXISTS_MINOR || declared === UPLOAD_STAGED_MINOR;
}

/**
 * The upload body without its `if_exists`, and that value; or null when the
 * field is there but this declaration may not carry it, or names no published
 * value -- Creek's 422 `invalid_request` either way.
 */
function splitIfExists(body, declared) {
  if (body === null || typeof body !== 'object' || !('if_exists' in body)) {
    return { body, ifExists: null };
  }
  const { if_exists: ifExists, ...rest } = body;
  if (!declaresIfExists(declared) || !IF_EXISTS_VALUES.includes(ifExists)) return null;
  return { body: rest, ifExists };
}

/** Whether a refusing upload names an id that holds different bytes (Creek 0.57). */
function refusesExisting(ifExists, externalId, digest) {
  if (ifExists !== 'refuse') return false;
  const held = fragments.get(`upload:${externalId}`);
  return held !== undefined && held.digest !== digest;
}

async function uploads(request, response) {
  const declared = request.headers[CONTRACT_HEADER];
  if (!declaresUploadMinor(declared)) {
    refuse(response, HTTP_INCOMPATIBLE_VERSION, 'incompatible_version');
    return;
  }
  const split = splitIfExists(await readJson(request), declared);
  if (split === null) {
    refuse(response, HTTP_UNPROCESSABLE, 'invalid_request');
    return;
  }
  const { body, ifExists } = split;
  if (
    malformed(body, UPLOAD_REQUEST_FIELDS) ||
    typeof body.external_id !== 'string' ||
    body.external_id === '' ||
    typeof body.content_base64 !== 'string' ||
    body.content_base64 === ''
  ) {
    refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
    return;
  }
  const digest = digestOf(body.content_base64);
  if (contentLockHeld) {
    stageUpload(request, response, { body, ifExists, digest, declared });
    return;
  }
  if (busyUploadsRemaining > 0) {
    busyUploadsRemaining -= 1;
    received.push({
      method: 'POST',
      path: '/v1/uploads',
      externalId: body.external_id,
      tier: body.tier,
      ceiling: request.headers[CEILING_HEADER] ?? null,
      digest,
      action: 'busy',
    });
    refuse(response, HTTP_SERVICE_UNAVAILABLE, 'temporarily_unavailable', {
      'Retry-After': String(busyUploadRetryAfterSeconds),
    });
    return;
  }
  if (uploadFailuresArmed.delete(digest)) {
    // Recorded as an attempt that stored nothing, so a journey can prove the
    // retry that follows addressed this same external id.
    received.push({
      method: 'POST',
      path: '/v1/uploads',
      externalId: body.external_id,
      tier: body.tier,
      ceiling: request.headers[CEILING_HEADER] ?? null,
      digest,
      action: 'failed',
    });
    // `unavailable`, not `temporarily_unavailable`: that one is a busy vault,
    // which adepthood waits out rather than settling (#3770).
    refuse(response, HTTP_SERVICE_UNAVAILABLE, 'unavailable');
    return;
  }
  const routing = uploadRouting(body.filename, body.content_base64);
  if (routing === null) {
    // Refused for what it holds, above any write: nothing is stored.
    received.push({
      method: 'POST',
      path: '/v1/uploads',
      externalId: body.external_id,
      tier: body.tier,
      ceiling: request.headers[CEILING_HEADER] ?? null,
      digest,
      action: 'refused',
    });
    refuse(response, HTTP_UNSUPPORTED_MEDIA_TYPE, 'unsupported_source');
    return;
  }
  if (refusesExisting(ifExists, body.external_id, digest)) {
    // Asked not to replace a different document: nothing is written.
    received.push({
      method: 'POST',
      path: '/v1/uploads',
      externalId: body.external_id,
      tier: body.tier,
      ceiling: request.headers[CEILING_HEADER] ?? null,
      digest,
      action: 'exists',
    });
    refuse(response, HTTP_CONFLICT, 'document_exists');
    return;
  }
  const { fragment, action } = store('upload', body.external_id, digest);
  // Committed above, before the reply is chosen: the order a real vault has
  // no way to undo once its answer is lost on the way back.
  const replyLost = uploadReplyLossesArmed.delete(digest);
  received.push({
    method: 'POST',
    path: '/v1/uploads',
    externalId: body.external_id,
    tier: body.tier,
    ceiling: request.headers[CEILING_HEADER] ?? null,
    digest,
    action,
    ...(replyLost ? { reply: 'unreadable' } : {}),
  });
  if (replyLost) {
    response.writeHead(HTTP_OK, { 'Content-Type': 'text/html' });
    response.end(UNREADABLE_REPLY);
    return;
  }
  send(response, HTTP_OK, uploadAnswer(body, fragment, action, routing.sourceType));
}

/** The `UploadResponse` a filed document answers, synchronously or as its job's result. */
function uploadAnswer(body, fragment, action, sourceType) {
  return {
    action,
    affected_fragment_ids: [fragment.fragmentId],
    external_id: body.external_id,
    fragment_id: fragment.fragmentId,
    source_type: sourceType,
    status: 'ok',
    tier_ceiling: body.tier,
  };
}

/**
 * An upload that met the held content lock (Creek 0.59): kept as a queued job
 * and answered `202 staged`, writing nothing yet. A caller declaring an earlier
 * minor is refused busy instead, as Creek refuses it.
 */
function stageUpload(request, response, { body, ifExists, digest, declared }) {
  const entry = {
    method: 'POST',
    path: '/v1/uploads',
    externalId: body.external_id,
    tier: body.tier,
    ceiling: request.headers[CEILING_HEADER] ?? null,
    digest,
    declared,
  };
  if (declared !== UPLOAD_STAGED_MINOR) {
    received.push({ ...entry, action: 'busy' });
    refuse(response, HTTP_SERVICE_UNAVAILABLE, 'temporarily_unavailable');
    return;
  }
  const jobId = randomUUID();
  uploadJobs.set(jobId, {
    body,
    ifExists,
    digest,
    status: { status: 'ok', job_id: jobId, state: 'queued' },
  });
  received.push({ ...entry, action: 'staged', jobId });
  const staged = {
    status: 'staged',
    tier_ceiling: entry.ceiling ?? body.tier,
    external_id: body.external_id,
    job_id: jobId,
  };
  send(response, HTTP_ACCEPTED, publishedAs(STAGED_SCHEMA, 'UploadStagedResponse', staged));
}

/**
 * How one queued job ends once the lock lets go: `failureCode` when the lane
 * named one, else filed exactly as a lone upload of it would be -- refused for
 * its type or for a different document under its id, or stored.
 */
function fileStagedUpload(jobId, job, failureCode) {
  const { body, ifExists, digest } = job;
  const ended = (state, extra) => ({ status: 'ok', job_id: jobId, state, ...extra });
  const failed = (code) => ended('failed', { result: null, failure_code: code });
  const routing = uploadRouting(body.filename, body.content_base64);
  let status;
  let action;
  if (failureCode !== null) [status, action] = [failed(failureCode), 'failed'];
  else if (routing === null) [status, action] = [failed('unsupported_source'), 'refused'];
  else if (refusesExisting(ifExists, body.external_id, digest)) {
    [status, action] = [failed('document_exists'), 'exists'];
  } else {
    const filed = store('upload', body.external_id, digest);
    action = filed.action;
    status = ended('succeeded', {
      result: uploadAnswer(body, filed.fragment, filed.action, routing.sourceType),
      failure_code: null,
    });
  }
  received.push({
    method: 'FILE',
    path: `/v1/jobs/${jobId}`,
    externalId: body.external_id,
    tier: body.tier,
    digest,
    action,
    jobId,
  });
  // Only the digest is kept past filing: the bytes go with the job's end.
  uploadJobs.set(jobId, { digest, status });
}

/** Let go of the content lock: every queued job ends, failed with `failureCode` when named. */
function releaseContentLock(failureCode) {
  contentLockHeld = false;
  for (const [jobId, job] of uploadJobs) {
    if (job.status.state === 'queued') fileStagedUpload(jobId, job, failureCode);
  }
}

/**
 * `GET /v1/jobs/{job_id}` for a staged upload: its status as Creek serves it
 * to the declared minor (a 0.59 upload code is `null` below 0.59). False for
 * a job this vault never staged, which is left to the pipeline's jobs.
 */
function uploadJobRead(request, response, pathname) {
  if (request.method !== 'GET' || !pathname.startsWith('/v1/jobs/')) return false;
  const jobId = pathname.slice('/v1/jobs/'.length);
  const job = uploadJobs.get(jobId);
  if (job === undefined) return false;
  const declared = request.headers[CONTRACT_HEADER] ?? null;
  received.push({ method: 'GET', path: pathname, externalId: null, tier: null, declared });
  const { failure_code: code, ...rest } = job.status;
  const status =
    code === undefined || code === null
      ? job.status
      : { ...rest, ...servedFailureCode(declared, code) };
  if (!JOB_STATES.includes(status.state)) throw new Error('a lane upload job left JobState');
  send(response, HTTP_OK, publishedAs(JOB_STATUS_SCHEMA, 'JobStatusResponse', status));
  return true;
}

/** ZIP record signatures and layout, as the device's own writer lays them out. */
const ZIP_END_SIGNATURE = 0x06054b50;
const ZIP_ENTRY_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP_END_BYTES = 22;
const ZIP_ENTRY_BYTES = 46;
const ZIP_LOCAL_BYTES = 30;
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;

/**
 * Every file entry of a plain ZIP (no zip64, no comment), as `{ path, bytes }`
 * in directory order; null for anything that is not one. Enough of the format
 * to open what adepthood's device writes, which is all this vault is sent.
 */
function zipEntries(archive) {
  const end = archive.length - ZIP_END_BYTES;
  if (end < 0 || archive.readUInt32LE(end) !== ZIP_END_SIGNATURE) return null;
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    if (archive.readUInt32LE(at) !== ZIP_ENTRY_SIGNATURE) return null;
    const method = archive.readUInt16LE(at + 10);
    const compressed = archive.readUInt32LE(at + 20);
    const nameLength = archive.readUInt16LE(at + 28);
    const extraLength = archive.readUInt16LE(at + 30);
    const commentLength = archive.readUInt16LE(at + 32);
    const local = archive.readUInt32LE(at + 42);
    const path = archive
      .subarray(at + ZIP_ENTRY_BYTES, at + ZIP_ENTRY_BYTES + nameLength)
      .toString('utf8');
    if (archive.readUInt32LE(local) !== ZIP_LOCAL_SIGNATURE) return null;
    const dataAt =
      local + ZIP_LOCAL_BYTES + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = archive.subarray(dataAt, dataAt + compressed);
    if (method !== ZIP_METHOD_STORED && method !== ZIP_METHOD_DEFLATE) return null;
    entries.push({ path, bytes: method === ZIP_METHOD_DEFLATE ? inflateRawSync(data) : data });
    at += ZIP_ENTRY_BYTES + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Whether a bundle body is the published shape: its fields, its tier, distinct members. */
function malformedBundle(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return true;
  if (Object.keys(body).some((key) => !UPLOAD_BUNDLE_FIELDS.includes(key))) return true;
  if (!ADMITTED_TIERS.includes(body.tier) || typeof body.content_base64 !== 'string') return true;
  const { members } = body;
  if (!Array.isArray(members) || members.length < 1 || members.length > MAX_BUNDLE_MEMBERS) {
    return true;
  }
  const wellFormed = members.every(
    (member) =>
      isRecord(member) &&
      Object.keys(member).sort().join() === 'external_id,path' &&
      typeof member.path === 'string' &&
      typeof member.external_id === 'string' &&
      member.external_id !== '',
  );
  if (!wellFormed) return true;
  const paths = new Set(members.map((member) => member.path));
  const ids = new Set(members.map((member) => member.external_id));
  return paths.size !== members.length || ids.size !== members.length;
}

/** The ZIP's entries by path when they are exactly the declared members; null otherwise. */
function declaredEntries(body) {
  let entries;
  try {
    entries = zipEntries(Buffer.from(body.content_base64, 'base64'));
  } catch {
    return null;
  }
  if (entries === null || entries.length !== body.members.length) return null;
  const byPath = new Map(entries.map((entry) => [entry.path, entry.bytes]));
  if (byPath.size !== entries.length) return null;
  return body.members.every((member) => byPath.has(member.path)) ? byPath : null;
}

/** File one member exactly as a lone upload of it would be, and answer its row. */
function fileBundleMember(member, bytes, deferred, context) {
  const contentBase64 = bytes.toString('base64');
  const digest = digestOf(contentBase64);
  const row = { path: member.path, external_id: member.external_id };
  const record = (action) =>
    received.push({
      method: 'POST',
      path: '/v1/upload-bundles',
      externalId: member.external_id,
      tier: context.tier,
      ceiling: context.ceiling,
      digest,
      action,
      bundle: context.bundle,
    });
  if (deferred) {
    record('deferred');
    return { ...row, outcome: 'deferred' };
  }
  const filename = member.path.slice(member.path.lastIndexOf('/') + 1);
  if (uploadRouting(filename, contentBase64) === null) {
    record('refused');
    return { ...row, outcome: 'refused', code: 'unsupported_source' };
  }
  const { fragment, action } = store('upload', member.external_id, digest);
  record(action);
  return {
    ...row,
    outcome: action,
    fragment_id: fragment.fragmentId,
    affected_fragment_ids: [fragment.fragmentId],
  };
}

async function uploadBundles(request, response) {
  if (!uploadBundlesServed) {
    request.resume();
    refuse(response, HTTP_NOT_FOUND, 'invalid_request');
    return;
  }
  if (request.headers[CONTRACT_HEADER] !== UPLOAD_BUNDLE_MINOR) {
    request.resume();
    refuse(response, HTTP_INCOMPATIBLE_VERSION, 'incompatible_version');
    return;
  }
  const body = await readJson(request);
  const entries = malformedBundle(body) ? null : declaredEntries(body);
  if (entries === null) {
    refuse(response, HTTP_UNPROCESSABLE, 'invalid_request');
    return;
  }
  bundlesFiled += 1;
  const deferFrom = body.members.length - Math.min(bundleMembersToDefer, body.members.length);
  bundleMembersToDefer = 0;
  const context = {
    tier: body.tier,
    ceiling: request.headers[CEILING_HEADER] ?? null,
    bundle: bundlesFiled,
  };
  const members = body.members.map((member, index) =>
    fileBundleMember(member, entries.get(member.path), index >= deferFrom, context),
  );
  send(response, HTTP_OK, { members, status: 'ok', tier_ceiling: body.tier });
}

function hasContract(request, response) {
  if (request.headers[CONTRACT_HEADER] === CONTRACT_MINOR) return true;
  request.resume();
  refuse(response, HTTP_INCOMPATIBLE_VERSION, 'incompatible_version');
  return false;
}

/**
 * The minor a reflection or letter declared, when this vault serves it: the
 * pin, or 0.36 while {@link ownVoiceServed}. Anything else is refused 409.
 */
function generationMinor(request, response) {
  const declared = request.headers[CONTRACT_HEADER];
  if (declared === CONTRACT_MINOR) return declared;
  if (ownVoiceServed && declared === OWN_VOICE_MINOR) return declared;
  request.resume();
  refuse(response, HTTP_INCOMPATIBLE_VERSION, 'incompatible_version');
  return null;
}

/** Store the journal body addressed by Adepthood's stable local entry id. */
async function journalUpsert(request, response, externalId) {
  if (!hasContract(request, response)) return;
  const body = await readJson(request);
  if (
    malformed(body, JOURNAL_REQUEST_FIELDS) ||
    typeof body.content !== 'string' ||
    body.content.trim() === ''
  ) {
    refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
    return;
  }
  if (journalIngestsRefused) {
    received.push({
      method: 'PUT',
      path: `/v1/journal-entries/${externalId}`,
      externalId,
      tier: body.tier,
      ceiling: request.headers[CEILING_HEADER] ?? null,
      action: 'refused',
    });
    refuse(response, HTTP_SERVICE_UNAVAILABLE, 'temporarily_unavailable');
    return;
  }
  const digest = createHash('sha256').update(body.content, 'utf8').digest('hex');
  const { fragment, action } = store('journal', externalId, digest);
  received.push({
    method: 'PUT',
    path: `/v1/journal-entries/${externalId}`,
    externalId,
    tier: body.tier,
    ceiling: request.headers[CEILING_HEADER] ?? null,
    digest,
    action,
  });
  send(response, HTTP_OK, {
    action,
    external_id: externalId,
    fragment_id: fragment.fragmentId,
    status: 'ok',
    tier: body.tier,
    tier_ceiling: request.headers[CEILING_HEADER] ?? null,
  });
}

/** Delete a journal replica by identity and reveal nothing about prior existence. */
function journalWithdraw(request, response, externalId) {
  if (!hasContract(request, response)) return;
  request.resume();
  if (journalWithdrawalsHeld) {
    received.push({
      method: 'DELETE',
      path: `/v1/journal-entries/${externalId}`,
      externalId,
      action: 'unconfirmed',
    });
    refuse(response, HTTP_SERVICE_UNAVAILABLE, 'temporarily_unavailable');
    return;
  }
  fragments.delete(`journal:${externalId}`);
  received.push({
    method: 'DELETE',
    path: `/v1/journal-entries/${externalId}`,
    externalId,
    tier: null,
    ceiling: request.headers[CEILING_HEADER] ?? null,
    action: 'withdrawn',
  });
  send(response, HTTP_OK, {
    action: 'withdrawn',
    status: 'ok',
    tier_ceiling: request.headers[CEILING_HEADER] ?? null,
  });
}

/** Store a zero-weight AI draft under the opaque id Adepthood supplies. */
async function voiceDraftUpsert(request, response, externalId) {
  if (!hasContract(request, response)) return;
  const body = await readJson(request);
  if (
    malformed(body, VOICE_DRAFT_REQUEST_FIELDS) ||
    typeof body.content !== 'string' ||
    body.content.trim() === ''
  ) {
    refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
    return;
  }
  const digest = createHash('sha256').update(body.content, 'utf8').digest('hex');
  const { fragment, action } = store('voice-draft', externalId, digest);
  received.push({
    method: 'PUT',
    path: `/v1/voice-drafts/${externalId}`,
    externalId,
    tier: body.tier,
    ceiling: request.headers[CEILING_HEADER] ?? null,
    digest,
    action,
  });
  send(response, HTTP_OK, {
    action,
    attribution: { author: 'ai', author_slug: 'ai-as-user', voice_weight: 0 },
    external_id: externalId,
    fragment_id: fragment.fragmentId,
    status: 'ok',
    tier: body.tier,
    tier_ceiling: request.headers[CEILING_HEADER] ?? null,
  });
}

/** Retract a Voice Draft, with one test-controlled outage before confirmation. */
function voiceDraftDelete(request, response, externalId) {
  if (!hasContract(request, response)) return;
  request.resume();
  received.push({
    method: 'DELETE',
    path: `/v1/voice-drafts/${externalId}`,
    externalId,
    tier: null,
    ceiling: request.headers[CEILING_HEADER] ?? null,
    action: voiceDraftDeleteFailuresRemaining > 0 ? 'failed' : 'deleted',
  });
  if (voiceDraftDeleteFailuresRemaining > 0) {
    voiceDraftDeleteFailuresRemaining -= 1;
    refuse(response, HTTP_SERVICE_UNAVAILABLE, 'service_unavailable');
    return;
  }
  fragments.delete(`voice-draft:${externalId}`);
  send(response, HTTP_OK, {
    action: 'deleted',
    external_id: externalId,
    status: 'ok',
    tier_ceiling: request.headers[CEILING_HEADER] ?? null,
  });
}

/** Whether a letter request's note is exactly the published `LetterNote` shape. */
function malformedNote(note) {
  if (note === null || typeof note !== 'object' || Array.isArray(note)) return true;
  if (Object.keys(note).sort().join() !== LETTER_NOTE_FIELDS.join()) return true;
  return [note.anchor_text, note.note].some(
    (field) => typeof field !== 'string' || field.trim() === '',
  );
}

/**
 * Write a margin note's letter and keep it as a Voice Draft at the caller's id.
 *
 * First writer wins, as Creek's store does: a repeat at an id that already holds
 * a draft is `unchanged` and returns what is stored. The letter is this lane's
 * own sentinel, so the ledger still holds a digest of the entry and nothing of
 * its prose.
 */
async function writeLetter(request, response, externalId) {
  const declared = generationMinor(request, response);
  if (declared === null) return;
  const ownVoice = declared === OWN_VOICE_MINOR;
  const body = await readJson(request);
  const ceiling = request.headers[CEILING_HEADER] ?? null;
  if (
    malformed(body, LETTER_REQUEST_FIELDS) ||
    malformedNote(body.note) ||
    typeof body.content !== 'string' ||
    body.content.trim() === '' ||
    ceiling !== body.tier
  ) {
    refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
    return;
  }
  const call = { path: `/v1/letters/${externalId}`, externalId, ceiling };
  if (answeredWithoutAModel(response, call, 'letters')) return;
  if (letterEscalationArmed) {
    letterEscalationArmed = false;
    received.push({
      method: 'POST',
      path: `/v1/letters/${externalId}`,
      externalId,
      tier: body.tier,
      ceiling,
      digest: createHash('sha256').update(body.content, 'utf8').digest('hex'),
      action: 'escalated',
    });
    send(response, HTTP_OK, { ...LETTER_CARE_ESCALATION, tier_ceiling: ceiling });
    return;
  }
  const held = fragments.get(`voice-draft:${externalId}`);
  const { fragment, action } =
    held === undefined
      ? store('voice-draft', externalId, digestOf(LANE_LETTER))
      : { fragment: held, action: 'unchanged' };
  received.push({
    method: 'POST',
    path: `/v1/letters/${externalId}`,
    externalId,
    tier: body.tier,
    ceiling,
    digest: createHash('sha256').update(body.content, 'utf8').digest('hex'),
    action,
    declared,
  });
  send(response, HTTP_OK, {
    action,
    ...(ownVoice ? { ...LETTER_PAGES, voice: OWNER_VOICE } : {}),
    attribution: { author: 'ai', author_slug: 'ai-as-user', voice_weight: 0 },
    external_id: externalId,
    fragment_id: fragment.fragmentId,
    letter: LANE_LETTER,
    status: 'ok',
    tier: body.tier,
    tier_ceiling: ceiling,
    title: VOICE_DRAFT_TITLE,
    // A re-read letter called no model, so it names no route (Creek's own cell).
    ...(action === 'unchanged' ? {} : { inference_source: answeringRoute(request) }),
  });
}

/**
 * The route a model-backed answer names in `inference_source` (contract 0.19):
 * `request_key:<vendor>` when this vault spent a writer key it advertises,
 * otherwise its own local model. Adepthood bills on this receipt (#3483).
 */
function answeringRoute(request) {
  const provider = request.headers[PROVIDER_HEADER];
  const keyed =
    requestKeysAdvertised &&
    REQUEST_KEY_PROVIDERS.includes(provider) &&
    typeof request.headers[PROVIDER_KEY_HEADER] === 'string';
  return keyed ? `request_key:${provider}` : 'local';
}

/**
 * The writer's own first sentence, verbatim, so the note anchors for real.
 *
 * A note whose quote is not in the body is dropped by adepthood's anchor check,
 * and a reflection with no surviving note is a zero-note pass -- so quoting the
 * body is what lets this vault produce the margin note the journey expands.
 */
function firstSentence(content) {
  const sentence = content.trim().split(/(?<=[.!?])\s/u)[0] ?? '';
  return sentence.replace(/[.!?]+$/u, '');
}

/** Answer a reflection with one note quoting the writer, recording only a digest. */
async function reflect(request, response) {
  const declared = generationMinor(request, response);
  if (declared === null) return;
  const ownVoice = declared === OWN_VOICE_MINOR;
  const body = await readJson(request);
  const keys = body !== null && typeof body === 'object' ? Object.keys(body).sort() : [];
  const ceiling = request.headers[CEILING_HEADER] ?? null;
  if (
    keys.join() !== [...REFLECTION_REQUEST_FIELDS].sort().join() ||
    typeof body.content !== 'string' ||
    body.content.trim() === '' ||
    !ADMITTED_TIERS.includes(ceiling)
  ) {
    refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
    return;
  }
  if (answeredWithoutAModel(response, { path: '/v1/reflections', ceiling }, 'reflections')) return;
  // Consumed by the reflection it was armed for, so it can never leak into
  // another journey's pass on the shared owner.
  const related = relatedPagesArmed;
  relatedPagesArmed = false;
  received.push({
    method: 'POST',
    path: '/v1/reflections',
    externalId: null,
    tier: null,
    ceiling,
    digest: createHash('sha256').update(body.content, 'utf8').digest('hex'),
    related,
    declared,
  });
  send(response, HTTP_OK, {
    essay: null,
    essay_grounded: false,
    inference_source: answeringRoute(request),
    notes: [{ kind: 'pattern', note: LANE_REFLECTION_NOTE, quote: firstSentence(body.content) }],
    ...reflectionPages(related, ownVoice),
    routed_tier: ceiling,
    status: 'ok',
    tier_ceiling: ceiling,
  });
}

/** Creek's published answer to a check that found one habit, verbatim. */
const COMPLETION_CHECK_CELL = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        '../../backend/tests/fixtures/creek_completion_checks_v066/examples/completion-checks/success.json',
        import.meta.url,
      ),
    ),
    'utf8',
  ),
);

/** Answer a completion check with the published cell, recording only a digest and a count. */
async function checkCompletions(request, response) {
  if (!completionChecksServed || request.headers[CONTRACT_HEADER] !== COMPLETION_CHECKS_MINOR) {
    request.resume();
    refuse(response, HTTP_INCOMPATIBLE_VERSION, 'incompatible_version');
    return;
  }
  const body = await readJson(request);
  if (
    malformed(body, COMPLETION_CHECK_FIELDS) ||
    typeof body.content !== 'string' ||
    !Array.isArray(body.candidates)
  ) {
    refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
    return;
  }
  received.push({
    method: 'POST',
    path: COMPLETION_CHECKS_PATH,
    externalId: null,
    tier: body.tier,
    ceiling: request.headers[CEILING_HEADER] ?? null,
    digest: createHash('sha256').update(body.content, 'utf8').digest('hex'),
    candidates: body.candidates.length,
  });
  const hits = COMPLETION_CHECK_CELL.hits.flatMap((hit) => {
    const counted = body.candidates.find((candidate) => candidate.unit === hit.unit);
    return counted === undefined ? [] : [{ ...hit, index: counted.index }];
  });
  send(response, HTTP_OK, {
    ...COMPLETION_CHECK_CELL,
    hits,
    inference_source: answeringRoute(request),
  });
}

/**
 * What a reflection publishes beside its notes. At the pin: the armed pages,
 * or empty arrays. At 0.36: the owner's voice, and -- only when armed -- the
 * pages with the 0.36 cell's thread; unarmed, every related key is omitted.
 */
function reflectionPages(related, ownVoice) {
  if (!ownVoice) return related ? RELATED_PAGES : NO_RELATED_PAGES;
  const pages = related
    ? { ...RELATED_PAGES, related_threads: OWN_VOICE_REFLECTION.related_threads }
    : {};
  return { ...pages, voice: OWNER_VOICE };
}

/** `limit` from a query admitting nothing else, or `null` when Creek would refuse it. */
function activityLimit(url) {
  const names = [...url.searchParams.keys()];
  if (names.some((name) => name !== 'limit') || names.length > 1) return null;
  const raw = url.searchParams.get('limit');
  if (raw === null) return ACTIVITY_DEFAULT_LIMIT;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < ACTIVITY_MIN_LIMIT) return null;
  return Math.min(limit, ACTIVITY_MAX_LIMIT);
}

/** Creek's content-free projection of this vault's audit log, newest first. */
function agentActivity(request, response, url) {
  if (!hasContract(request, response)) return;
  request.resume();
  const limit = activityLimit(url);
  if (limit === null) {
    refuse(response, HTTP_UNPROCESSABLE, 'invalid_request');
    return;
  }
  const rows = auditLog.slice(-limit).reverse();
  const answer = { status: 'ok', tier_ceiling: 'open', skipped: 0, rows };
  if (activityLeakArmed) {
    activityLeakArmed = false;
    send(response, HTTP_OK, {
      ...answer,
      note: LEAKED_PROSE,
      rows: rows.map((row) => ({ ...row, args_summary: { topic: LEAKED_PROSE } })),
    });
    return;
  }
  send(response, HTTP_OK, answer);
}

/** Append one call to the audit log, as the vault's MCP adapter would have. */
async function recordAgentCall(request, response) {
  const body = await readJson(request);
  if (
    typeof body?.consumer !== 'string' ||
    typeof body.tool !== 'string' ||
    !ACTIVITY_OUTCOMES.includes(body.outcome)
  ) {
    refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
    return;
  }
  const at = new Date();
  at.setMilliseconds(0);
  auditLog.push({
    consumer: body.consumer,
    tool: body.tool,
    at: at.toISOString().replace('.000Z', 'Z'),
    outcome: body.outcome,
  });
  send(response, HTTP_OK, { status: 'ok' });
}

/** A `"0.26"`-style minor as comparable integers, so `"0.3"` sorts below `"0.26"`. */
function minorParts(minor) {
  return minor.split('.').map(Number);
}

/** Whether the declared minor is at or above `since`, compared part by part. */
function declaresAtLeast(declared, since) {
  if (declared === null) return false;
  const [have, need] = [minorParts(declared), minorParts(since)];
  for (let index = 0; index < need.length; index += 1) {
    const difference = (have[index] ?? 0) - need[index];
    if (difference !== 0) return difference > 0;
  }
  return true;
}

/**
 * The `failure_code` field a failed job carries, as Creek serves it: no key
 * below 0.26, `null` below the code's own minor, else the code.
 */
function servedFailureCode(declared, code) {
  if (!declaresAtLeast(declared, FAILURE_CODE_MINOR)) return {};
  return {
    failure_code: declaresAtLeast(declared, FAILURE_CODE_SINCE_MINOR.get(code)) ? code : null,
  };
}

/**
 * Every linker stage `POST /v1/links` answers synchronously here, echoing its
 * method. `temporal` is still one this vault would answer, as a vault on a
 * contract before Creek-Vault#2159 does; adepthood never asks for it (#3817).
 * A bulk upload's single pass (#3773) climbs embeddings, eddies and threads
 * after classification, where a journal save starts no stage at all (#3859).
 */
const LINK_METHODS = ['temporal', 'embeddings', 'eddies', 'threads'];

/**
 * A classification body's journal scope (0.40): the ids, `null` for a
 * whole-corpus body, or `false` for one Creek refuses -- a scope from a caller
 * declaring an earlier minor, or one that is empty, oversized or not strings.
 */
function scopedJournalIds(body, declared) {
  if (body === null || typeof body !== 'object' || !('journal_external_ids' in body)) return null;
  const ids = body.journal_external_ids;
  const shaped =
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.length <= MAX_SCOPED_JOURNAL_IDS &&
    ids.every((id) => typeof id === 'string' && id.trim() !== '');
  return shaped && declared === CLASSIFICATION_SCOPE_MINOR ? ids : false;
}

/** The opt-in pipeline publishes only counts and a bounded inference source. */
async function pipelineCall(request, response, pathname) {
  if (!pipelineAdvertised) return false;
  const jobId = pathname.startsWith('/v1/jobs/') ? pathname.slice('/v1/jobs/'.length) : null;
  if (request.method === 'GET' && jobId !== null) {
    const declared = request.headers[CONTRACT_HEADER] ?? null;
    received.push({ method: 'GET', path: pathname, externalId: null, tier: null, declared });
    const result = pipelineJobs.get(jobId);
    if (result === undefined) refuse(response, HTTP_NOT_FOUND, 'invalid_request');
    else if (pipelineJobsHeld) {
      send(response, HTTP_OK, { status: 'ok', job_id: jobId, state: 'running' });
    } else if (rejectedJobs.has(jobId)) {
      send(response, HTTP_OK, {
        status: 'ok',
        job_id: jobId,
        state: 'failed',
        result: null,
        ...servedFailureCode(declared, 'request_key_rejected'),
      });
    } else send(response, HTTP_OK, { status: 'ok', job_id: jobId, state: 'succeeded', result });
    return true;
  }
  if (request.method === 'POST' && pathname === VOICE_PROFILES_PATH) {
    await voiceSubmit(request, response);
    return true;
  }
  if (request.method !== 'POST' || !['/v1/classifications', '/v1/links'].includes(pathname)) {
    return false;
  }
  const body = await readJson(request);
  const isLink = pathname === '/v1/links';
  const method = isLink ? body?.method : 'llm';
  const declared = request.headers[CONTRACT_HEADER] ?? null;
  const scope = isLink ? null : scopedJournalIds(body, declared);
  if (
    body === null ||
    typeof body !== 'object' ||
    scope === false ||
    Object.keys(body).sort().join() !== (scope ? 'journal_external_ids,method' : 'method') ||
    (isLink ? !LINK_METHODS.includes(method) : body.method !== method)
  ) {
    refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
    return true;
  }
  if (method === 'llm' && classificationRefusalArmed) {
    classificationRefusalArmed = false;
    received.push({ method: 'POST', path: pathname, externalId: null, tier: null, refused: true });
    refuse(response, HTTP_SERVICE_UNAVAILABLE, 'temporarily_unavailable');
    return true;
  }
  received.push({
    method: 'POST',
    path: pathname,
    externalId: null,
    tier: null,
    ...(isLink ? { linkMethod: method } : {}),
    ...(scope ? { journalExternalIds: scope, declared } : {}),
  });
  if (isLink) {
    send(response, HTTP_OK, {
      status: 'ok',
      tier_ceiling: 'personal',
      method,
      fragment_count: 1,
      link_count: 1,
      largest_cluster_fragments: 1,
      clusters_split: 0,
      oversized_discarded: 0,
    });
    return true;
  }
  const handle = randomUUID();
  const answeredMethod = classifyWithRules ? 'rules' : method;
  if (requestKeysRejected && typeof request.headers[PROVIDER_KEY_HEADER] === 'string') {
    rejectedJobs.add(handle);
  }
  pipelineJobs.set(handle, {
    status: 'ok',
    tier_ceiling: 'personal',
    method: answeredMethod,
    total: 1,
    classified: 1,
    preserved_manual: 0,
    preserved_llm: 0,
    privacy_tiers_assigned: 0,
    retiered: 0,
    praxis_marked: PRAXIS_MARKED,
    tags_extracted: 1,
    complete: !classifyPartially,
    inference_source: answeringRoute(request),
  });
  send(response, HTTP_ACCEPTED, { status: 'accepted', job_id: handle, state: 'queued' });
  return true;
}

/**
 * `POST /v1/voice-profiles` (0.45, model-judged from 0.50, #3816): no body,
 * answered `202` with a durable job whose result is Creek's vendored 0.50
 * voice cell. Only a call declaring 0.50 to a vault that serves it is
 * admitted; anything else is the `409 incompatible_version` Creek gives a
 * minor it does not list. A body, or a ceiling the vault does not admit, is a
 * `400`. Recorded by shape -- the declared minor, the ceiling and how many
 * body bytes came -- and a writer key it carried lands on the `keyed` ledger
 * by digest, as every keyed call's does.
 */
async function voiceSubmit(request, response) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const bodyBytes = Buffer.concat(chunks).length;
  const declared = request.headers[CONTRACT_HEADER] ?? null;
  const ceiling = request.headers[CEILING_HEADER] ?? null;
  received.push({
    method: 'POST',
    path: VOICE_PROFILES_PATH,
    externalId: null,
    tier: null,
    declared,
    ceiling,
    bodyBytes,
  });
  if (!voiceProfilesServed || declared !== VOICE_PROFILES_MINOR) {
    refuse(response, HTTP_INCOMPATIBLE_VERSION, 'incompatible_version');
    return;
  }
  if (bodyBytes > 0 || !ADMITTED_TIERS.includes(ceiling)) {
    refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
    return;
  }
  const handle = randomUUID();
  pipelineJobs.set(handle, VOICE_PROFILES_SUCCESS);
  send(response, HTTP_ACCEPTED, { status: 'accepted', job_id: handle, state: 'queued' });
}

/** Synthetic generation at the external boundary; identity and quotes still cross the real app. */
async function recommendReading(request, response) {
  if (!readingsAdvertised || request.headers[CONTRACT_HEADER] !== READING_MINOR) {
    refuse(response, HTTP_INCOMPATIBLE_VERSION, 'incompatible_version');
    return;
  }
  const body = await readJson(request);
  const source = body?.sources?.find((item) => item.content.includes('tension in my shoulders'));
  const reading = body?.readings?.[0];
  if (
    !reading ||
    !source ||
    !ADMITTED_TIERS.includes(source.tier) ||
    Object.keys(body).sort().join() !== 'catalog_version,readings,sources' ||
    Object.keys(reading).sort().join() !== 'content,content_id,title' ||
    Object.keys(source).sort().join() !== 'content,entry_id,tier' ||
    request.headers[CEILING_HEADER] !== 'personal' ||
    request.headers[PROVIDER_KEY_HEADER]
  ) {
    refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
    return;
  }
  received.push({
    method: 'POST',
    path: '/v1/reading-recommendations',
    tier: source.tier,
    externalId: null,
    digest: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
  });
  send(response, HTTP_OK, {
    status: 'ok',
    inference_source: 'local',
    recommendation: {
      content_id: reading.content_id,
      entry_id: source.entry_id,
      quote: 'tension in my shoulders',
      reason: 'You describe tension as a bodily sensation in your journal.',
      benefit: 'This reading offers a way to explore attention to physical sensations.',
    },
  });
}

/**
 * The page a well-formed `ExportQuery` names: the first without a cursor, the
 * second at the cursor page one minted, or `null` for anything Creek refuses --
 * a parameter it never published, a limit below one, a cursor it never minted.
 */
function exportPageFor(url) {
  const names = [...url.searchParams.keys()];
  if (names.some((name) => !EXPORT_QUERY_FIELDS.includes(name))) return null;
  if (new Set(names).size !== names.length) return null;
  const limit = url.searchParams.get('limit');
  if (limit !== null && !(Number.isInteger(Number(limit)) && Number(limit) >= 1)) return null;
  const cursor = url.searchParams.get('cursor');
  if (cursor === null) return EXPORT_PAGES[0];
  return cursor === EXPORT_SECOND_CURSOR ? EXPORT_PAGES[1] : null;
}

/**
 * `GET /v1/export` (0.27): one page of the owner's vault-held content.
 *
 * Only a call declaring 0.27 to a vault that serves it is answered; anything
 * else is the `409 incompatible_version` Creek gives a minor it does not list.
 * Recorded by shape -- the declared minor and whether a cursor rode -- so a
 * journey can prove both pages were asked for, at 0.27, and nothing else.
 */
function exportRead(request, response, url) {
  request.resume();
  const declared = request.headers[CONTRACT_HEADER] ?? null;
  const cursor = url.searchParams.get('cursor');
  received.push({
    method: 'GET',
    path: '/v1/export',
    externalId: null,
    tier: null,
    declared,
    cursor,
    ceiling: request.headers[CEILING_HEADER] ?? null,
  });
  if (exportMode !== 'served' || declared !== EXPORT_MINOR) {
    refuse(response, HTTP_INCOMPATIBLE_VERSION, 'incompatible_version');
    return;
  }
  const page = exportPageFor(url);
  if (page === null) {
    refuse(response, HTTP_UNPROCESSABLE, 'invalid_request');
    return;
  }
  send(response, HTTP_OK, page);
}

/**
 * Whole-corpus totals over `count` uploads that each carry `trail`, in the
 * published cell's stage order: a stage the trail stamped `ok` covered them
 * all, one it stamped `partial` left them all partial, and one it never
 * stamped reached none.
 */
function pipelineTotals(published, trail, count) {
  const outcomes = new Map(trail.map((stamp) => [stamp.stage, stamp.outcome]));
  const counted = (stage, outcome) => (outcomes.get(stage) === outcome ? count : 0);
  return {
    documents: count,
    stages: published.stages.map(({ stage }) => ({
      stage,
      covered: counted(stage, 'ok'),
      partial: counted(stage, 'partial'),
      failed: counted(stage, 'failed'),
    })),
  };
}

/** Creek's default and ceiling on how many uploads one status read lists. */
const PIPELINE_STATUS_DEFAULT_LIMIT = 50;
const PIPELINE_STATUS_MAX_LIMIT = 200;

/** The `limit` a status read asked for, defaulted and clamped as Creek does. */
function pipelineStatusLimit(request) {
  const raw = new URL(request.url ?? '/', 'http://localhost').searchParams.get('limit');
  const asked = raw === null ? PIPELINE_STATUS_DEFAULT_LIMIT : Number(raw);
  if (!Number.isInteger(asked) || asked < 1) return PIPELINE_STATUS_DEFAULT_LIMIT;
  return Math.min(asked, PIPELINE_STATUS_MAX_LIMIT);
}

/**
 * `GET /v1/pipeline/status` (0.34, 0.37): the declared minor's published
 * success cell, its one document repeated once per upload this vault holds
 * under that upload's external id -- newest first, at most the `limit` asked
 * for -- and at 0.37 the totals over every upload.
 *
 * Only a call declaring one of those minors to a vault that lists them is
 * answered; anything else is the `409 incompatible_version` Creek gives an
 * earlier minor.
 */
function pipelineStatusRead(request, response) {
  request.resume();
  const declared = request.headers[CONTRACT_HEADER] ?? null;
  received.push({
    method: 'GET',
    path: '/v1/pipeline/status',
    externalId: null,
    tier: null,
    declared,
    ceiling: request.headers[CEILING_HEADER] ?? null,
  });
  if (corpusReadsFail) {
    refuse(response, HTTP_SERVICE_UNAVAILABLE, 'unavailable');
    return;
  }
  const cell = pipelineStatusServed ? PIPELINE_STATUS_SUCCESS.get(declared) : undefined;
  if (cell === undefined) {
    refuse(response, HTTP_INCOMPATIBLE_VERSION, 'incompatible_version');
    return;
  }
  const [published] = cell.documents;
  const uploads = [...fragments.values()].filter((fragment) => fragment.kind === 'upload');
  // Creek lists the newest uploads first and never more than the limit asked
  // for; a lane whose earlier specs left hundreds behind must not overflow it.
  const documents = uploads
    .slice(-pipelineStatusLimit(request))
    .reverse()
    .map((fragment) => ({ ...published, external_id: fragment.externalId }));
  const totals =
    cell.totals === undefined
      ? {}
      : { totals: pipelineTotals(cell.totals, published.stages, uploads.length) };
  send(response, HTTP_OK, { ...cell, documents, ...totals });
}

/** The external id of the newest journal entry this vault holds, or null for none. */
function newestJournalExternalId() {
  const journals = [...fragments.values()].filter((fragment) => fragment.kind === 'journal');
  return journals.at(-1)?.externalId ?? null;
}

/** The published pages, the model-made one's source re-addressed to the newest journal entry. */
function praxisPages() {
  const externalId = newestJournalExternalId();
  return PRAXIS_SUCCESS.pages.map((page, index) =>
    index === 0
      ? { ...page, sources: page.sources.map((source) => ({ ...source, external_id: externalId })) }
      : page,
  );
}

/**
 * `GET /v1/praxis` and `GET /v1/praxis/{praxis_id}` (0.49): the published
 * listing, or one of its pages with the lane's markdown, or the published
 * refusal for any other id. Only a call declaring 0.49 to a vault serving it is
 * answered; anything else is the `409 incompatible_version` Creek gives.
 */
function praxisRead(request, response, praxisId) {
  request.resume();
  const declared = request.headers[CONTRACT_HEADER] ?? null;
  received.push({
    method: 'GET',
    path: praxisId === null ? '/v1/praxis' : '/v1/praxis/{praxis_id}',
    externalId: praxisId,
    tier: null,
    declared,
    ceiling: request.headers[CEILING_HEADER] ?? null,
  });
  if (corpusReadsFail) {
    refuse(response, HTTP_SERVICE_UNAVAILABLE, 'unavailable');
    return;
  }
  if (!praxisServed || declared !== PRAXIS_MINOR) {
    refuse(response, HTTP_INCOMPATIBLE_VERSION, 'incompatible_version');
    return;
  }
  const pages = praxisPages();
  if (praxisId === null) {
    send(response, HTTP_OK, { ...PRAXIS_SUCCESS, pages });
    return;
  }
  const page = pages.find((candidate) => candidate.praxis_id === praxisId);
  if (page === undefined) {
    send(response, HTTP_FORBIDDEN, PRAXIS_REFUSAL);
    return;
  }
  send(response, HTTP_OK, {
    status: 'ok',
    tier_ceiling: PRAXIS_SUCCESS.tier_ceiling,
    page,
    markdown: LANE_PRAXIS_MARKDOWN,
  });
}

/** Creek's canonical line for one access-log row: sorted keys, no whitespace, ASCII. */
function accessLine(row) {
  const sorted = Object.fromEntries(
    Object.keys(row)
      .sort()
      .map((key) => [key, row[key]]),
  );
  return JSON.stringify(sorted).replace(
    /[^\x20-\x7e]/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** The log as served: the published rows, or them with row 2 removed and re-chained. */
function accessRows() {
  const published = ACCESS_LOG_SUCCESS.rows;
  if (accessLogMode !== 'rewritten') return published;
  const rows = [];
  let prev = '0'.repeat(64);
  for (const row of published.filter((candidate) => candidate.seq !== 2)) {
    const next = { ...row, seq: rows.length + 1, prev };
    rows.push(next);
    prev = createHash('sha256').update(accessLine(next), 'utf8').digest('hex');
  }
  return rows;
}

/** `GET /v1/access-log` (0.53/0.54): one page after `after`, and the whole log's head. */
function accessLogRead(request, response, url) {
  request.resume();
  const declared = request.headers[CONTRACT_HEADER] ?? null;
  received.push({
    method: 'GET',
    path: '/v1/access-log',
    externalId: null,
    tier: null,
    declared,
    ceiling: request.headers[CEILING_HEADER] ?? null,
  });
  if (accessLogMode === 'absent' || !ACCESS_LOG_MINORS.includes(declared)) {
    refuse(response, HTTP_INCOMPATIBLE_VERSION, 'incompatible_version');
    return;
  }
  const after = Number(url.searchParams.get('after') ?? '0');
  const limit = Number(url.searchParams.get('limit') ?? '100');
  const rows = accessRows();
  const last = rows.at(-1);
  send(response, HTTP_OK, {
    head: {
      hash:
        last === undefined
          ? '0'.repeat(64)
          : createHash('sha256').update(accessLine(last), 'utf8').digest('hex'),
      seq: last === undefined ? 0 : last.seq,
    },
    rows: rows.filter((row) => row.seq > after).slice(0, limit),
    status: 'ok',
  });
}

/** Serve one authorised `/v1` call, or say this vault has no such route. */
async function capability(request, response, pathname) {
  if (request.method === 'POST' && pathname === '/v1/reading-recommendations') {
    await recommendReading(request, response);
    return;
  }
  if (uploadJobRead(request, response, pathname)) return;
  if (await pipelineCall(request, response, pathname)) return;
  if (request.method === 'GET' && pathname === '/v1/capabilities') {
    received.push({ method: 'GET', path: pathname, externalId: null, tier: null, digest: null });
    capabilities(response);
    return;
  }
  if (request.method === 'GET' && pathname === '/v1/export' && exportMode !== 'absent') {
    exportRead(request, response, new URL(request.url ?? '/', 'http://localhost'));
    return;
  }
  if (request.method === 'GET' && pathname === '/v1/pipeline/status') {
    pipelineStatusRead(request, response);
    return;
  }
  const praxisMatch = /^\/v1\/praxis(?:\/([^/]+))?$/u.exec(pathname);
  if (request.method === 'GET' && praxisMatch !== null) {
    praxisRead(
      request,
      response,
      praxisMatch[1] === undefined ? null : decodeURIComponent(praxisMatch[1]),
    );
    return;
  }
  if (request.method === 'GET' && pathname === '/v1/access-log') {
    accessLogRead(request, response, new URL(request.url ?? '/', 'http://localhost'));
    return;
  }
  if (request.method === 'GET' && pathname === '/v1/agent-activity') {
    agentActivity(request, response, new URL(request.url ?? '/', 'http://localhost'));
    return;
  }
  if (request.method === 'POST' && pathname === '/v1/uploads') {
    await uploads(request, response);
    return;
  }
  if (request.method === 'POST' && pathname === '/v1/upload-bundles') {
    await uploadBundles(request, response);
    return;
  }
  if (request.method === 'POST' && pathname === '/v1/reflections') {
    await reflect(request, response);
    return;
  }
  if (request.method === 'POST' && pathname === COMPLETION_CHECKS_PATH) {
    await checkCompletions(request, response);
    return;
  }
  const journalMatch = /^\/v1\/journal-entries\/([^/]+)$/u.exec(pathname);
  if (journalMatch?.[1] !== undefined && request.method === 'PUT') {
    await journalUpsert(request, response, decodeURIComponent(journalMatch[1]));
    return;
  }
  if (journalMatch?.[1] !== undefined && request.method === 'DELETE') {
    journalWithdraw(request, response, decodeURIComponent(journalMatch[1]));
    return;
  }
  const draftMatch = /^\/v1\/voice-drafts\/([^/]+)$/u.exec(pathname);
  if (draftMatch?.[1] !== undefined && request.method === 'PUT') {
    await voiceDraftUpsert(request, response, decodeURIComponent(draftMatch[1]));
    return;
  }
  if (draftMatch?.[1] !== undefined && request.method === 'DELETE') {
    voiceDraftDelete(request, response, decodeURIComponent(draftMatch[1]));
    return;
  }
  const letterMatch = /^\/v1\/letters\/([^/]+)$/u.exec(pathname);
  if (letterMatch?.[1] !== undefined && request.method === 'POST') {
    await writeLetter(request, response, decodeURIComponent(letterMatch[1]));
    return;
  }
  received.push({ method: request.method, path: pathname, externalId: null, tier: null });
  refuse(response, HTTP_NOT_FOUND, 'invalid_request');
}

const server = createServer((request, response) => {
  void (async () => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (request.headers.authorization !== `Bearer ${apiKey}`) {
      request.resume();
      refuse(response, HTTP_UNAUTHORIZED, 'invalid_request');
      return;
    }
    // Read before the ledger is served: the read must not appear in what it
    // reports, or a spec comparing two snapshots would see its own question.
    if (request.method === 'GET' && pathname === '/__lane/uploads') {
      request.resume();
      send(response, HTTP_OK, { received, fragments: [...fragments.values()], keyed });
      return;
    }
    if (
      request.method === 'POST' &&
      (pathname === '/__lane/enable-pipeline' || pathname === '/__lane/disable-pipeline')
    ) {
      request.resume();
      pipelineAdvertised = pathname === '/__lane/enable-pipeline';
      pipelineJobsHeld = pipelineAdvertised;
      classificationRefusalArmed = false;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/refuse-next-classification') {
      request.resume();
      classificationRefusalArmed = true;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/release-pipeline-jobs') {
      request.resume();
      pipelineJobsHeld = false;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      (pathname === '/__lane/advertise-request-keys' ||
        pathname === '/__lane/withdraw-request-keys')
    ) {
      request.resume();
      requestKeysAdvertised = pathname === '/__lane/advertise-request-keys';
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      ['/__lane/reject-request-keys', '/__lane/accept-request-keys'].includes(pathname)
    ) {
      request.resume();
      requestKeysRejected = pathname === '/__lane/reject-request-keys';
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      [
        '/__lane/classify-with-rules',
        '/__lane/classify-partially',
        '/__lane/classify-with-llm',
      ].includes(pathname)
    ) {
      request.resume();
      classifyWithRules = pathname === '/__lane/classify-with-rules';
      classifyPartially = pathname === '/__lane/classify-partially';
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      ['/__lane/advertise-readings', '/__lane/withdraw-readings'].includes(pathname)
    ) {
      request.resume();
      readingsAdvertised = pathname === '/__lane/advertise-readings';
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    const exportControl = EXPORT_CONTROLS.get(pathname);
    if (request.method === 'POST' && exportControl !== undefined) {
      request.resume();
      exportMode = exportControl;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      ['/__lane/advertise-pipeline-status', '/__lane/withdraw-pipeline-status'].includes(pathname)
    ) {
      request.resume();
      pipelineStatusServed = pathname === '/__lane/advertise-pipeline-status';
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      ['/__lane/advertise-voice-profiles', '/__lane/withdraw-voice-profiles'].includes(pathname)
    ) {
      request.resume();
      voiceProfilesServed = pathname === '/__lane/advertise-voice-profiles';
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      ['/__lane/advertise-praxis', '/__lane/withdraw-praxis'].includes(pathname)
    ) {
      request.resume();
      praxisServed = pathname === '/__lane/advertise-praxis';
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      ['/__lane/fail-corpus-reads', '/__lane/answer-corpus-reads'].includes(pathname)
    ) {
      request.resume();
      corpusReadsFail = pathname === '/__lane/fail-corpus-reads';
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    const accessLogControls = {
      '/__lane/advertise-access-log': 'published',
      '/__lane/rewrite-access-log': 'rewritten',
      '/__lane/withdraw-access-log': 'absent',
    };
    if (request.method === 'POST' && Object.hasOwn(accessLogControls, pathname)) {
      request.resume();
      accessLogMode = accessLogControls[pathname];
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'GET' && pathname === '/__lane/export-pages') {
      request.resume();
      send(response, HTTP_OK, { pages: EXPORT_PAGES });
      return;
    }
    const providerKey = request.headers[PROVIDER_KEY_HEADER];
    if (typeof providerKey === 'string') {
      keyed.push({
        method: request.method,
        path: pathname,
        provider: request.headers[PROVIDER_HEADER] ?? null,
        keyDigest: createHash('sha256').update(providerKey, 'utf8').digest('hex'),
      });
    }
    if (
      request.method === 'POST' &&
      (pathname === '/__lane/hold-letters' || pathname === '/__lane/release-letters')
    ) {
      request.resume();
      lettersHeld = pathname === '/__lane/hold-letters';
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'GET' && pathname === '/__lane/letter-care-escalation') {
      request.resume();
      send(response, HTTP_OK, LETTER_CARE_ESCALATION);
      return;
    }
    if (request.method === 'GET' && pathname === '/__lane/related-pages') {
      request.resume();
      send(response, HTTP_OK, RELATED_PAGES);
      return;
    }
    if (
      request.method === 'POST' &&
      ['/__lane/advertise-own-voice', '/__lane/withdraw-own-voice'].includes(pathname)
    ) {
      request.resume();
      ownVoiceServed = pathname === '/__lane/advertise-own-voice';
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      ['/__lane/advertise-completion-checks', '/__lane/withdraw-completion-checks'].includes(
        pathname,
      )
    ) {
      request.resume();
      completionChecksServed = pathname === '/__lane/advertise-completion-checks';
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'GET' && pathname === '/__lane/own-voice-pages') {
      request.resume();
      send(response, HTTP_OK, {
        letter: LETTER_PAGES,
        reflection: {
          ...RELATED_PAGES,
          related_threads: OWN_VOICE_REFLECTION.related_threads,
        },
      });
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/answer-model-calls') {
      const { as } = await readJson(request);
      if (!MODEL_ANSWERS.includes(as)) {
        refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
        return;
      }
      modelAnswer = as;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/relate-next-reflection') {
      request.resume();
      relatedPagesArmed = true;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/escalate-next-letter') {
      request.resume();
      letterEscalationArmed = true;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      ['/__lane/advertise-upload-if-exists', '/__lane/withdraw-upload-if-exists'].includes(pathname)
    ) {
      request.resume();
      uploadIfExistsServed = pathname === '/__lane/advertise-upload-if-exists';
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      ['/__lane/advertise-upload-bundle', '/__lane/withdraw-upload-bundle'].includes(pathname)
    ) {
      request.resume();
      uploadBundlesServed = pathname === '/__lane/advertise-upload-bundle';
      bundleMembersToDefer = 0;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      ['/__lane/advertise-upload-staged', '/__lane/withdraw-upload-staged'].includes(pathname)
    ) {
      request.resume();
      uploadStagedServed = pathname === '/__lane/advertise-upload-staged';
      // Withdrawing also lets go of the lock, so no later journey meets it.
      if (!uploadStagedServed) contentLockHeld = false;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/hold-content-lock') {
      request.resume();
      contentLockHeld = true;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/release-content-lock') {
      const body = await readJson(request);
      const failureCode = body?.failure_code ?? null;
      if (failureCode !== null && !UPLOAD_JOB_FAILURE_CODES.includes(failureCode)) {
        refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
        return;
      }
      releaseContentLock(failureCode);
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/defer-bundle-members') {
      const body = await readJson(request);
      const count = body?.count;
      if (!Number.isInteger(count) || count < 0 || count > MAX_BUNDLE_MEMBERS) {
        refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
        return;
      }
      bundleMembersToDefer = count;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      (pathname === '/__lane/fail-upload' || pathname === '/__lane/lose-upload-reply')
    ) {
      const body = await readJson(request);
      if (typeof body?.digest !== 'string' || !/^[0-9a-f]{64}$/u.test(body.digest)) {
        refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
        return;
      }
      (pathname === '/__lane/fail-upload' ? uploadFailuresArmed : uploadReplyLossesArmed).add(
        body.digest,
      );
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/busy-uploads') {
      const body = await readJson(request);
      const count = body?.count;
      const wait = body?.retry_after_seconds;
      if (
        !Number.isInteger(count) ||
        count < 0 ||
        count > MAX_BUSY_UPLOADS ||
        !Number.isInteger(wait) ||
        wait < 0
      ) {
        refuse(response, HTTP_BAD_REQUEST, 'invalid_request');
        return;
      }
      busyUploadsRemaining = count;
      busyUploadRetryAfterSeconds = wait;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/fail-next-voice-draft-delete') {
      request.resume();
      voiceDraftDeleteFailuresRemaining = ADEPTHOOD_DELETE_ATTEMPTS;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/record-agent-call') {
      await recordAgentCall(request, response);
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/leak-next-activity') {
      request.resume();
      activityLeakArmed = true;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/hold-journal-withdrawals') {
      request.resume();
      journalWithdrawalsHeld = true;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (request.method === 'POST' && pathname === '/__lane/release-journal-withdrawals') {
      request.resume();
      journalWithdrawalsHeld = false;
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    if (
      request.method === 'POST' &&
      (pathname === '/__lane/refuse-journal-ingest' || pathname === '/__lane/accept-journal-ingest')
    ) {
      request.resume();
      journalIngestsRefused = pathname === '/__lane/refuse-journal-ingest';
      send(response, HTTP_OK, { status: 'ok' });
      return;
    }
    await capability(request, response, pathname);
  })().catch(() => refuse(response, HTTP_BAD_REQUEST, 'invalid_request'));
});

server.keepAliveTimeout = IDLE_KEEP_ALIVE_MS;

server.listen(0, LOOPBACK_HOST, () => {
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the fake Creek Vault did not bind');
  }
  process.stdout.write(`${READY_PREFIX}${address.port}\n`);
});

// The vault adapter borrows from a process-wide httpx pool, so kept-alive
// sockets are the normal state here and `close()` alone would wait for every one
// of them to go idle. Dropping them first is what makes teardown's SIGTERM land
// inside its grace period instead of escalating to SIGKILL ten seconds on.
process.on('SIGTERM', () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
});
