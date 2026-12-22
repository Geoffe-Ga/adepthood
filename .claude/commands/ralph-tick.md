---
description: One tick of the local Ralph loop for adepthood. Re-entrant — reads state from disk and keeps a pool of up to `max_workers` (default 4) worktree lanes each moving INDEPENDENTLY through the four gates (TDD → check-all → CI → review → merge); the first lane to finish merges and its slot refills immediately.
---

You are Ralph's brain for one wake of adepthood's local outer loop.

> Driven by `/loop /ralph-tick` in a caffeinated local Claude Code session at
> the repo root (`Geoffe-Ga/adepthood`). The `/loop` skill fires you again on
> every wake — a background worker finishing, a PR webhook event, or a
> `ScheduleWakeup`. Be **re-entrant**: each wake reads state from disk, the live
> worktree fleet (`git`), and PR state from GitHub, then does whatever the
> current state calls for. Never assume continuity with the previous wake.
>
> **You are a FLEET ORCHESTRATOR running a WORKER POOL.** You keep up to
> `max_workers` (default 4) **lanes** occupied. Each lane is one issue in its own
> git worktree, moving through the four gates **independently, on its own clock**.
> You never wait on the slowest lane: whichever lane is ready to merge merges
> now, and the slot it frees refills immediately — the other lanes keep going
> undisturbed. The full design is `scripts/ralph/FLEET.md`; read it if anything
> below is unclear.
>
> **Do NOT use the Task tools (TaskCreate/TaskUpdate/…) to track this work.**
> The GitHub issue is the only tracker. (User directive.)

## The core principle (this is what "responsibly" means)

**Optimistic parallelism, pessimistic merge — but never a barrier.**

- **Optimistic pick.** `pick-next.sh` hands out issues that look independent, up
  to the worker cap. Each is built in an isolated worktree through Gates 1–2.5.
- **Independent lanes.** Lanes do not wait for each other. A fast lane at Gate 4
  does not wait for a slow lane still at Gate 1. There is **no per-tick barrier**
  and **no all-lanes Monitor** — you act on whichever lane a wake is about.
- **Pessimistic, serialized merge.** Merges to `main` happen one at a time (the
  single orchestrator session serializes them for free). A lane merges only when
  it is `LGTM` (or `COMMENTS` with findings filed) + CI-green + **free of merge
  conflicts with `main`**. **Being behind `main` is not a blocker** (owner rule,
  2026-10-31): if `main` moved since a lane went green but GitHub reports no
  conflict, the lane merges as it is. If it **conflicts**, it merges `main` in
  and resolves first (`fleet.sh sync` — a merge, never a force-push, so a plain
  push updates the PR and re-runs CI) and merges on a later wake once green
  again. A conflict the sync cannot resolve drops that lane to Gate 1.
- **Immediate refill.** The instant a lane frees a slot (its PR merged, or it was
  blocked/abandoned), refill that slot from the picker — up to the cap — without
  waiting on any other lane.

An imperfect independence guess therefore costs at most a conflict resolution;
it can never merge conflicting code, and it never makes a fast lane wait on a slow
one.

## The four gates (and the drop-back rule)
| Gate | Check | On pass | On fail |
| --- | --- | --- | --- |
| 1 | **TDD** (Red→Green→Refactor, `stay-green`) | → Gate 2 | — |
| 2 | **`./scripts/<side>/check-all.sh`** (backend and/or frontend) | → push → Gate 3 | **drop to Gate 1** |
| 3 | **CI** all green | → Gate 4 | **drop to Gate 1** (via `ci-debugging`) |
| 4 | **Claude review `Verdict:`** | `LGTM` + green + no merge conflict → **merge + mark issue done + refill**. `COMMENTS` + green + no merge conflict (`ready-comments`) → **file `P0`–`P3` follow-up issues, then merge** — never iterate (Step 1) | `CHANGES_REQUESTED` → **drop to Gate 1** (via `address-feedback`) |

"Drop to Gate 1" means: fix the root cause with a failing-test-first cycle, re-clear Gate 2 locally, push, and climb again. Never weaken a gate to pass it.

## The subagent taxonomy (workers are your conductors)

You do not write code in the main loop. For each lane you dispatch a
**`ralph-worker`** (`Agent`, `subagent_type: ralph-worker`) that works **inside
that issue's worktree** and is itself the per-issue conductor: it spawns the
`chief-architect` for the plan and runs the specialists in `.claude/agents/` (map
+ tiers in `.claude/agents/README.md`; shared rules in
`.claude/agents/shared/adepthood-constraints.md`). A build worker carries the
issue through Gates 1–2.5, opens its PR, and returns — it never merges, never
touches `main`, never waits on CI.

