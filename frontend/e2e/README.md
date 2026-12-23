# End-to-end lane: the real client against a real server

Every other test in this repository runs on one side of the wire. The backend
suite drives routes with an in-process client against SQLite; many frontend
test files mock `src/api` outright and the rest never reach the network.
Both can be green while the two halves have never met — which is how a
shipped feature can turn out to be wired to nothing.

The API lane imports the production API client from
`src/api/index.ts` — unmocked, with its real Zod response validation, its real
retry and refresh loop, and a real `fetch` over a real socket — and drives it
through the journeys registered in `journeys.json` against a live FastAPI app on
a real Postgres whose schema was built by `alembic upgrade head`. The browser
lane adds the production Expo web bundle and a real Chromium process for seams
such as textarea selection that a Node process cannot represent.

## Running it locally

```bash
docker run -d --name adepthood-e2e-pg \
  -e POSTGRES_USER=aptitude -e POSTGRES_PASSWORD=aptitude -e POSTGRES_DB=aptitude \
  -p 5432:5432 postgres:16

git clone https://github.com/rubotpaul-assistant/habit-goblin.git habit-goblin-service
git -C habit-goblin-service checkout 4f07a239c1e75ec2790166e7699efc52f27f330a
uv venv habit-goblin-service/.venv --python 3.12
uv pip install --python habit-goblin-service/.venv/bin/python \
  -r habit-goblin-service/requirements.txt

export HABIT_GOBLIN_E2E_SOURCE="$PWD/habit-goblin-service"
export HABIT_GOBLIN_E2E_PYTHON="$PWD/habit-goblin-service/.venv/bin/python"

cd frontend
TEST_POSTGRES_URL=postgresql+asyncpg://aptitude:aptitude@localhost:5432/aptitude npm run test:e2e  # pragma: allowlist secret

# The browser journey needs the pinned Chromium build once per machine.
npx playwright install chromium
TEST_POSTGRES_URL=postgresql+asyncpg://aptitude:aptitude@localhost:5432/aptitude npm run test:e2e:web  # pragma: allowlist secret
```

The account in `TEST_POSTGRES_URL` needs `CREATE DATABASE`. The lane never
touches the database that URL names: it creates a randomly-suffixed one beside
it, migrates it, and drops it at teardown.

Python has to be able to import the backend. The lane uses `E2E_PYTHON` if set,
falls back to the repo's `.venv/bin/python`, and finally to `python3`. Inside a
git worktree the virtualenv is one level up and will not be found, so point at
it explicitly:

```bash
E2E_PYTHON=/path/to/adepthood/.venv/bin/python npm run test:e2e
```

