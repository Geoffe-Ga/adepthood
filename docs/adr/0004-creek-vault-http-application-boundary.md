# ADR 0004: Creek Vault application boundary moves to HTTP/JSON; MCP retained for agents

- **Status:** Accepted
- **Date:** 2026-07-31
- **Issue:** [#2044](https://github.com/Geoffe-Ga/adepthood/issues/2044)
  (epic [#2043](https://github.com/Geoffe-Ga/adepthood/issues/2043))
- **Pinned contract version:** 0.22.0 (tracks Creek's published
  constant; the pin opened at 0.2.0 with the 2026-07-31 note at the end
  of this document, moved to 0.8.0 with the 2026-08-19 note, which
  records why that move became a prerequisite rather than housekeeping,
  moved to 0.10.0 with the 2026-08-30 note, moved to 0.14.0 with
  the 2026-09-05 note, moved to 0.15.0 with the 2026-09-06 note,
  which adopts the AI-attributed Voice Draft resource, moved to 0.16.0
  with the 2026-09-12 note, which adopts journal withdrawal, moved to
  0.17.0 with the 2026-10-15 note, which adopts vault-written letters, and
  moved to 0.18.0 with the 2026-10-20 note, which adopts request-scoped keys
  on a managed vault, moved to 0.21.0 with the 2026-10-22 note, which
  adopts the coded model-call cap on both model-backed routes, and moved to
  0.22.0 with the 2026-10-24 note, which adopts the content-free agent-activity
  read)

## Context

Adepthood's Creek Vault client and Creek's actual published surface
have drifted in five concrete places, discovered while auditing the
seam for this ADR:

1. `reflect` is registered on Creek's server as three positional
   parameters — `(content, entry_ref, privacy_tier_ceiling)`
   (`creek-tools/creek_mcp/server.py:332-346`) — while adepthood's
   `_content_params` sends only `{consumer, body, tier_ceiling}`
   (`backend/src/services/creek_vault_client.py:277-279`). There is no
   `entry_ref` on our side and no `consumer` on Creek's.
2. `wheel` accepts `privacy_tier_ceiling` only
   (`server.py:349-358`), while adepthood sends
   `{"consumer": CONSUMER_ID}` (`creek_vault_client.py:426`) — the
   opposite mismatch.
3. Creek's `reflect` returns `{status, tool, tier_ceiling, routed_tier,
   notes[], essay_grounded, essay?}`, each note exactly `{quote, kind,
   note}` (`creek-tools/creek_mcp/tools/reflect.py:479-490`), while
   adepthood's client reads a bare scalar
   `payload.get("reflection")` (`creek_vault_client.py:406-407`) and
   never touches `notes`, `essay`, or `essay_grounded`.
4. Creek's `wheel` returns `{status, tool, tier_ceiling,
   total_classified, unclassified, wheel: {F1..F10: {name, count,
   share}}}` (`creek-tools/creek_mcp/tools/wheel.py:95-110`), while
   adepthood validates against its own `WheelBalanceResponse{aspects:
   [{stage_number, aspect, fullness}]}` (`backend/src/schemas/wheel.py`)
   — a different shape entirely, not a renamed field.
5. Adepthood's version gate compares `_CONTRACT_MAJOR` only
   (`creek_vault_client.py:79`, applied at `:242`). On a pre-1.0
   contract the major component is pinned at `0` by definition, so
   this comparison can never observe a minor bump — and on a pre-1.0
   contract a minor bump *is* the breaking change (semver makes no
   compatibility promise below 1.0.0 at any granularity finer than the
   whole number before the first dot). A major-only gate on this
   contract is therefore a no-op by construction: it will pass every
   version pair adepthood could ever see until Creek ships 1.0.0,
   which defeats the entire purpose of a compatibility check.

None of this is new tension so much as unfinished business: #950 drew
the first machine-readable draft of this contract, and creek-vault#1072
is the tracking issue for a canonical, ratified `/v1` contract on
Creek's side. As of this writing creek-vault#1072 is **open and has
shipped nothing** — `docs/contracts/` does not exist in creek-vault,
and `docs/decisions/` there holds only
`2026-05-23-frequency-naming.md` and
`2026-06-30-adepthood-creek-mcp-contract.md`. Creek's actually-running
server publishes `CONTRACT_VERSION = "0.2.0"` and `ONTOLOGY_VERSION =
"aptitude-wavelength/2026-05-23"` today
(`creek-tools/creek_mcp/contract.py:18`), and that published pair is
what this ADR pins against — not a guess at what `/v1` will eventually
say. Issue #1939 (open, unmerged) is the companion document that will
record Adepthood's current-state MCP integration; it is cited here by
number only, since it has not shipped any file this ADR can point to.

The five divergences above are not visible to an operator today
because every one of them currently normalizes to the same
`CreekVaultUnavailableError` (`backend/src/domain/creek_vault.py:115`)
— a malformed reflect response, a rejected wheel payload, and a
genuinely offline vault all present identically. A misconfigured
integration is indistinguishable from an absent one, which is exactly
why this ADR treats "the version gate does nothing" as a defect worth
fixing rather than a cosmetic detail.

## Decision 1 — HTTP/JSON `/v1` is the application boundary; MCP remains Creek's agent adapter

> **AMENDED 2026-08-22:** shipped and closed out — the cutover is
> complete, the `mcp` pin is gone, and MCP is agent-facing only. See
> the note at the end of this document.

Adepthood's backend is a deterministic consumer: it knows at build
time that it needs exactly four operations — capability discovery,
journal upsert, reflection, and wheel/balance read. It never needs to
*discover* a tool at runtime, never prompts a human through Creek,
and never receives a sampling or elicitation request. Every property
MCP adds beyond request/response — tool discovery, prompts, resources,
sampling, elicitation, agent-to-agent interop — solves a problem
adepthood's backend does not have, at the cost of a heavier client
(session/framing, `tools/call` indirection) for a caller who already
knows exactly which four calls it will make and when.

MCP is not going away: CrawDad, Claude Code, and Hermes are genuine
agents that benefit from tool discovery and the rest of the protocol,
and they keep talking to Creek over MCP exactly as they do today. Both
adapters — the new HTTP/JSON `/v1` boundary and the existing MCP
surface — call into one behavioral Creek; this is a second front door,
not a fork of Creek's logic.

**Rejected — staying on MCP for the application boundary:** MCP's
session/tools-call indirection buys agent ergonomics adepthood's
backend never uses, while adding transport surface the version-drift
bugs above already show is easy to get wrong twice. Reopen this if
adepthood's backend itself becomes an agent host that needs runtime
tool discovery against Creek — it does not today.

**Rejected — a custom JSON-RPC surface:** reinvents versioning,
error-shape, and content-negotiation conventions that plain HTTP/JSON
with a versioned path prefix already gives us for free, for no
capability gain. Reopen only if Creek's own `/v1` design commits to
JSON-RPC and it is cheaper to follow than to diverge.

**Rejected — gRPC:** buys strict schemas and streaming neither side
needs yet, at the cost of codegen tooling in two languages and a
protobuf contract to keep in lockstep with the same `/v1` surface this
ADR is already pinning in JSON. Reopen if wheel/reflect payloads grow
large enough that JSON's overhead becomes the bottleneck, or if Creek
adopts gRPC as its canonical transport.

## Decision 2 — The domain seam is retained; this is an adapter swap, not a rewrite

`domain/creek_vault.py`'s `CreekVaultClient` protocol, its value
objects (`VaultIngestRequest`, `VaultClassification`,
`VaultWheelBalance`, `HandshakeResult`, …), the fail-closed
`tier_ceiling_for` (raises rather than defaulting to `OPEN` on an
unrecognized classification), and the `CreekVaultError` /
`CreekVaultUnavailableError` / `CreekCapabilityUnsupportedError`
hierarchy all stay exactly as they are. Only the adapter underneath —
today `McpCreekVaultClient` in `services/creek_vault_client.py` — gets
an HTTP/JSON sibling implementing the same protocol. Every caller
(`creek_vault_write.py`, `creek_vault_reflect.py`,
`creek_vault_wheel.py`) is unaffected, because none of them import the
transport directly.

**Rejected — rewriting the seam alongside the transport:** the domain
protocol was already deliberately transport-agnostic (see its module
docstring: "no FastAPI, no SQLModel/DB, no `httpx`"); touching it at
the same time as the transport would conflate two independent risks
and make it impossible to tell whether a regression came from the new
wire format or from a seam redesign.

## Decision 3 — Pin the advertised version to Creek's published 0.2.0

`CONTRACT_VERSION` in `domain/creek_vault.py` moves to `"0.2.0"`
(matching `creek-tools/creek_mcp/contract.py:18` exactly) alongside
this ADR and the contract doc rewrite, and
`backend/tests/test_contract_version_docs.py` enforces that all three
— the constant, the ADR's pinned-version bullet, and the contract
doc's version bullet — agree.

**Rejected — keeping the old draft string
(`"0.1.0-draft"`):** no server, past or present, ever published that
string; it was a placeholder from the pre-implementation contract
draft (#950) and is not meaningfully comparable to a real semver —
there is no "0.1.0-draft" to be exact-minor-compatible *with*. It is
retired as of this ADR and must not reappear in the contract doc.

**Rejected — guessing the number creek-vault#1072 will bless for
`/v1`:** creek-vault#1072 has shipped nothing; asserting a `/v1`
version now would be exactly the failure mode this ADR exists to end
— a mirrored shape or number nobody on the other side ratified. Every
`/v1` payload shape in this ADR and its companion doc is marked
`PENDING creek-vault#1072` for that reason, and the pin above tracks
only what Creek has actually published.

## Decision 4 — Exact-minor compatibility while pre-1.0

The ratified rule, quoted verbatim: "While the contract is pre-1.0,
client and server must match on **exact `major.minor`**. At 1.0 and
beyond, the rule relaxes to major-match with forward-compatible
minors."

Two worked examples, both explicit because off-by-one bugs live in the
boundary case: a client pinned to `0.2.x` talking to a server
advertising `0.3.0` **must be rejected** — that minor bump is,
pre-1.0, the breaking change the exact-match rule exists to catch. A
client pinned to `0.2.1` talking to a server advertising `0.2.7`
**must be accepted** — same minor, patch is free to vary.

A version-mismatch handshake failure during this pre-1.0 window is the
gate *working*, not a regression to chase down as a bug. The only
correct remedy is to align the two versions — bump adepthood's pin, or
wait for Creek to align — never to widen the comparison back toward
major-only or drop the check. Widening the comparison is exactly the
mistake Decision 3 above is retiring.

Runtime consequence: a version mismatch degrades to the local fallback
exactly like any other unavailable vault, but it must raise a
*distinguishable* signal rather than folding into the generic
unavailable path — telemetry counts it as `vault_incompatible_version`
(#2049) so a version-skew incident is visible separately from a vault
that is simply unreachable. The comparison code itself — replacing
`_CONTRACT_MAJOR` with an exact-minor check and wiring the distinct
counter — lands in #2045; this ADR fixes the rule the code must
implement, not the code.

**Rejected — the major-only comparison:** shown above (Context, point
5) to be a no-op on a contract whose major is pinned at `0` — it
cannot detect the very drift class (minor-version breakage) that
matters most before 1.0.

## Decision 5 — Supersede the draft contract doc

> **AMENDED 2026-08-22:** the path is still retained, on link
> stability alone; the *title* is not. See the note at the end of this
> document.

Creek's published contract (its `contract.py` constants today; its
ratified `/v1` document once creek-vault#1072 ships) becomes the
single source of truth for wire shapes. `docs/creek-vault-mcp-contract.md`
is trimmed to hold only a pointer to that source of truth, the pinned
version, and the material Creek does not and should not own —
adepthood's tier-name mapping, its Aspect/Frequency projection, its
marginalia-kind mapping, and its shipped fallback behavior.

The filename `docs/creek-vault-mcp-contract.md` is retained
deliberately, for two reasons: link stability — four inbound
references would otherwise need updating and re-reviewing
(`backend/src/domain/creek_vault.py` and
`backend/src/services/creek_vault_client.py`, which cross-reference it
by path from their module docstrings; `graph/ontology-spine.md`; and
the drift guard `backend/tests/test_contract_version_docs.py`, which
reads the file by path) — and because the shipped transport genuinely
is still MCP until the HTTP cutover in Decision 1 lands; renaming a
doc titled "MCP contract" while MCP is still the live transport would
be premature.

Two former inbound references are repointed rather than retained,
because they cited the doc for material it no longer owns:
`docs/adr/0002` and `backend/src/services/creek_vault_write.py` both
now cite Decision 6 below, which is where the intimate-transit rule
actually lives.

**Rejected — deleting or renaming the file:** breaks four live inbound
references for no reader benefit; nothing about the filename is wrong
while MCP remains the shipped transport.

**Rejected — keeping the full mirror of Creek's shapes in our doc:** a
second, independently-editable copy of the wire contract is exactly
what produced the five divergences in the Context section above. One
authoritative source, one pointer, is the fix.

## Decision 6 — The intimate-transit rule is carried forward, and is entirely unshipped

> **SUPERSEDED 2026-08-21 — see the note at the end of this ADR.** The
> amendment below is kept verbatim as the record of what was ruled and
> why. It no longer describes shipped behaviour: contract 0.7.0/0.8.0
> made `intimate` unexpressible on the upload wire, so the upload path
> withholds an intimate document exactly as the journal-entry path
> does, and the "known asymmetry" recorded here is closed rather than
> outstanding. Nothing about the *destination* reasoning was overturned
> — the premise it rested on was removed upstream.
>
> **Amended 2026-08-08 (owner ruling, issue #1924 / PR #2149) — the
> document-upload surface is vault-only, not skip-only.** Sub-decisions
> (a)–(d) below are unchanged and still describe the *journal-entry*
> write path. They do **not** govern `POST /journal/upload`, which
> forwards an `intimate` document to the vault at the `INTIMATE` tier
> ceiling, in plaintext, over the configured `CREEK_VAULT_URL`.
>
> The ruling rests on who the far end is. A Creek Vault is the user's
> **own** corpus on operator-held infrastructure, not a third-party
> service, so reaching it is not the cloud disclosure the privacy floor
> was built to prevent. What that floor forbids — intimate content
> reaching a cloud LLM — the upload path never does, because it calls no
> LLM at all. This is a narrower claim than (a)'s ciphertext topology,
> and it does not weaken (a): a deployment whose vault is *not*
> operator-held is outside the assumption this amendment rests on, and
> nothing here confers a confidential-compute guarantee.
>
> **Known asymmetry, deliberately left standing.** The journal-entry
> write path still withholds intimate entries (skip-only, as below)
> while the upload path forwards them. That is not an oversight and not
> a contradiction to resolve silently: widening a shipped write path is
> its own change, with its own tests and its own review, and it is
> tracked in issue #2152. Until that lands, read (a)–(d) as governing
> journal entries only.

The four intimate-transit sub-decisions ratified via #927/#950 move
into this ADR in condensed form. **Every one of them is entirely
unshipped**; the owning issues are #958 (frontend vault key setup) and
creek-vault#757 (Creek's confidential-compute epic). Today's shipped
behavior for journal entries remains ADR 0002 / #895's skip-only mode:
an `intimate` classification short-circuits before any vault call at
all, not even a handshake (`services/creek_vault_write.py:17-24`).
ADR 0007 further records that ordinary Fly activation is explicitly
`provider_managed`, operator-readable, and not confidential compute; none of
the future properties below may be inferred from a ready managed allocation.

- **(a) Transit topology — ciphertext only.** Intimate content may
  cross the seam through the operator's backend, but only as
  client-side-encrypted ciphertext under a user-held key; the operator
  is a blind relay. **Rejected — plaintext through the backend**
  (operator-visible in transit); **Rejected — forbidding intimate
  transit entirely** (the TEE reflection rationale in (c) requires the
  entry to arrive inside the enclave somehow).
- **(b) Write-vs-read asymmetry — writes under attestation, read
  ceiling stands.** Intimate writes and reflection-compute require a
  successfully attested enclave first; the read-path guarantee (no
  remote read of INTIMATE plaintext) is untouched and does not inherit
  from the write rule.
- **(c) Reflection-output provenance — INTIMATE, and it may return.**
  A reflection grounded in intimate content keeps the INTIMATE tier on
  the way back, over the same encrypted channel. **Rejected —
  vault-side-only reflections** (defeats the Higher Self product for
  intimate writing); **Rejected — tier downgrade on return** (silently
  bypasses every downstream intimate guarantee).
- **(d) Custody end-state — dual-homed for v1.** Operator Postgres
  stays system of record; attested intimate entries are additionally
  ingested as ciphertext once the write path exists. **Rejected —
  immediate vault-only custody** (a vault outage would break the
  journal floor); **Rejected — no vault ingest path at all** (nullifies
  intimate reflection and contradicts the TEE rationale for building
  confidential compute in the first place).

Moving the application boundary to HTTP/JSON delivers **no
confidential-compute guarantee whatsoever** — not end-to-end
encryption, not TEE trust, not key custody, not attestation. HTTP/JSON
versus MCP is a statement about request/response ergonomics for a
deterministic caller; it says nothing about what travels over that
transport or who can read it in flight. No reader of this ADR should
infer that the transport decision in Decision 1 advances, defers, or
otherwise touches the confidential-compute build-out — that work is
entirely (a)-(d) above, entirely unshipped, and entirely owned by #958
and creek-vault#757.

See [ADR 0002](0002-intimate-content-local-routing.md) and
creek-vault#757 for the fuller intimate-routing history. **ADR 0002
stands unchanged in substance** — this ADR relocates where the
intimate-transit sub-decisions are recorded; it does not revise any of
them.

## Decision 7 — Creek Vault is bound to exactly one adepthood user per deployment

**(a) Identity scope.** Adepthood reaches a configured vault with a
single deployment-wide bearer credential, `CREEK_VAULT_API_KEY`, and
nothing else on the wire says who is asking. Verified directly
against the vendored `/v1` schemas: `ReflectionRequest.schema.json`
is `additionalProperties: false` and admits only `content`,
`entry_ref`, `max_notes`; `JournalUpsertRequest.schema.json` is
`additionalProperties: false` and admits only `content`, `tier`,
`timestamp`; `/v1/wheel` is a parameterless `GET`; and
`CapabilitiesResponse.schema.json` advertises `status`,
`contract_version`, `contract_minor`,
`supported_contract_minors`, `ontology_version`, `vault.available`,
`tier_model`, and `capabilities` — nothing about tenancy or
partitioning anywhere in that list. No request shape has anywhere to
carry a tenant, and no response shape says the corpus is split by
one. Per-user scoping is therefore not a feature adepthood chose to
skip; it is not buildable from adepthood's side of this contract at
all. Nor is any creek-side partitioning guarantee assumed in its
place — none is published, and Decision 6's discipline about not
inferring a guarantee the wire does not state applies here with equal
force.

**(b) Owner binding.** `CREEK_VAULT_OWNER_USER_ID` names the one
adepthood user a configured vault belongs to. It is enforced once, at
the client-provider seam (`backend/src/dependencies/creek_vault.py`),
which every router reaches through — journal writes, reflections, and
the wheel read all resolve their `CreekVaultClient` through this one
dependency, so the binding covers ingest, reflect, and wheel
together rather than needing three separate gates that could drift
apart. Gating only the read path was considered and rejected: if
every user's entries still reached the corpus, the bound owner's own
reflections and wheel would be grounded in everyone else's journals —
the identical leak this ADR exists to close, just pointed at a single
victim instead of the whole user base. The write side has to be
gated for the read side's guarantee to mean anything.

**(c) Fail-closed default.** An unset or unreadable
`CREEK_VAULT_OWNER_USER_ID` — missing, blank, non-integer, `0`, or
negative — resolves to no owner at all
(`domain.creek_vault.resolve_vault_owner`), and no user id ever
equals `None`, so every user, including whoever might have been
intended as the owner, gets `LocalFallbackCreekVaultClient`. A
deployment in that state is not broken; it behaves exactly like a
deployment with no vault configured at all, which is the floor the
whole seam is already built on. The one difference an operator is
owed is a signal: a vault that is configured (URL and credential
both present) but carries no readable owner logs one WARNING per
request naming the variable to set, and never echoes the raw value —
the same discipline `build_creek_vault_client` already applies to a
stale protocol selector. The gate degrades instead of raising for the
same reason that selector does: it runs inside a per-request FastAPI
dependency, so a raise there means the handler body never executes —
every journal save would 500 and the writer's entry would exist
nowhere. That is exactly the loss this seam promises can never happen
for a vault's sake, so an unreadable binding costs a user an optional
capability, never their journal entry.

**(d) Per-user end-state.** This binding is an interim floor, not
the destination — a deployment with real multi-user vault-backed
reflections is still future work. Lifting it needs a change on
Creek's side of the contract, not adepthood's: either a tenant or
consumer field admitted by `ReflectionRequest` and
`JournalUpsertRequest`, paired with a `/v1/wheel` scoped to that same
tenant, or per-consumer credentials backed by a partitioning
guarantee that is itself *advertised in `CapabilitiesResponse`* so
adepthood can verify it at handshake time rather than assume it
holds. A guarantee this ADR cannot observe at handshake is not one it
may act on — that is the same reasoning (a) applies to the absence of
any tenancy claim today, run forward to what would have to change for
the claim to exist. Tracked as adepthood #2134, blocked on
`Geoffe-Ga/creek-vault` shipping either shape.

What this costs, recorded honestly rather than rounded up: on a
genuinely multi-user deployment that configures a vault, only the
one bound user gets vault-backed reflections and a vault-backed
wheel. Every other user runs the local pipeline — local reflection,
locally computed wheel — which is not a degraded experience relative
to some richer default; it is the same floor every vault-less
deployment already runs on today, for every one of its users.

**Rejected — shipping the leak and calling it a known limitation:**
the alternative to (b) and (c) above was not "no vault feature" but
"a vault feature that silently mixes users' journals in the corpus it
grounds reflections in" — a privacy defect, not a limitation, and one
this ADR will not document as though it were a tradeoff.

**Rejected — inferring a per-consumer partitioning guarantee from
Creek's behavior:** even if today's Creek deployment happened to
partition by credential in practice, nothing in the ratified contract
promises it, and `CapabilitiesResponse` has a `tier_model` field for
exactly this kind of standing promise yet says nothing about tenancy
there. Building on unpublished behavior is the same mistake Decision
6 already refuses to make for confidential compute, and (d) names the
one place such a promise would have to appear before adepthood could
rely on it.

## Divergence table

| What adepthood ships | What Creek publishes | Resolution | Owning repo / issue |
| --- | --- | --- | --- |
| `reflect` params `{consumer, body, tier_ceiling}` (`backend/src/services/creek_vault_client.py:277-279`) | `reflect(content, entry_ref, privacy_tier_ceiling)` (`creek-tools/creek_mcp/server.py:332-346`) | RESOLVED by the `/v1` cutover (#2047); the client this row describes is retired — archaeology only, per the 2026-08-07 note | adepthood #2047 |
| `wheel` params `{"consumer": CONSUMER_ID}` (`creek_vault_client.py:426`) | `wheel(privacy_tier_ceiling)` only (`server.py:349-358`) | RESOLVED by the `/v1` cutover (#2047); `CONSUMER_ID` no longer exists in the codebase — archaeology only, per the 2026-08-07 note | adepthood #2047 |
| `reflect` result read as scalar `payload.get("reflection")` (`creek_vault_client.py:406-407`) | `{status, tool, tier_ceiling, routed_tier, notes[{quote, kind, note}], essay_grounded, essay?}` (`creek-tools/creek_mcp/tools/reflect.py:479-490`) | PENDING creek-vault#1072 for the ratified `/v1` shape | adepthood #1936 |
| `wheel` result validated as `WheelBalanceResponse{aspects:[{stage_number, aspect, fullness}]}` (`backend/src/schemas/wheel.py`) | `{status, tool, tier_ceiling, total_classified, unclassified, wheel:{F1..F10:{name, count, share}}}` (`creek-tools/creek_mcp/tools/wheel.py:95-110`) | PENDING creek-vault#1072 for the ratified `/v1` shape; the stage/aspect projection is Adepthood's to own — Creek must not invent our vocabulary, and the F1-F10-to-ten-stage numeric coincidence is NOT a semantic identity — **AMENDED 2026-08-21:** the first clause stands; the second is overturned, the mapping *is* an identity (see the note at the end of this ADR) | adepthood #1937 |
| Major-only version gate, a no-op pre-1.0 (`_CONTRACT_MAJOR`, `creek_vault_client.py:79,242`) | `CONTRACT_VERSION = "0.2.0"` (`creek-tools/creek_mcp/contract.py:18`) | Exact-minor comparison per Decision 4; pin lives here, comparison code lands in #2045 | both repos |
| Single deployment-wide bearer credential; no tenant field on any `/v1` request or response (`backend/src/dependencies/creek_vault.py`) | No tenancy or partitioning of any kind published in `/v1` — verified against every schema in `backend/tests/fixtures/creek_v1/schemas/` | PENDING a creek-side contract change (tenant field, or advertised per-consumer partitioning) for *partitioning one shared vault*, which remains unbuildable here. Per-user vault *instances* need no such change and shipped per the 2026-08-21 note; the interim single-tenant binding survives one release as a deployment-wide default | `creek-vault` / adepthood #2134, #2233 |

## Deprecation and change control

While the contract is pre-1.0, adepthood pins to exactly one
`major.minor` at a time (Decision 4); there is no "supported minor
window" to manage yet, because a minor bump *is* a breaking change and
requires a coordinated pin update, not a grace period. Once Creek
publishes 1.0.0 and the major-match-with-forward-compatible-minors
rule takes over, a deprecated minor stays supported for at least one
Creek release cycle past the minor that superseded it, announced in
both repositories' release notes before the old minor stops being
advertised as compatible.

Every version bump — of the pin here, or of the rule itself — gets a
dated note appended to this ADR, following ADR 0001's pattern
(`docs/adr/0001-git-content-pipeline.md:85-104`). The drift test
(`backend/tests/test_contract_version_docs.py`) enforces that the pin
in this ADR, the version bullet in the contract doc, and the
`CONTRACT_VERSION` constant all move together — none of the three may
change without the other two.

## Consequences

- The HTTP/JSON `/v1` adapter is new work (tracked in #2044's epic
  #2043 and its sub-issues #2045-#2049); the existing `McpCreekVaultClient`
  is not deleted until that adapter is proven and Creek's `/v1` ships.
- `domain/creek_vault.py` needs no redesign; the protocol and value
  objects this ADR retains (Decision 2) are the contract every future
  adapter — MCP or HTTP — must satisfy.
- `CONTRACT_VERSION` becomes `"0.2.0"` immediately (this branch), ahead
  of the exact-minor comparison code (#2045) and the distinguishable
  `vault_incompatible_version` telemetry (#2049) landing — until those
  ship, the major-only gate remains a known no-op, tracked rather than
  silently accepted.
- `docs/creek-vault-mcp-contract.md` stops being a mirror and starts
  being a pointer; future wire-shape questions are answered by reading
  Creek's published contract, not this repository's copy of it.
- Every `/v1` shape claim in this ADR is provisional on
  creek-vault#1072; when that issue ships, the divergence table's
  "PENDING" resolutions get replaced with real ratified shapes in a
  follow-up ADR update, not silently overwritten.
- No confidential-compute work is unblocked, advanced, or implied by
  this ADR (Decision 6); #958 and creek-vault#757 remain exactly where
  they were.

## Note, 2026-07-31 — creek-vault#1072 shipped; the bundle is vendored

This ADR was written while creek-vault#1072 was open and had published
nothing, which is why every `/v1` shape above is marked **PENDING
creek-vault#1072**. That issue has since closed. Creek now publishes a
generated, byte-deterministic contract bundle at
`docs/contracts/adepthood-v1/` — 16 JSON Schemas, a
`retry-policy.json` disposition table over nine error codes, a
four-capability by seven-state example matrix, and a `manifest.json`
recording a sha256 per generated file — behind its own ADR,
`docs/decisions/2026-07-31-adepthood-http-application-api.md`.

Three facts this ADR asserted are therefore now out of date, and are
recorded here rather than edited in place so the reasoning above stays
readable as what was known at the time:

1. "creek-vault#1072 is open and has shipped nothing" (Context) is no
   longer true, and neither is Decision 5's forward-looking phrasing
   about the ratified document arriving later. It has arrived.
2. The published bundle advertises `contract_version` **0.2.0** — the
   same value Decision 3 pins, and the same value
   `domain/creek_vault.py` carries. The pin needs no change. Decision
   3's refusal to guess a number is vindicated rather than overtaken.
3. Every "PENDING creek-vault#1072" resolution in the divergence table
   now has a real ratified shape to resolve against. Replacing those
   cells is deliberately **not** done in this note: the owning issues
   named in that table's last column own both the shape and the client
   change, and a resolution written here ahead of the code would be
   the same mirroring this ADR exists to end.

The bundle is vendored byte-for-byte at a pinned upstream commit under
`backend/tests/fixtures/creek_v1/`, with a `vendor.json` sidecar
recording the source repository, commit, path, versions and a sha256
per file. An offline test asserts the vendored bytes still hash to
their recorded digests and that the vendored set is exactly the
recorded set; a scheduled workflow re-fetches the bundle and fails when
upstream no longer matches, naming the capability that moved. Neither
check may report success for a run that compared nothing.

Vendoring the bundle does **not** by itself close any divergence. The
conformance suite that reads it records, as executable assertions, that
today's HTTP client cannot complete a handshake against Creek's own
ratified capability document at all: it reads a top-level `available`
where Creek nests `vault.available`, and it maps advertised capability
names through an enum whose `creek.*` values share no member with
Creek's published `capabilities`/`journal-upsert`/`reflections`/`wheel`.
A third divergence sits in the error vocabulary — Creek's
`privacy_refused` is not a `VaultErrorCode` member, so a privacy
refusal served at 403 is classified on status alone and surfaces as a
rejected credential. Fixing all three belongs to the issues named in
the divergence table.

Nothing in Decision 6 changes. This note is a factual correction and a
pointer to the vendored bundle; it revises no decision.

## Note, 2026-08-07 — the HTTP cutover shipped; adepthood's MCP client is retired

Issue #2049, the capstone of epic #2043, landed. `CREEK_VAULT_PROTOCOL`
now defaults to `http`, and `http` is the only transport it selects.
`McpCreekVaultClient`, the `VaultTransport` protocol, and every
MCP-only helper underneath them are deleted from
`services/creek_vault_client.py`, along with the `mcp` and `httpx2`
imports. `build_creek_vault_client` lost its `transport` parameter —
there is exactly one transport to choose now, not a choice between two.

**Operator migration, and the one place this decision had teeth.** A
stale `CREEK_VAULT_PROTOCOL=mcp` — the value this repository's own
`backend/.env.example` prescribed until this commit — is never
reinterpreted as `http`; reading it that way would send vault traffic
over a transport the operator did not choose, which is the guess this
whole epic exists to end. But it does not raise, either. The factory
runs inside a per-request FastAPI dependency, so a raise there means
the handler body never runs: every journal save would 500 and the
writer's entry would exist nowhere. That is exactly the loss the seam
promises can never happen for a vault's sake, and it would have been
inflicted on precisely the deployments that followed our own
documentation. So a retired selector degrades to
`LocalFallbackCreekVaultClient` and logs one WARNING naming the remedy:
the entry still lands in Postgres, and only the optional replication is
skipped. Any *other* unrecognized value — a typo, or a transport nobody
implemented — degrades the same way, with its own WARNING saying it was
not recognized rather than that it was retired. Adepthood knows less
about what such a value meant, but knowing less argues for more caution,
not for a harsher failure: whatever the operator intended, they did not
intend to lose every journal entry until someone read a traceback. What
neither case ever does is guess `http`. **Operators should unset
`CREEK_VAULT_PROTOCOL` or set it to `http`**; until they do, a configured
vault is silently unused and the warning is how they find out.

Decision 2's "adapter swap, not a rewrite" held through the cutover, not
just through the client's introduction. Everything the domain seam
promised stays exactly as it was: the `CreekVaultClient` protocol,
every value object (`VaultIngestRequest`, `VaultClassification`,
`VaultWheelBalance`, `HandshakeResult`, …), the fail-closed
`tier_ceiling_for`, the whole `CreekVaultError` hierarchy, and
`LocalFallbackCreekVaultClient` are untouched. Every graceful-degradation
guarantee this ADR and its callers depend on — an unconfigured
deployment gets the local fallback before the protocol is even read, a
version mismatch degrades rather than crashes, a failed write is
dropped rather than queued — still holds, because none of it lived in
the transport that was retired.

**Creek's MCP surface is unaffected.** Nothing in the `creek-vault`
repository changed for this issue, and nothing in Creek's
`creek-tools/creek_mcp/` server was touched. CrawDad, Claude Code, and
Hermes keep talking to Creek over MCP exactly as they did before this
note. What retired is *adepthood's own client* of that surface — the
half of Decision 1 this ADR always scoped to "adepthood's backend is a
deterministic consumer with no agent needs of its own." A reader who
takes the issue title ("retire the MCP transport") to mean MCP itself
was retired has misread it.

Rollout criteria, recorded honestly rather than rounded up. Met, and
machine-verified: the HTTP verticals this ADR's divergence table
tracked have landed (the HTTP adapter #2045, journal replication
#2046, `/v1` reflections and `/v1/wheel` #2047); the vendored `/v1`
conformance and drift
suites (`backend/tests/test_creek_contract_conformance.py`,
`backend/tests/scripts/test_creek_contract_drift.py`) are green with
the strict-xfail tripwire `test_ratified_capability_documents_are_understood`
still XFAILing; and the full backend suite is green. **Not met, and not
claimed as met:** nobody has run this client end-to-end against a real
local Creek `/v1` server. That manual run — start a local Creek,
configure `CREEK_VAULT_URL` against it, exercise all four capabilities,
and confirm success counters for each and zero schema failures in the
telemetry this issue also shipped — is outstanding. It is recorded here
as a criterion the operator must run before, or immediately upon, the
first real deployment with a vault configured. The vendored conformance
suite proves adepthood's client agrees with Creek's *published* shapes;
it does not prove a live vault answers them the same way over an actual
network.

Decision 4's requirement — a version mismatch must be countable apart
from an unreachable vault, not folded into it — is now satisfied. The
new telemetry module, `services/creek_vault_telemetry.py`, gives
`vault_incompatible_version` its own counter key, distinct from
`vault_unavailable` and the new `vault_timeout` (a slow vault is now
countable apart from an absent one too, via `HandshakeDegradeReason.TIMED_OUT`).
The gap the Consequences section above flagged as "tracked rather than
silently accepted" is closed.

**One outcome is tiered for privacy rather than for noise, and that is a
product decision, not a logging preference.** The telemetry module's
fields are content-free by construction — every value is a member of one
of adepthood's own closed enums, so no journal text, note, fragment id,
or credential can reach a record. For a care escalation that is not
sufficient, because the sensitive fact is not what the record *says* but
that there is a record at all: `vault_escalated` means a particular
person's writing tripped Creek's care guard, which is a
special-category inference about their mental health. It would not have
stayed abstract either — `TraceIdLogFilter` stamps every record with the
request's trace id, and the journal router's own records carry a
`user_id`, so an escalation logged at INFO would be trivially joinable
to a named user in ordinary production logs. Accumulating a
log-joinable record of who reached that state is the wrong trade for a
product whose whole promise is a private place to write the worst of it
down. So `vault_escalated` logs at DEBUG (absent from ordinary logs
entirely) and additionally carries `SUPPRESS_TRACE_CORRELATION`, a new
opt-in marker `TraceIdLogFilter` honours by stamping `NO_TRACE` instead
of the live trace id — a second layer for the case where an operator has
DEBUG on for something else. Nothing operational is lost: the counters
still tally every escalation, per capability, with nobody's identity in
them, and a rate is what an on-call actually reads. Tests pin both
halves so a future edit to the severity table cannot silently re-promote
the event.

Stated precisely, because a privacy claim that overstates itself is
worse than none: this removes the *trivial* join, not every join. With
DEBUG enabled, the request-logging middleware still writes its own
`request_completed` record for the same request at the same instant, so
timestamp adjacency plus a database lookup could still re-identify an
escalation. Closing that would mean reasoning about the whole logging
surface rather than this one record, which is a larger piece of work
than this issue; what is claimed here is that the event no longer falls
out of a generic severity table into ordinary logs already stamped with
the user's id.

One wart, left in on purpose rather than missed: `backend/requirements.txt`
still pins `mcp==2.0.0` and `httpx2==2.9.1`. Nothing imports either
package any more. They stay for this change because removing a
dependency is a separate, independently-reviewable diff from retiring
the code that used it — not because anyone forgot they are now dead
weight. A follow-up dependency change owns dropping them.

Decision 5's two reasons for keeping the filename
`docs/creek-vault-mcp-contract.md` are now down to one. Link stability
still holds — the inbound references it named have not moved. But "the
shipped transport genuinely is still MCP until the HTTP cutover in
Decision 1 lands" has expired: the cutover landed with this issue. The
filename survives on link stability alone now, which is a thinner
justification than the two together, though not yet a thin enough one
to force a rename that would break those same references.

Finally, a reading note about this document rather than about the
code. Every `backend/src/services/creek_vault_client.py` citation in
the Context section and the divergence table above — `_content_params`
at `:277-279`, `_CONTRACT_MAJOR` at `:79,242`, the scalar
`payload.get("reflection")` read at `:406-407`, the `wheel` params at
`:426` — describes the **pre-cutover MCP client**, and none of those
symbols or line numbers resolves to anything today: the code they
point at was deleted by this issue. The `CONSUMER_ID` constant those
citations name is gone too — it carried no tenancy meaning even while
it existed (Decision 7(a)), and Decision 7's binding replaces it with
a real one. They are left exactly as written,
per this ADR's append-only convention, because the argument they
support is an argument about what was true when the decision was made,
and rewriting the evidence under a decision is how a decision record
stops being a record. Read them as archaeology, not as a map of the
current file.

## Note, 2026-08-07 — the vault-tenancy binding ships

Issue #2072, whose bug report is the one that surfaced Decision 7 in
the first place: a deployment-wide vault identity meant every user's
replicated journal material landed in one corpus, so a reflection
returned to one user could ground itself in another user's writing,
and `/v1/wheel`'s whole-corpus aggregate was being served to every
user as though it were theirs. `CREEK_VAULT_OWNER_USER_ID` and its
enforcement at `backend/src/dependencies/creek_vault.py`, described
in full in Decision 7 above, are the fix that shipped for it.

What is proven, and how: `backend/tests/test_creek_vault_tenancy.py`
drives the real app end to end with two registered users and one
shared fake vault standing in for the single corpus, and asserts the
leak cannot travel in either direction — the non-owner's journal entry
never reaches the corpus at all, and nothing the non-owner is answered
with (reflection or wheel) is drawn from it. A second family in the
same suite drives the dependency directly against a bare environment,
pinning the fail-closed parse (missing, blank, non-integer, `0`, and
negative all resolve to no owner) and the WARNING behavior — logged
once per request, naming the variable, never echoing the raw value.

**What this does not reach: a corpus that is already mixed.** The
binding governs what enters the corpus from the moment it ships. It
cannot touch what a previous configuration already replicated. Any
deployment that ran with a vault configured and more than one active
user before this shipped has a corpus that *already* holds several
people's writing, and binding an owner does not retroactively
partition it — every reflection the bound owner is served can still
ground itself in material that was never theirs. The gate closes the
inflow; it does not undo the past, and nobody should read a green
tenancy suite as saying otherwise.

Remediation for that case is operational and sits on Creek's side,
not adepthood's: the corpus has to be re-scaffolded, or purged of
everyone but the bound owner, by whoever administers the vault.
Adepthood cannot do it from here even in principle — the ratified
`/v1` capability list is exactly `capabilities`, `journal-upsert`,
`reflections`, `wheel` (`CapabilitiesResponse.schema.json`), and none
of those removes a fragment; journal writes are upsert-only. An
operator turning this binding on for a vault that predates it should
treat the existing corpus as compromised for tenancy purposes and
decide deliberately whether to keep it.

What is deliberately **not** claimed. Nothing here says anything about
how Creek partitions, or fails to partition, a corpus on its own side
— no such guarantee is published, per Decision 7(a), and this ADR has
not gone looking for one. The single-tenant property this deployment
actually gets holds for exactly one reason: adepthood refuses to put
a second user's material into a corpus it already knows is shared and
unpartitioned. That is an adepthood-side refusal, not a Creek-side
promise, and reads exactly that way at every place this ADR touches
it — Decision 7(a)'s citation of the schemas that carry no tenant
field, and (d)'s naming of the specific creek-side change (a tenant
field, or an advertised partitioning guarantee) that would be needed
before adepthood could ever claim otherwise.

## Note, 2026-08-08 — a malformed or insecure CREEK_VAULT_URL degrades

Issue #2119, filed while reviewing #2117's protocol-selector fix,
named the asymmetry that fix left standing: `_require_secure_vault_url`
still raised straight out of `build_creek_vault_client`, which runs
inside the per-request FastAPI dependency every router resolves its
vault client through, whenever a configured `CREEK_VAULT_URL` was
insecure or malformed. Every journal write on such a deployment 500'd,
and the entry the writer had just typed existed nowhere — the same
loss #2117 had just finished closing for a stale protocol selector,
left standing one variable over.

**Insecure and malformed now degrade the same way at the factory, and
that was a decision, not a convenience.** The two had different
histories: forbidden components (userinfo, a query, a fragment) and
insecure transport were already refused inline, while a URL with no
host at all — `https://` — parsed cleanly under the old scheme-only
check and was silently accepted, and an unparseable URL escaped every
check by raising straight out of `urlsplit`. All four now route
through one classifier, `classify_vault_url`, into a closed
four-member taxonomy, `VaultUrlDefect`, carried on the WARNING as a
structured `url_defect` field rather than as four differently-shaped
outcomes. The argument for failing closed on the insecure case does
not survive contact with what failing closed actually buys here: in
both designs — raise, or degrade — no request reaches the suspect URL
and the bearer credential never leaves the process. Nothing about that
guarantee changed; `HttpCreekVaultClient.__init__` still fails closed
on every one of these defects, via the same classifier, because
reaching its constructor with an unclassified URL is a programming
error and it does not sit on a request path. What failing closed at
the *factory* actually cost was never the credential's exposure — it
was whether the writer's entry survived someone else's typo. Labelling
the four defects apart, rather than collapsing them into one generic
"unusable," is what keeps a plaintext URL countable apart from a
missing host even though both now answer the same way.

**Startup validation and the per-request degrade both shipped — this
was not a choice between them.** `main.validate_creek_vault_url_config`,
called from `lifespan` immediately after
`validate_ipv6_throttle_prefix_config`, states the same finding once,
before any traffic — an operator's first and best chance to notice a
vault that is configured and inert, since the request path only ever
says so at request rate, to whoever happens to be reading logs under
load at the time. It follows `validate_ipv6_throttle_prefix_config`'s
own two choices for the same kind of setting: it never raises, on any
defect, and it is not gated on `ENV`, because refusing to boot over an
optional capability would be a worse outage than the typo, and a value
typed wrong in staging is wrong there too — staging is exactly where
it gets typed. Neither check makes the other redundant. Boot is what
an operator reads once, at deploy time; the per-request degrade is
what actually keeps every subsequent entry landing in Postgres.

**The URL is still never normalized.** No trailing `?` is stripped, no
URL is rebuilt from its parsed components — `classify_vault_url`
judges the string exactly as configured and refuses it exactly as
configured, the same discipline #2117 already established for the
protocol selector. Reconstructing a URL from its parts would close the
same holes, but by editing configuration nobody wrote; refusing it and
saying so remains the honest half of that trade.

**A credential leak closed on the way, worth stating plainly rather
than folding into the rest.** `urlsplit` does not merely fail on a
netloc it cannot NFKC-normalize — it quotes the whole offending
netloc, userinfo included, back into its own message. Checked directly
against this repository's interpreter, a URL whose netloc is
`user:PASSWORD@` followed by a host carrying a codepoint NFKC
normalization rewrites raises `ValueError("netloc
'user:PASSWORD@<host>' contains invalid characters under NFKC
normalization")` — the password, quoted back verbatim by the standard
library. Before this issue, `_require_secure_vault_url`
called `urlsplit` unguarded, so that `ValueError` — the vault password
included — propagated straight out of the per-request dependency and
into whatever traceback the unhandled 500 wrote to the logs.
`classify_vault_url` now catches `ValueError` and discards it,
reporting only the static, value-free `VaultUrlDefect.UNPARSEABLE`
finding, and `_require_secure_vault_url` re-raises with `from None` so
neither `__cause__` nor `__context__` can carry the parser's own
exception forward. Two live acceptance holes closed alongside it,
neither previously covered by any check: `https://[::1`, unparseable,
which used to escape every validator that assumed `urlsplit` had
already succeeded; and `https://`, which parses cleanly with the right
scheme and no host at all, and which the old scheme-only check — `if
parsed.scheme == "https": return` — accepted outright.

**What is not claimed: the degrade is still counted as
`vault_fallback_unconfigured`.** `LocalFallbackCreekVaultClient`'s
default outcome is unchanged by this issue, so a deployment whose
`CREEK_VAULT_URL` is a typo records identically, in
`VaultTelemetryOutcome`, to one that configured no vault at all — the
same conflation Decision 7(c) already accepts for an unreadable owner
binding, and the one #2117 already accepts for a stale or unrecognized
protocol selector. The two WARNINGs (one at boot, one per request) are
the only signal that distinguishes "chose no vault" from "meant to
have one and mistyped it." No new `VaultTelemetryOutcome` member was
added here: that enum's membership and order are pinned by test as
contract, and adding one is a separate, independently-reviewable
change from this issue's scope. This is recorded as a known
limitation, not a virtue — an operator watching only the fallback-rate
counter cannot tell a misconfigured vault from an intentionally absent
one today; the WARNING is what carries that distinction until a future
issue gives the URL defect its own telemetry.

## Note, 2026-08-09 — Decision 4 refines to membership in the server's supported set

Decision 4 states the rule as "client and server must match on **exact
`major.minor`**". That phrasing predates the `supported_contract_minors`
field, and taken literally it compares adepthood's pin against the
single version the server advertises *as its own*. That is strictly
more brittle than the contract requires, and it had already begun to
bite.

`CapabilitiesResponse.schema.json` publishes three version fields, and
adepthood read only the first: `contract_version` ("Full semantic
contract version"), `contract_minor` ("The `major.minor` spoken
here"), and `supported_contract_minors` ("Every contract minor this
server still serves"). The third exists precisely so that a client can
negotiate, and it is a `required` property — a server that omits it
has published a malformed document.

Upstream `creek-vault` moved to contract 0.3.0 on 2026-08-08 and
deliberately *widened* rather than shifted its window. From upstream's
own ADR: "`SUPPORTED_CONTRACT_MINORS` was widened to `("0.3", "0.2")`
in the same change rather than shifted, so an existing client still
sending `X-Creek-Contract-Version: 0.2` is served exactly as before."
Against that server, adepthood read `contract_version` as `"0.3.0"`,
found `0.3 != 0.2`, and degraded to the local fallback — **refusing a
vault that was actively advertising that it would answer it**.

**The refined rule: `client_minor ∈ server.supported_contract_minors`.**
This is still exact-minor matching pre-1.0, and it still relaxes to a
major match at 1.0 — the per-entry comparison is unchanged. What
changes is *what* the pin is compared against: the set the server
serves, not the one minor it happens to speak natively. The two worked
examples in Decision 4 both still hold, because a server advertising
`0.3.0` and serving only `0.3` publishes `["0.3"]`, which a `0.2.x`
client is correctly not a member of.

This is a refinement, not a widening of the kind Decision 4 forbids.
The prohibition there is against relaxing *how* versions are compared —
back toward major-only, or dropping the check. Nothing here does that:
a server whose window has genuinely moved past adepthood's pin is
still rejected, still as `INCOMPATIBLE_VERSION`, and an absent or
wrong-typed `supported_contract_minors` degrades as a malformed
payload rather than being silently trusted. Fail-closed in both
directions.

**Alongside it, the required request header, which was never sent.**
Upstream's ratified ADR: "Every `/v1` **capability** endpoint requires
an `X-Creek-Contract-Version: <major.minor>` request header; a missing
or mismatched value is refused `409 incompatible_version` before any
vault read. `GET /v1/capabilities` requires nothing on this axis,
deliberately — the negotiation endpoint must never itself be able to
fail to negotiate." Adepthood sent only `Authorization`, on every
request, since the HTTP cutover shipped. A real Creek server would
have accepted the handshake and then refused **every** journal upsert,
reflection and wheel call — presenting as a configured, reachable,
correctly-credentialed vault that accepts negotiation and then does no
work.

**Why no gate caught either.** The conformance suite validates payload
*shapes* against the vendored bundle, and the bundle contains schemas
and examples only: it says nothing about request headers, so no
fixture could have caught a missing one. This is the same failure mode
as the upload client retired in the 2026-08-07 note above — a fake
answers any request it is given. The test added with this change
therefore drives a fake that **refuses** capability requests lacking
the header, which is the only shape of test that can hold the property.

The `409 incompatible_version` a real server sends on the capability
path is counted as `vault_incompatible_version`, not as a generic
contract failure, which is what Decision 4's own "distinguishable
signal" requirement asks for on this newer axis.

**What is not claimed.** `CONTRACT_VERSION` stays pinned at `0.2.0`;
0.2 remains served upstream, and moving the pin is separate work.
The vendored bundle in `backend/tests/fixtures/creek_v1/` is still at
upstream `879d961` (contract 0.2.0) while upstream `main` is at 0.3.0,
so the scheduled `Creek contract drift` workflow is expected to go red
on its next run — that is the gate working as designed, and
re-vendoring is deliberately not bundled here.

## Note, 2026-08-19 — the pin moves to 0.8.0, because the capability list stopped being minor-independent

The 2026-08-09 note closed by saying `CONTRACT_VERSION` stays at
`0.2.0` and that moving it was separate work. That was right at the
time and is no longer: the pin has become a prerequisite rather than
housekeeping, and this note records why, along with the re-vendoring
that came with it.

**What was true through contract 0.7.** Upstream widened
`SUPPORTED_CONTRACT_MINORS` six times and never shifted it — the set
is now `("0.8", "0.7", "0.6", "0.5", "0.4", "0.3", "0.2")` — and every
one of those minors was answered the *same four* capability names.
`GET /v1/capabilities` was a fact about the vault alone. So a 0.2 pin
cost adepthood nothing it could observe: handshake, journal upsert,
reflection and wheel were all still served, and the refined Decision 4
rule accepted such a server correctly. This was a capability gap, not
an outage, and nothing in production was broken by the pin alone.

**What contract 0.8.0 changed.** creek-vault#1524 published `upload`
as a fifth capability and `POST /v1/uploads` as its route, and — this
is the load-bearing part — keyed both on the caller. What
`GET /v1/capabilities` advertises now depends on the declared minor
via `CAPABILITY_SINCE_MINOR`, and the route refuses a caller below the
threshold with `incompatible_version`. Upstream's own `Capability`
docstring, vendored with this change, says it outright: the list is
"**no longer minor-independent**".

The consequence for adepthood is concrete. A 0.2-pinned client is
never *told* about `upload`, so no amount of client work could reach
that route while the pin stood. Implementing the upload call therefore
depends on this move; it is not parallel to it.

**What moved, and what deliberately did not.** The vendored bundle in
`backend/tests/fixtures/creek_v1/` is re-cut byte-for-byte from
upstream `349a56d` (54 manifest entries, 56 vendored files) with
`vendor.json` regenerated by the drift script's `snapshot` subcommand;
`CONTRACT_VERSION`, this bullet, and the contract doc's version bullet
move together as `test_contract_version_docs.py` requires; and the
client's wire-name table now recognises `upload`, so a vault
advertising it is believed. The upload *call* is not implemented here
and still refuses — recognising a route and speaking it are separate
changes, and a test pins the seam between them.

**No wire shape adepthood already calls moved.** Across 0.2 → 0.8 the
four capabilities in use changed in exactly one additive way:
`JournalUpsertResponse` gained an optional `warnings` array at 0.5.0.
The two purge counters added at 0.6.0 sit on a capability adepthood
does not call. Everything else that re-hashed did so through
docstrings inside the generated schemas.

**Two privacy hardenings ride along and are asserted, not rebuilt.**
0.7.0 removed the `open` default from the write tools' `tier`, so a
caller that omits it is refused rather than having its content filed in
the clear; 0.8.0 types `UploadRequest.tier` to the two-member wire
ceiling, so `intimate` is not expressible and omission is not
defaultable. Adepthood already satisfied both — it sends `tier`
unconditionally, and `wire_ceiling_for` refuses an intimate ceiling
rather than narrowing it. The conformance suite now pins both
properties against the published schemas so a regression fails here
rather than in Creek's logs.

**Decision 4 is untouched.** Nothing here widens `_contract_minor_supported`
or reintroduces a major-only comparison. The pin still names one minor,
membership in the server's advertised set is still how compatibility is
decided, and a server whose window moves past 0.8 will still be
refused.

## Note, 2026-08-21 — the upload call is implemented, and Decision 6's upload amendment is superseded by the wire

The 2026-08-19 note closed by saying the upload *call* was not
implemented and still refused, because recognising a route and speaking
it are separate changes. This note records the second change, and one
consequence of it that nobody chose and everybody has to live with.

**The route.** `HttpCreekVaultClient.upload` now performs Creek's
published exchange: a single `POST /v1/uploads` carrying
`UploadRequest{filename, content_base64, external_id, timestamp, tier}`
as JSON, with the document base64-encoded in the body. The shape is read
off the vendored bundle at `backend/tests/fixtures/creek_v1/`, and the
conformance suite drives every published example cell — success, empty,
refusal, malformed-input, incompatible-version, unavailable-service —
through the real adapter. There is no per-document URL: `external_id` is
a field of the published request, so idempotence is keyed off the body
the vault reads rather than off a path adepthood assembled. The invented
`PUT /v1/uploads/{external_id}` that the long-standing refusal replaced
is gone for good, and nothing on this path builds a path segment at all.

**No MCP.** Decision 1 stands untouched. This is HTTP/JSON over `/v1`
and nothing else; the retired MCP client is not resurrected, and
`creek.upload`-the-MCP-tool remains Creek's adapter for agents.

**Decision 6's 2026-08-08 upload amendment is superseded, and not on
privacy grounds.** That owner ruling held that `POST /journal/upload`
could forward an `intimate` document to the vault at the `INTIMATE`
ceiling, because a Creek Vault is the user's own corpus on
operator-held infrastructure rather than a third-party service. The
reasoning about the *destination* is untouched and is not what changed.
What changed is that upstream removed the premise from underneath it:
contract 0.7.0 made `tier` required on the write shapes, and 0.8.0 typed
`UploadRequest.tier` to the two-member `WireTierCeiling`. There is no
way to say `intimate` on `/v1`, in either direction, and adepthood's own
`wire_ceiling_for` refuses rather than narrowing — narrowing would file a
document at a depth its owner never chose, which is the exact defect the
wire vocabulary exists to prevent.

So the amendment was already unreachable when it was written down; it
survived only because `upload()` refused unconditionally and no request
was ever built to test it against. Implementing the call is what made it
visible. `services/creek_vault_upload.store_upload` now withholds an
intimate document before the vault is probed at all, asking
`wire_ceiling_for` the same question `services/creek_vault_write` asks
before touching its client.

**The known asymmetry is therefore closed rather than tracked.** Both
write paths now withhold intimate material, for one reason, at one door.
This is the *opposite* of the widening that issue was opened to
consider, and it needs no privacy review to adopt: nothing that used to
stay local now travels, and nothing that used to travel was ever
actually able to.

**What an uploader is told.** An intimate document answers
`capability_unsupported` rather than `degraded`. Both are honest about
the outcome; only one is honest about the remedy. `degraded` means "it
broke, try again", and a retry re-runs an identical request against an
identical contract — an instruction that cannot work. The
`capability_unsupported` copy now names the tier first, because choosing
a different one is the only remedy on this list that the person holding
the document controls.

**The degraded/unsupported split becomes meaningful for the first
time.** While every upload refused before sending, every failure a real
deployment reached was that refusal, so mapping it to `degraded` told
users to retry something no retry could reach — which is why the 0.8.0
re-vendoring changed it to `capability_unsupported`. Now that a document
genuinely crosses the wire, the two halves are distinguishable again and
both are live:

- **Mishaps during a working upload keep `degraded`**, and the advice is
  now true: a dropped connection, a 5xx, a rejected credential, a 2xx
  body adepthood could not read, a vault that answered without storing.
  Trying again is exactly right for all of them.
- **Failures that say the route is closed to this caller answer
  `capability_unsupported`**: a capability withdrawn between the
  handshake and the call, and a vault refusing at the route with
  `unsupported_capability` or `incompatible_version`. The second of
  those is routine rather than theoretical from 0.8.0, because the
  capability list is keyed on the caller's declared minor — a vault can
  be reachable, serve the route to others, and still refuse this caller.
- **`invalid_request` and `privacy_refused` stay on the degraded side**
  deliberately. Both are defects in the request adepthood built or the
  material it asked for, fixable on this side; neither says the route is
  closed. Reading them as "no retry helps" would file adepthood's own
  bug as a version gap.

**Not covered end to end.** The `seed.upload-document` journey in
`frontend/e2e/journeys.json` stays `uncovered`, and the reason is
structural rather than an omission: the e2e lane's server process reads
`CREEK_VAULT_OWNER_USER_ID` from its own environment at request time,
and that environment is fixed before any account exists, so no account a
spec can create is ever the vault's owner. Every e2e upload therefore
takes the local-fallback path whatever else the lane does. A spec
asserting only `vault_unavailable` would register as coverage while
proving the journey's own outcome never happens, which is precisely the
quiet coverage loss that ledger exists to prevent.

## Note, 2026-08-21 — Decision 7 is lifted: vault configuration moves to the account

Issue #2233. Decision 7 stands as written for what it decided, and is
**amended, not retracted**: `CREEK_VAULT_OWNER_USER_ID` is no longer the
only way a user can reach a vault, and (d)'s claim that lifting the
binding "needs a change on Creek's side of the contract, not
adepthood's" was true of one reading of the problem and false of the
other. Both readings are worth separating here, because conflating them
is what kept this open.

**Partitioning one shared vault by user** — still not buildable from
this side, exactly as 7(a) says. No tenant field is admitted by
`ReflectionRequest` or `JournalUpsertRequest`, `/v1/wheel` is
parameterless, and `CapabilitiesResponse` advertises no partitioning
guarantee to verify at handshake. Nothing in this note assumes one.

**Per-user vault *instances*** — buildable, and now built. Each account
supplies the URL of a vault that is already theirs alone plus the
credential that opens it. No tenant field is wanted, because there is
nothing to disambiguate: one vault, one owner, which is the contract's
own assumption throughout. That shape is also what ADR 0002 Decision 1
and creek-vault ADR-0007 Decision 1 ratified in the first place — a
persistent per-user VM with a durable, user-owned volume — so this is
the architecture working as designed rather than a workaround for it.
7(d)'s error was to answer the second question with the first
question's evidence.

**What shipped.** `uservaultconfig` holds one row per account: the URL,
judged on write by `services.creek_vault_url.classify_vault_url` (the
same four rules, in the same order, the deployment-wide path uses), and
the credential, encrypted at rest through the same `EncryptedString`
column type the journal body uses. There is no second key scheme and no
second URL validator. The credential is write-only: no response schema
in `schemas/vault_config.py` has a field to carry one, so it is absent
from every body by construction rather than by omission.
`dependencies.creek_vault.get_creek_vault_client` resolves the caller's
own row first and the environment only after, because a user who
connected their own vault must never be handed a shared corpus because
an operator also set a default.

**The environment path survives one release**, unchanged, as a
deployment-wide default for accounts that have connected nothing:
Decision 7(b) and 7(c) still describe it exactly. `CREEK_VAULT_OWNER_USER_ID`
is retired only once operators have had a release to move their users
across, which is why it is still read, still fails closed, and still
warns when a configured vault is bound to nobody.

**What is unchanged.** MCP stays Creek's agent surface and is not an
application transport; the per-user path speaks HTTP `/v1` and nothing
else, and carries no protocol selector at all, so there is no stored
setting anywhere that could revive one. And the 2026-08-07 note's
warning still holds with full force for any deployment that ran a
shared vault with more than one active user: a corpus that is already
mixed is not un-mixed by anything here. Per-user instances govern where
new material goes; they do not reach into a vault that already holds
several people's writing.

**What is proven, and how.**
`backend/tests/test_per_user_vault_config.py` reads the credential
column with raw SQL and asserts the stored bytes carry the `enc::v1::`
marker and not the key that was sent — an ORM round-trip would have
passed against a plaintext column and proven nothing. It drives two
accounts, two connected vaults and one app end to end with the
transport faked *per URL*, so a resolution that handed one account the
other's adapter shows up as a body in the wrong vault. It pins that a
stored URL the classifier refuses degrades that account alone, to the
local fallback, without raising on a journal save. And
`backend/tests/test_legal_documents.py` now pins four encrypted columns
rather than three, which is what forces `docs/legal/privacy-policy.md`
to describe the credential before this could ship.

**The divergence-table row is unchanged and still open.** No creek-side
contract change was made or is implied by this note. What changed is
that adepthood stopped needing one to give each user a vault.

## Note, 2026-08-21 — the F1..F10-to-stage mapping is an identity, and the divergence table said the opposite

**AMENDED 2026-08-21.** The divergence-table row for `wheel` closed with
a clause that is wrong: that "the F1-F10-to-ten-stage numeric
coincidence is NOT a semantic identity". The owner ratified the opposite
on this date. The row is left as it was written, with a pointer to this
note, because an ADR that edits away a ruling it once made stops being a
record of what was decided.

**What is overturned.** Only that clause. The rest of the row is
untouched and still governs: the stage/aspect projection is Adepthood's
to own, Creek must not invent our vocabulary on our behalf, and the row
remains PENDING on creek-vault#1072 for the ratified `/v1` shape.
Decision 1, Decision 6 and every other ruling in this document are
unaffected — nothing here is about the transport or the tier ceiling.

**What is ratified instead.** `F1..F10`, the APTITUDE Stages, the
Adepthood Aspects of Wholeness and the Archetypal Wavelength Modes are
**one set of ten developmental positions under several names**, not four
vocabularies that happen to be the same size. `graph/ontology-spine.md`
writes each row out — `Beige = Stage 1 = F1 = BEIGE = 01-beige =
Survival` — and `NORTH-STAR.md` states the same shared ontology. F1 *is*
stage 1.

**Colour is the primary key, not the name.** This is the part worth
carrying forward, because it is what makes the identity usable rather
than merely true: the labelings agree on six of the ten positions and
diverge on the middle four — creek's `Achievism` against the
curriculum's `Intellectual Understanding / Achievist`, and likewise F6,
F7, F8 — so a join on names mismatches exactly those four while looking
correct. `domain.frequencies.frequency_for_color` is the single door,
and `backend/tests/services/test_frequency_classification.py` asserts
both the colour join and that specific divergence.

**Owning the projection therefore means owning the rendering, not
disputing the positions.** Adepthood decides which of the ten names a
position is shown under and what a `WheelBalanceResponse` looks like on
the wire it publishes; it does not get to treat Creek's tenth bucket as
landing somewhere other than the tenth stage.

**Why this is worth a note rather than a quiet edit.** The retracted
reading has propagated twice already. A comment in
`creek_vault_client.py` argued it — "different quantities over different
material", their both having ten members dismissed as a mere accident of
size — that comment was copied into `domain/frequencies.py`, and it was
then cited in review as evidence that correct code was a latent bug. Commit `fa447e5d` corrected
the code side. This document was the last and most authoritative place
the wrong version survived, which made it the most likely to seed a
third round. `backend/tests/test_ontology_record.py` now fails if a
living document states the retracted claim, or if an ADR states it
without naming the amendment that reversed it.

## Note, 2026-08-22 — Decision 1 is complete; Decision 5's second reason is retired

Two of this document's decisions have outlived the conditions their
present tense describes. Neither is edited; both are read forward from
here.

**Decision 1 is done, not merely decided.** The HTTP/JSON `/v1`
boundary is the only way this repository reaches a vault. Adepthood's
own MCP client was deleted (the 2026-08-07 note above), and the `mcp`
and `httpx2` pins that note left behind as acknowledged dead weight
have since been dropped from `backend/requirements*.txt` by the
follow-up it named. Nothing in the running system speaks MCP to Creek
and nothing imports the package.

The owner restated the boundary on 2026-08-18, and the restatement is
the rule going forward rather than a summary of this decision:
*"Creek-Vault retains MCP for any hermes or openclaw agents that want
to interact with it, not for applications. MCP for application data
transfer is a major code smell."* Creek's `creek-tools/creek_mcp/`
server is untouched and stays the adapter for CrawDad, Claude Code,
Hermes, and openclaw. What is settled is that adepthood is not one of
its clients, in any tense, and no living document may describe it as
one. `backend/tests/test_contract_version_docs.py` fails a document
outside `docs/adr/` and `plan/` that presents MCP as the vault
transport — the ratified records and the dated plan files are excluded
because amending history is not the same as correcting it.

**Decision 5 keeps the filename and loses the title.** Decision 5 gave
two reasons for retaining `docs/creek-vault-mcp-contract.md`: link
stability, and that "the shipped transport genuinely is still MCP
until the HTTP cutover in Decision 1 lands". The 2026-08-07 note
already recorded the second reason expiring. The first has grown
rather than shrunk: the inbound references are now three `backend/src`
module docstrings, `graph/ontology-spine.md`, the drift-guard test —
and four citations in this document's own ratified text, which is
append-only and therefore cannot be repointed. A rename would leave
either dead links inside a decision record or a stub at the old path,
which is one MCP-named file traded for two.

So the path stays and the *title* goes: that document is now headed
"Creek Vault contract pointer", and its Purpose section says in its
own voice that the filename is a retained path and not a claim about a
transport. Decision 5's "Rejected — deleting or renaming the file"
paragraph stands as written; its reasoning is unchanged, and only its
second premise — "nothing about the filename is wrong while MCP
remains the shipped transport" — is superseded here. Nothing about the
filename is *load-bearing*; that is a weaker claim, and it is the one
that now holds.

## Note, 2026-08-30 — the pin moves to 0.10.0; the capability axis grows to seven

The scheduled drift gate went red against a true positive. Adepthood
vendored contract 0.8.0 at upstream `349a56d`; Creek had since
published 0.9.0 and 0.10.0. `compare_upstream` reads `main` rather
than the pinned sha on purpose — "does the pin still match what Creek
publishes today" is the only question worth a network call — so the
red run was the gate working.

**What moved.** The bundle in `backend/tests/fixtures/creek_v1/` is
re-cut byte-for-byte from upstream `f9354bc` and `vendor.json` is
regenerated by the drift script's `snapshot` subcommand.
`CONTRACT_VERSION`, this bullet and the contract doc's version bullet
move together, as `test_contract_version_docs.py` requires.

Measured against the two trees rather than taken from the ticket:
77 manifest entries and 79 vendored files, up from 54 and 56; 27
schemas, up from 18; a 7 × 7 example matrix of 49 cells, up from
5 × 7 and 35. Seven files changed, twenty-three are new, and **no
local file was orphaned** — nothing upstream deleted, so the
re-vendor is purely additive plus seven republished files. The
ontology version is unchanged at `aptitude-wavelength/2026-05-23`.

**The capability enum grew from five names to seven**, adding
`drive-connector` (0.9.0) and `pipeline` (0.10.0). Both are now
members of `CreekCapability` and entries in the client's wire-name
table, and that is *all* they are: adepthood has no route, no client
method and no caller for either. Naming them is not a decision to
adopt them. It is forced by `_coerce_capability`, which drops an
advertised name it cannot map — so omitting them would make a vault
that offers a Drive connector indistinguishable from one that does
not, with no log line or metric anywhere saying so.

`pipeline` is deliberately **not** mapped onto the existing
`CreekCapability.CLASSIFY` member, even though both words describe
classification and the reuse would have kept the table injective for
free. Creek's `pipeline` is a whole-vault classify-and-link pass that
names no fragment; `CLASSIFY` is adepthood's per-entry concept whose
request shape is still unratified and whose method still refuses.
Mapping one onto the other would make `supports(CLASSIFY)` answer
true for a call that always raises — a degrade turned into a lie.
A test pins that apart.

**Two version-shape hazards, both checked and both clear.** A 0.10.0
pin declares minor `0.10`, which sorts *below* `0.8` as text and above
it as a version; every comparison in `creek_vault_client` splits on
the dot and matches components, so nothing orders these as strings.
And `CreekCapability` now has nine members while Creek publishes
seven — the enum happened to hold seven while Creek published five, so
a stale count assertion would have looked plausible against the new
contract rather than failing loudly.

**Not adopted here.** `related_praxis` and `related_eddies` are now
published on `ReflectionResponse` (both optional; `required` is
unchanged) with `RelatedPraxis`/`RelatedEddy` sibling schemas, and the
`drive-connector` and `pipeline` routes have ratified request and
response shapes. Reading any of them is the work of the issues that
depend on this re-vendor, not of this note. Vendoring a shape and
speaking it remain separate changes.

Nothing in any decision above changes. This note records a pin move
and the two capability names that came with it.

## Note, 2026-09-05 — the pin moves to 0.14.0; pipeline jobs close convergence

Creek-Vault #1605 published the durable half of the pipeline contract and
Adepthood #2662 adopts it. The vendored bundle is re-cut at upstream
`5b9cbcd9`: 82 manifest entries, 84 vendored files and 32 schemas. The
capability axis and ontology version are unchanged.

**Long work is now admitted, not held on a synchronous socket.** Adepthood asks
`POST /v1/classifications` for `llm` and `POST /v1/links` for `embeddings`.
Each answers `202` with an opaque consumer-bound UUID, and
`GET /v1/jobs/{job_id}` eventually returns the same counts-only result as the
short route. Rules, temporal, eddies and threads retain their synchronous 200
shape.

**The durable handle changes what a timeout means.** `vaultpipelinerun` records
the job id, trigger and attempt count before polling. A journal save keeps its
short foreground clock and a document import its longer one, but expiration
only moves reconciliation off-request; it is never persisted as proof that
Creek failed. Capped status backoff, bounded fresh-admission retries, a partial
unique active-run index and lifespan recovery together make progress independent
of another user write and prevent concurrent duplicate passes.

**Classification is semantic and privacy remains orthogonal.** The ladder is
now `classify → temporal → embeddings → eddies → threads`. The LLM method is
what prevents a successfully stored fragment from remaining ontologically
`unclassified`; Creek's router remains responsible for its intimate-never-cloud
policy. Adepthood still omits `retier`, so neither semantic classification nor
any linker can rewrite the `public` or `personal` tier the writer submitted.

## Note, 2026-09-06 — the pin moves to 0.15.0; Voice Drafts become a resource

Creek-Vault #1727 publishes `voice-drafts`, unblocking Adepthood #2607. The
vendored bundle is re-cut byte-for-byte from upstream `8c93bcdf`: 94 manifest
entries, 96 vendored files, 37 schemas, and an 8 × 7 example matrix. The
ontology version is unchanged.

The new resource is `PUT`, `GET`, and `DELETE
/v1/voice-drafts/{external_id}`. Adepthood uses the write and retraction halves:
the id is a content-free digest owned by this consumer, the body carries only
persisted model prose plus its representable source tier, and Creek fixes the
stored attribution to `ai-as-user` with zero owner-voice weight. This is why the
existing upload route is not reused: an upload is a user document, while a Voice
Draft is explicitly model-authored.

Mirroring remains optional. An absent capability, failed handshake, refused
request, or unavailable vault drops that one copy with no queue and no retry;
the encrypted marginalia column remains authoritative. Intimate prose cannot be
constructed on the wire. If a source is reclassified intimate after a prior
mirror, Adepthood retracts by external id at the widest representable ceiling,
sending no prose at all.

The final tier check and the mirror are serialized with transitions into the
intimate tier for the same journal entry. A per-worker async lock supplies the
SQLite and single-worker boundary; production PostgreSQL adds a session
advisory lock on a dedicated `NullPool` connection so separate workers agree on
the same ordering without consuming the application request pool. The request
session remains committed across the bounded Creek call. Therefore one of two
complete orders wins: the intimate PATCH commits first and the mirror observes
it and skips, or the mirror finishes first and the PATCH then commits and
retracts it. A delete-before-PUT interleaving cannot leave a late draft resident
after its source has become intimate.

## Note, 2026-09-12 — the pin moves to 0.16.0; privacy transitions withdraw journal resources

Creek-Vault #1799 publishes the content-free, idempotent journal-withdrawal
boundary and Adepthood #2828 adopts it. The vendored bundle is re-cut
byte-for-byte from upstream `b0b1bd14`: 102 manifest entries, 104 vendored
files, 38 schemas, and a 9 × 7 example matrix. The ontology version is
unchanged.

The new capability is `journal-withdraw`, served as an authenticated
`DELETE /v1/journal-entries/{external_id}` with the negotiated ceiling and
contract headers and no request body. Existing and already-absent resources
return the same exact three-field confirmation: `status=ok`, the admitted
`tier_ceiling`, and `action=withdrawn`. It deliberately echoes neither consumer
nor external id. Adepthood accepts success only for that closed shape; this
preserves both idempotence and the route's anti-enumeration contract.

Moving a mirrored Public or Personal page to Intimate now commits the local tier
first, withdraws its Creek resource, removes the local reflection-corpus copy,
and clears the opaque vault linkage only after confirmation. Deletion follows
the same rule and does not hide the row until both local and remote withdrawal
succeed. If Creek is absent, incompatible, unauthorized, or ambiguous, the
Intimate tier remains truthful and the content-free linkage remains as a durable
retry marker. Repeating Intimate or repeating delete performs the retry; no
plaintext retry queue is created.

All Creek mutations for one journal entry share the same per-worker and
cross-worker lock. PostgreSQL takes that advisory lock on the dedicated
`NullPool` privacy connection, and the application session is committed before
the bounded network call. Upsert, Voice Draft mirror/retraction, privacy change,
and delete therefore have one complete order across workers: a late upsert
cannot recreate a resource after withdrawal has returned success, and a pooled
request connection is never held while Creek is on the wire.

An opt-in real-boundary regression now drives Adepthood's router and HTTP client
against a disposable Creek 0.16 vault. It proves Public mirroring, Intimate
withdrawal from plaintext files, retrieval and wheel eligibility, one Personal
remirror under the same stable id, and final deletion. This closes that journal
lifecycle proof only. Epic #2043's broader operator run across every adopted
capability and its telemetry remains independently outstanding.

## Note, 2026-10-13 — the reflection boundary: a vault-bound writer is answered by their vault or not at all

Issues [#3061](https://github.com/Geoffe-Ga/adepthood/issues/3061) and
[#3078](https://github.com/Geoffe-Ga/adepthood/issues/3078); built in #3085.
This note records a decision about the read side of this boundary that the
decisions above never made explicit. Before it, a writer who connected a vault
had their resonance pass quietly re-asked of the app's own model provider
whenever the vault said nothing, failed, was still provisioning, or was not
asked at all. Completion detection always went to the app provider, vault or
not. The writer could not see any of this.

**The split.** Each request resolves one `ReflectionBoundary`
(`backend/src/services/reflection_boundary.py`):

- `APP_PROVIDER`: the account has no vault, so every AI operation is answered
  by the app provider, as before.
- `VAULT_BOUND`: the account has a vault, so every AI operation is answered by
  that vault or not at all.

`resolve_reflection_boundary` (`backend/src/dependencies/creek_vault.py`)
decides this from local state only. It runs one indexed read of the stored
connection row plus the deployment binding. Nothing the client sends feeds it:
not a body field, not a header, and not a BYOK key. The client attaches a stored
key to every request, so the key pays for calls and permits none. The resolver
also never dials the vault, so it gives the same answer during a vault outage.
It sits beside the vault-client dependency rather than being read off the
client. That matters because a provisioned-but-not-ready connection and an
undialable host are both served the local fallback client, exactly like a
writer with no vault. Only the boundary tells "chose a vault, and it is not
usable now" apart from "has none."

**No substitution; fail closed.** A vault-bound reflection that the vault
cannot answer gets an honest, refunded, retryable `503
reflection_source_unavailable`. It never falls back to the app provider. This
covers every failure: a handshake that is unavailable or malformed, a missing
REFLECT capability, a refused, unreadable, credential, or timed-out call, and an
unknown tier. The refusal is logged under a closed-vocabulary reason
(`VaultSourceUnavailableReason`) and carries no writing, quote, or key. Nothing
in `services/creek_vault_reflect.py` holds or can be handed the app provider,
and `select_reflection_llm` takes no `fallback` parameter. A vault-then-provider
composite therefore cannot be expressed through it. Two answers are legitimate
rather than failures: a vault with nothing to say, and one whose notes do not
anchor to the entry. Both are zero-note passes, explained and refunded. A
distress-flagged entry is answered with adepthood's own care surface and asks no
model. So is a care escalation raised by the vault.

**The fallback-permission criterion is waived.** #3078 originally asked for an
explicit, revocable permission letting a vault-bound reflection fall back to a
named recipient. The owner waived that criterion on 2026-10-13. Failing closed,
with no fallback, is the accepted behaviour. No permission path exists, and
none is planned: an informed-choice prompt would be the same substitution with
a click in front of it.

**The deployment owner counts as vault-bound.** The bound owner of the
deployment-wide vault (`CREEK_VAULT_URL` with `CREEK_VAULT_OWNER_USER_ID`,
Decision 7 and its 2026-08-21 note) is `VAULT_BOUND` alongside every account
with a stored connection row, whatever that row's state. This is the more
restrictive reading of a binding the operator made on that user's behalf. The
owner ratified it as the intended rule on 2026-10-13.

**Completion detection inherits the same boundary.** Under `VAULT_BOUND` the
resonance pass makes no detection call. Standalone
`POST /journal/{id}/suggestions/detect` answers `{"items": [], "checked":
false}` before it reads a single candidate. Creek publishes no detection
capability, so "the vault or not at all" means "not at all" here until one
exists.

**Amended 2026-12-26 (#4159): one now exists.** Creek contract 0.66
(Creek-Vault#2392) publishes `completion-checks`, so a vault-bound entry is
checked by its writer's own vault when that vault offers it, in the pass and on
the standalone route. The rule above is unchanged: the app provider is never
asked, and a vault that does not offer the check, or does not answer, still
leaves the entry `checked: false`.

**A pass keeps the destination it resolved.** The vault client is resolved
once, when the request starts. If the writer reconnects to a different vault,
or disconnects, while a reflection is in flight, that pass dials neither the
new destination nor the app provider. If its own vault then fails, the pass
answers the same refunded `503`. The change applies from the next request.

**Evidence.** `backend/tests/security/test_vault_boundary_no_fallback.py` pins
all of the above at the route, against a recording sink installed at both
app-provider seams. It includes:

- the not-ready, undialable, and deployment-owner cases with no dependency
  overrides;
- a real HTTP client timing out on the wire;
- a matrix of malformed capability handshakes, each failing closed with a safe
  reason code;
- a reconnect and a disconnect made through `/vault/connection` mid-reflection.

The no-vault guard proves the sink is live.

## Note, 2026-10-15 — the pin moves to 0.17.0; the vault writes letters

Creek-Vault #1865 publishes `letters` (#1862) and Adepthood #3203 adopts it.
The vendored bundle is re-cut byte-for-byte from upstream `a9d682c0`: 112
manifest entries, 114 vendored files, 41 schemas, and a 10 × 7 example matrix.
The ontology version is unchanged.

The new capability is `POST /v1/letters/{external_id}`: the vault expands one
margin note into a letter with its own tier-routed generation and stores it as
an AI-attributed Voice Draft (`ai-as-user`, zero voice weight) at the caller's
external id, first writer wins (`unchanged` on a repeat). An acute-distress
entry answers a 200 care escalation, as `POST /v1/reflections` does.

A vault-bound writer (#3156) whose vault advertises both `letters` and
`voice-drafts` now gets their first letter from the vault; one whose vault does
not, or is unreachable, or answers with anything that is not a verified letter,
keeps #3183's fail-closed 503 `reflection_source_unavailable`, and no answer is
ever re-asked of the app provider — a BYOK key is not consent. The launch
economy is unchanged: one unit, refunded on every ending that is not a cached
letter, and a vault-answered letter is charged whatever key header rides along
(#3258). The content-free Voice Draft intent row is committed before the call
under the same external id a mirrored draft uses, so Intimate reclassification
and deletion withdraw a vault-written letter through `DELETE
/v1/voice-drafts/{external_id}` exactly as they withdraw a mirrored one.

## Note, 2026-10-20 — the pin moves to 0.18.0; a managed vault writes with the writer's key

Creek-Vault #1876 (merged at `a134bf44`) publishes request-scoped keys
(Creek-Vault#1873, Creek-Vault ADR-0015) and Adepthood #3437 adopts them. The
vendored bundle is re-cut byte-for-byte from upstream `a134bf44`. Only four
files move: the `CapabilitiesResponse` schema, its `success` and `empty`
examples, and the manifest. The counts are unchanged: 112 manifest entries, 114
vendored files, 41 schemas, a 10 × 7 example matrix. The ontology version is
unchanged.

The handshake gains `request_key_providers`, the vendors (`anthropic`,
`openai`) whose writer key the vault will spend. A managed vault lists both;
a self-connected vault lists none. The field is minor-gated: Creek withholds it
from a caller declaring a minor below 0.18. That gate is why this move is a
prerequisite, not housekeeping. On 0.17, adepthood would never see a managed
vault's advertisement, and the relay would stay inert. The model routes
(`POST /v1/reflections`, `POST /v1/letters/{external_id}`, `POST
/v1/classifications`) accept the optional `X-Creek-Provider` /
`X-Creek-Provider-Key` header pair whatever minor the caller declares.

Adepthood relays a vault-bound writer's own Anthropic or OpenAI key only on
those three routes, and only to a vault whose handshake listed that vendor. The
key then pays instead of a credit. ADR 0009's 2026-10-16 amendment records the
custody and payment decision; this note records only the contract move.
INTIMATE content never reaches a key-spending path. The vault routes any
INTIMATE work it is asked for onto its local model or refuses it, and
adepthood's own egress gate is unchanged.

## Note, 2026-10-22 — the pin moves to 0.21.0; a capped model call is a coded wait on both routes

The pin moves in lockstep with the deployed vault, not ahead of it. Creek
refuses any minor its `supported_contract_minors` does not list exactly, so a
pin ahead of the image fails every handshake with `incompatible_version`
(Creek-Vault#1888 was that outage, at 0.18). This move ships together with the
managed vault's re-image to Creek `main`, whose window runs from 0.2 up to
0.21.

The vendored bundle is re-cut byte-for-byte from upstream `e6d021b9`. Thirteen
files move: six schemas (`CapabilitiesResponse`, `ErrorEnvelope`,
`ReflectionResponse`, `LetterResponse`, `ClassificationResponse`, and
`JobStatusResponse`, which embeds the last), five examples
(`capabilities/success`, `capabilities/empty`, `reflections/success`,
`reflections/empty`, `letters/success`), `retry-policy.json` and the manifest.
No file is added or removed: 112 manifest entries, 114 vendored files, 41
schemas, a 10 × 7 example matrix, and an unchanged ontology version.

What 0.19 through 0.21 publish, and what adepthood does with each:

- **`rate_limited` (0.19)** joins the error vocabulary at `429`, with a
  `retry_with_backoff` disposition. Creek serves it on `POST /v1/reflections`
  to callers at or above 0.19 and on `POST /v1/letters/{external_id}` to
  callers at or above 0.21; below either gate the cap is downgraded to `503
  temporarily_unavailable`, indistinguishable from an outage. At 0.21 both
  routes now reach adepthood as a coded `429`. `VaultErrorCode` gains
  `RATE_LIMITED`, and the one availability classifier raises
  `CreekVaultRateLimitedError` for that code or for a `429` status, so the two
  routes tell a writer one story about one budget (Creek-Vault#1903 step 6).
- **`inference_source` (0.19)** on reflection, letter and classification
  answers, **`inference_pool` (0.19)** and **`keyless_inference` (0.20)** on
  the handshake. Parsed and ignored. Labelling each use from the route,
  refusing a route that differs from the disclosed one as the existing `409`,
  and asking for a writer's key when a vault reports `keyless_inference: false`
  are Creek-Vault#1903 steps 3 and 4, and they rest on an owner ADR 0009
  decision that is still open. `tests/test_creek_contract_0_21.py` pins that
  none of the three fields changes what adepthood does with an answer.

## Note, 2026-10-24 — the pin moves to 0.22.0; Settings reads what agents asked the vault for

The pin moves in lockstep with the deployed vault, as the 2026-10-22 note
requires: this move ships together with the managed vault's re-image to Creek
`main` at `c72f4362`, the image that serves `/mcp` for epic Creek-Vault#1961,
whose window runs from 0.2 up to 0.22. A vault still on the 0.21 image fails
the handshake as `incompatible_version`, exactly as the #1888 rule says it
must, so the re-image is a prerequisite of this pin rather than a follow-up.

The vendored bundle is re-cut byte-for-byte from upstream `c72f4362`. Ten files
are added -- the `agent-activity` example column (seven cells, two of them
unreachable sentinels) and three schemas (`AgentActivityQuery`,
`AgentActivityResponse`, `AgentActivityRow`) -- and four move:
`CapabilitiesResponse`, `capabilities/success`, `capabilities/empty` and the
manifest. 122 manifest entries, 124 vendored files, 44 schemas, an 11 × 7
example matrix, and an unchanged ontology version.

What 0.22 publishes, and what adepthood does with it:

- **`agent-activity` (0.22, Creek-Vault#1968)**: `GET /v1/agent-activity`,
  the vault's MCP audit chain projected onto four fields per call --
  `consumer`, `tool`, `at`, `outcome` (`admitted | refused`). Consumed by
  `GET /vault/agents/activity` (#3535), which Settings renders as "Recent
  activity" under the agents a person approved. The adapter validates the
  published response strictly -- a fifth field, an unknown outcome or a value
  outside a published pattern refuses the whole answer as a payload fault --
  and the route re-projects each row onto `{agent, tool_label, at, outcome}`
  in adepthood's own words, so no argument, path, fragment id or prose can
  cross it whatever a vault sends.
- **Attribution is per person, not per agent, until Creek-Vault#1976.** Creek
  stamps a JWT agent's calls with the token's `sub`, which names the person
  (on a managed vault, the same consumer identity the app's own `/v1` calls
  carry). The route therefore names an agent only when the stamp is one of
  the person's own grant `client_id`s -- which is what #1976 will make it --
  and otherwise says what the stamp can honestly support. See
  `docs/creek-vault-mcp-contract.md`, "Recent agent activity".
- `tests/test_creek_contract_0_22.py` pins the move: the declared minor, the
  re-imaged window negotiating, a 0.21-only vault refused as version skew, and
  the new capability advertised and called.

## Note, 2026-10-24 — a pool-less vault's keyless pass is refused before any charge

No pin move: `keyless_inference` (Creek 0.20) has been on the handshake since
the 0.21 move, parsed and ignored. Adepthood #3501 consumes it, on the owner's
decision of 2026-10-21.

**Why.** On 2026-10-21 every reflection on the managed pilot vault failed. A
managed vault ships no inference runtime and refuses its operator's cloud key,
so until the shared pool (Creek-Vault ADR-0016) is pinned, it writes only with
the writer's own key. Adepthood charged a credit, dialled, was refused,
refunded, and told the writer to "give it a moment and try again". Retrying
could never help.

**What.** When a vault-bound pass carries no key its vault will spend, and the
vault reports `keyless_inference: false`, the pass is answered
`402 vault_key_required` ahead of the payer gate. No wallet row is written and
no reflect call is made. The frontend routes that to the existing add-a-key
remedy. A locally care-flagged entry still gets care, a pass with no vault tier
is never probed, and the reflect gate reuses the probe's handshake, so a pass
still handshakes once. `inference_source` and `inference_pool` stay parsed and
ignored.

## Note, 2026-10-28 — "paid by your own key" is the vault's receipt, not a guess

Issue #3483, from the adversarial review of #3482.

**Why.** Since #3437 a vault-bound pass that relayed the writer's key took no
credit and was labelled "Written by your own {Vendor} key". That was decided
before the dial, from the key's prefix and the handshake's
`request_key_providers`. Neither says the vault spent the key. A forged,
prefix-valid key on a vault that answers anyway (a local model,
Creek-Vault#1849) would buy unlimited free readings and letters. A handshake
that changed between the admission probe and the dial would drop the key header
and still bill the pass as key-paid.

**What.** `inference_source` (contract 0.19) is now consumed on reflection and
letter answers. It is surfaced on `VaultReflection` / `VaultLetter`, and any
value outside the published vocabulary reads as no receipt. Only
`request_key:<vendor>` naming the vendor adepthood relayed counts as the key
paying (`domain.vault_inference_route.spent_request_key`). `paid_by: own_key` and
`own_key_vendor` are decided from that receipt. A pass or letter that relayed a
key, and so took no credit, but comes back with any other receipt is refused:
the reflection raises `KEY_NOT_SPENT` and settles as the retryable
`503 reflection_source_unavailable`, the letter ends `FAILED`, and nothing is
kept or charged. An `unchanged` letter carries no receipt, so it is held to the
same rule. An empty reflection gives nothing away and is not refused.
Charging after the fact was rejected because the writer was never shown a
price for a key-paid pass (#623). Classification is not billed (R1-2), and its
receipt is unchanged. `inference_pool` stays parsed and ignored.

## Note, 2026-12-30 — where seeding is written down, and which half is whose

Issue #2255. Writing a person already has somewhere else reaches their vault
through the upload route the 2026-08-21 note above records, and since contract
0.58 through its bundle form. Until now only this record said so.

- `NORTH-STAR.md` section 2 says why: the corpus may be seeded, from sources
  the person chooses one at a time.
- Root `DESIGN.md`, "How writing from elsewhere comes in", lists each source
  beside the vault capability it needs.
- `docs/your-data.md`, "Bringing in writing from elsewhere", tells the person
  how each source comes in and what happens to a file.

`backend/tests/test_seeding_docs.py` holds the three to each other and to the
capabilities the code uses. Creek's half of the work is
Geoffe-Ga/Creek-Vault#1523 and Geoffe-Ga/Creek-Vault#1528.

**Nothing is decided here.** The transport is the 2026-08-21 note's, and MCP
stays retired. Google Drive is forthcoming: `drive-connector` is recognised in
a handshake, as the 2026-08-30 note says, and still has no caller.