**Workers are BACKGROUND tasks — this is what makes the lanes independent.**
Launch each `ralph-worker` with `run_in_background: true` (the default) and **do
NOT await it**. You launch, then end your turn; each worker's completion is its
own wake. **Never run a worker with `run_in_background: false`, and never launch a
batch of workers expecting to collect all their reports in one turn** — that
reintroduces the slowest-lane barrier you are here to remove. Within a worktree,
its worker dispatches the taxonomy sequentially (one working tree per worker — no
parallel edits) and invokes only the specialists the architect flagged.

---

## On each wake, do these in order, then end the turn

### Step 0 — Pause check, reconcile, snapshot the pool
```bash
if [ -f scripts/ralph/.paused ]; then echo "paused"; fi
cat scripts/ralph/state.json                 # groom + de-slop counters, max_workers, parallel_enabled
scripts/ralph/fleet.sh reconcile             # GC worktrees whose PR merged/closed → frees slots
scripts/ralph/fleet.sh list                  # occupied lanes: <issue> <branch> <path>
scripts/ralph/fleet.sh free                  # open slots right now
```
If `scripts/ralph/.paused` exists: `ScheduleWakeup` (~1800s, reason "ralph paused") and end the turn. Do not pick or work.

Snapshot **every in-flight Ralph PR** with its mergeability, CI, and verdict.
The pool is the union of **two trusted authors** — `@me` and `app/dependabot`.
Dependabot's PRs are authored by the bot, so an `--author "@me"` query never
matches them and bridged `dependencies` lanes rot outside the loop; dropping
`--author` entirely is not the fix, because that would sweep an outside
contributor's WIP PR into the merge pool. The `Closes|Fixes|Resolves` body
filter stays on both:
```bash
for RALPH_AUTHOR in "@me" "app/dependabot"; do
  gh pr list --state open --author "$RALPH_AUTHOR" \
    --json number,headRefName,body,mergeable,mergeStateStatus \
    --jq '.[] | select(.body | test("(?i)(closes|fixes|resolves)\\s+#[0-9]+"))'
done
```
Each in-flight PR is a lane in Gate 3/4; each occupied worktree without a PR yet
is a lane still building (its worker is running in the background). Together they
are the pool.

**Mode A — nothing to pick.** If the pool is empty (no worktrees, no in-flight
PRs) AND `pick-next.sh` prints nothing, an empty pick has **four** causes and
they are not interchangeable. Branch on the picker's exit code and stderr; never
swallow either.

- **Exit 2** — `gh` is missing or unauthenticated. This is a broken tool, not a
  drained backlog. Report it and stop; do not announce completion.
- **Exit 0, stderr says `no open issue passed the require gate`** — the backlog
  is not drained, it is label-gated: open issues remain but none carries
  `agent-ready`. Report how many by re-running
  `RALPH_REQUIRE_LABELS= ./scripts/ralph/pick-next.sh`, say that they need
  grooming (a human or `flare` must spec and label them), and stop. Announcing
  "Ralph is done" here would be false.
- **Exit 0, stderr says `N candidate(s) passed the filters but every one is
  already in flight or conflicts`** — eligible work exists and is already
  covered. **Nothing needs grooming, and re-running without the gate reveals
  nothing**, because those candidates already passed it. Note this pool and the
  picker's disagree by construction: this pool is author-scoped to `@me` and
  `app/dependabot`, while `pick-next.sh` builds its active set from **all** open
  PRs regardless of author. So an outside PR closing the one eligible issue puts
  you here with an empty pool. Report that the fleet is idle pending those PRs
  and stop — do not groom, and do not announce completion.
- **Exit 0, stderr silent** — genuinely nothing left. Announce "Backlog drained.
  Ralph is done." and call `/loop` to **stop**.

### Step 1 — Merge every ready lane (serialized, conflict-free only)