The browser lane also takes the text census (#2948): `text-order.browser.e2e.test.ts`
walks every reachable route at 390x844 and 1280x720 and writes
`e2e/artifacts/text-order/<WxH>/<Route>.png` and `.json` -- one screenshot and
one record per visible text node (string, face, size, weight, colour, box,
nearest `testID`). The folder is gitignored; CI publishes it as the
`text-order-census` artifact on every run, green or red. The PNG shows only the
viewport fold, because the web root is `height: 100%` with inner scrollers, so
read the JSON (measured against scroll extents) as the complete record. The
run log carries one summary line per screen (`390x844  Journal shelf  text
nodes=N  left edges={...}  faces=N ...`); `prompts/scans/text-order.md` is the
review step that reads it.

`test:e2e:web` uses the same backend launcher, database contract, and Python
selection. While the backend boots it exports the web app once
(`expo export --dev`, `e2e/laneWebBuild.ts`), then serves that build at
`http://127.0.0.1:3000`, the explicit development-CORS origin, and drives it
with Playwright. It is a development build because the keyless stub seam in
`src/config.ts` needs `__DEV__`, but it is minified and cacheable: Expo's dev
server resent a 19 MB bundle on every page load, which took about a third of the
lane's time. The first export on a machine compiles for about 45 seconds; later
ones reuse its cache. A local machine that already has Google Chrome can avoid
the separate Chromium download with `PLAYWRIGHT_BROWSER_CHANNEL=chrome`; CI
always installs and runs the package-pinned Chromium build.

Only one browser lane can run on a machine at a time, because the frontend ports
(3000 and 8080) are the ones development CORS allows. A second run stops before
it boots anything and names the process and checkout holding the lane, so start
it again once the first ends. Any other program on either port stops the lane
the same way.

CI splits browser specs across isolated runners with `--shard=N/M`. Each runner
boots its own backend, database, fakes and web build, and runs one worker. Keep
`fullyParallel: false` and `workers: 1`: tests within a file share fixtures, and
the checkout's lane state, frontend ports and fake-vault owner cannot be shared
by concurrent workers. To reproduce one shard locally, append `-- --shard=1/4`
to `npm run test:e2e:web`.

`e2e/browserShards.js` reads that flag itself and deals whole files out by how
long each took, because Playwright's own split counts tests and put every slow
upload and vault spec on one runner. The times are in `browserSpecSeconds.json`.
They only steer the balance: a spec with no entry counts as the median one and
always runs. When the shards drift apart, refresh them from the timing reports
of one CI run:

```bash
jq -s 'def specs: .specs[]?, (.suites[]? | specs);
  [.[].suites[] | {key: (.file | sub(".*/"; "")),
    value: ([specs | .tests[].results[].duration] | add / 1000 | ceil)}]
  | sort_by(.key) | from_entries' results-*.json > e2e/browserSpecSeconds.json
```

Every run writes test and hook timings to `playwright-report/results.json`;
CI publishes these as `browser-journey-report-N`, including failures. Trace
artifacts also carry the shard number. The text census and action-row sweep
retain their existing artifact names: each walk lives in a single spec file,
so only its owning shard produces that folder. Other shards finish even if one
fails, preserving their coverage and review artifacts.
The `browser-journey` aggregate check keeps the original required-check name
and passes only when every selected shard succeeds. It runs even after a shard
is cancelled, since skipping a required job would count as success.
A separate success-only barrier preserves earlier failures when a maintainer
selectively reruns one matrix job; the aggregate validates that barrier instead
of reading the matrix result directly.

## What is real, and the external boundaries around it

Real: the routers, the middleware stack, CORS, session handling, the Pydantic
schemas, the migrations, the startup seeders, the JWTs, bcrypt password hashing,
Postgres constraints — and, on the client side, every wrapper, header, query
string and Zod schema in `src/api/index.ts`.

Habit Goblin is also real and out of process. The lane checks out an exact
service commit, installs it in an isolated Python environment, composes its
production FastAPI/domain/SQLite stack with a per-run signing key, and points
Adepthood's production `HttpHabitGoblinClient` at its loopback socket. Its
SQLite database and credential file are deleted at teardown. The separate
interpreter is required because the two independently deployable services pin
different FastAPI versions; sharing one environment would make the test unlike
either deployment.

Stubbed in-process: exactly one function, `routers.auth.verify_aptitude_license`. Signup is
gated on a live HTTPS call to Gumroad's license API, and an e2e lane that
depended on a third party's uptime would be a flake generator. `backend/conftest.py`
stubs the same seam for the same reason. Everything the gate does with the
answer — the duplicate-email refusal, the password hashing, the licence binding,
the entitlement grant — still runs for real.

The stub reports the licence key itself as Gumroad's sale id. One sale binds to
exactly one active account (ADR 0008), so every account a journey creates needs
its own key — `freshLicenseKey()` in `e2e/licenseKey.ts` mints one — and a
journey that presents the same key twice is deliberately proving the invariant
across the seam (`auth.e2e.test.ts`), or the release of the key when the first
account is deleted (`account-deletion.e2e.test.ts`).

The launcher also disarms the rate limiter. Signup is capped at three per minute
per client address and every journey here shares `127.0.0.1`, so leaving it
armed would make "how many journeys exist" a hidden global constraint: one more
journey, or one retry, would start failing on a cap rather than on a defect.
Rate limiting keeps its own tests in the backend suite.

At-rest encryption is on, as it is on every deployment. `globalSetup` mints one
Fernet key per run into `JOURNAL_ENCRYPTION_KEYS` before it spawns anything, so
the server and every arrange helper a journey runs against the lane database
read the same ciphertext. Without it the server keeps journal prose in the clear
and refuses to retain a writer's provider key for background classification
(R1-1), so the stored-key journey would have nothing to prove.

The private-vault activation journey also starts an isolated fake Creek control
plane on a kernel-selected loopback port. Adepthood still uses its production
HTTP provisioning client, bearer files, contract-version header, routers,
Postgres lifecycle, and authenticated one-way handoff endpoint; only Creek's
external allocator is represented by the fake. A ceremony body is no longer
part of the contract: the fake speaks provisioning `2.0.0`, first returns one
terminal provider rejection, confirms an authenticated DELETE, then accepts a
fresh activation and moves through pending/provisioning to the authenticated
handoff. It returns `custody_mode: provider_managed` with
`attested_confidential: false`. The
cross-platform screen tests pin the matching operator-readable/not-confidential-
compute copy and the absence of ceremony controls. The fake is killed with its
generated credential directory at teardown.

Its handoff names `https://1.1.1.1`, a real public address, so what a handshake
against that vault finds depends on the runner's network.
`POST /__lane/unresolvable-next-handoff` moves exactly the next handoff to a
name under `.invalid`, which RFC 2606 reserves and no resolver answers: the
server's own dial guard refuses it the same way with or without egress, which is
what lets `managed-vault-check-now.browser.e2e.test.ts` assert one outcome of
"Check now" without relaxing any SSRF control.

The spent-provider-balance journey adds another external boundary: a
loopback process that speaks both LLM providers' HTTP APIs. The lane's server
runs the stub BotMason provider, which has no account, no key and no network and
therefore cannot refuse for billing, so the one condition that journey is about
was unreachable from any spec. The fake is reached through the SDKs' own
`OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL`, so nothing is patched or injected:
adepthood builds its production `openai.AsyncOpenAI` / `anthropic.AsyncAnthropic`
clients exactly as it does in production, and `openai.RateLimitError` /
`anthropic.BadRequestError` are constructed by those SDKs out of the fake's
response bytes. That is the whole point — injecting the typed error would prove
the routing and _assume_ the classification, and the classification is where the
bug lived. Which refusal a request gets is decided by the API key it presents,
because that is what decides it in reality; the three keys are minted per run
into a `0600` directory and an unrecognised key gets each provider's own 401, so
a mis-wired lane fails loudly rather than serving something that looks like
success. `GET /__lane/attempts` reports how many requests reached each surface,
by shape and never by key, which is what lets a spec prove a press actually
reached a provider instead of a wallet that never moved because nothing was ever
charged.

`BOTMASON_PROVIDER` stays unset, so every other journey still runs the stub. One
thing reaches the fake at all: a request carrying a BYOK key, whose prefix selects
its own provider, which is what the 402 half is _about_. Since ADR 0009 phase (a)
(#3067) the server's own key never pays for a writer's page and the provider probe
is retired, so the lane still sets `LLM_API_KEY` (the spent Anthropic account) and
`BOTMASON_PROVIDER_PROBE_TOKEN` only to prove that nothing reads them: a keyless
page carrying the old probe marker reaches no provider. The privacy floor is
asserted the same way: an intimate page carrying the marker still reaches no
provider at all.

That journey also reads `walletaudit` out of band, through
`backend/tests/e2e/wallet_audit.py`. The table has no API by design (it is a
forensic surface for operators), and it is the only place that distinguishes
"never charged" from "charged and put back" — the resonance route commits its
deduction before the first dial, so the second is what actually happens on a
refusal. The helper only ever reads.

The vault journeys add another boundary: a loopback process
answering Creek Vault's published `/v1` surface, `fakeCreekVault.mjs`.
`seed.upload-document` proves a document is accepted, while
`journal.withdraw-connected-vault-copy` proves a page and its generated Voice
Draft are not presented as deleted until Creek confirms both content-free
retractions. Without this process every import takes the local-fallback path and
the withdrawal retry never reaches a remote replica; specs written anyway would
register coverage while proving neither real outcome. Creek Vault is an
external product with its own repository, which is what makes this a boundary
and not an adepthood surface.

Nothing on the request path is stubbed to reach it. The server is booted with
`CREEK_VAULT_URL` and `CREEK_VAULT_API_KEY` — ordinary production settings — so
adepthood builds its real `HttpCreekVaultClient`, negotiates the real capability
document, and posts a real `UploadRequest` over a real socket. The fake refuses
like the real thing: an unrecognised bearer is a 401, a missing
`X-Creek-Contract-Version` is a 409, a field adepthood invented is a 400, so a
mis-wired lane fails loudly rather than serving something that looks like
success. Its bearer is minted per run into a `0600` directory and dies with it.

Plaintext loopback is admitted here for one specific reason, and only here. The
**operator's** deployment-wide `CREEK_VAULT_URL` exempts loopback by design
(`services/creek_vault_url`) — whoever set it owns the machine the process runs
on. A **user-supplied** URL arriving in a `PUT /vault/connection` body is judged
by a stricter rule set (`services/creek_vault_url_user`) that refuses loopback
outright and re-judges the stored host on every dial, which is why the
connect-your-own path cannot reach a stand-in vault beside the lane, and why
this boundary is configured deployment-wide.

Two things keep it from disturbing any other journey. The vault advertises only
the capabilities those journeys exercise — capabilities, upload, journal
upsert, journal withdrawal, Voice Drafts, reflections, and letters (the
vault-bound owner's letter is written by the vault itself, #3203) — with the
exact list ratcheted by `e2eLaneGuard.test.ts`. And `CREEK_VAULT_OWNER_USER_ID` binds the
vault to exactly one pre-provisioned account used only by those specs: every
other account in the lane is served the local fallback, which is byte-for-byte
the behaviour it had before.

Creek's owner export (`GET /v1/export`, contract 0.27, #3579) is opt-in in the
same way classification is: by default the vault predates it. Only
`account-export-vault-content.browser.e2e.test.ts` arms it, through
`POST /__lane/advertise-export` (names `export` and lists 0.27) or
`POST /__lane/advertise-export-unserved` (names `export` but lists 0.26 at
most), and puts it back with `POST /__lane/withdraw-export` after each test.
While served, the read answers two fixed pages of synthetic content -- a staged
canary document whose bytes match its own SHA-256 and size, then, behind a
minted cursor, an Intimate canary fragment -- each item built over the vendored
`creek_export_v027` success cell and checked key-for-key when the fake boots.
`GET /__lane/export-pages` hands the spec those pages, so it can prove the
saved file is exactly what the vault held.

Creek's staged uploads (contract 0.59, #4006) are opt-in too, because
adepthood declares 0.59 on every single-file upload to a vault that lists it.
Only `seed-upload-staged.browser.e2e.test.ts` lists it, through
`POST /__lane/advertise-upload-staged`, and stands in for a classify or link
pass with `POST /__lane/hold-content-lock`: an upload declaring 0.59 is then
kept as a queued job and answered `202 staged` with its job id, writing
nothing. `GET /v1/jobs/{job_id}` answers that job `queued` until
`POST /__lane/release-content-lock` lets go -- each queued job then ends
`failed` with the 0.59 upload code the body names, or, with none named, is
filed exactly as a lone upload would be and ends `succeeded`. Both answers are
checked against the vendored `creek_upload_staged_v059` schemas.
`POST /__lane/withdraw-upload-staged` restores the default after each test and
lets go of the lock, so no later journey is declared 0.59 or meets it. The
server's own recovery loop follows the job, and the spec pauses the browser's
clock so the Seed screen's 30-second receipt read happens only when it is
moved on, after the receipt is readable.

Creek's model-judged voice pass (`POST /v1/voice-profiles`, contract 0.50,
#3816) is opt-in too, because a vault that names `voice-profiles` and lists
0.50 has the server climb a voice rung on every pass. Only
`vault-dashboard-voice-line.browser.e2e.test.ts` arms it, through
`POST /__lane/advertise-voice-profiles`, and only while the pipeline is
enabled. A submit declaring 0.50 with no body is admitted as a durable job
whose result is the vendored `creek_voice_profiles_v050` success cell,
verbatim -- 4 profiles, 37 register samples written, 2 removed; any other
minor is Creek's `409 incompatible_version` and a body a `400`. Each submit is
recorded by shape (declared minor, ceiling, body bytes), and a writer key it
carried lands on the `keyed` ledger by digest, which is how the spec proves the
owner's key rode the voice pass and nothing else. The spec arranges the voice
pass no model could run with `tests.e2e.pipeline_stage_rows arrange
--with-voice`, and `POST /__lane/withdraw-voice-profiles` restores the default
after each test.

`POST /__lane/refuse-next-classification` arms exactly one shed admission: the
next `POST /v1/classifications` is answered Creek's own `503
temporarily_unavailable`, admits no job, and is recorded with `refused: true`.
The server's bounded detached retry then submits it again after the save that
queued it has answered, which is how
`vault-stored-key-background-classification.e2e.test.ts` drives a background
classification submit and reads, by digest on the ledger, whether it carried
the writer's stored key (#3647). Switching the pipeline either way clears an
unspent refusal.

`GET /__lane/uploads` reports what actually arrived — every `/v1` request in
order and the upload, journal, and Voice Draft fragments the ledger holds, by
kind, identity, action, and a digest of the bytes, never by the bytes. That is
what lets the specs prove both halves of their privacy claims: an Intimate
document adds no request, and a failed draft deletion leaves its opaque identity
present until a confirmed retry removes it. `POST
/__lane/fail-next-voice-draft-delete` arms exactly one deterministic 503 so the
recovery path is exercised over the socket rather than by replacing a client.
`POST /__lane/relate-next-reflection` arms exactly one reflection to carry the
`related_praxis` and `related_eddies` of Creek's vendored `reflections` success
cell -- one compiled praxis page and one eddy -- and `GET /__lane/related-pages`
hands a spec those pages; every unarmed reflection relates none. That is what
lets `journal-related-vault-pages.browser.e2e.test.ts` drive the "From your
creek" band from a real vault answer. Its passes are charged to the bound
owner's real monthly allowance, which every vault journey shares, so the spec
records that wallet before each test and hands it back afterwards through
`backend/tests/e2e/restore_allowance.py` — a counters-only arrange that can only
undo spending, never grant more than was recorded — so a later spec in the same
shard never meets a `402` it did not earn.

The owner is provisioned by `globalSetup`, and the assertion that it worked is
the point. `CREEK_VAULT_OWNER_USER_ID` is read from the server process's
environment, so it names an id fixed before the database exists. The lane closes
that circle by naming the first id `user`'s identity sequence will hand out and
then signing that account up over HTTP as the lane's very first request — real
signup, real licence gate, real hashing — and throwing the whole run down if the
id it gets back is not the one already named. A guess that stopped holding fails
at setup, loudly, instead of leaving one spec asserting `vault_unavailable` and
calling it coverage.

One consequence is worth stating rather than leaving to be discovered:
`CREEK_VAULT_URL` configures a vault for its bound owner, not for every account
in the deployment. `DELETE /users/me` therefore reports manual-purge guidance
for that owner (or an account with its own stored connection), while an
unconnected non-owner reports `vault.configured: false` and no-vault guidance.
`account-deletion.e2e.test.ts` uses one of those later non-owner accounts and
pins that account-scoped result, so a deployment-wide URL cannot silently turn
another user's deletion receipt into a claim about the owner's corpus.

One thing is configured rather than faked, and it is worth stating plainly
because it looks like a fake and is not. The password-recovery journey has to
read a plaintext reset token, and that token exists nowhere but the rendered
body of an email: the row holds a bcrypt digest, the response is a fixed
anti-enumeration sentence, and the console adapter masks the token to its first
eight characters before it reaches any log. So the lane boots the server with
`EMAIL_BACKEND=capture`, a `services.email` adapter that appends every rendered
message verbatim to the file `EMAIL_CAPTURE_FILE` names. Nothing is stubbed,
patched or rebound to reach it — the adapter is selected the way `console` and
`smtp` are, and the routers, the renderer and the token minting are the
production ones. It writes a live credential to disk, which is why
`services.email` refuses to build it when `ENV` names production, and why
`main.validate_email_config` refuses the boot as well; both refusals have tests,
and the second is driven through the app's own `lifespan`. The lane also sets
`APP_BASE_URL` to an `https://` origin under the reserved `.invalid` TLD, so the
journey can assert on the browser-followable link the mail carries without
anything ever resolving it. The captured mail is deleted at teardown with the
directory it lives in.

`frontend/__tests__/e2eLaneGuard.test.ts` enforces every one of those boundaries
mechanically. It runs in the ordinary frontend suite and fails if a journey ever
mocks the API module or `fetch`, if the launcher stubs anything besides the
license check, if the vault fake widens what it advertises, or if the CI job
acquires a way to be disarmed.

Note what the guard's "exactly one stub" rule is and is not about. It reads the
lane's **Python** for a module attribute rebound to a callable — a function, a
lambda, a `Mock` — because that is what stubbing means on the request path. A
loopback process that the production client genuinely dials over a real socket
is the opposite of that: nothing is rebound, the transport is real, and the
protocol is exercised rather than assumed. Every boundary above is of that
second kind. The one in-process stub is still, and only, the Gumroad licence
check.

## The ledger

`journeys.json` beside these specs is the repository's journey coverage ledger:
every critical journey, the surfaces it crosses (screen → client wrapper →
route → table), and either the spec that covers it or the issue tracking the
gap. It is not documentation. `npm run check:journeys` — and the
`journey-ledger` job in `.github/workflows/e2e.yml` — audits every claim in it
against the tree, and goes red when a covering spec is renamed, deleted or
turned off, when a spec here is not declared, or when a crossed surface no
longer exists under the name the ledger gives it.

A declared route has to clear two checks, because "the server serves it" and
"the app can ask for it" are different claims. The first reads
`backend/openapi.json`; the second reads the call sites in `src/api/index.ts`,
matching a declared `{param}` against an interpolated segment. A route that
passes the first and fails the second is served and unreachable, and a journey
naming one describes a seam with no client half — a spec written to it would
have to hand-roll the request and would prove only that the server works.

Honest gaps are the point. A journey may declare `status: "uncovered"` with a
linked issue; the gate counts it and reports it and does not fail on it, because
a gate that goes red for accurate bookkeeping is a gate that gets deleted.
Omitting an uncovered journey to keep the number down is the one thing the
ledger cannot catch and the one thing that would make it worthless. An uncovered
journey names no `coveredBy`: claiming a spec while counting as a gap would drop
that spec out of the covered tally and out of the "no journey registers it"
check at once, which is coverage disappearing quietly — the exact thing this
ledger exists to prevent.

"Turned off" is judged per test registration rather than by searching the file
for marker text. A spec that parks one `it.skip` beside a live journey test
still covers the journey; a spec whose only live test sits inside a
`describe.skip` does not; and a spec narrowed by `.only` fails whatever else it
contains, because the tests `.only` silences are exactly the ones the ledger is
claiming. A comment or a test name that merely mentions `it.skip(` is not a
skipped test.

The checker lives at `frontend/__tests__/journeyLedger.ts` with the repository's
other structural guards, and is exercised by `journeyLedger.test.ts` against
synthetic fixtures for each failure mode — so the gate is proven to fire, not
merely proven to be green.

## No skips, ever

An absent Postgres, a server that will not boot, or a health probe that answers
wrong all throw. There is no conditional skip anywhere in the lane, because a
lane that quietly passes without making a request is precisely the gap it was
built to close.

## Teardown

`globalTeardown` SIGTERMs the server's process group, escalates to SIGKILL after
ten seconds, and then drops the database. The server cannot reliably drop its
own: uvicorn re-raises the signal that stopped it, ending the process before any
`finally` of its own runs. If the whole jest process is itself SIGKILLed, one
randomly-named database survives — it can never collide with a later run, and
`DROP DATABASE IF EXISTS adepthood_e2e_<suffix>` cleans it up.
