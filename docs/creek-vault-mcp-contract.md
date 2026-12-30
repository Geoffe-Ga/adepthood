# Creek Vault contract pointer (and adepthood-owned projections)

- **Status:** Superseded pointer doc. This file no longer restates
  Creek's wire contract; see
  [ADR 0004](adr/0004-creek-vault-http-application-boundary.md) for
  the application-boundary decision and the version pin.
- **Contract version:** 0.22.0
- **Date:** 2026-10-24
- **Issue:** [#2044](https://github.com/Geoffe-Ga/adepthood/issues/2044)
  (epic [#2043](https://github.com/Geoffe-Ga/adepthood/issues/2043);
  originally drafted under [#950](https://github.com/Geoffe-Ga/adepthood/issues/950),
  epic [#949](https://github.com/Geoffe-Ga/adepthood/issues/949))

## Purpose

**The filename says `mcp`; the transport does not.** MCP is not, and is
not becoming, how adepthood reaches the vault — see the Status line
above and the ADR it points at. The path is retained for link
stability alone: three `backend/src` module docstrings,
`graph/ontology-spine.md`, a drift-guard test that reads this file by
path, and four citations inside ADR 0004's ratified text, which is
amended by dated note rather than rewritten and so cannot be
repointed. Renaming would trade one MCP-named path for a stub at the
old path plus dead links inside the decision record; the title, which
costs nothing to correct, was corrected instead (2026-08-22).

This document's role has changed. It is no longer a draft contract
awaiting cross-repo ratification. It is now a **pointer**: Creek
Vault's own published contract is the single source of truth for
every request/response shape, and this document holds only the pinned
version and the material Creek does not and should not own. For the
decision that retired this document's old role as a mirror, and for
the full HTTP/JSON application-boundary rationale, see
[ADR 0004](adr/0004-creek-vault-http-application-boundary.md).

## Where the wire contract actually lives

Do not restate Creek's request/response shapes here — that mirroring
is what let this document and Creek's real server drift apart, which
ADR 0004's Context section documents in detail. Instead:

- Creek's ratified, canonical `/v1` contract **has shipped**
  (creek-vault#1072, closed). It is published as a generated bundle at
  `docs/contracts/adepthood-v1/` in the `Geoffe-Ga/Creek-Vault`
  repository: at contract 0.22.0, 44 JSON Schemas, a
  `retry-policy.json` disposition table, an eleven-capability by
  seven-state example matrix, and a `manifest.json` recording a sha256
  per generated file. Those counts move — the matrix was four
  capabilities wide through 0.7 and five at 0.8.0 — so read the
  vendored bundle rather than this sentence. Creek's ADR
  `docs/decisions/2026-07-31-adepthood-http-application-api.md` is the
  decision behind it. That bundle — not this file, and no longer
  Creek's server code read by hand — is the authoritative source for
  every `/v1` request and response shape.
- Adepthood **vendors** that bundle byte-for-byte at a pinned upstream
  commit, under `backend/tests/fixtures/creek_v1/`, alongside a
  `vendor.json` sidecar recording the source repository, commit, path,
  contract version, ontology version, and a sha256 per vendored file.
  Copy-and-pin is upstream's own prescribed integration, and it is
  what lets adepthood's tests assert against Creek's real bytes
  instead of against a second, independently-editable mirror — the
  mirroring that produced the divergences ADR 0004's Context section
  documents.
- Two checks keep the copy honest, and both fail loudly rather than
  quietly: an offline test asserts every vendored file still hashes to
  its recorded digest and that the vendored set is exactly the
  recorded set, and a scheduled workflow re-fetches the bundle from
  upstream and fails when it no longer matches, naming the capability
  that moved. Neither is allowed to report success for a run that
  compared nothing. The re-vendor procedure lives in the module
  docstring of `backend/tests/test_creek_contract_conformance.py`.
- The MCP surface is unaffected: Creek's `creek-tools/creek_mcp/`
  server remains the agent-facing adapter for CrawDad, Claude Code, and
  Hermes. Adepthood's own MCP client is retired (ADR 0004's 2026-08-07
  note) — nothing in this repository calls Creek over MCP any more, and
  nothing about Creek's MCP surface changed to make that so. The bundle
  describes `/v1` only.
- This document's *path* still says `mcp`, for the link-stability
  reasons the Purpose section gives; its title no longer does, and MCP
  is not a live application transport here. Every `creek.*`
  capability name below (`CreekCapability` in `domain/creek_vault.py`)
  is adepthood's own vocabulary and telemetry key, chosen because it
  was minted that way originally; it is not a claim about how the call
  reaches Creek.
- The version this document pins against is Creek's published
  `CONTRACT_VERSION`, which the vendored bundle's `manifest.json`
  restates and which
  `backend/tests/test_creek_contract_conformance.py` asserts equal to
  `domain/creek_vault.py`'s constant.

## Shared ontology and tier mapping (adepthood-owned)

Adepthood's privacy tiers (`JournalClassification`,
`backend/src/models/journal_entry.py`) map onto Creek's tier ceiling
enum (`TierCeiling`) as follows. Note the `PUBLIC`/`OPEN` name
mismatch — the two repositories chose different words for the same
tier:

| Adepthood `JournalClassification` | Creek `TierCeiling` |
| --- | --- |
| `PUBLIC` | `OPEN` |
| `PERSONAL` | `PERSONAL` |
| `INTIMATE` | `INTIMATE` |

Adepthood's client owns this mapping and applies it before every call
into the vault; it is not something Creek Vault is expected to infer.

**How the ceiling reaches Creek over `/v1`.** Every request carries an
`X-Creek-Tier-Ceiling` header, derived from the material that call
touches — the entry's own tier for a write or a reflection, `personal`
for the whole-corpus wheel read, `open` for the content-free capability
handshake. It is not optional: Creek admits an absent header at `open`
(`creek_mcp/httpapi/middleware/ceiling.py`) and an `open` ceiling cannot
admit a `personal` write, so a client that omits it has every
default-classification entry refused `403 privacy_refused` and reads a
wheel computed over open-tier material alone. That was the state of this
client until issue #2246.

The header's vocabulary is **narrower than the table above**: Creek caps
every network consumer below intimate, so its wire enum publishes only
`open` and `personal` and `INTIMATE` has no spelling on `/v1` at all.
Adepthood encodes that as a separate `WireTierCeiling` type, with
`wire_ceiling_for` the one translation into it — it refuses rather than
narrowing, so an intimate ceiling cannot reach a request header even by
mistake.

## Wheel-of-Wholeness projection (adepthood-owned)

Creek's `creek.wheel` computes and owns the Frequency-wheel counts and
shares — ten buckets, `F1` through `F10`
(`creek-tools/creek_mcp/tools/wheel.py`, `creek-tools/creek_mcp/server.py`).
Adepthood's `WheelBalanceResponse` (`backend/src/schemas/wheel.py`) is a
*ten-stage aspect-fullness* projection, and the projection from one onto the
other is Adepthood's to own — Creek must not invent our stage/aspect
vocabulary on our behalf. That both land on ten buckets is **a semantic
identity, not an accident of size**: `F1..F10`, the APTITUDE Stages, the
Aspects of Wholeness and the Wavelength Modes are one set of ten
developmental positions under several names, and the `CourseStage` rows
are those same ten. Creek classifies corpus content into them; adepthood
renders them as course stages. That is one ontology seen from two sides,
not two ontologies of equal size.

**Colour is the primary key, not the name.** The two labelings agree on
six of the ten positions and diverge on the middle four, so a join on
names mismatches exactly those four while looking correct.
`domain.frequencies.frequency_for_color` is the single door, and
`backend/tests/services/test_frequency_classification.py` asserts both
the colour join and that divergence. Owning the projection therefore
means owning the *rendering* — which of the ten names a position is
shown under, and what `WheelBalanceResponse` looks like on the wire
adepthood publishes — not disputing that the positions coincide.

### The request

`/v1/wheel` is a bare `GET` with no query parameters and no body — the
ratified surface publishes neither for this capability, and sending an
undocumented one would be guessing at a contract (`_get_wheel`).

The ceiling therefore travels in a **header**, not in the request shape:
every `/v1` call declares `X-Creek-Tier-Ceiling`, and the wheel read
declares `personal` from `_WHEEL_WIRE_CEILING`. That is what
`_WHEEL_TIER_CEILING` has always named — the widest ceiling adepthood is
willing to accept — and it is now also what adepthood *asks* Creek to
count at. `_admissible_wheel` still refuses a response that echoes
anything wider, so the declaration and the check agree rather than the
check standing alone.

Declaring it matters, because the alternative is not neutral. Absent the
header Creek applies its published `open` default to what it *counts*,
and `open` ranks unclassified content below `personal`: a not-yet-classified
fragment is silently excluded, so a young corpus — most of whose entries
have no Frequency yet — reads back as an all-zero wheel even though it
plainly is not empty. Declaring `personal` is what stops that silent
undercount. How adepthood treats a genuinely all-zero answer as
legitimate rather than a failure is covered in "WHEEL over `/v1`" under
"Per-capability fallback rules" below.

`personal` is the honest maximum here, on either reading: only aggregate
per-Frequency counts and shares cross this seam — never fragment content
— no intimate *journal entry* reaches the vault from adepthood at all
(see "Intimate-tier content: pointer only" below for the per-surface
rule), and creek independently caps a network consumer below intimate
regardless of what adepthood would ask for.

Symbols above are named rather than cited by line number on purpose: the
previous exact-range citations drifted the moment lines were inserted
earlier in the file, which is a footgun this doc has already stepped on.

### The response projection

The adapter walks a whitelist of the ten `F1..F10` codes rather than
whatever keys the vault's `wheel` map happens to contain
(`_wheel_aspects`, `creek_vault_client.py:571-582`), and projects each
surviving entry as follows:

| Creek `wheel["F<n>"]` field | Adepthood field | Notes |
| --- | --- | --- |
| the `F<n>` key itself | `stage_number` = `n` | Canonical order comes from the whitelist, not the map's iteration order |
| `share` | `fullness` | Read as a float; a boolean is rejected before the numeric test (`_wheel_fullness`, `creek_vault_client.py:520-543`) |
| `count` | *(not used)* | Adepthood renders proportions, not raw counts |
| `name` | *(carried, never rendered)* | Validated at the seam but relabelled before it reaches the read path — see below |

The envelope's `total_classified`, `unclassified`, `tool`, and
`tier_ceiling` fields are read by nothing on adepthood's side. Unknown
keys — extra envelope fields, and any Frequency code outside
`F1..F10` — are ignored rather than erroring, the same
drop-don't-coerce discipline the marginalia mapping below already
describes for unrecognized kinds.

### The vocabulary decision

Creek's canonical Frequency names are `Agency`, `Receptivity`,
`Self-Love / Power`, `Community Love / Conformity`, `Achievism`,
`Pluralism`, `Integration`, `True Self / Transcendence`, `Unity`, and
`Emptiness`. Adepthood's seeded `CourseStage.aspect` labels for stages
1–10 (reconciled from `backend/src/curriculum/stage_correspondence.json`)
are `Agency`, `Receptivity`, `Self-Love`, `Community Love`, `Intellectual
Understanding`, `Embodied Understanding`, `Systems Wisdom`, `True Self
Wisdom`, `Unity`, and `Emptiness`. Same APTITUDE ontology, different
wording for stages 5 through 8 — Creek's "Achievism" and "Pluralism"
where adepthood says "Intellectual Understanding" and "Embodied
Understanding", for instance.

Because of that mismatch, the vault's `name` is validated and carried
as the faithful wire value at the seam (bounded, non-blank, and
printable — `_wheel_aspect`, `creek_vault_client.py:546-568`), but it
is never what the user reads. The read path relabels every item from
adepthood's own `CourseStage` rows before rendering
(`_relabelled_items`, `backend/src/services/creek_vault_wheel.py:150-167`,
calling the now-public `aspect_labels_by_stage`,
`backend/src/domain/wheel.py:54-69`). A wheel that cannot be relabelled
in full — a missing or blank `CourseStage` row for any of the ten
stages — is discarded whole rather than rendered as a hybrid of vault
words and adepthood words
(`select_wheel_balance`, `creek_vault_wheel.py:170-183`). This is what
"Creek must not invent our stage/aspect vocabulary on our behalf" means
concretely: creek's `name` never reaches a screen.

### Bounds on untrusted input

A wheel payload is untrusted input like any other vault response, and
is bounded accordingly before anything is built from it
(`creek_vault_client.py:520-582`):

- `name` is length-bounded (`_MAX_WHEEL_ASPECT_NAME_LENGTH`, 128
  characters), must be non-blank, and must be printable. A Frequency
  name is short label text, so a control character in one is never
  legitimate, and CR/LF, an ANSI escape, or a bidirectional override is
  exactly the payload that forges a log line or misrenders a label —
  the same rule the seam already applies to a vault-issued fragment id.
- `share` must be a real number; a boolean is explicitly rejected
  rather than silently read as a fully-full Frequency, and an integer
  too large for a float to hold is treated as unreadable rather than
  raising an `OverflowError` past the seam's degrade set. JSON has no
  integer ceiling, so that literal really can arrive.
- A Frequency entry that fails either check drops the *entire* wheel
  (`_parse_wheel`, `creek_vault_client.py:585-604`) rather than yielding
  a ring with one bucket missing.
- Adepthood reads at most the ten whitelisted `F1..F10` codes no matter
  how large a map the vault sends.

## Marginalia mapping (adepthood-owned)

Creek's `creek.reflect` emits margin notes with a `kind` drawn from
seven values: `{reframe, fear, longing, value, pattern, tension,
gift}` (`creek-tools/creek_mcp/tools/reflect.py:85`). Adepthood's
`MarginaliaKind` permits only three: `{theme, connection, symbol}`
(`backend/src/models/marginalia.py:23-28`), enforced by a database
`CHECK` constraint (`marginalia.py:42-45`) and mirrored in
`domain/resonance.py:21`'s `VALID_KINDS`. A raw passthrough of Creek's
`kind` would be rejected by that constraint outright, so the
translation below happens in adepthood's client adapter, not in
Creek — Creek owns its own vocabulary and must not be asked to learn
adepthood's:

| Creek kind | Adepthood kind | Why |
| --- | --- | --- |
| `pattern` | `connection` | Creek grounds its notes in the surrounding corpus, so a recurrence note is exactly adepthood's cross-entry "connection" |
| `reframe` | `theme` | A reinterpretation of this one entry, not a cross-entry link |
| `fear` | `theme` | An affective reading of the entry's own content |
| `longing` | `theme` | Same: affect surfaced from the entry itself |
| `value` | `theme` | A value the entry expresses is a theme of the entry |
| `tension` | `theme` | An intra-entry tension is thematic, not relational across entries |
| `gift` | `theme` | A quality observed in the entry — thematic |

Unrecognized kinds are dropped, not coerced: a `kind` adepthood does
not know is never stored or rendered — the same drop-don't-coerce
discipline the client already applies to unknown capability and
error-code strings. Dropping one note does not discard its siblings.

`symbol` is deliberately unused. Nothing in Creek's vocabulary denotes
an image standing for something else, and forcing a non-symbol note
onto that kind would misrender it. `symbol` remains reachable only
from adepthood's own cloud reflection path.

## Per-capability fallback rules (as shipped)

Every capability degrades independently; a vault missing one
capability is still used for the others it supports:

- **JOURNAL** — the one capability with a ratified `/v1` shape.
  `CREEK_VAULT_PROTOCOL` now admits exactly one value, `http` (its own
  default), so there is a single wire path: the client gates on the
  handshake having advertised `creek.journal` — an unadvertised
  capability is refused locally, with no request sent
  (`_ingest`, `backend/src/services/creek_vault_client.py:1394-1417`)
  — before issuing a `PUT` to the entry's own
  `/v1/journal-entries/{entry_id}` URL
  (`_put_journal_entry`, `creek_vault_client.py:1355-1381`). If the
  vault is absent or otherwise unavailable at handshake time, the write
  path reports `UNAVAILABLE`
  (`backend/src/services/creek_vault_write.py:266-267`); if the
  handshake succeeds but the ingest call itself fails — or answers
  with a payload the client cannot verify as a durably stored write —
  it reports `DEGRADED` (`creek_vault_write.py:276-277`). A failed
  ingest is further classified into one of three kinds an operator can
  act on differently — a contract violation (bad payload, an unclaimed
  capability, or a version mismatch), a rejected credential (401/403),
  or a plain unavailable vault (timeout, 5xx, an unreadable success
  body) — each logged with its own `VaultDegradeReason` in
  content-free structured fields (`creek_vault_write.py:77-95`).
  **A failed replication is dropped, not queued: there is no retry
  and no backlog.** The write is logged once and forgotten, and the
  operator's own Postgres remains the sole system of record for that
  content either way. Adepthood once also spoke MCP for this
  capability, through a client of its own; that client is retired
  (ADR 0004's 2026-08-07 note) — Creek's own MCP server is untouched
  and remains what agents like CrawDad, Claude Code, and Hermes talk
  to, but nothing in this repository calls it any more.
- **JOURNAL_WITHDRAW** — the required, content-free complement to JOURNAL.
  Adepthood maps Creek's published `journal-withdraw` name to its distinct
  `creek.journal_withdraw` capability and sends a bounded, authenticated
  `DELETE /v1/journal-entries/{external_id}` with no request body.
  A successful response must contain exactly `status=ok`,
  `tier_ceiling=personal`, and `action=withdrawn`; a syntactically successful
  but incomplete or extended response is a failure. Creek intentionally returns the same
  success for an existing fragment and an already-absent fragment, so retries
  are idempotent and the route is not an existence oracle.

  This capability is not optional cleanup. Moving a previously mirrored journal
  page to Intimate, or deleting it, first commits the local intent and then
  requires Creek to confirm withdrawal before Adepthood clears `vault_ref` and
  `vault_tags` or hides the deleted row. A missing capability, incompatible
  contract, refused credential, timeout, or malformed response leaves that
  content-free linkage in place as a durable retry marker and returns a truthful
  retryable 503. A same-entry cross-worker mutation lock serializes journal
  upserts, privacy changes, deletion, Voice Draft mirroring, and withdrawal;
  the application request transaction is committed before bounded network I/O.
  Thus a late writer cannot resurrect a page after withdrawal reports success,
  and no pooled request connection is held across Creek I/O.
- **UPLOAD** — a *required* capability for the document-upload surface,
  and gated entirely separately from JOURNAL: a vault that advertises
  `creek.journal` has said nothing about whether it accepts files, so
  the upload path checks `creek.upload` on its own
  (`store_upload`, `backend/src/services/creek_vault_upload.py`) and an
  unadvertised capability is refused locally with no request sent
  (`_upload`, `backend/src/services/creek_vault_client.py`). Adepthood
  `POST`s the document to the published `/v1/uploads` collection,
  carrying `filename`, `content_base64`, `external_id`, `timestamp`, and
  `tier` as JSON with the bytes base64-encoded — never a form-encoded
  file part, which both sides ban outright. There is no per-document
  URL: `external_id` is a field of the published request, so the vault
  keys idempotence off the body it reads rather than off a path
  adepthood assembled. Adepthood
  **names no source or content type**: the vault reads the extension
  off the filename and selects its own ingestor, so adepthood never
  parses, sniffs, or classifies the document. `external_id` is a
  deterministic digest of (owner user id, filename), which is what makes
  a re-send idempotent — the vault edits the same fragment in place
  rather than accumulating one per attempt — and it is a *digest*
  specifically so a filename, which is the user's own words about their
  life, never travels in a request line or an access log.

  Tier semantics match JOURNAL: the document's tier and the declared
  write ceiling are both the uploader's chosen tier, so the vault stores
  at exactly that depth and refuses any widening.

  Graceful degradation is finer-grained here than for JOURNAL, because
  an upload has **no local system of record** — if the vault will not
  take the document, it went nowhere, and the user has to be told which
  problem they have. An unreachable vault reports `VAULT_UNAVAILABLE`,
  and a call that failed mid-flight (or answered without durably
  storing) reports `DEGRADED`. `CAPABILITY_UNSUPPORTED` covers every way
  the route turns out to be closed to this caller: a vault that never
  advertised it, a vault that withdrew it between the handshake and the
  call, a vault refusing at the route with `unsupported_capability` or
  `incompatible_version` — routine rather than theoretical from contract
  0.8.0, which keys the advertised list on the caller's own declared
  minor — and a document at the `intimate` tier, which the wire cannot
  express at all. They are one status because they are one fact to the
  person waiting: this document is not going over, and no retry of the
  same request changes that. `DEGRADED` means the opposite, that another
  attempt may well succeed. All are
  answered as a `202` carrying the status and a self-serve message —
  never a 5xx, since an optional integration being absent is not a
  server fault. As with JOURNAL, **a failed upload is dropped, not
  queued**: there is no spool, because durably holding user document
  bytes outside the vault is a privacy decision nobody has made.

  Per-fragment classification tags are read from the response when the
  vault supplies them and are otherwise empty, which is the expected
  answer today rather than a failure — adepthood deliberately builds no
  second, local classifier.

  **Intimate documents are withheld, exactly as intimate journal entries
  are.** An `intimate` upload never reaches a vault: `store_upload` asks
  `wire_ceiling_for` whether the tier has a wire spelling before it
  probes anything, and `UploadRequest.tier` is typed to the two ceilings
  a remote caller may declare, so the answer is no and the document
  stops there. The 2026-08-08 amendment to ADR 0004's Decision 6 ruled
  otherwise, on the reasoning that the vault is the user's own corpus
  rather than a third-party service; that reasoning about the
  destination was never overturned, but upstream removed the premise
  underneath it at contracts 0.7.0 and 0.8.0. This section previously
  said as much itself, and the ADR's 2026-08-21 note records the
  supersession. The asymmetry with JOURNAL is closed rather than
  outstanding: both write paths withhold, for one reason, at one door.

  A vault's router still enforces the ceiling it *is* handed, so a vault
  declining to store at the declared ceiling refuses the write and
  adepthood degrades honestly rather than downgrading the tier to force
  a success.
- **VOICE_DRAFTS** — AI-authored expanded marginalia use Creek's dedicated
  `voice-drafts` resource, never `upload`, so model prose is fixed to the
  `ai-as-user` namespace with zero owner-voice weight. Adepthood addresses each
  draft by a content-free digest of its owner and marginalia identity, upserts
  it only after the local encrypted essay is committed, and drops any failed
  mirror without a queue or retry. A draft at an unrepresentable `intimate`
  tier is never sent; when a previously mirrored draft's source becomes
  intimate, Adepthood sends only the digest-bearing `DELETE`, at the widest
  representable ceiling, so no intimate prose crosses the wire.
- **REFLECT** — if absent, adepthood falls back to its existing cloud
  LLM reflection path
  (`select_reflection_llm`, `backend/src/services/creek_vault_reflect.py:158-190`).
  The same fallback fires for Creek's `empty` status, which yields no
  vault reflection exactly as an absent capability does — but not for
  its `escalate` care handoff, which is not a fallback at all (see the
  next bullet). An `ok` response none of whose
  notes survive the marginalia-kind translation above also falls
  back, rather than rendering an empty note set. A vault response is
  untrusted input: the number of notes adepthood will accept from one
  response is bounded, and each note's quote and note text are
  length-bounded, before anything is built from them. Additive fields
  Creek may add later are ignored rather than erroring, and its
  optional `essay` is read but never rendered. Content already flagged
  by the care gate never calls the vault for a reflection at all,
  regardless of vault availability.
- **The two related collections adepthood owns projections for.**
  `related_praxis` and `related_eddies` are optional on
  `ReflectionResponse` from contract 0.10.0. Adepthood reads them, but
  the *projection* is adepthood's own and belongs here rather than in
  Creek's contract: both are read item-wise fail-soft, so a page whose
  title, praxis vocabulary, description, fragment tally, or
  `YYYY-MM-DD` formation date does not survive is dropped alone rather
  than costing the reflection; both are bounded at Creek's published
  `maxItems`, in one place (`services.creek_vault_payload`), so the
  margin stays a note rather than a dashboard; and an absent, null, or
  wrong-typed collection reads as no pages rather than as a payload
  fault. They surface to the client only on a pass whose reflection the
  vault actually answered — a cloud fallback, a degraded vault, the
  privacy floor and the care short-circuit all publish empty
  collections, because pages presented beside cloud prose would relate
  the writer's own corpus to words their vault never wrote.
- **REFLECT over `/v1`** — the ratified request *body* carries no tier
  ceiling (`ReflectionRequest` is `additionalProperties: false` and
  publishes none), so the entry's own ceiling is declared in the
  `X-Creek-Tier-Ceiling` header instead, and adepthood still verifies
  the `tier_ceiling` and `routed_tier` the vault echoes back: what was
  asked for and what was applied are two separate claims. A care
  escalation is a **200, not an error**: it leaves the seam as
  `CreekVaultCareEscalationError` — deliberately outside the
  `CreekVaultError` hierarchy the read path degrades on — and the
  resonance handler answers it with adepthood's own reviewed care
  resources and no reflection, never with a cloud fallback and never
  with Creek's own copy.
- **A refused writer key on REFLECT and LETTERS (0.28 extension; content
  pin stays 0.22).** When a vault relays the writer's own provider key and
  the vendor refuses it, Creek 0.28 answers `POST /v1/reflections` and
  `POST /v1/letters/{external_id}` with `424 request_key_rejected`, retry
  disposition terminal; a caller declaring an older minor gets
  `503 temporarily_unavailable` for the same refusal. Those two calls
  declare `X-Creek-Contract-Version: 0.28` only to a vault whose handshake
  lists `0.28` in `supported_contract_minors`
  (`REQUEST_KEY_REJECTED_SINCE_MINOR`); every other call, and both calls
  against an older vault, keep declaring `0.22`. Creek gates nothing else
  on those two routes above 0.21, so the higher declaration changes no other
  answer they rely on. The code is matched exactly on those two routes,
  raised as `CreekVaultRequestKeyRejectedError` (a sibling of the
  unavailable type, never retried), and answered to the writer as
  `424 reflection_key_rejected` instead of `503 reflection_source_unavailable`.
  The refund and the no-fallback rule are unchanged: nothing is charged and
  the app provider is never asked. Creek's 0.28 bundle is not vendored
  yet, so the code is read outside `VaultErrorCode`, which mirrors the
  vendored 0.22 envelope; `backend/tests/test_creek_contract_0_28.py` pins
  the negotiation.
- **A busy durable job (0.29 extension; content pin stays 0.22).** Creek
  0.29 (Creek-Vault#2090) adds `busy` to the closed `JobFailureCode` of
  `GET /v1/jobs/{job_id}`: a durable `llm` classification or `embeddings`
  link pass that could not take the vault content-mutation lock within its
  bounded wait ends `failed` with `failure_code: "busy"`. Nothing was
  written and the condition is transient. The job-status poll alone declares
  `X-Creek-Contract-Version: 0.29` to a vault whose handshake lists `0.29`
  (`BUSY_FAILURE_CODE_SINCE_MINOR`), else `0.26` when that is listed, else
  `0.22`; both admissions and every other call keep `0.22`. Unlike
  `request_key_rejected`, which is final, `busy` joins the same bounded
  retry an unnamed failure does (`failure_code_is_final`); a run whose
  retries all end busy lands `failed` with `busy` recorded, or `ambiguous`
  with no reason if an earlier admission went unanswered. A busy pass never
  forgets the writer's stored key and never moves
  `classification_key_rejected`. `failure_code` is `VARCHAR(32)` with a
  CHECK, widened by migration `166523efc36e`.
  `backend/tests/test_creek_contract_0_29_busy.py` pins the negotiation
  against the vendored `creek_jobs_v029` snapshot.
- **A classification pass that used two routes (0.61 extension; content pin
  stays 0.22).** `inference_source` names one route for a whole pass, but when
  that route may not see `intimate` content (the shared pool, a cloud key, a
  writer's key) the vault sends `intimate` fragments to its own model. Creek
  0.61 (Creek-Vault#1921) adds `split_route` to the classification result of
  `GET /v1/jobs/{job_id}`: `true` when that happened, `false` when it did not.
  The job-status poll alone declares `0.61`, and only to a vault whose
  handshake lists it (`SPLIT_ROUTE_SINCE_MINOR`). Both values are carried on
  `VaultClassificationPass`; a missing or unreadable `split_route` is `None`,
  which means "not said" and never `False`. Neither is stored or shown yet.
  Anything that later tells a person where their entries were classified has to
  read both, or it would say intimate entries went to the pool when they did
  not. `backend/tests/test_creek_contract_0_61_split_route.py` pins this
  against the vendored `creek_jobs_v061` snapshot.
- **The owner's voice and related threads on REFLECT and LETTERS (0.35 and
  0.36 extensions; content pin stays 0.22).** Creek 0.35 (Creek-Vault#2126)
  writes a reflection or letter in the owner's own style — from their own
  writing, never adepthood's earlier output — for a caller declaring 0.35 or
  later, and reports `voice` (`owner` or `higher_self`); an earlier caller
  keeps the unchanged Higher Self prompt. Creek 0.36 (Creek-Vault#2127) adds
  `related_threads` (at most two) to reflections and `related_praxis`,
  `related_eddies` and `related_threads` (three, two, two) to letters, each
  omitted when nothing qualifies. The two calls declare `0.36` to a vault
  whose handshake lists it (`RELATED_SURFACES_SINCE_MINOR`), else `0.28`,
  else `0.22` (`keyed_generation_minor`); every other call is unchanged.
  Threads reach `ResonanceResponse.related_threads`. A letter's voice and
  pages are cached on the margin note (`essay_voice` under a CHECK, and
  `essay_related` as encrypted JSON; migration `d94d894e18f8`) and served on
  `MarginaliaResponse`, so a reopened letter still says "In your own voice"
  and still shows its pages; an app-provider letter carries neither (#3778).
  `backend/tests/test_creek_contract_0_36_related_voice.py` pins the
  negotiation and projection against the vendored `creek_related_voice_v036`
  snapshot.
- **Past notes on REFLECT (0.63 extension; content pin stays 0.22).** Creek 0.63
  (Creek-Vault#2288) reads a reflection beside at most three of the writer's own
  past notes and names the one a margin note draws on (`past_note`: title, day,
  relation, a checked quote, and the entry's own id when it is a page of this
  journal). The call declares `0.63` only to a vault whose handshake lists it
  (`reflection_minor`) and then sends `journal_external_id`, the id the journal
  write used. The past note is kept on the margin note
  (`marginalia.past_note`, encrypted JSON, and `past_note_entry_id`; migration
  `c7e2a9f41b60`) and served on `MarginaliaResponse`. It is a copy of another
  page, so `services/past_notes.py` keeps one only from a page that is neither
  deleted nor Intimate, and removes it from every margin when that page is
  deleted or made Intimate. `backend/tests/test_creek_contract_0_63_past_notes.py`
  pins the negotiation and projection against the vendored
  `creek_past_notes_v063` snapshot.
- **Completed habits (0.66 extension; content pin stays 0.22).** Creek 0.66
  (Creek-Vault#2392) adds `completion-checks`: `POST /v1/completion-checks`
  reads one entry beside the habits and practices its writer tracks and answers
  which of them the writer says they did, each resting on the writer's own words.
  A model decides or the vault refuses; neither side has a rule that stands in
  (#4159). It is called only when a vault-bound writer asks for a reflection or
  a check, only for a vault that advertises it and lists `0.66`
  (`COMPLETION_CHECKS_SINCE_MINOR`), and never for an Intimate entry. What
  leaves is the entry, its tier, and each candidate's index, name, kind and
  unit; no row id does. The writer's key rides it as it rides a reflection, and
  hits a relayed key did not pay for are not kept. A vault's hit meets the same
  anchoring an app provider's does. A vault that is older, away, refuses, runs
  out of time or answers `not_checked` leaves the entry unchecked (`checked:
  false`), costs the pass none of its notes, and is never answered elsewhere.
  `backend/tests/test_creek_contract_0_66_completion_checks.py` pins the
  negotiation and projection against the vendored
  `creek_completion_checks_v066` snapshot.
- **What a letter is read beside (0.67 extension; content pin stays 0.22).** Creek
  0.67 (Creek-Vault#2531) takes three more things with a letter request: the
  Course's map in pieces, each with the Frequency and Phase it is about
  (`course_pieces`), the id the entry's journal write used, and whether this
  app's distress screen flagged the entry (`care`, sent in the map's place). The
  vault decides where the entry stands and uses only the pieces about that place.
  They are sent only to a vault whose handshake lists `0.67` (`letter_minor`); any
  other is sent the request it always was. The answer's `past_notes` names every
  past note the letter was shown. The pages of this journal among them are
  recorded with the letter (`lettersource`), in the transaction that keeps it, so
  the letter goes when one of them is deleted or made Intimate. A letter shown a
  page that has gone by the time it arrives is not kept, and its unit is handed
  back (#4180). `backend/tests/test_creek_contract_0_67_letters_beside.py` pins the
  request and the answer against the vendored `creek_letters_beside_v067` snapshot.
- **WHEEL** — if absent, or if the vault does not advertise it,
  `fetch_vault_wheel` returns `None` before any call is made
  (`backend/src/services/creek_vault_wheel.py:128-147`). A malformed or
  refused payload degrades exactly like every other capability: a
  non-2xx response is classified into the `CreekVaultError` hierarchy by
  `_read_failure`
  (`backend/src/services/creek_vault_client.py:1065-1090`), and a 2xx
  that will not decode, is missing a required field, or echoes a ceiling
  wider than adepthood accepts becomes `CreekVaultPayloadError`
  (`_wheel`, `creek_vault_client.py:1552-1588`) — rather than surfacing
  a raw `pydantic.ValidationError` as an earlier version of this client
  once did, the one deliberately un-normalized error path it used to
  have. The read path catches only that error hierarchy
  (`_read_balance`, `creek_vault_wheel.py:106-125`). A well-formed
  balance then still has to clear domain-range validation (stage numbers
  in range, fullness in `0.0..1.0`, all ten stages present with no
  duplicates) or `fetch_vault_wheel` returns `None` all the same. So does
  a *valid* all-zero wheel — creek's documented answer for an empty or
  wholly-unclassified corpus — because it carries no information and
  would blank a Map the local computation can fill
  (`_carries_signal`, `creek_vault_wheel.py:85-95`). Any of these causes
  `select_wheel_balance` to fall back to computing the balance locally
  (`creek_vault_wheel.py:170-183`).
- **WHEEL over `/v1`** — the ratified surface publishes no request field
  and no query parameter for a ceiling, so the read declares `personal`
  in the `X-Creek-Tier-Ceiling` header, and verifies the ceiling the
  vault echoes back besides — refusing a payload claiming a wider one.
  `personal` is the honest maximum: intimate content never reaches the
  vault from adepthood, and Creek independently caps a network consumer
  below intimate. It matters that it is declared rather than defaulted,
  because Creek ranks unclassified fragments with `personal`, so a read
  left at the server's `open` default counts only classified open-tier
  material and reads back as an all-zero wheel on a young corpus. That
  all-zero answer is still a valid one rather than a failure when the
  corpus really is empty, and falls back to the locally-computed
  balance by the same `_carries_signal` rule above.
- **CLASSIFY** — has **no call site anywhere in `backend/src`**.
  This is the still-unratified per-entry operation, not Creek's
  whole-corpus pipeline. Adepthood does not improvise a request shape for it.
- **PIPELINE** — after a journal entry or document is stored, Adepthood drives
  the connected corpus through semantic classification and linking. Contract
  0.14 serves `llm` classification and `embeddings` as durable jobs; their
  opaque ids are persisted and polled through `GET /v1/jobs/{job_id}`. A
  journal trigger reaches classification only. A document trigger additionally
  prepares embeddings and then materialises eddies and threads. Every rung is a
  model's judgment (#3817, Creek-Vault#2155): a classification answered with
  `method: "rules"` is refused and recorded `failed` with the reason
  `inference_unavailable`, never as progress, and Creek's `temporal` link
  method — which wrote nothing — is never requested.
  Foreground clocks bound only the originating HTTP request: accepted work
  continues with capped polling/retry backoff, and startup resumes in-flight
  rows. A content-free `vaultpipelinefollowup` marker closes the PostgreSQL
  finish-vs-join race: a write arriving after the admitted snapshot produces
  one serial classification follow-up, even if terminalization already owns
  the active run row. Counts in `vaultpipelinerun` come from Creek's terminal
  result. A classification row also keeps `praxis_marked` (#3814), the
  dashboard's "Read for praxis" count, but only from a vault whose handshake
  lists contract 0.43 (Creek-Vault#2158), from which that count is the model's
  verdicts alone; through 0.42 it counted what a keyword table added after the
  model, so from such a vault the column stays `NULL`. Creek serves the same
  body to every declared minor, so the handshake's list, not the declared
  minor, is what tells the two apart, and 0.43 is never declared. The
  classification request omits `retier`, so ontology enrichment never rewrites
  the `public` or `personal` tier submitted on the original write.
  Linkers wait for what they depend on. Creek's LLM classification holds the
  vault's content lock and the consumer's one job slot for its whole pass, so
  before each linker the ladder first adopts a classification admitted
  mid-climb (joining it with its own scope, polling it to its end, and
  resuming from the successor that join queued), then reads Creek's 0.34
  `GET /v1/pipeline/status` jobs: a detached climb waits out a job still
  queued or running for up to the polling ceiling, and a request never waits.
  Eddies and threads run only once an embeddings pass completed, because over a
  cold cache they cannot finish inside their 45-second synchronous deadline. A
  rung held back for either reason is recorded `deferred`: no socket opened, no
  attempt counted, and its stage window left open. A linker Creek kept
  refusing with `503 temporarily_unavailable` closes `failed` with
  `failure_code = busy`, not `ambiguous`, because each refusal said nothing was
  written. `POST /vault/pipeline/run` ("Try to fix now" on the Corpus
  dashboard) queues one `on_demand` pass, the same window-free whole ladder a
  drained bulk upload gets, for the caller's own vault: `202` once queued,
  `409 pipeline_already_running` while any rung is queued or attempted, and
  limited per account like `POST /corpus/import/complete`.
  `POST /vault/pipeline/stages/{stage}/run` (one row's "Retry" or "Complete"
  in the dashboard's stage table) queues that one rung alone under
  `on_demand_stage`, window-free, with nothing climbed after it. A deeper pass
  another write already left waiting (a document import's, say) is neither
  folded into the press nor dropped: the pressed classification runs alone, and
  once it ends that pass is queued under its own scope. It needs no
  new Creek route: classification is the same `POST /v1/classifications`, a
  linker the same `POST /v1/links` with its `method`. `202` with `started`,
  or `already_running` when that rung was already going; `409
  pipeline_already_running` while another rung is going or the vault itself
  reports a pass; and `409 stage_waiting_on_earlier` for what the ladder
  already holds a rung back for: a linker before any classification landed,
  or eddies and threads before a finished embeddings pass.

## Intimate-tier content: pointer only

The rule governing whether, and how, intimate content may ever cross
the adepthood-to-vault seam is recorded in
[ADR 0004](adr/0004-creek-vault-http-application-boundary.md),
Decision 6, not in this document. **It differs by surface**, and the
split is deliberate:

- **Journal entries — content skip plus required withdrawal.** The
  ciphertext/attested transit topology in Decision 6 (a)–(d) is
  **entirely unshipped**, so an `intimate` body still never crosses the vault
  boundary. A page that was never mirrored short-circuits without a vault call.
  A page that has a prior `vault_ref`, however, sends the content-free
  JOURNAL_WITHDRAW request described above and remains visibly Intimate with a
  retry marker until Creek confirms absence. No intimate journal *content* is
  transmitted in either case.
- **Document uploads — skip-only too, since 2026-08-21.** An `intimate`
  document sent to `POST /corpus/import` is withheld before the vault
  is probed, because `/v1`'s tier vocabulary has no `intimate` member
  and adepthood's one door onto it refuses rather than narrowing. That
  door was `POST /journal/upload` when this was written; the route has
  since been retired and the import route reaches the same
  `services.creek_vault_upload.store_upload`, so the rule is unchanged
  and only its address is. The
  2026-08-08 amendment to Decision 6 ruled that this surface could
  forward such a document; contracts 0.7.0 and 0.8.0 removed the premise
  that made it possible, and ADR 0004's 2026-08-21 note records the
  supersession.

There is no longer an asymmetry between the two surfaces: no intimate
material of any kind is transmitted to any vault today. The only call caused by
an Intimate transition is a content-free withdrawal of a previously mirrored
journal resource.

## Vault tenancy: pointer only

Tenancy is not part of Creek's `/v1` wire contract at all — none of
`ReflectionRequest`, `JournalUpsertRequest`, `/v1/wheel`, or
`CapabilitiesResponse` carries a tenant field to document here. The
rule governing how adepthood copes with that absence — binding a
configured vault to exactly one adepthood user — is recorded in
[ADR 0004](adr/0004-creek-vault-http-application-boundary.md),
Decision 7, not in this document.

## Vault-agent access tokens (adepthood-owned)

Adepthood is the OAuth 2.1 authorization server for the agents a person
connects to their vault (adepthood #3532, #3533); the vault's `/mcp` endpoint
is the resource server and verifies what Adepthood issues
(Creek-Vault#1963). Both sides keep this claim set in lock-step.

**Discovery.** `GET /.well-known/oauth-authorization-server` (RFC 8414) names
`token_endpoint` (`/oauth/token`), `jwks_uri` (`/.well-known/jwks.json`) and
`revocation_endpoint` (`/oauth/revoke`) under the issuer `OAUTH_ISSUER_URL`.

**Acceptance clients (observed 2026-10-24).** Claude Code uses the CIMD client
id `https://claude.ai/oauth/claude-code-client-metadata`, with declared redirects
`http://localhost/callback` and `http://127.0.0.1/callback`; the authorize request
adds the port of its loopback listener. It does not use dynamic registration.
OpenClaw uses DCR with `http://127.0.0.1:8989/oauth/callback`, including its port.
ChatGPT uses a per-app callback, `https://chatgpt.com/connector/oauth/{callback_id}`;
`https://chatgpt.com/connector_platform_oauth_redirect` is legacy, for already
published apps only. The per-client journeys pin these shapes. The network-isolated
Claude journey arranges a validated fresh CIMD cache rather than fetching the
vendor over the internet; backend route/service tests cover fetching, expiry and
refusals.

**The access token** is a JWT, `ES256` over P-256:

| Part | Value |
| --- | --- |
| header `alg` | `ES256`, and nothing else |
| header `kid` | the RFC 7638 thumbprint of the signing key; selects a key in the JWKS, whose own `alg` is `ES256` |
| header `typ` | `at+jwt` (RFC 9068); no `crit` header |
| `iss` | the issuer, exactly as the metadata publishes it |
| `sub` | the account's stable, opaque consumer identity (below) |
| `aud` | ONE string: the account's own vault MCP URL, the RFC 8707 `resource` the person approved |
| `scope` | the approved grants, space-separated, in server order: `vault:read`, `vault:desk`, `vault:journal`, `vault:pipeline` (and `offline_access` when approved, which the vault ignores) |
| `client_id` | the OAuth client id of the agent (RFC 9068), so the vault can audit per agent (Creek-Vault#1976) |
| `iat`, `exp` | issue time and issue time plus 600 seconds |
| `jti` | a random id |

No claim carries an email, a name, or any vault address other than `aud`.

**`sub`.** On a managed vault, the `consumer_identity` provisioning handed the
vault (`vaultactivation.consumer_identity`, the same value in the provisioning
handoff): a managed vault pins `sub` to exactly that. On a self-hosted vault,
which was never provisioned, `adepthood-account-` followed by 32 hex digits of
an HMAC of the account id under a key derived from the deployment secret --
stable, and meaningless outside Adepthood. One person is one `sub`; the agent
is `client_id`.

**Refresh tokens** are issued only when the person checks `offline_access` on
the consent page. Otherwise the token response omits `refresh_token` and no
refresh-token row is stored. They are opaque (`rt_` plus 256 random bits), stored only as a
SHA-256, valid 30 days and rotated on every use. Presenting a rotated-away
token revokes its whole rotation family and answers `invalid_grant`; a replayed
authorization code revokes every refresh token under its grant. Errors are the
RFC 6749 codes (`invalid_request`, `invalid_grant`, `unsupported_grant_type`,
`invalid_scope`) plus RFC 8707's `invalid_target`.

A client requesting only the `vault:` permissions receives a 600-second access
token and no refresh token, even if it previously received refresh tokens for
those permissions. To stay connected it must request `offline_access` and the
person must check that choice. Otherwise the client starts a new browser
approval when its access token expires; the server never silently adds that
permission to the request or the approved subset.

**The key set.** `OAUTH_SIGNING_KEYS` lists PEM P-256 private keys newest
first, the shape of `JOURNAL_ENCRYPTION_KEYS`: the first signs, all are
published, so rotation is add-new, redeploy, drop-old. The JWKS response is
cacheable for 300 seconds, the vault's own key-set TTL. Unset in production or on a
hosted platform, nothing is signed (503); unset on a laptop or in CI, one
process-local key is generated so the flow works end to end.

**Revocation lands within one access-token lifetime.** Revoking a refresh token
(RFC 7009) or the grant (`agent_grant.revoked_at`, from Settings) fails the
agent's next refresh; an access token already issued runs out its ten minutes,
because the vault verifies tokens offline and never calls back.

## Agent grants in plain words, and the Settings list (adepthood-owned)

**Choosing permissions (adepthood #3544).** The consent page offers a checkbox
for each requested permission. Only requested `vault:read` and `vault:desk` are
checked by default; journal, pipeline and staying connected are opt-in. The
server bounds submitted choices by the signed request, rejects unrequested or
malformed choices, and records exactly the approved subset in the code,
`agent_grant.grants`, and token scope. Unchecking every permission returns
`access_denied` without creating a code or grant. A narrower refresh request
also omits a replacement refresh token if its scope drops `offline_access`.

A person reads what an agent may do twice: on the consent page before they
approve it (adepthood #3532), and under Settings, "Where your writing lives",
"Agents that may read your vault", beside the control that stops it (#3534).
Both surfaces use one mapping, word for word, and neither ever shows a scope
name:

| Grant (`scope` name) | What a person reads |
| --- | --- |
| `vault:read` | Read and search your Open and Personal writing |
| `vault:desk` | Draft and reflect from your Open and Personal writing |
| `vault:journal` | Add journal entries |
| `vault:pipeline` | Re-sort your Corpus |
| `offline_access` | Stay connected without asking you again |

The mapping is owned by `backend/src/services/oauth_consent_copy.py`
(`GRANT_DESCRIPTIONS`) and mirrored by
`frontend/src/features/Settings/agentsCopy.ts` (`AGENT_GRANT_PHRASES`);
`frontend/src/features/Settings/__tests__/agentGrantDrift.test.ts` reads the
Python and fails when the two disagree. A grant the screen has no phrase for is
not rendered at all. The vault's own tool-profile documentation
(Creek-Vault#1964, #1969) should quote this table rather than restate it.

**The routes**, keyed on the caller's token alone -- no account id is accepted
from a path or a body:

- `GET /vault/agents` -- every `agent_grant` the account holds with
  `revoked_at IS NULL`, newest `created_at` first:
  `[{id, name, grants[], created_at, last_used_at, redirect_host}]`. `name` is
  the agent's own `client_name`, `null` when it gave none; `grants` are scope
  names in server order; `last_used_at` is stamped on every code exchange and
  refresh (roughly every ten minutes while an agent works), not per vault call;
  `redirect_host` is the host of the agent's first registered redirect.
- `DELETE /vault/agents/{agent_id}` -- sets `agent_grant.revoked_at` and revokes
  every refresh token under the grant, in one commit; `204`, again `204` for a
  grant already revoked (its first `revoked_at` is kept). Another account's id
  is the same `404 {"detail": "agent_not_found"}` as a missing one, audited as
  `resource_access_denied`.
- `GET /vault/connection` carries `mcp_address`: the vault MCP URL in the one
  spelling the authorization server compares a `resource` in (so it is exactly
  the `aud` the agent's tokens will name). Nothing connected returns `null`.
  A managed binding keeps its private `vault_url` hidden. Once the allocation
  is ready, authenticated per-allocation discovery must name this account's
  exact MCP resource and this deployment's exact issuer before `mcp_address`
  is returned. Otherwise it remains `null`, and Settings says "Adepthood can’t
  show an agent sign-in address for this vault yet." Existing agent Stop
  controls remain available. The public resource is the handed-off `/v1` URL with `/v1`
  dropped and `/mcp` added, exactly `account_vault_resource`'s derivation.

**Authenticated agent discovery (0.24 extension; content pin stays 0.22).**
Creek-Vault#1974 stores OAuth configuration per allocation, including a safe
rollout for older allocations. Presence of a ready binding, or the shared
edge's unauthenticated RFC 9728 metadata, cannot establish that one allocation
has been rolled. The existing authenticated `GET /v1/capabilities` therefore
adds `agent_mcp: {resource, authorization_server} | null` in discovery 0.24;
older declared minors omit it. The producer reports it only for an actually
mounted, OAuth-enabled public MCP surface. Managed private-TLS routing, whose
public router has no `/mcp` route, remains `null` even with OAuth runtime vars.

Adepthood's capability fetch is already unversioned discovery. Its optional
parser validates exactly two bounded public HTTPS URLs and retains their
verbatim spellings. It returns only the independently derived owned resource,
never unrecognized metadata, and only when both resource and issuer match
exactly. An absent, malformed, disabled or unavailable extension hides only
the unconfirmed address; it does not disable an otherwise valid content
handshake.
Automatic address confirmation requires this 0.24 discovery extension at
runtime. An older allocation can already support OAuth while omitting that
metadata; a missing address does not assert that its existing agent sign-ins
are disabled.

Connection reads also gate Journal and import surfaces, so optional address
discovery has its own **1-second total network budget**, covering DNS admission,
client construction and the entire handshake. Ordinary content-call deadlines
are unchanged. The route shares one owner-scoped config and one activation
read; every scalar is copied before an unconditional commit, including paths
that cannot probe or will use the cache. DNS and HTTP never hold that connection.

A bounded process-local cache keeps up to **256** public address/null results,
with **15-second positive** and **5-second negative** lifetimes. Its key is a
framed digest of account, exact binding URL, credential, expected resource,
issuer and activation/job identity. No raw credentials, clients or full
handshakes remain in that cache. Current ownership, managed READY state and
issuer are checked before every hit, so local revocation wins immediately and
credential, binding, issuer or allocation changes require a new proof.

Expired positives are never used when a new probe fails. A same-generation
allocation rolled after its original handoff is observed once the brief cache
expires (at most 5 seconds for an unconfirmed address), without a new handoff or
migration. Ordinary status timestamps do not invalidate an otherwise unchanged
binding. Caller cancellation propagates and does not become cached failure.

This metadata extension is separate from content negotiation: all versioned
content calls still declare `X-Creek-Contract-Version: 0.22`, and the discovery
response must continue advertising support for that minor. Canonical 0.24
schemas and ready/disabled discovery fixtures live separately under
`backend/tests/fixtures/creek_discovery_0_24`; they do not replace the vendored
0.22 content bundle. Their source is [Creek-Vault commit 541e1dc](https://github.com/Geoffe-Ga/Creek-Vault/tree/541e1dc5593153129d5af2f9dfeddc30d6850834/docs/contracts/adepthood-v1).
The managed card's browser seam is tracked by #3546.

Re-approving a revoked agent clears `revoked_at` and restarts `created_at`, so
it reappears on the list; refresh tokens minted under the earlier consent stay
dead.

## Recent agent activity (adepthood-owned)

Under the agent list, Settings shows "Recent activity": up to twenty of the
vault's most recent calls, each as who asked, what for, how long ago, and a
small "Refused" marker on a call the vault turned down before it ran -- under
the one line "What each agent asked for, never what it read." (#3535). It is
read when the screen opens and again each time it is returned to; it is never
polled.

**The route.** `GET /vault/agents/activity?limit=` (1-200, default 50; the
screen asks for 20) reads Creek's `GET /v1/agent-activity` (contract 0.22,
Creek-Vault#1968) through the caller's own resolved vault, declaring the
content-free `open` ceiling and sending `limit` and nothing else. It answers,
always with `200`:

```json
{"status": "ok", "rows": [{"agent": "Adepthood", "tool_label": "Saved a journal entry", "at": "2026-10-24T17:40:03Z", "outcome": "admitted"}]}
```

`status` is `unavailable` with no rows for every way the vault could not be
read -- nothing connected, a vault not advertising `agent-activity`, a refusal,
an unreadable or off-schema answer, a transport failure -- and the screen says
it could not check, never "nothing yet". Each such degrade is logged through
`services.creek_vault_read.log_read_degraded`, whose fields are a closed
vocabulary.

**Content-free, twice over.** The adapter
(`backend/src/services/creek_vault_activity_wire.py`) validates Creek's answer
strictly against the vendored `AgentActivityResponse`: a fifth field on a row,
anything extra on the envelope, an outcome outside `admitted | refused`, a
`tool` or `consumer` outside its published pattern, a naive instant or more
than 200 rows refuse the whole answer. The route then re-projects each row onto
four fields in adepthood's own words (`backend/src/services/
vault_agent_activity_copy.py`), and both response models forbid extra fields,
so no argument, fragment id, path or prose can cross it whatever a vault sends.
Creek's `consumer` stamp and `tool` name are keys and are never echoed.

**What a tool reads as.** One past-tense phrase per audited tool name --
`creek.draft` "Drafted an essay", `creek.reflect` "Asked for a reflection",
`creek.link` "Tried to re-sort your Corpus", `creek.mine` "Looked for seeds in
your writing", `creek.journal` "Saved a journal entry", and so on -- and
"Other" for a tool with no phrase. `outcome: admitted` means only that the
call passed the vault's pre-dispatch gates; the audit chain never records what
a tool returned, so neither can this list.

**Who a row names, and the attribution limit.** Creek stamps each call with
the static bearer's consumer name, or, for an agent's OAuth token, the token's
`sub` -- which names the *person*, not the agent, until Creek-Vault#1976 stamps
the agent's `client_id` instead. So the route names a row only from stamps the
account owns, most specific first:

| The stamp is | The row says |
| --- | --- |
| a `client_id` of one of the account's grants | the agent's own name ("An agent that did not give its name" if it gave none), or "An agent you stopped" once revoked |
| `adepthood` (the app's own calls on a self-connected vault) | Adepthood |
| the account's managed-vault consumer identity | "Adepthood or one of your agents" -- the app's own `/v1` calls and every agent's `sub` share it -- or "Adepthood" while no agent was ever approved |
| the account's derived agent subject (a self-connected vault's `sub`) | One of your agents |
| anything else | Something else with access to your Corpus |

Today the first rule matches only a static consumer an operator named after an
agent's client id; once #1976 lands it names every agent, with no change here.
A cross-tenant test pins that a stamp naming another account's agent is
"something else" for everyone but its owner.