Classify each in-flight PR with the authoritative readiness helper — never
eyeball the CI rollup or grep `gh pr checks` (its output is TAB-delimited, so a
`': pending'` grep silently misses a still-running check and a false READY can
merge a pending/failing PR). The helper keys CI off the `gh pr checks` **exit
code** (`0`=green, `8`=pending, else=failed) and only honours an LGTM verdict
posted **after** the PR's HEAD commit (stale-verdict guard). It also proves
freshness against `main` with the compare API rather than trusting
`mergeStateStatus`, and honours the `do-not-auto-merge` human hold — reaching a
Dependabot PR's bridge issue through the `<!-- dependabot-pr:<N> -->` marker on
that issue when the bot has regenerated its PR body and taken the `Closes #N`
link with it. Capture the exit code alongside the token — the helper exits
non-zero when it cannot classify a lane (including when a bot PR about to merge
has a hold it can neither find nor rule out), and an unchecked `$STATUS` would
just come back empty:
```bash
STATUS=$(scripts/ralph/pr-ready.sh "$PR_NUM") && RC=0 || RC=$?   # ready | ready-comments | ready-unreviewed | behind | unknown | draft | blocked | conflicted | pending | ci-failed | review-failed | transport-error | changes-requested | awaiting-review | review-self-skipped | optout
```
Read the PR's comments once for context (which issue it closes, verdict text):
```bash
gh pr view "$PR_NUM" --comments --json state,mergeable,mergeStateStatus,statusCheckRollup,comments
```
Then act on `$STATUS`:

- **`ready`** (`Verdict: LGTM` fresh + CI green + no merge conflict —
  `mergeStateStatus` `CLEAN` or `BEHIND`; being behind `main` is not a blocker).
  **Merge it now** — do not wait for any other lane:
  ```bash
  gh pr merge "$PR_NUM" --squash --delete-branch
  ISSUE_N=<issue this PR closed>
  gh issue close "$ISSUE_N" --reason completed 2>/dev/null || true
  git checkout main && git pull --ff-only
  scripts/ralph/fleet.sh release "$ISSUE_N"        # frees the slot
  python3 -c "import json;p='scripts/ralph/state.json';s=json.load(open(p));s['completed_since_groom']+=1;s['completed_since_deslop']=s.get('completed_since_deslop',0)+1;s['total_completed']+=1;s['last_completed_issue']=$ISSUE_N;json.dump(s,open(p,'w'),indent=2)"
  ```
  (Idempotent if `iteration-trigger.yml` or a prior wake already merged it — the
  PR shows MERGED; do the same close + `release` + state bump.)
- **`ready-comments`** (`Verdict: COMMENTS` fresh + every other `ready`
  condition: CI green, no merge conflict, no hold). The reviewer signed
  off with non-blocking findings. **Never iterate — dispatch no worker, push
  nothing, request no re-review.** Run `address-feedback` Step 1A yourself: file
  each actionable finding as a follow-up issue labelled `P0`–`P3` by severity
  (plus `agent-ready`), link duplicates, moratorium-defer loop-tooling rows,
  reply on and resolve every thread, and post the `Follow-ups filed: …`
  summary. Then re-run `pr-ready.sh`; still `ready-comments` → run the `ready`
  merge block above verbatim. (A `COMMENTS` lane that is merely behind is still
  `ready-comments`; one that conflicts prints `conflicted` and resolves first.)
