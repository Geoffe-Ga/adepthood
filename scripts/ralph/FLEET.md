# Ralph Fleet — worktree-parallel Ralph

Ralph's outer loop can work **up to `max_workers` (default 4) parallelizable
backlog issues at once**, each in its own git worktree, and still preserve every
correctness guarantee of the sequential loop. This document is the design; the
mechanism is `scripts/ralph/fleet.sh`, the orchestration lives in
`.claude/commands/ralph-tick.md`, and the per-issue worker contract lives in
`scripts/ralph/PROMPT.md` (run by the `ralph-worker` agent).

## The core principle: optimistic parallelism, pessimistic merge

Two issues are "parallelizable" only as a **speculation** — we cannot perfectly
predict which files a change will touch before we make it. So the loop never
*relies* on that speculation for correctness. Instead:

- **Pick optimistically.** `pick-next.sh` hands out issues that *look*
  independent (different epics, not marked `solo`), up to the worker cap.
- **Work in isolation.** Each issue gets its own worktree under
  `.ralph/worktrees/issue-<N>` on branch `issue/<N>-<slug>`, so concurrent edits
  never collide on disk. Each worktree runs the full four-gate pipeline exactly
  as the sequential loop does.
- **Merge pessimistically, but never with a barrier.** Merges to `main` are
  **serialized** (one at a time — the single orchestrator session serializes them
  for free) and each merge is **conflict-free**: a lane merges when it is `LGTM`
  (or `COMMENTS` with its findings filed) + CI-green on its current head + free of
  merge conflicts with `main`, as `pr-ready.sh` reads GitHub's `mergeStateStatus`
  (`CLEAN` or `BEHIND`). **Being behind `main` is not a blocker** (owner rule,
  2026-10-31: "If there are no merge conflicts then it is fine to merge a pr that
  passed all other gates"), so a lane does not sync just because a sibling merged
  first. A lane that **conflicts** with `main` (`DIRTY`/`CONFLICTING`) must merge
  `main` in and resolve before it merges (by merge, not rebase — a plain push
  updates the PR and re-runs CI, never a force-push); a lane that cannot resolve
  cleanly **drops to Gate 1**. `UNKNOWN` (GitHub still computing mergeability) is
  "not yet known" and waits, never clears. The one exception is
  `ready-unreviewed`: with no reviewer, green CI **verified against current
  `main`** (`CLEAN` + the compare API's `behind_by == 0`) *is* its review gate, so
  a behind unreviewed bump still syncs — which also makes its real review run.
- **Never wait on the slowest lane.** Whichever lane is ready merges immediately;
  the slot it frees refills at once. A fast lane at Gate 4 never waits for a slow
  lane at Gate 1.

The result: an imperfect independence guess costs at most a conflict
resolution — it can **never** merge conflicting code, and it **never** stalls a
ready lane behind a slow one. A behind lane's green was proven on an older
`main`; the `push: main` CI run is the backstop for any semantic (non-textual)
interaction between two conflict-free changes.

```
pick optimistically ──▶ N lanes build in parallel (isolated worktrees)
        │
   a lane goes LGTM+green ──▶ conflict-free (behind or not)? ──▶ merge NOW, refill slot
        │                 ──▶ conflicted? ── merge main in + resolve ── re-green ── merge next wake
   unresolvable conflict? ──▶ that lane drops to Gate 1 (never a forced merge)
```

## Why worktrees (not branches in one tree, not clones)

- **Branches in one working tree** serialize edits — you can only have one
  checked out at a time. That is the *sequential* loop.
- **Full clones** duplicate history and lose the shared object store and hooks.
- **Worktrees** share one `.git` (one object store, one set of hooks, one config)
  while giving each issue its own checked-out files and index. That is exactly
  "N isolated working copies of one repo" — the right primitive here.

Ralph manages its **own persistent** worktrees rather than the `Agent` tool's
ephemeral `isolation: "worktree"` because a worktree must **survive across wakes**:
Gates 3–4 (CI + review) span many wakes, with the turn ending in between.

## Gates inside a worktree: what to trust at commit time

A worktree shares the object store, the config and the hooks. It does **not**
inherit the untracked build inputs those hooks need, and it is not always handed
the file set you think it is. Three things a lane has to know.

### `frontend/node_modules` has to be provisioned

Without it the frontend hooks still *run* — they just cannot say anything true
about your diff. Measured in a fresh lane, on a commit staging one clean
`frontend/src/*.ts`:

| Hook | What it actually did |
| --- | --- |
| `frontend eslint` | exit 127, `sh: eslint: command not found` |
| `frontend prettier (write)` | exit 1, `Cannot find package 'prettier-plugin-tailwindcss'` |
| `frontend typecheck` | `npx` downloaded and executed a **squatter package**, `tsc@2.0.4`, instead of the pinned TypeScript |
| `frontend tests` | `npx` downloaded `jest@30.4.2`, then failed on a missing preset |

Every verdict described the environment rather than the change, and a git hook
was performing an unreviewed network install on every commit.

Two mechanisms now prevent that. `fleet.sh assign` and `adopt` symlink the main
checkout's `frontend/node_modules` into each new worktree — a symlink, not a
copy, because four lanes times ~700 packages is not something this disk has room
for. And the frontend hooks resolve their binaries out of
`frontend/node_modules/.bin` (directly, or through `npm run`) behind one shared
guard, `scripts/frontend/require-node-modules.sh`, instead of through `npx`: a
missing install now fails fast with an actionable message and can never reach the
registry. `npx --no-install` is *not* a substitute — it still resolves out of the
global `~/.npm/_npx` cache and still queries the registry before refusing.

**A lane that edits `package.json` or `package-lock.json` must replace the
symlink with a real install** (`rm frontend/node_modules && cd frontend &&
npm ci`), or it is linting its own change against `main`'s installed tree.

That guard also answers a second question, on request. Run with
`--verify-lockfile` — as every `scripts/frontend/*.sh` runner and the five
`files: ^frontend/` hooks now do — it proves the install was *built from* the
committed lockfile, by comparing npm's own install receipt
(`node_modules/.package-lock.json`) against `frontend/package-lock.json`. It
exits 0 when they match, 1 when the install has drifted, and 2 when it could not
reach a verdict; it is hermetic, and it never installs anything.

Inside a lane it resolves the symlink and compares against the **owning**
checkout's lockfile, not the lane's — otherwise a lane that legitimately bumps a
dependency would read as stale on every frontend gate, because the shared
install matches `main`. When the lane's own lockfile differs from the owner's it
prints the `rm`-first remedy above as a *warning* and still exits 0. `commitlint`
is deliberately left on the presence-only path: it carries no `files:` filter, so
a stale frontend install would otherwise block every backend-only commit.

### A conflict-resolution commit is gated narrowly, by design

`fleet.sh sync` integrates `main` by merge. When that merge conflicts, the commit
that resolves it is not gated on its staged diff: with `MERGE_HEAD` and
`MERGE_MSG` present, pre-commit deliberately checks only the **conflicted** files
rather than everything staged. Measured in a controlled reproduction: five files
staged, one gated.

That is upstream design and not worth working around, but it does mean the
commit stage is not a sweep of a conflict-resolution commit. Gate 2
(`./scripts/<side>/check-all.sh`) and the pre-push stage are the authoritative
sweep for that commit, and both run before the lane pushes.

### A commit-stage transcript is weak evidence while lanes are concurrent

Hook selection itself is sound: a frontend-only commit made inside a worktree
runs the frontend hooks and reports every Python hook as `(no files to check)`,
and a Python-only commit does exactly the inverse. Both directions are pinned by
a meta-test in `backend/tests/scripts/`, which also fails if a hook's `files:`
pattern is ever weakened.

What is *not* reliable is reading one lane's terminal while three siblings commit
into the same `.git`. A transcript that appears to show the hooks gating some
other lane's files has, so far, always turned out to be misattributed output
rather than a real inversion — but the cheap way to settle it is to re-read the
commit itself (`git show --stat`) rather than the scrollback. Pre-push and CI
were correct in every incident examined and remain the layers to trust.

## Execution model — an event-driven worker pool

One re-entrant orchestrator session (`/loop /ralph-tick`) is the single brain. It
runs a **worker pool**: up to `max_workers` **lanes**, each one issue in its own
worktree moving through the four gates **independently, on its own clock**. There
is **no per-tick barrier and no all-lanes Monitor** — the orchestrator is woken by
*per-lane events* and acts on whichever lane the wake is about.

On each wake it:

1. **Reconciles** — releases worktrees whose PR merged/closed (`fleet.sh
   reconcile`), freeing their slots.
2. **Merges every ready lane** — any PR that `pr-ready.sh` calls `ready`
   (`LGTM` + green + no merge conflict — `CLEAN` or `BEHIND`; being behind is
   not a blocker, see above) merges *now*, serialized; a lane that conflicts
   merges `main` in and resolves first. A ready lane never waits for a slow one.
3. **Advances failing lanes** — a `ralph-worker` is dispatched into the worktree
   of any PR that needs a fix (CI failure → `ci-debugging`; `CHANGES_REQUESTED` →
   `address-feedback`).
4. **Refills every open slot** — while `fleet.sh free > 0` and `pick-next.sh`
   yields a compatible issue, assign a worktree and launch a `ralph-worker`.
5. **Arms per-lane wakes (platform-aware)** — background workers wake it on
   their own completion. Remote sessions `subscribe_pr_activity`-subscribe each
   in-flight PR and arm a short (~180s) `ScheduleWakeup` while any PR is in
   Gate 3/4 (long ~1200–1800s only when every lane is still building). Local
   sessions have no webhooks: each in-flight PR instead gets a background
   `scripts/ralph/watch-pr.sh <N>` watcher (idempotent via pidfile) whose exit
   on state-change IS the wake, with the long fallback kept as the safety net.
   Then it ends the turn.

**Workers are background tasks.** Each `ralph-worker` is launched with
`run_in_background: true` and **never awaited** — launch, end the turn, and let its
completion be its own wake. Awaiting a batch of workers would re-introduce the
slowest-lane barrier this design exists to avoid. Workers never merge, never touch
`main`, and never coordinate with each other — all cross-lane coordination (merge
serialization, lazy sync, slot allocation) is the orchestrator's job: **fan-out
for building, serialize only the merge.**

## Which issues run in parallel (the safety gate)

`pick-next.sh` is parallel-aware. Beyond the require/exclude label filters and
open-PR exclusion, it:

- **Requires `agent-ready`** (`RALPH_REQUIRE_LABELS`, default `agent-ready`). An
  issue nobody has specced is not build work, so it is invisible to the picker
  no matter how high its priority — a lane handed one has nothing to build from.
  The variable REPLACES the requirement rather than adding to it; set it to the
  empty string (`RALPH_REQUIRE_LABELS=`) to require nothing and see the whole
  backlog. Because the gate can hold back real work, an empty pick is never
  silent: the picker says on stderr **why** it picked nothing, and the two
  reasons call for opposite responses — *no open issue passed the require gate*
  means groom the backlog, while *N candidates passed the filters but are all in
  flight or conflicting* means eligible work exists and is already covered, so
  nothing needs grooming and dropping the gate would reveal nothing. Silence
  means the backlog really is drained.
- **Excludes live worktree issues** (started, PR not yet opened) so the same
  issue is never handed to two workers.
- Gives the **first** worker (empty fleet) the lowest eligible issue, exactly as
  before — sequential behavior is unchanged when nothing else is active.
- For **additional** workers, only returns an issue *independent* of every active
  one:
  - never an issue labeled **`solo`** (`RALPH_SOLO_LABEL`) while others are active,
    and once a `solo` issue is active it monopolizes the fleet;
  - unless labeled **`parallelizable`** (`RALPH_PARALLEL_LABEL`), never an issue
    that shares an **epic** label with an active issue (same epic ⇒ likely
    ordered/overlapping). Toggle with `RALPH_RESPECT_EPICS=0`.

These heuristics only reduce *sync churn*; they are **not** the correctness
mechanism. Correctness is the serialized, conflict-free merge (resolve +
re-green when conflicted) described above.

## Dependency lanes (Dependabot)

`.github/workflows/dependabot-to-ralph-issue.yml` files one `dependencies` issue
per bot PR and appends `Closes #<issue>` to that PR, so **the Dependabot PR is
Ralph's in-flight PR**. The loop therefore **adopts** such a lane instead of
building it: `fleet.sh adopt <issue> <PR>` puts the worktree on Dependabot's own
head branch, so fixes push there and a second PR is never opened.

**The picker needs no `RALPH_EXCLUDE_LABELS` override.** A bridged issue is
never picked, on either of two routes. `pick-next.sh` scans open PR bodies for
`(closes|fixes|resolves) #N`, which the bridge put there — and, because
Dependabot regenerates its PR body from its own template on every rebase and
group recomputation and *erases* that line, it also reads the durable
`<!-- dependabot-pr:N -->` marker out of the **issue** body and holds the issue
whenever that marker names an **open** PR. The marker route is what makes the
first sentence true rather than merely usually true; the body-link route stays
as it was. A marker naming a merged or closed PR holds nothing, so a stale
marker cannot wedge the picker.

If you ever do need to exclude one more label, use **`RALPH_EXTRA_EXCLUDE_LABELS`**,
which appends. `RALPH_EXCLUDE_LABELS` **replaces** the default exclusion list
rather than adding to it, so setting it to a single label silently re-admits
`epic`, `blocked`, `wontfix`, `do-not-auto-merge`, and the rest.

### `pr-ready.sh` tokens

One token per lane, exactly one action. This table, `pr-ready.sh`'s header, and
`.claude/commands/ralph-tick.md` Step 1 must always agree.

| Token | Means | Remedy |
| --- | --- | --- |
| `ready` | fresh `LGTM` + CI green + no merge conflict (`CLEAN` or `BEHIND` — being behind `main` is not a blocker). | Merge now. |
| `ready-unreviewed` | CI green *with at least one non-review check actually `SUCCESS`* + `CLEAN` + `behind_by == 0`, but this PR has no review gate: Dependabot both authored it and pushed its HEAD commit, and every `claude-review` entry reported `SKIPPED`. | Merge — on a `dependencies` lane only. On any other lane the review workflow is misconfigured: stop and investigate. |
| `behind` | green, but a would-be `ready-unreviewed` bump that is not verified current with `main` (its review substitute), or a `mergeStateStatus` the helper does not recognise as mergeable. A reviewed lane is never `behind` merely for being behind. | `fleet.sh sync <N>`; merge on a later wake once re-green. |
| `unknown` | GitHub has not finished computing mergeability — routine for a few seconds after every push. | Wait for a later wake. A sync would merge nothing and push nothing, so the next wake would be identical. |
| `draft` | the PR is a draft: a deliberate human hold. | Leave the lane alone, same standing as `optout`. The loop must not fight a human who parked a PR. |
| `blocked` | a required check or review is missing. | A sync cannot supply it. Wait, or escalate if it stays blocked — do not dispatch a worker. |
| `conflicted` | the branch conflicts with its base (`DIRTY`/`CONFLICTING`). Outranks `awaiting-review`: a conflicting PR has no merge ref, so GitHub runs no `pull_request`-event workflow, `claude-review` never appears, and no verdict can ever arrive. | Needs a real conflict resolution — drop to Gate 1. `fleet.sh sync` will exit 3 on the conflict rather than fix it. |
| `pending` | CI still running. | Wait for a later wake. |
| `ci-failed` | a check failed or errored, **and a second query corroborated it** by naming a check with a failing conclusion. | Dispatch a `ci-debugging` worker into the lane. |
| `review-failed` | the **only** failing check is `claude-review`: the reviewer returned nothing usable (no output, a placeholder, or a review of another PR). Not a claim about the code. | Re-run that review **once** (`gh run rerun <run-id> --failed`). If the run is already on attempt 2 or later, hand the lane to a human: the reviewer itself is broken. **Do not dispatch a `ci-debugging` worker.** Terminal for `watch-pr.sh`. |
| `transport-error` | `gh` could not be asked, or answered non-zero with no failing check to corroborate it: no network, TLS failure, expired token, rate-limit block, a 5xx, or a PR reporting no checks at all. **Not a claim about CI** — it is "I could not tell". | Retry on a later wake. **Do not dispatch a `ci-debugging` worker**: that is the bug this token exists to stop, an agent reading logs for a failure that never happened on a PR that was about to go green. `watch-pr.sh` counts it as in-flight and keeps polling. |
| `ready-comments` | a fresh `COMMENTS` verdict + every other `ready` condition (CI green, no merge conflict, no hold). The reviewer signed off with non-blocking findings. | **No worker, no iteration.** The orchestrator files each actionable finding as a follow-up issue with a severity-matched `P0`–`P3` label (`address-feedback` Step 1A), then merges exactly as for `ready` (`ralph-tick.md` Step 1). Terminal for `watch-pr.sh`. |
| `changes-requested` | a fresh `CHANGES_REQUESTED` verdict (posted after HEAD). Gate 4 failed. A fresh `COMMENTS` verdict is never this token. | Dispatch an `address-feedback` worker into the lane. Terminal for `watch-pr.sh` — the watcher exits on it, so the verdict is a wake, never a timeout. |
| `awaiting-review` | no verdict yet, or only a stale one that predates HEAD (a fresh non-LGTM is `changes-requested` instead). | Wait for the review or re-review; `watch-pr.sh` counts this as in-flight. |
| `review-self-skipped` | this PR edits `.github/workflows/claude-code-review.yml`, so `claude-code-action` self-skipped as anti-tamper and no verdict will ever be posted. The check reports `SUCCESS`, not `SKIPPED`, so the reviewless path does not apply either. | **Terminal — hand it to a human.** Stop re-checking the lane; it is not waiting on anything. A human who reviews it and posts a fresh `LGTM` still lands it via `ready`. Common on Dependabot bumps of `anthropics/claude-code-action`. |
| `optout` | `do-not-auto-merge` on the PR, on the issue its body closes, or — when a Dependabot PR's body links nothing — on the bridge issue carrying that PR's `<!-- dependabot-pr:<N> -->` marker. | Leave the lane entirely alone — no merge, no sync, no worker, and never `assign`/`adopt` a new one. A worktree it already holds **stays held** (`reconcile` releases only on `MERGED`/`CLOSED`): releasing it would discard work a human paused. Run `fleet.sh release <N>` by hand to take the slot back. |
| *non-zero exit* | could not classify (API failure, expired token). | Leave the lane alone this wake; the next wake retries. |

**Gate 4 on a bot PR.** `claude-code-review.yml` skips runs whose `github.actor`
is Dependabot, because GitHub withholds Actions secrets from them. That skip was
re-keyed from the PR's author to the actor, so once one of our commits lands on
the bot branch — which every synced or adapted lane produces — the review runs
and the bump clears Gate 4 normally. `ready-unreviewed` therefore covers only the
residual case: a bump already current with `main` and already green, that nobody
had to touch. The whole merge evidence there is green CI **verified against
current `main`**, and `pr-ready.sh` pins each word of that:

- **Green must mean CI ran.** `gh pr checks` exits 0 when every check merely
  skipped, and each test workflow is `paths:`-filtered to its own sources — so a
  `github-actions` ecosystem bump (only `.github/workflows/*.yml`) matches none
  and lands **zero** checks. At least one non-review check must report `SUCCESS`,
  or "green CI replaces the review" is a claim about nothing, on exactly the PRs
  that rewire the workflows holding our secrets.
- **Untouched must mean untouched.** The rollup is per-HEAD-commit, so a bot
  force-push (`@dependabot recreate`, a group recomputation) after we adapted a
  branch would hand back a fresh all-`SKIPPED` rollup with the author still
  `app/dependabot`. The PR's author *and* its HEAD commit's author must both be
  Dependabot.
- **Never a human PR.** The author match is exact (`app/dependabot`), so no skip
  condition landing on the review workflow can leak this token onto a human lane.

**Consent.** The previous operating rule — a bot-PR merge needs the repo owner's
explicit OK — is *replaced* by that evidence, not silently dropped. The per-PR
human hold is the `do-not-auto-merge` label on the PR or on its bridge issue: its
**absence** is what lets a lane merge, and its presence stops the loop dead
(`optout`). Two routes reach that bridge issue, because Dependabot regenerates
its PR body from its own template on every rebase and group recomputation and
takes the bridge's appended `Closes #N` with it: the body link, and — only on a
Dependabot PR whose body links nothing — the `<!-- dependabot-pr:<N> -->` marker
the bridge stamped into the ISSUE body, which the PR rewrite cannot reach. An
*undeterminable* hold (the label lookup failed) is a tooling error that stalls
the lane, never a silent "no hold"; so is an *unprovable* one, where neither
route resolves — that scan is filtered by the `dependencies` label, which has
been watched to fail to stick (hence `ensure-issue-label.sh`), so a matchless
scan is silence, not proof. Such a lane still classifies normally and is refused
(exit 2, no token) only where it would otherwise print `ready`/`ready-unreviewed`
— `behind` still prints `behind`, since a sync is always safe and often re-links
the body. The label must exist in the repo
for a human to apply it — `scripts/setup-scan-labels.sh` creates it idempotently,
run via `.github/workflows/labels-bootstrap.yml` (`workflow_dispatch`).

**A grouped bump lands whole or not at all.** Never remove a pin from the group
and never pin one back to make it green — adapt the code instead.

**SDK exclusions live in `.github/dependabot.yml`**, as `ignore:` version ranges
(`styleq >=0.2.0`, `expo-av >=16.0.0`, `expo-notifications >=0.30.0`, and ~20
more, deferred to epic #885), so Dependabot never opens such a PR. The loop
deliberately does **not** re-encode that list: a name-only blocklist would be
both redundant and wrong — it would defer an allowed in-range patch such as
`styleq 0.1.4`.

**Orphan cleanup.** A bot PR closed *without* merging leaves its bridge issue
orphaned — the `Closes` never fires, and the picker's in-flight scan sees only
open PRs — so the bridge workflow's reconciler closes those.

## Configuration (`scripts/ralph/state.json`)

`state.json` is **git-ignored** — it holds machine-local loop bookkeeping
(completion counters, groom/de-slop timers), not shared state. Tracking it meant
every tick pushed a counter-bump commit to `main`, which the `no-commit-to-branch`
hook exists to prevent. Seed a fresh clone with:

```bash
cp scripts/ralph/state.example.json scripts/ralph/state.json
```

| Key | Default | Meaning |
| --- | --- | --- |
| `max_workers` | `4` | Maximum concurrent worktrees. |
| `parallel_enabled` | `true` | `false` ⇒ effective cap of 1 (classic sequential Ralph, worktree-isolated). |

Set `parallel_enabled` to `false` (or `max_workers` to `1`) to fall straight
back to the one-issue-at-a-time loop with zero other changes.

## `fleet.sh` reference

| Command | Effect |
| --- | --- |
| `list` | `<issue>\t<branch>\t<path>` per active worktree. |
| `active` | Active issue numbers, space-separated. |
| `count` / `free` | Active count / remaining capacity (honors `parallel_enabled`). |
| `path <N>` | Worktree path for issue N (exit 1 if none). |
| `assign <N> <slug>` | Create/reuse a worktree off `origin/main`; links the main checkout's `frontend/node_modules` in; prints its path; refuses when full. |
| `adopt <N> <PR>` | Create/reuse a worktree for issue N on PR's **existing** head branch (a bot PR's), so fixes push there instead of opening a second PR; links `frontend/node_modules` in as `assign` does; prints its path; refuses a fork PR, a full fleet, and reuse of an existing worktree that sits on a different branch (an `assign`ed lane would push to `issue/<N>-<slug>` and open that second PR). |
| `sync <N>` | Merge latest `origin/main` into issue N's branch (no force-push); exit 3 on conflict (aborted, left clean). |
| `release <N>` | Remove issue N's worktree + delete its branch. |
| `reconcile` | Release worktrees whose PR merged/closed or whose issue is closed; prune. |

`.ralph/` is git-ignored. Worktree state is always **derived from live git +
GitHub**, never from stored bookkeeping, so the loop stays re-entrant.

## Tests

Seven offline suites cover the fleet — six shell, one Python — all run in CI by
`.github/workflows/ralph-recap-tests.yml` on any `scripts/ralph/**` change:

- `scripts/ralph/test_fleet.sh` builds a throwaway repo (with an `origin` remote
  and a fake `gh`) and exercises assign / adopt / list / count / free / path /
  sync (clean **and** conflicting) / release / reconcile.
- `scripts/ralph/test_pick_next.sh` stubs `gh` and exercises the picker's
  parallel-awareness: first-worker-lowest, worktree exclusion, in-flight-PR
  exclusion, the `solo` guard (candidate and active), the same-epic guard, the
  `parallelizable` override, and `RALPH_RESPECT_EPICS=0`.
- `scripts/ralph/test_pr_ready.sh` stubs `gh` and pins every status token: CI
  classification from the **exit code** (8 ⇒ `pending`, never `ready`), the
  stale-verdict guard, the `do-not-auto-merge` hold — including that it resolves
  the *last* issue link in the body, that it falls back to the bridge issue's
  `<!-- dependabot-pr:<N> -->` marker (whole-marker match, every match checked,
  bot lanes only) when Dependabot has rewritten that link away, and that an
  unreadable label answer or an unprovable hold fails closed (exit 2, not "no
  hold") — the freshness guard (`CLEAN` is not proof of
  being current) and its laziness (only a would-be-`ready` lane pays for the
  compare probe), the `ready-unreviewed` path, the `changes-requested`
  split (a fresh non-LGTM verdict is actionable; missing/stale keeps waiting),
  the `ci-failed`/`transport-error` split (a non-zero `gh` exit must be
  corroborated by a check with a failing conclusion before it may route a lane
  to ci-debugging — the transport cases are proved by stubbing `gh` to write a
  connection error to stderr and exit 1, never by the happy path), and that a
  conflicting PR reports `conflicted` rather than waiting forever on a verdict
  GitHub can never produce for it.
- `scripts/ralph/test_watch_pr.sh` covers `watch-pr.sh`, the per-lane hot
  watcher local sessions background: pidfile idempotence, the
  in-flight→terminal-token exit (including that `changes-requested` ends the
  watch and that `transport-error` does *not*), API-error tolerance, the `gone`
  exit, and the timeout.
- `scripts/ralph/test_exec_bits.sh` asserts every `scripts/ralph/*.sh` is
  committed `100755` (`git ls-files -s`), so a directly-invoked script can
  never again ship exiting 126 — the mode CI's `bash <script>` launches mask.
- `scripts/ralph/test_ensure_issue_label.sh` covers `ensure-issue-label.sh`, the
  prove-it-stuck labeller the Dependabot bridge files its issues with.
- `pytest scripts/ralph` (`test_recap_stats.py`) covers the recap's pure stats
  math and its backlog filter.

```bash
bash scripts/ralph/test_fleet.sh
bash scripts/ralph/test_pick_next.sh
bash scripts/ralph/test_pr_ready.sh
bash scripts/ralph/test_watch_pr.sh
bash scripts/ralph/test_exec_bits.sh
bash scripts/ralph/test_ensure_issue_label.sh
python -m pytest scripts/ralph -q
```

## Failure modes and how they're handled

| Scenario | Handling |
| --- | --- |
| Two "independent" issues touch the same file | Whichever merges first wins. If the other now conflicts it reads `conflicted`, merges main in and resolves (Gate 1), re-greens, then merges; if it does not conflict it stays `ready` and merges. Never a conflicting merge. |
| A lane is green but out of date with `main` | Not a blocker (owner rule, 2026-10-31). With no merge conflict it reads `ready`/`ready-comments` and merges; the `push: main` CI run catches any semantic interaction. Only an unreviewed Dependabot bump is still held to `behind_by == 0`, because that freshness is its review substitute. |
| A bot PR whose review job cannot run | Untouched Dependabot PRs trigger no `claude-review` (no secrets for bot-actor runs). Any commit of ours on that branch makes the job runnable, so a synced or adapted bump clears Gate 4 normally; an untouched, already-current, already-green bump merges as `ready-unreviewed` on freshness-verified CI that demonstrably ran, with no `do-not-auto-merge` hold set. |
| A slow lane would stall a fast one | It can't — lanes are independent; a ready lane merges immediately and its slot refills without waiting on any sibling. |
| A worker crashes / abandons an issue | `reconcile` releases it once its PR closes; an un-PR'd stale worktree is re-detected and either resumed or released on the next wake. |
| Fleet silts up with merged work | `reconcile` at the top of every wake GCs merged/closed worktrees. |
| A genuinely serial issue | Label it `solo`; it runs alone and blocks fills until done. |
| Want to disable parallelism | `parallel_enabled: false` in `state.json`. |
| A frontend hook fails on `command not found` in a lane | The worktree has no `frontend/node_modules`. `assign`/`adopt` symlink the main checkout's in at creation and warn if it has none either; the fix there is one `npm ci` in `frontend/`. The hooks no longer fall back to `npx`, so this can never become a silent registry download. |
| A lane changes `package.json` but lints against `main`'s packages | The provisioned `frontend/node_modules` is a symlink to the main checkout's. A lane touching a manifest or the lockfile replaces it with its own `npm ci`. |
| A conflict-resolution commit is gated on fewer files than it changed | By design: while `MERGE_HEAD` exists pre-commit checks only the conflicted files. Gate 2 and the pre-push stage sweep the whole change before it leaves the lane. |