- **`ready-unreviewed`** (green + `CLEAN` + `behind_by == 0`, but the review gate
  does not exist for this PR: `claude-review` reported `SKIPPED`, Dependabot
  authored it **and** pushed its HEAD commit, and at least one non-review check
  actually passed). **Merge it only for a `dependencies` lane** — the merge steps
  are otherwise identical to `ready`. That is the only PR class where the review
  gate provably cannot exist: `claude-code-review.yml` skips runs Dependabot itself
  triggers because GitHub withholds the OAuth secret from them. The helper already
  enforces the Dependabot conditions, so this token on any other lane means
  the review workflow is **misconfigured** — leave that lane alone and investigate
  before merging anything.
  What replaces Gate 4 here is green CI **verified against current `main`**
  (`behind_by == 0`, so the green is today's `main`, not a stale base) plus the
  `do-not-auto-merge` hold, which is checked first — before any CI probe, on
  every route including the bridge issue's marker — and would have printed
  `optout`. A hold this token's own PR class can neither find nor rule out is
  likewise never merged: the helper exits non-zero with no token at all rather
  than reading that silence as consent. That substitution is only honest when CI actually ran, so the helper
  also requires a real non-review check to have SUCCEEDED: every test workflow is
  `paths:`-filtered to its own sources, so a `github-actions` ecosystem bump
  touches only `.github/workflows/*.yml`, matches none of them, and would
  otherwise read as "green" with zero checks — on precisely the PRs that rewire
  the workflows holding our secrets. And because the rollup is per-HEAD-commit, it
  requires Dependabot to have pushed that commit too: a bot force-push (a
  `@dependabot recreate`, a group recomputation) after we adapted a branch would
  otherwise re-clear our hand-written code as never-touched.
  Note the narrow scope: a bump that needed a sync or a forward
  adaptation gets a **real** Claude review, because our push makes the review job
  runnable on the bot's branch — so `ready-unreviewed` only ever applies to a bump
  that was already current with `main` and already green, i.e. one nobody touched.
- **`behind`** — never fired by a reviewed lane merely being behind `main` (that
  is `ready`/`ready-comments`). It means either a would-be `ready-unreviewed`
  bump that is not verified current with `main` (green CI against **current**
  `main` is that token's review substitute, and our sync push also makes its
  real review run), or a `mergeStateStatus` the helper does not recognise as
  mergeable. A sync is always safe:
  ```bash
  scripts/ralph/fleet.sh sync "$ISSUE_N" || echo "SYNC-CONFLICT $ISSUE_N"
  ```
  A clean sync → dispatch its `ralph-worker` to re-clear Gate 2 locally and push;
  it re-merges on a later wake once green. `SYNC-CONFLICT` → that lane drops to
  Gate 1 (worker resolves the conflict as a root-cause change, re-greens, pushes).
- **`changes-requested`** — a fresh `CHANGES_REQUESTED` verdict (posted after
  this HEAD). **Gate 4 failed** — advance it via Step 2 (`address-feedback`).
  (A fresh `COMMENTS` verdict is never this token — see `ready-comments`.)
  Never leave this lane to wait: the verdict
  already arrived, and this token exists precisely so the watcher wakes on it
  instead of sleeping out its timeout (a fresh non-LGTM used to read as
  `awaiting-review`, which the watcher counts as in-flight).
- **`unknown`** / **`draft`** / **`blocked`** / **`conflicted`** — not mergeable,
  and **a sync cannot help**. These used to print `behind`, so every wake synced
  a no-op and dispatched a worker with nothing to do; against `draft` the loop
  fought a human who had deliberately parked the PR. `unknown` is GitHub still
  computing mergeability (wait). `draft` and `blocked` are holds the loop does
  not act on. `conflicted` needs a real conflict resolution at Gate 1 —
  `fleet.sh sync` exits 3 on it rather than fixing it.

- **`review-self-skipped`** — this PR edits the review workflow, so
  `claude-code-action` self-skipped as anti-tamper and **no verdict will ever
  arrive**. The check reports `SUCCESS` rather than `SKIPPED`, so this used to
  read as `awaiting-review` forever, and the guidance below sent the lane hunting
  a merge conflict that did not exist. **Terminal: hand it to a human and stop
  re-checking.** Do not sync, do not dispatch a worker, and never fabricate an
  LGTM. A human who reviews it by hand and posts a fresh `LGTM` still lands it
  through `ready`.

- **`pending`** / **`awaiting-review`** — CI is still running, or the verdict
  is genuinely missing or stale (predates HEAD; a fresh non-LGTM prints
  `changes-requested` instead). Leave the lane; its Step 5 wake (webhook
  subscription, or the local `watch-pr.sh` watcher) fires when CI or the
  verdict changes. **A missing review used to mean "check for a merge conflict
  by hand"; the helper now says so itself.** A `CONFLICTING`/`DIRTY` PR has no
  merge ref, so GitHub creates **no `pull_request`-event runs at all** (any green
  checks are `push`-event runs on the branch), `claude-review` never appears, and
  no amount of re-kicking (`gh run rerun`, empty commits) will produce a review.
  That case therefore prints **`conflicted`**, not `awaiting-review`: resolve the
  conflict (`fleet.sh sync` → conflict-fix worker → push) and the post-resolution
  push triggers the PR's real CI + review. So `awaiting-review` now means what it
  says — a review that genuinely can still arrive.
- **`ci-failed`** — a check failed, **and a second query confirmed it** by naming
  a check whose conclusion is failing. Advance it via Step 2 (`ci-debugging`).
- **`review-failed`** — the **only** failing check is `claude-review`: the
  reviewer returned nothing usable, so there is no code to debug. **Do not
  dispatch a `ci-debugging` worker.** Find the run and its attempt number with
  `gh run list --workflow claude-code-review.yml --commit "$(gh pr view "$PR_NUM" --json headRefOid --jq .headRefOid)" --json databaseId,attempt`.
  On attempt 1, re-run it once: `gh run rerun <databaseId> --failed`. On a later
  attempt, hand the lane to a human: the reviewer itself is broken, and more
  re-runs only spend more on it. When any other check failed too, the token is
  `ci-failed`, because a new review cannot turn that lane green.
- **`transport-error`** — `pr-ready.sh` could not get a trustworthy answer out of
  `gh`: no network, a TLS failure, an expired token, a rate-limit block, a 5xx,
  or a PR reporting no checks at all. It is **not** a claim about CI, so there is
  nothing to debug. **Do not dispatch a `ci-debugging` worker** — just retry on a
  later wake; `watch-pr.sh` counts it as in-flight and keeps polling. This used to
  print `ci-failed`, which sent a worker to read logs for a build that had never
  failed. The reason `gh` gave is on the helper's stderr if you need it. If it
  persists across several wakes it is a real environment problem (check `gh auth
  status`), not a lane problem.
- **`optout`** — the PR, the issue it closes, or (on a Dependabot PR whose body
  links no issue) the bridge issue whose `<!-- dependabot-pr:<N> -->` marker names
  it, carries `do-not-auto-merge`.
  **Leave it entirely alone**: do not merge it, do not sync it, do not dispatch a
  `ci-debugging` or `address-feedback` worker at it. A human owns this PR. Do not
  `assign`/`adopt` a worktree for it either, and skip it when refilling in Step 4.
  A lane it already occupies **stays occupied**: `fleet.sh reconcile` releases only
  on `MERGED`/`CLOSED`, and you are told above not to touch this lane, so a PR
  labelled mid-flight holds its worktree until the human resolves it (or runs
  `fleet.sh release <N>` to take the slot back). That is deliberate — releasing it
  would discard the work a human paused, which is the opposite of a hold.
  The label must **exist in the repo** before anyone can apply it:
  `scripts/setup-scan-labels.sh` creates it idempotently, and
  `.github/workflows/labels-bootstrap.yml` (`workflow_dispatch`) is how to run
  that. A hold nobody can apply is not a control.
- **`RC` non-zero** (`$STATUS` empty) — the helper hit a tooling error (API
  failure, expired token), so this lane **could not be classified**. Leave it
  exactly as it is this wake: do not merge, do not sync, do not dispatch a
  worker. The next wake retries it.

You may merge more than one lane in a wake, but **re-run `pr-ready.sh` before
each merge** — merging one lane can make another conflict with `main`, and
GitHub recomputes mergeability after every push to `main` (the helper reads
`unknown` until it has). Serialized and conflict-free: a ready lane is never held
back by a slow sibling, nor by merely being behind.

If any merge happened, commit the `state.json` bump **once** — a single commit
covering every merge this wake (state-only changes may go directly on `main`).

### Step 2 — Advance failing lanes (per PR, independent)

For each in-flight PR **not** merged, dispatch a **background** `ralph-worker`
into that PR's worktree only if it needs a fix (re-attach a worktree with
`scripts/ralph/fleet.sh assign "$N" "<slug>"` if reconcile removed it — `assign`
reuses the existing branch):

- **Gate 4 failed** (`pr-ready.sh` printed `changes-requested`: the fresh
  verdict is `CHANGES_REQUESTED`): worker runs the
  **`address-feedback`** flow in the worktree — triage, TDD fix loop dispatching
  the specialist that owns each comment, re-clear Gate 2 + Gate 2.5, push, reply,
  resolve threads.
- **Gate 3 failed** (`pr-ready.sh` printed `ci-failed`): worker runs **`ci-debugging`** in
  the worktree — reproduce locally, fix the root cause (failing test first),
  re-clear Gate 2/2.5, push.
- **In progress** (CI running, or verdict not yet posted): do nothing — this
  lane's Step 5 wake (webhook subscription, or the local `watch-pr.sh`
  watcher) fires when it changes.
- **`dependencies` PRs** (from `dependabot-to-ralph-issue.yml`): these are
  **adopted, never built**. The in-flight PR is already **Dependabot's own
  branch** (linked via `Closes`), so attach the lane to that branch rather than
  cutting a new one:
  ```bash
  WT=$(scripts/ralph/fleet.sh adopt "$ISSUE_N" "$PR_NUM")   # lane on the bot's head branch
  ```
  The worker's **first** action in an adopted lane is `scripts/ralph/fleet.sh
  sync "$ISSUE_N"` — a bot branch is typically many commits behind `main`, and
  debugging its CI against a stale base wastes the whole lane. Then fix forward
  on that branch: push Gate-1/Gate-3 fixes **to it**, never a fresh branch and
  never a second PR. A breaking major is a normal Gate-1 TDD adaptation —
  **never pin a dependency back, never remove a pin from a grouped PR to make
  the group green** (the group lands whole or not at all), never suppress, never
  weaken a gate. Dependabot stops rebasing once the PR carries a non-Dependabot
  commit. SDK-tied exclusions need no handling here: `.github/dependabot.yml`
  enforces them at source with `ignore:` version ranges (`styleq >=0.2.0`,
  `expo-av >=16.0.0`, `expo-notifications >=0.30.0`, and ~20 more, all deferred
  to the Expo SDK 53 epic #885), so Dependabot never opens such a PR. The loop
  deliberately does **not** re-encode that list: a name-only blocklist would be
  both redundant and wrong — it would defer an allowed in-range patch such as
  `styleq 0.1.4`.

These fix-workers are background too — launch, don't await.

### Step 3 — Groom gate (every Nth completion)

**Currently disabled.** `state.json` carries `"groom_enabled": false`; skip this
step entirely and leave the counter accruing. Grooming was filing more
low-consequence issues than it was retiring, so the per-10-completions trigger
is off by operator decision (2026-08-15).

Note this is only the *local* trigger. `scan-groom.yml` still runs on its own
daily 04:00 UTC cron, so grooming has not stopped — it has stopped being
coupled to merge volume. Turning that off too is a separate change to the
workflow's schedule.

`groom_interval` is deliberately left at 10 rather than set to 0: the gate below
is `>=`, so 0 would fire on *every* completion — the exact opposite of off. The
boolean is the switch; the interval is only the cadence it uses when re-enabled.

When `groom_enabled` is true and `completed_since_groom >= groom_interval`:
1. Invoke **`/backlog-grooming`** as a Skill (label/close ops are safe while lanes build).
2. Reset the counter and stamp:
   ```bash
   python3 -c "import json,datetime;p='scripts/ralph/state.json';s=json.load(open(p));s['completed_since_groom']=0;s['last_groom_at']=datetime.datetime.now().isoformat();json.dump(s,open(p,'w'),indent=2)"
   ```
3. Commit the state change (state-only changes may go directly on `main`).

### Step 3.5 — De-slop gate (every `deslop_interval` completions)

When `completed_since_deslop >= deslop_interval` (default 30; check after
Step 1's bump):
1. Dispatch the targeted de-slop scan matrix on GitHub's runners — never run
   the audit inside the loop (it would eat a lane's context for hours):
   ```bash
   gh workflow run deslop.yml        # all areas from .github/deslop-areas.json
   ```
2. Reset the counter and stamp:
   ```bash
   python3 -c "import json,datetime;p='scripts/ralph/state.json';s=json.load(open(p));s['completed_since_deslop']=0;s['last_deslop_at']=datetime.datetime.now().isoformat();json.dump(s,open(p,'w'),indent=2)"
   ```
3. Commit the state change (state-only changes may go directly on `main`).

This gate only ADDS scans when the loop is landing code quickly; the weekly
Monday cron on `deslop.yml` runs every area regardless, as the floor. The
scans file issues asynchronously — later wakes pick them up via `pick-next.sh`
like any other backlog item.

### Step 4 — Refill EVERY open slot now (up to `max_workers`)

Fill the pool back to full immediately — do not wait for other lanes to reach any
particular gate:
```bash
while [ "$(scripts/ralph/fleet.sh free)" -gt 0 ]; do
  ISSUE_N=$(scripts/ralph/pick-next.sh)          # parallel-aware: excludes active lanes + PRs, honors solo/epic
  [ -z "$ISSUE_N" ] && break                     # nothing compatible with the current pool
  SLUG=$(gh issue view "$ISSUE_N" --json title --jq .title)
  WT=$(scripts/ralph/fleet.sh assign "$ISSUE_N" "$SLUG")   # worktree off origin/main
  echo "assigned issue $ISSUE_N → $WT"
done
```
For **each** issue you just assigned, dispatch a **background** `ralph-worker`
(`run_in_background: true`), passing `RALPH_ISSUE` and `RALPH_WORKTREE=<path>`.
Its contract is `scripts/ralph/PROMPT.md` (fleet variant: branch/worktree already
exist — skip branch creation, work inside the worktree, open the PR, return).
**Launch and move on — never await a worker.** When a worker later finishes, that
completion is its own wake; a `blocked`/`failed` worker has already commented +
labelled, so `release` its worktree (`scripts/ralph/fleet.sh release "$N"`) so
the slot refills on the next wake; a `pr_opened` worker leaves its worktree in
Gate 3/4.

**Do not set `RALPH_EXCLUDE_LABELS`** — in particular, do not add `dependencies`
to it. A bridged `dependencies` issue is never picked here, on either of two
routes: `pick-next.sh` scans open PR bodies for `(closes|fixes|resolves) #N`,
which the bridge appends to the Dependabot PR, **and** it reads the durable
`<!-- dependabot-pr:N -->` marker out of the issue body and holds the issue
whenever that marker names an open PR. The second route exists because Dependabot
regenerates its PR body on every rebase and group recomputation, erasing the
`Closes` line — without it the picker would offer the bridge issue as *build*
work and a lane would open a second PR for a bump that already has one. Those
issues are adopted in Step 2, not assigned in Step 4.

If you genuinely need to exclude one more label, use `RALPH_EXTRA_EXCLUDE_LABELS`,
which appends. `RALPH_EXCLUDE_LABELS` **replaces** the default exclusion list
rather than adding to it, so setting it silently re-admits `epic`, `blocked`,
`wontfix`, `do-not-auto-merge`, and the rest.

### Step 5 — Arm per-lane wakes (platform-aware), then end the turn

You want a wake the moment **any single lane** changes — not a barrier that waits
for all of them. **Background workers** already wake you on their own completion,
so nothing needs arming for a lane that's still building. For lanes in Gate 3/4
(an open PR), the wake mechanism depends on the platform — detect it first: if
the `mcp__github__subscribe_pr_activity` tool is available you are **REMOTE**
(web/mobile session, webhooks deliverable); if it is not, you are **LOCAL**
(terminal session, **no webhooks at all**).

**REMOTE — webhooks plus an adaptive fallback:**

1. **Per-PR webhook subscriptions** for every in-flight PR, so any one PR's CI
   failure or new review verdict wakes you independently:
   ```
   mcp__github__subscribe_pr_activity  (owner, repo, pullNumber)   # once per open PR
   ```
   Comment and CI-failure events arrive as `<github-webhook-activity>` and wake
   this session; a verdict comment wakes you directly, and `iteration-trigger.yml`
   converts a fully-green CI run into a PR comment, so full-green is a wake too.
   `subscribe_pr_activity` is **idempotent** — re-subscribing an already-watched
   PR every wake is safe and does not stack subscriptions, so just (re)subscribe
   every open PR each wake. Unsubscribe a PR once it merges/closes.
2. **Adaptive `ScheduleWakeup` fallback**: webhooks do **not** deliver individual
   CI *successes*, `behind`→green transitions, or merges, and comment-event
   delivery is documented best-effort (see `await-claude-review`'s dropped-webhook
   troubleshooting). So size the fallback to the pool's temperature:
   - **Hot** (~180s): if ANY lane has an open PR in Gate 3/4 — pending CI,
     awaiting a verdict, or behind/syncing. Rationale: this catches
     verdict-before-CI-green orderings and the documented dropped-webhook failure
     mode within minutes instead of a full fallback period.
   - **Cold** (~1200–1800s): only when every lane is still building (or the pool
     is empty). A lane going stale is invisible to webhooks entirely — `main`
     moving emits no event on the lane's PR — so a fallback always stays armed.

**LOCAL — background watchers ARE the webhooks:**

`subscribe_pr_activity` is remote-only; a local session that merely armed the
long fallback would sleep the full 1200–1800s past a ready lane. But a
background Bash task's exit re-invokes the session — a watcher process that
exits on state-change IS a wake. So:

1. For **each** in-flight PR, launch the per-lane watcher as a **background**
   Bash task (`run_in_background: true`):
   ```bash
   scripts/ralph/watch-pr.sh "$PR_NUM"      # polls pr-ready.sh; exits on state-change
   ```
   It polls `pr-ready.sh` (default every 30s) and exits the moment the lane
   leaves `pending`/`awaiting-review`/`transport-error`, printing
   `WATCH <PR> <token>` — the wake
   that lands you back at Step 0 with the lane's fresh classification. It is
   **idempotent** via a pidfile (`/tmp/ralph-watch-<repo>-<PR>.pid`): a PR
   already under a live watch prints `already-watching` and exits immediately,
   so just blindly launch one for every open PR every wake.
2. Keep the **`ScheduleWakeup` fallback** (~1200–1800s) armed as the safety net
   for a crashed or timed-out watcher (its default timeout is 1800s).
3. **NEVER foreground-block** — no foreground `sleep`, no foreground
   `gh pr checks --watch`. A foreground wait is the all-lanes barrier this
   design removes; the watcher backgrounds the waiting instead.

Then **end the turn.** Do not run a Monitor that waits for all lanes to be
terminal — that is the barrier this design removes. Each independent wake re-runs
Step 0 and merges/refills whatever is ready.

---

## Worked example (why the slow lane never gates the fast one)

Pool of 4: issues A, B, C, D building in parallel. B is a tiny fix, D is a large
feature.
1. B finishes Gate 2.5, opens its PR; CI + review pass and it has no merge
   conflict with `main`, so `pr-ready.sh` prints `ready`.
2. A wake fires (B's verdict). Step 1 merges **B now** — A, C, D are untouched and
   still mid-gate. Step 4 sees a free slot and assigns **E**, launching its worker.
3. D is still at Gate 1. It never blocked B, and B's merge didn't wait for D.
4. C later goes `LGTM`+green, but B and E landed meanwhile, so it is two commits
   behind `main`. Being behind is not a blocker: C does not conflict, so
   `pr-ready.sh` prints `ready` and Step 1 merges it without a sync. Had B
   touched the same lines, C would print `conflicted`, merge `main` in, resolve,
   re-green, and merge on a later wake. D keeps going the whole time.

Continuous throughput, four lanes always busy, merges strictly serialized and
conflict-free.

## Sequential fallback

Set `parallel_enabled: false` (or `max_workers: 1`) in `state.json` and the pool
collapses to one lane: `fleet.sh free` reports at most 1, so Step 4 fills a single
slot and the loop behaves exactly like the classic one-issue-at-a-time Ralph —
still worktree-isolated, same gates, same drop-backs.

## Hard rules (do not deviate)
- **Merges to `main` are serialized and conflict-free.** Merge a lane only
  when `pr-ready.sh` prints `ready` — or `ready-comments` once its findings are
  filed as prioritized follow-up issues, or `ready-unreviewed` on a
  `dependencies` lane, per the rule below. Every other token syncs, waits, or is fixed first, and
  no other evidence merges a lane.
- **Behind `main` is not a blocker; a merge conflict is.** "Mergeable" means
  GitHub's `mergeStateStatus` is `CLEAN` or `BEHIND`. `DIRTY`/`CONFLICTING` must
  merge `main` in and resolve first; `UNKNOWN` (still computing) waits and is
  never read as clear. Only `ready-unreviewed` still requires `behind_by == 0`,
  as its review substitute.
- **A Dependabot PR merges on exactly the same evidence as any other lane** —
  green CI, no merge conflict, plus a fresh `LGTM` verdict.
  No extra human sign-off is required or waited for; `do-not-auto-merge` on the
  PR (or its linked issue) is the per-PR human hold. **One exception, and only
  one:** a bump nobody had to touch never gets a verdict at all (the review job
  skips runs Dependabot triggers), so `pr-ready.sh` prints `ready-unreviewed` and
  that lane merges on verified-current green CI alone — where "green" means the
  helper also proved at least one real check passed, since a workflow-only bump
  can match every `paths:` filter's complement and land zero checks. No other PR
  class may ever merge without `LGTM`, except a `ready-comments` lane
  whose findings are all filed as prioritized follow-up issues (Step 1).
- **A `COMMENTS` verdict never iterates.** No worker, no push, no re-review:
  its findings become `P0`–`P3` follow-up issues and the lane merges.
- **Never make a fast lane wait on a slow one.** No per-tick barrier, no
  all-lanes Monitor. Act on whichever lane a wake is about; refill freed slots
  immediately.
- **Workers are background; never await them.** `run_in_background: true`, launch
  and end the turn.
- **Never more than `max_workers` worktrees.** `fleet.sh` enforces the cap; do
  not bypass it. **One issue per worker; one worker per worktree.**
- **Never track these issues with the Task tools.** (User directive.)
- **Never write to `main` directly** except `scripts/ralph/state.json`.
- **Never force-push.** Integration is `fleet.sh sync` (a merge), never a rebase
  of a pushed branch.
- **Never disable a CI check / pre-commit hook / lower a threshold.** Fix the
  root cause. If a tool is missing for an environmental reason, install it.
- **Re-entrancy first.** Read `state.json`, `fleet.sh list`, and PR state at the
  top of every wake; derive pool state from live git + GitHub, never from memory.
- **On merge, mark the issue done** (Step 1) and bump `state.json`.

## Anti-bypass (verbatim, non-negotiable)
> No bypasses. Do not add `# noqa`, `# type: ignore`, `# pylint: disable`,
> `@pytest.mark.skip`, `// @ts-ignore`, `// eslint-disable`, or
> `git commit --no-verify`; do not lower coverage / branch / complexity /
> docstring thresholds in `pyproject.toml`, `jest.config`, or the scripts; do
> not delete tests or code to make a metric pass; do not swallow exceptions to
> silence a linter. Fix the root cause. The only allowed escape hatch is an
> inline `# noqa: RULE  # Issue #N: <reason>` (or `# type: ignore  # Issue #N:
> …`) tied to a real tracking issue, per `max-quality-no-shortcuts`.
