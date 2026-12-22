#!/usr/bin/env bash
# scripts/ralph/test_pr_ready.sh
#
# Offline tests for pr-ready.sh — the authoritative CI + review-verdict
# readiness check the orchestrator (ralph-tick.md Step 1) uses before merging a
# lane. CI state is keyed off the `gh pr checks` EXIT CODE (0=green, 8=pending,
# else=failed), never a text grep of its TAB-delimited output, and an LGTM
# verdict only counts when it is fresher than the PR's HEAD commit (stale-verdict
# guard). A fresh verdict that is NOT LGTM is its own token, `changes-requested`
# — distinct from the missing/stale `awaiting-review`, so watch-pr.sh can wake
# on it. We put a fake, arg-aware `gh` on PATH and assert every classification.
#
# Three further dimensions are pinned here: a `do-not-auto-merge` opt-out that
# short-circuits every other check; the merge gate's conflict rule — being BEHIND
# main is NOT a blocker (a behind-but-conflict-free reviewed lane is `ready`),
# while a conflicting one is `conflicted` and an uncomputed one `unknown` — plus
# that the compare probe, which now guards only `ready-unreviewed`, stays LAZY
# (no reviewed, pending, red, or unreviewed lane ever pays for it); and `ready-unreviewed`,
# the token for a Dependabot PR whose review gate provably cannot run, which must
# stay tight enough that no human PR ever reaches it — so "green" has to mean CI
# actually ran (an all-skipped rollup is not a review), the bot has to have pushed
# HEAD (a force-push must not re-clear our commits), and both `gh` answers are
# parsed by field count so a stray `|` fails closed.
#
# A fifth dimension guards the hold itself against the bot erasing it: Dependabot
# regenerates its PR body from its own template on rebase, taking the bridge's
# appended `Closes #N` with it, so the body-link route vanishes on exactly the PRs
# the hold exists for. The bridge's `<!-- dependabot-pr:<N> -->` marker lives on
# the ISSUE, which that rewrite cannot reach, so it is the durable route — and a
# bot lane where NEITHER route resolves may still classify, but may never merge.
#
# Run:  bash scripts/ralph/test_pr_ready.sh
set -euo pipefail

READY="$(cd "$(dirname "$0")" && pwd)/pr-ready.sh"
PASS=0
FAIL=0

ok()  { PASS=$((PASS + 1)); printf '  ok  - %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf 'FAIL  - %s\n' "$1"; }
check() { # check <desc> <expected> <actual>
  if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1 (expected '$2', got '$3')"; fi
}
probed() { # probed <desc> <yes|no> <sentinel path> — did the compare probe run?
  if [[ -e "$3" ]]; then check "$1" "$2" "yes"; else check "$1" "$2" "no"; fi
}
no_merge_token() { # no_merge_token <desc> <token> — any token the loop won't merge on
  # For malformed answers the property is what matters, not which refusal token:
  # `ready`, `ready-unreviewed` and `ready-comments` all merge, so only those are wrong.
  if [[ "$2" != "ready" && "$2" != "ready-unreviewed" && "$2" != "ready-comments" ]]; then ok "$1"; else bad "$1 (got '$2')"; fi
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
BIN="$WORK/bin"
mkdir -p "$BIN"

# Arg-aware fake gh. Behaviour is driven by env vars the test sets per case:
#   CHECKS_EC     — exit code `gh pr checks` should return (0 green / 8 pending /
#                   other = "something went wrong", which is NOT the same as red)
#   CHECKS_STDERR — what that call writes to stderr; real `gh` narrates a transport
#                   failure there and stays silent on a merely-failing check
#   CI_CONFIRM_JSON — raw `--json statusCheckRollup` payload for the confirmation
#                   re-query on the non-zero path; the stub runs the REAL jq with
#                   pr-ready.sh's own `--jq` against it. Defaults to an EMPTY
#                   rollup, i.e. "nothing corroborates a failure"
#   CI_CONFIRM_EC — exit code that same call returns (non-0 = it could not ask
#                   either, so nothing was ever confirmed)
#   CI_CONFIRM_SENTINEL — file the stub touches when the confirmation endpoint is
#                   hit, so a test can prove that re-query stays off green lanes
#   MERGE_STATE   — mergeStateStatus (CLEAN / BEHIND / ...)
#   PR_FILES      — newline-separated paths the PR touches; drives the
#                   review-self-skip detection
#   PR_FILES_EC   — exit code for that lookup (non-zero ⇒ unreadable)
#   HEAD_DATE     — RFC3339 committedDate of the PR HEAD commit
#   HEAD_AUTHOR   — `authors[0].login` of that same HEAD commit, the third field of
#                   the `--json mergeStateStatus,commits` answer; defaults to the
#                   bot-user spelling so a case can vary one condition at a time,
#                   and any other value means one of OURS pushed last
#   VERDICT       — the "<createdAt>|<isLGTM>|<isCOMMENTS>" scalar the verdict jq
#                   resolves to; a two-field value reads as "not COMMENTS"
#   COMMENTS_JSON — raw `--json comments` payload; when set, the stub runs the
#                   REAL jq with pr-ready.sh's own `--jq` expression against it,
#                   so the production verdict regex is genuinely exercised
#                   (otherwise a scalar stub would mask a broken regex).
#   PR_LABELS     — comma-separated labels for `pr view --json labels`
#   PR_LABELS_EC  — exit code that same call returns (non-0 = API failure)
#   ISSUE_LABELS  — comma-separated labels for `issue view --json labels` on the
#                   issue the PR body links via Closes|Fixes|Resolves #N
#   ISSUE_LABELS_FOR — when set, ISSUE_LABELS answers ONLY that issue number and
#                   every other issue reads as unlabelled, so a test can pin
#                   WHICH of several linked issues the hold lookup resolved
#   ISSUE_LABELS_EC — exit code that same call returns (non-0 = API failure)
#   ISSUE_LIST_JSON — raw `--json number,body` payload for the `issue list` scan
#                   that finds the bridge issue by its durable marker; when the
#                   caller passes `--jq` the stub runs the REAL jq against it, so a
#                   containment match loose enough to hit a longer PR number is
#                   caught here rather than masked by a scalar stub. An empty list
#                   by default, so unrelated cases stay deterministic
#   ISSUE_LIST_EC — exit code that same call returns (non-0 = API failure)
#   ISSUE_LIST_SENTINEL — file the stub touches when the issue-list endpoint is hit,
#                   so a test can prove that scan stays off human lanes entirely
#   PR_BODY       — the body `pr view --json body,author` returns, emitted AFTER
#                   PR_AUTHOR as "<author>|<body>": the author leads because a login
#                   can never contain `|` and a multi-line body can
#   PR_BODY_EC    — exit code that same call returns (non-0 = API failure)
#   BASE_REF / HEAD_OID — the "<baseRefName>|<headRefOid>" compare inputs
#   BEHIND_BY     — `.behind_by` from `gh api .../compare/<base>...<head>`; set it
#                   empty or non-numeric to exercise the fail-closed path
#   COMPARE_EC    — exit code that same compare call returns (non-0 = API failure)
#   COMPARE_SENTINEL — file the stub touches when the compare endpoint is hit, so
#                   a test can prove the freshness probe stayed lazy
#   PR_AUTHOR     — `.author.login`, answered on BOTH the early body call and
#                   `pr view --json author,statusCheckRollup`; `app/dependabot` is
#                   the one value that can clear the review gate or reach the marker
#                   fallback, and the empty default reads as a human on both
#   REVIEW_CONCLUSIONS — comma-joined `claude-review` conclusions from that same
#                   rollup (the real shape repeats one entry per triggering
#                   event, e.g. `SKIPPED,SKIPPED`); empty = no such check
#   NON_REVIEW_SUCCESSES — third field of that same answer: how many NON-review
#                   checks reported SUCCESS; defaults to 1, so a case sets 0 to
#                   isolate the all-skipped rollup that `gh pr checks` still exits
#                   0 on
#   ROLLUP_JSON   — raw `--json author,statusCheckRollup` payload; when set the stub
#                   runs the REAL jq with pr-ready.sh's own `--jq` against it (and
#                   PR_AUTHOR/REVIEW_CONCLUSIONS/NON_REVIEW_SUCCESSES are ignored),
#                   so the production SUCCESS filter is genuinely exercised
#   REVIEW_EC     — exit code that same call returns (non-0 = API failure)
#   REVIEW_SENTINEL — file the stub touches when the review-gate endpoint is hit,
#                   so a test can prove that probe stayed lazy too
# Real gh applies --jq, so — like test_fleet.sh — the stub emits the already
# extracted scalar and branches on which --json field the caller asked for. Label
# lists arrive one-per-line, exactly as `--jq '.labels[].name'` yields them.
cat > "$BIN/gh" <<'STUB'
#!/usr/bin/env bash
args="$*"
case "$args" in
  "api "*"compare"*)
    [[ -n "${COMPARE_SENTINEL:-}" ]] && : > "$COMPARE_SENTINEL"
    printf '%s\n' "${BEHIND_BY-0}"    # `-` not `:-` so an empty value stays empty
    exit "${COMPARE_EC:-0}" ;;
  *"pr checks"*)
    # Real `gh` narrates a transport failure on stderr and says nothing at all
    # when a check merely reports FAILURE, which is the whole signal here.
    [[ -z "${CHECKS_STDERR:-}" ]] || printf '%s\n' "$CHECKS_STDERR" >&2
    exit "${CHECKS_EC:-0}" ;;
  *"pr view"*"--json labels"*)
    printf '%s' "${PR_LABELS:-}" | tr ',' '\n'
    exit "${PR_LABELS_EC:-0}" ;;
  *"issue view"*"--json labels"*)
    n=""
    for tok in "$@"; do
      if [[ "$tok" =~ ^[0-9]+$ ]]; then n="$tok"; break; fi
    done
    if [[ -z "${ISSUE_LABELS_FOR:-}" || "$n" == "$ISSUE_LABELS_FOR" ]]; then
      printf '%s' "${ISSUE_LABELS:-}" | tr ',' '\n'
    fi
    exit "${ISSUE_LABELS_EC:-0}" ;;
  *"issue list"*)
    [[ -n "${ISSUE_LIST_SENTINEL:-}" ]] && : > "$ISSUE_LIST_SENTINEL"
    expr="" prev=""
    for a in "$@"; do [[ "$prev" == "--jq" ]] && expr="$a"; prev="$a"; done
    # Real jq when the caller filters server-side, raw payload when it filters its
    # own — either way the containment match is exercised, never simulated.
    if [[ -n "$expr" ]]; then
      printf '%s' "${ISSUE_LIST_JSON:-[]}" | jq -rc "$expr"
    else
      printf '%s\n' "${ISSUE_LIST_JSON:-[]}"
    fi
    exit "${ISSUE_LIST_EC:-0}" ;;
  *"pr view"*"--json body"*)
    printf '%s|%s\n' "${PR_AUTHOR:-}" "${PR_BODY:-}"
    exit "${PR_BODY_EC:-0}" ;;
  *"pr view"*"--json baseRefName"*) printf '%s|%s\n' "${BASE_REF:-main}" "${HEAD_OID:-c0ffee1}" ;;
  *"pr view"*"--json statusCheckRollup"*)
    [[ -n "${CI_CONFIRM_SENTINEL:-}" ]] && : > "$CI_CONFIRM_SENTINEL"
    payload="${CI_CONFIRM_JSON:-}"
    [[ -n "$payload" ]] || payload='{"statusCheckRollup":[]}'
    expr="" prev=""
    for a in "$@"; do [[ "$prev" == "--jq" ]] && expr="$a"; prev="$a"; done
    # Real jq against a real rollup shape, so the production conclusion filter is
    # exercised rather than simulated: a filter that missed FAILURE (or matched
    # SUCCESS) would report the wrong token here instead of passing on a stub.
    if [[ -n "$expr" ]]; then
      printf '%s' "$payload" | jq -rc "$expr"
    else
      printf '%s\n' "$payload"
    fi
    exit "${CI_CONFIRM_EC:-0}" ;;
  *"pr view"*"--json author"*)
    [[ -n "${REVIEW_SENTINEL:-}" ]] && : > "$REVIEW_SENTINEL"
    if [[ -n "${ROLLUP_JSON:-}" ]]; then
      expr="" prev=""
      for a in "$@"; do [[ "$prev" == "--jq" ]] && expr="$a"; prev="$a"; done
      printf '%s' "$ROLLUP_JSON" | jq -rc "$expr"
    else
      # `-` not `:-` on the count so a test can send an empty (non-numeric) field
      printf '%s|%s|%s\n' "${PR_AUTHOR:-}" "${REVIEW_CONCLUSIONS:-}" "${NON_REVIEW_SUCCESSES-1}"
    fi
    exit "${REVIEW_EC:-0}" ;;
  *"pr view"*"--json files"*)
    printf '%s\n' "${PR_FILES:-}"
    exit "${PR_FILES_EC:-0}" ;;
  *"--json mergeStateStatus"*)
    printf '%s|%s|%s\n' "${MERGE_STATE:-CLEAN}" "${HEAD_DATE:-}" "${HEAD_AUTHOR-dependabot[bot]}" ;;
  *"--json comments"*)
    if [[ -n "${COMMENTS_JSON:-}" ]]; then
      expr="" prev=""
      for a in "$@"; do [[ "$prev" == "--jq" ]] && expr="$a"; prev="$a"; done
      printf '%s' "$COMMENTS_JSON" | jq -rc "$expr"
    else
      printf '%s\n' "${VERDICT:-|false}"
    fi ;;
  *)                        echo '' ;;
esac
STUB
chmod +x "$BIN/gh"

run() { PATH="$BIN:$PATH" "$READY" "$@" 2>/dev/null; }

H="2026-07-01T10:00:00Z"          # HEAD commit time baseline
FRESH="2026-07-01T11:00:00Z"      # a verdict posted AFTER HEAD (valid)
STALE="2026-07-01T09:00:00Z"      # a verdict posted BEFORE HEAD (stale)

# --- usage: missing PR number exits 2 --------------------------------------
rc=0
PATH="$BIN:$PATH" "$READY" >/dev/null 2>&1 || rc=$?
check "missing PR number exits 2" "2" "$rc"

# --- pending: gh pr checks exit 8 is NEVER ready (the core bug) -------------
check "exit 8 → pending" "pending" \
  "$(CHECKS_EC=8 run 100)"

# --- CI failure vs. "I could not ask CI" -----------------------------------
# `gh pr checks` exits non-zero for reasons that have nothing to do with a red
# build: no network, TLS failure, an expired token, a secondary-rate-limit block,
# a 5xx, or a PR carrying no checks at all. Every one of those used to print
# `ci-failed`, which routes a lane into ci-debugging — an agent reading logs for
# a failure that never happened, on a PR that may well be green. So a non-zero
# exit is only believed once a second, independent query CORROBORATES it by
# naming an actually-failing check.
FAILED_ROLLUP='{"statusCheckRollup":[{"name":"backend-ci","conclusion":"FAILURE"}]}'
GREEN_ROLLUP='{"statusCheckRollup":[{"name":"backend-ci","conclusion":"SUCCESS"}]}'
CONNREFUSED='dial tcp 140.82.113.5:443: connect: connection refused'

check "exit 1 corroborated by a FAILURE conclusion → ci-failed" "ci-failed" \
  "$(CHECKS_EC=1 CI_CONFIRM_JSON="$FAILED_ROLLUP" run 100)"
check "exit 2 corroborated by a FAILURE conclusion → ci-failed" "ci-failed" \
  "$(CHECKS_EC=2 CI_CONFIRM_JSON="$FAILED_ROLLUP" run 100)"

# The bug, stated as a test: a dropped connection is not a failed build.
check "exit 1 + a connection error on stderr → transport-error" "transport-error" \
  "$(CHECKS_EC=1 CHECKS_STDERR="$CONNREFUSED" run 100)"
check "exit 1 + a TLS failure on stderr → transport-error" "transport-error" \
  "$(CHECKS_EC=1 CHECKS_STDERR='tls: failed to verify certificate: x509: certificate signed by unknown authority' \
     run 100)"

# The exact shape observed on PR #2218: gh reported non-zero while every check
# that existed was SUCCESS or still running. Nothing failed; nothing may be said
# to have failed.
check "exit 1 while the rollup is all-green → transport-error" "transport-error" \
  "$(CHECKS_EC=1 CI_CONFIRM_JSON="$GREEN_ROLLUP" run 100)"

# If the corroborating call cannot reach GitHub either, we know even less —
# certainly not enough to dispatch a debugger.
check "exit 1 + an unreachable confirmation query → transport-error" "transport-error" \
  "$(CHECKS_EC=1 CI_CONFIRM_EC=1 CI_CONFIRM_JSON="$FAILED_ROLLUP" run 100)"

# A malformed answer to the confirmation is not a confirmation.
check "exit 1 + a malformed confirmation answer → transport-error" "transport-error" \
  "$(CHECKS_EC=1 CI_CONFIRM_JSON='{"statusCheckRollup":null}' run 100)"

# Legacy commit-status contexts carry `state`, not `conclusion`; a filter reading
# only `conclusion` would call a genuinely red PR a transport blip.
check "a failing legacy status context still → ci-failed" "ci-failed" \
  "$(CHECKS_EC=1 CI_CONFIRM_JSON='{"statusCheckRollup":[{"context":"ci/legacy","state":"FAILURE"}]}' \
     run 100)"

# Non-FAILURE terminal conclusions are failures too — a timed-out or cancelled
# check is a red lane, not a network blip.
check "a TIMED_OUT conclusion still → ci-failed" "ci-failed" \
  "$(CHECKS_EC=1 CI_CONFIRM_JSON='{"statusCheckRollup":[{"name":"e2e","conclusion":"TIMED_OUT"}]}' \
     run 100)"

# A red `claude-review` is the reviewer failing (no usable output), not the code.
# Its remedy is one re-run of the review, so it must not reach ci-debugging.
REVIEW_FAILED_ROLLUP='{"statusCheckRollup":[{"name":"backend-ci","conclusion":"SUCCESS"},{"name":"claude-review","conclusion":"FAILURE"}]}'
check "only claude-review failed → review-failed" "review-failed" \
  "$(CHECKS_EC=1 CI_CONFIRM_JSON="$REVIEW_FAILED_ROLLUP" run 100)"
check "claude-review timed out, nothing else failed → review-failed" "review-failed" \
  "$(CHECKS_EC=1 CI_CONFIRM_JSON='{"statusCheckRollup":[{"name":"claude-review","conclusion":"TIMED_OUT"}]}' \
     run 100)"
# Real breakage outranks it: re-running the review cannot turn that lane green.
check "claude-review and another check failed → ci-failed" "ci-failed" \
  "$(CHECKS_EC=1 CI_CONFIRM_JSON='{"statusCheckRollup":[{"name":"claude-review","conclusion":"FAILURE"},{"name":"backend-ci","conclusion":"FAILURE"}]}' \
     run 100)"
check "claude-review and a legacy status context failed → ci-failed" "ci-failed" \
  "$(CHECKS_EC=1 CI_CONFIRM_JSON='{"statusCheckRollup":[{"name":"claude-review","conclusion":"FAILURE"},{"context":"ci/legacy","state":"FAILURE"}]}' \
     run 100)"
# Still running elsewhere is `pending`, whatever the review did.
check "claude-review failed while CI runs → pending" "pending" \
  "$(CHECKS_EC=8 CI_CONFIRM_JSON="$REVIEW_FAILED_ROLLUP" run 100)"

# The confirmation costs an API call, so it must stay off every lane that never
# claimed a failure in the first place.
S_CONFIRM_GREEN="$WORK/ci-confirm-green"
check "a green lane classifies without the confirmation query" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" \
     CI_CONFIRM_SENTINEL="$S_CONFIRM_GREEN" run 100)"
probed "the confirmation query stays off a green lane" "no" "$S_CONFIRM_GREEN"

S_CONFIRM_PENDING="$WORK/ci-confirm-pending"
check "a pending lane classifies without the confirmation query" "pending" \
  "$(CHECKS_EC=8 CI_CONFIRM_SENTINEL="$S_CONFIRM_PENDING" run 100)"
probed "the confirmation query stays off a pending lane" "no" "$S_CONFIRM_PENDING"

# The evidence must reach a human: the discarded stderr line is the whole reason
# nobody could tell these two apart. It goes to stderr, never stdout — the
# contract is exactly one token on stdout.
transport_stderr="$(CHECKS_EC=1 CHECKS_STDERR="$CONNREFUSED" \
  PATH="$BIN:$PATH" "$READY" 100 2>&1 >/dev/null)"
if grep -qF "connection refused" <<<"$transport_stderr"; then
  ok "the transport error's own message reaches stderr"
else
  bad "the transport error's own message reaches stderr (got '$transport_stderr')"
fi

# --- ready: green + CLEAN + fresh LGTM -------------------------------------
check "green + CLEAN + fresh LGTM → ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" run 100)"

# --- behind main is not a blocker: only a conflict is ----------------------
# Owner rule: a PR need not be brought up to the current main before merging. If
# GitHub reports no merge conflict, a lane that passed every other gate merges.
check "green + BEHIND (conflict-free) + fresh LGTM → ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=BEHIND HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=9 run 100)"

# --- a PR editing the review workflow is a terminal state, not a wait -------
# claude-code-action self-skips (anti-tamper) on any PR that edits the workflow
# it runs from, and the Post-review step exits 0 with a warning -- so the check
# reports SUCCESS, no verdict is ever posted, and the lane sat at
# `awaiting-review` forever while ralph-tick sent it hunting a merge conflict
# that does not exist.
REVIEW_WF=".github/workflows/claude-code-review.yml"

check "green + edits the review workflow + no verdict → review-self-skipped" "review-self-skipped" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="|false" \
     PR_FILES="$REVIEW_WF" run 100)"

check "a stale verdict on such a PR is still review-self-skipped" "review-self-skipped" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$STALE|true" \
     PR_FILES="$REVIEW_WF" run 100)"

# The escape hatch: a human who reviews it by hand and posts a fresh LGTM must
# be able to land it. Detection must not outrank a real, fresh verdict.
check "a FRESH human LGTM on such a PR still reaches ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" \
     PR_FILES="$REVIEW_WF" BEHIND_BY=0 run 100)"

# A fresh non-LGTM is the review speaking; it routes to address-feedback as ever.
check "a FRESH non-LGTM on such a PR is still changes-requested" "changes-requested" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|false" \
     PR_FILES="$REVIEW_WF" run 100)"

# Touching a *different* workflow does not trip it -- only the review workflow
# self-skips, so only it earns the token.
check "editing an unrelated workflow still awaits review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="|false" \
     PR_FILES=".github/workflows/backend-ci.yml" run 100)"

# Fails OPEN to the old behaviour: an unreadable file list must not invent a
# terminal state and park a lane a human never asked to hold.
check "an unreadable file list falls back to awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="|false" \
     PR_FILES="" PR_FILES_EC=1 run 100)"

# --- non-actionable merge states get their own tokens ----------------------
# All five used to print `behind`, whose remedy is `fleet.sh sync`. A sync
# cannot supply a missing check, un-draft a PR a human parked, resolve a
# conflict, or hurry GitHub's mergeability computation -- so each wake synced a
# no-op and dispatched a worker with nothing to do.
check "green + UNKNOWN → unknown (GitHub still computing)" "unknown" \
  "$(CHECKS_EC=0 MERGE_STATE=UNKNOWN HEAD_DATE=$H VERDICT="$FRESH|true" run 100)"

check "green + DRAFT → draft (a human parked it)" "draft" \
  "$(CHECKS_EC=0 MERGE_STATE=DRAFT HEAD_DATE=$H VERDICT="$FRESH|true" run 100)"

check "green + BLOCKED → blocked (a required gate is missing)" "blocked" \
  "$(CHECKS_EC=0 MERGE_STATE=BLOCKED HEAD_DATE=$H VERDICT="$FRESH|true" run 100)"

check "green + DIRTY → conflicted (needs a real merge, not a sync)" "conflicted" \
  "$(CHECKS_EC=0 MERGE_STATE=DIRTY HEAD_DATE=$H VERDICT="$FRESH|true" run 100)"

check "green + CONFLICTING → conflicted" "conflicted" \
  "$(CHECKS_EC=0 MERGE_STATE=CONFLICTING HEAD_DATE=$H VERDICT="$FRESH|true" run 100)"

# --- a conflict OUTRANKS the wait for a verdict -----------------------------
# GitHub builds no merge ref for a conflicting PR, so it creates no
# `pull_request`-event runs — `claude-review` never appears and the verdict this
# lane would be waiting for can NEVER arrive. The conflict check used to sit
# after the verdict check, so such a PR printed `awaiting-review` and the
# orchestrator waited on a review that was structurally impossible. Observed on a
# live lane: reported `awaiting-review`, actually CONFLICTING.
check "a conflicting PR with no verdict → conflicted, not awaiting-review" "conflicted" \
  "$(CHECKS_EC=0 MERGE_STATE=CONFLICTING HEAD_DATE=$H VERDICT="|false" run 100)"

check "a conflicting PR with a DIRTY state and no verdict → conflicted" "conflicted" \
  "$(CHECKS_EC=0 MERGE_STATE=DIRTY HEAD_DATE=$H VERDICT="|false" run 100)"

check "a conflicting PR with a STALE verdict → conflicted" "conflicted" \
  "$(CHECKS_EC=0 MERGE_STATE=DIRTY HEAD_DATE=$H VERDICT="$STALE|true" run 100)"

# The missing-HEAD fail-closed path is a wait for the same unreachable verdict.
check "a conflicting PR with no readable HEAD date → conflicted" "conflicted" \
  "$(CHECKS_EC=0 MERGE_STATE=DIRTY HEAD_DATE="" VERDICT="|false" run 100)"

# And it must not swallow the states that genuinely are waits: only a conflict
# makes the verdict unreachable.
check "a BLOCKED PR with no verdict still awaits review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=BLOCKED HEAD_DATE=$H VERDICT="|false" run 100)"

check "an UNKNOWN-mergeability PR with no verdict still awaits review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=UNKNOWN HEAD_DATE=$H VERDICT="|false" run 100)"

# A fresh non-LGTM is the review speaking and stays actionable in its own right;
# a conflict does not erase a verdict that already arrived.
check "a conflicting PR with a FRESH non-LGTM is still changes-requested" "changes-requested" \
  "$(CHECKS_EC=0 MERGE_STATE=DIRTY HEAD_DATE=$H VERDICT="$FRESH|false" run 100)"

# CLEAN-but-behind is conflict-free, so it is no longer held back for a sync.
check "green + CLEAN + 3 commits behind → ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=3 run 100)"

# A state nobody has enumerated must not silently become `ready`; it falls back
# to the safe, actionable token rather than to a merge.
check "green + an unenumerated state → behind" "behind" \
  "$(CHECKS_EC=0 MERGE_STATE=HAS_HOOKS HEAD_DATE=$H VERDICT="$FRESH|true" run 100)"

# --- stale-verdict guard: an LGTM older than HEAD does NOT count ------------
check "green + CLEAN + STALE LGTM → awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$STALE|true" run 100)"

# --- changes-requested: a fresh non-LGTM verdict is actionable, not in-flight
# Upstream report Creek-Vault#1097: collapsing "missing", "stale", and "fresh
# non-LGTM" into one token made watch-pr.sh (whose in-flight set contains
# awaiting-review) structurally blind to a CHANGES_REQUESTED/COMMENTS verdict —
# the one Gate 4 outcome that needs the orchestrator SOONER. The four-way
# distinction pinned here: missing and stale verdicts genuinely wait
# (awaiting-review); a verdict posted AFTER HEAD that is not LGTM is a Gate 4
# failure the watcher must wake on (changes-requested).
check "no verdict yet → awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="|false" run 100)"

check "stale non-LGTM verdict → awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$STALE|false" run 100)"

check "fresh LGTM + green + current → ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 run 100)"

check "green + CLEAN + fresh non-LGTM → changes-requested" "changes-requested" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|false" run 100)"

# Fail closed: only the literal jq `false` flag on a provably fresh timestamp
# may claim the new token — a malformed flag (a stray `|` shifting fields, a
# non-boolean) degrades to awaiting-review, never to changes-requested.
check "malformed verdict flag → awaiting-review, never changes-requested" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|garbage" run 100)"

# --- ready-comments: a fresh COMMENTS verdict is a sign-off, never a fix loop
# `COMMENTS` means the reviewer approved what is in the PR and raised only
# non-blocking findings. Those become P0–P3 follow-up issues (address-feedback
# Step 1A) and the lane merges on the same evidence as `ready` — so it must clear
# every non-review condition `ready` does, under its own token so the
# orchestrator files the follow-ups before merging.
check "green + CLEAN + current + fresh COMMENTS → ready-comments" "ready-comments" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|false|true" BEHIND_BY=0 run 100)"

check "fresh COMMENTS + BEHIND (conflict-free) → ready-comments" "ready-comments" \
  "$(CHECKS_EC=0 MERGE_STATE=BEHIND HEAD_DATE=$H VERDICT="$FRESH|false|true" run 100)"

check "fresh COMMENTS + CLEAN + 3 commits behind → ready-comments" "ready-comments" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|false|true" BEHIND_BY=3 run 100)"

check "fresh COMMENTS + conflicting → conflicted" "conflicted" \
  "$(CHECKS_EC=0 MERGE_STATE=DIRTY HEAD_DATE=$H VERDICT="$FRESH|false|true" run 100)"

check "STALE COMMENTS → awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$STALE|false|true" BEHIND_BY=0 run 100)"

check "fresh COMMENTS on an opt-out PR → optout" "optout" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|false|true" \
     PR_LABELS="do-not-auto-merge" BEHIND_BY=0 run 100)"

no_merge_token "malformed COMMENTS flag never merges" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|false|garbage" BEHIND_BY=0 run 100)"

no_merge_token "a surplus verdict field never merges" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|false|true|x" BEHIND_BY=0 run 100)"

# --- REAL jq: exercise the production verdict regex against real bodies ----
# The verdict `claude-code-review.yml` posts is `## Verdict: <X>` at the END of a
# long `## Summary …` body. These cases feed raw comment JSON through pr-ready.sh's
# own `--jq`, so a regex that fails to match `## Verdict:` — or that reads "LGTM"
# from prose instead of the verdict line — is caught here (a scalar stub can't).
if command -v jq >/dev/null 2>&1; then
  cj() { printf '{"comments":[%s]}' "$1"; }   # wrap comment object(s) as a payload

  # Canonical `## Verdict: LGTM`, fresh + CLEAN → ready.
  check "real ## Verdict: LGTM (fresh) → ready" "ready" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj '{"author":{"login":"Geoffe-Ga"},"createdAt":"'"$FRESH"'","body":"## Summary\ngood\n\n## Verdict: LGTM\n"}')" \
       run 100)"

  # `**Verdict:** CHANGES_REQUESTED` whose prose mentions "LGTM" must NOT count as
  # LGTM — the exact false-positive a whole-body match would cause. It IS a
  # fresh non-LGTM verdict, so it classifies as changes-requested.
  check "real CHANGES_REQUESTED w/ 'LGTM' in prose → changes-requested" "changes-requested" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj '{"author":{"login":"Geoffe-Ga"},"createdAt":"'"$FRESH"'","body":"Not ready for LGTM yet.\n\n**Verdict:** CHANGES_REQUESTED\n"}')" \
       run 100)"

  # Canonical `## Verdict: COMMENTS`, fresh + CLEAN + current → ready-comments.
  check "real ## Verdict: COMMENTS (fresh) → ready-comments" "ready-comments" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H BEHIND_BY=0 \
       COMMENTS_JSON="$(cj '{"author":{"login":"Geoffe-Ga"},"createdAt":"'"$FRESH"'","body":"## Summary\nfine\n\n## Verdict: COMMENTS\n"}')" \
       run 100)"

  # COMMENTS read from the verdict LINE only: a CHANGES_REQUESTED body whose prose
  # says "COMMENTS" is still changes-requested.
  check "real CHANGES_REQUESTED w/ 'COMMENTS' in prose → changes-requested" "changes-requested" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj '{"author":{"login":"Geoffe-Ga"},"createdAt":"'"$FRESH"'","body":"More than COMMENTS here.\n\n## Verdict: CHANGES_REQUESTED\n"}')" \
       run 100)"

  # No verdict-bearing comment at all → awaiting-review.
  check "real no-verdict comment → awaiting-review" "awaiting-review" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj '{"author":{"login":"Geoffe-Ga"},"createdAt":"'"$FRESH"'","body":"just a chat comment"}')" \
       run 100)"

  # Latest verdict wins: an LGTM posted after an earlier CHANGES_REQUESTED → ready.
  check "real latest-verdict-wins (LGTM after CR) → ready" "ready" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj '{"author":{"login":"Geoffe-Ga"},"createdAt":"'"$STALE"'","body":"## Verdict: CHANGES_REQUESTED\n"},{"author":{"login":"Geoffe-Ga"},"createdAt":"'"$FRESH"'","body":"## Verdict: LGTM\n"}')" \
       run 100)"

  # A real, fresh `## Verdict: LGTM` that predates HEAD is still stale → awaiting.
  check "real ## Verdict: LGTM but stale → awaiting-review" "awaiting-review" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj '{"author":{"login":"Geoffe-Ga"},"createdAt":"'"$STALE"'","body":"## Verdict: LGTM\n"}')" \
       run 100)"

  # --- verdict author allowlist ---------------------------------------------
  # The verdict line is a public literal, so only the two identities
  # claude-code-review.yml's `Post review` step can post as may clear a merge:
  # `Geoffe-Ga` (GEOFFE_GA_PAT) and `github-actions` (the GITHUB_TOKEN fallback;
  # `gh pr view --json comments` reads GraphQL, which spells the bot login with
  # no `[bot]`). A verdict-shaped comment from anyone else is not a review.
  ga() { printf '{"author":{"login":"%s"},"createdAt":"%s","body":"%s"}' "$1" "$2" "$3"; }

  check "allowlist: LGTM from github-actions (token fallback) → ready" "ready" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj "$(ga github-actions "$FRESH" '## Verdict: LGTM\n')")" \
       run 100)"

  check "allowlist: forged LGTM from an unlisted author → awaiting-review" "awaiting-review" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj "$(ga mallory "$FRESH" '## Verdict: LGTM\n')")" \
       run 100)"

  check "allowlist: forged COMMENTS from an unlisted author → awaiting-review" "awaiting-review" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H BEHIND_BY=0 \
       COMMENTS_JSON="$(cj "$(ga mallory "$FRESH" '## Verdict: COMMENTS\n')")" \
       run 100)"

  # Exact match, not containment: a login merely containing an allowlisted one
  # (or the REST `[bot]` spelling, which GraphQL never returns) is not on the list.
  for near in github-actionsb my-github-actions 'github-actions[bot]' geoffe-ga-bot xGeoffe-Ga; do
    check "allowlist: near-miss author '$near' → awaiting-review" "awaiting-review" \
      "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
         COMMENTS_JSON="$(cj "$(ga "$near" "$FRESH" '## Verdict: LGTM\n')")" \
         run 100)"
  done

  # GitHub logins are case-insensitive, so the PAT account matches in any case.
  check "allowlist: author login matched case-insensitively → ready" "ready" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj "$(ga geoffe-ga "$FRESH" '## Verdict: LGTM\n')")" \
       run 100)"

  # A forged LGTM posted AFTER a genuine CHANGES_REQUESTED must not mask it: the
  # latest ALLOWLISTED verdict decides.
  check "allowlist: forged LGTM after a genuine CR → changes-requested" "changes-requested" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj "$(ga Geoffe-Ga "$FRESH" '## Verdict: CHANGES_REQUESTED\n'),$(ga mallory "$FRESH" '## Verdict: LGTM\n')")" \
       run 100)"

  # A comment with no author (a deleted account reads as null) is unattributable.
  check "allowlist: null author → awaiting-review" "awaiting-review" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj '{"author":null,"createdAt":"'"$FRESH"'","body":"## Verdict: LGTM\n"}')" \
       run 100)"

  # --- a placeholder is not a review (#3551) ---------------------------------
  # The comment a review run really published, on the right PR and from the right
  # account. Only its text says nothing. test_review_substance.py pins the rule;
  # these pin that this gate applies it.
  check "placeholder: the observed 'test' LGTM → awaiting-review" "awaiting-review" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj "$(ga Geoffe-Ga "$FRESH" 'test\n\n## Verdict: LGTM\n\ntest')")" \
       run 100)"

  check "placeholder: an unfilled COMMENTS → awaiting-review, never ready-comments" "awaiting-review" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj "$(ga Geoffe-Ga "$FRESH" '## Summary\nTODO\n\n## Verdict: COMMENTS\n')")" \
       run 100)"

  check "placeholder: a short real review still → ready" "ready" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj "$(ga Geoffe-Ga "$FRESH" 'Docs-only typo fix.\n\n## Verdict: LGTM\n\nNothing blocks it.')")" \
       run 100)"

  # The re-run on the same HEAD is what supersedes a placeholder...
  check "placeholder: a genuine review posted after one → ready" "ready" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj "$(ga Geoffe-Ga "$FRESH" 'test\n\n## Verdict: LGTM\n\ntest'),$(ga Geoffe-Ga "$FRESH" 'Checked both arms.\n\n## Verdict: LGTM\n')")" \
       run 100)"

  # ...and a placeholder never revives the verdict it came after.
  check "placeholder: one posted after a genuine LGTM → awaiting-review" "awaiting-review" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H \
       COMMENTS_JSON="$(cj "$(ga Geoffe-Ga "$FRESH" 'Checked both arms.\n\n## Verdict: LGTM\n'),$(ga Geoffe-Ga "$FRESH" 'test\n\n## Verdict: CHANGES_REQUESTED\n\ntest')")" \
       run 100)"
else
  echo "  skip - real-jq verdict-regex cases (jq not installed)"
fi

# --- opt-out: a human owns this PR, the loop must not act on it -------------
OPTOUT="do-not-auto-merge"

check "opt-out label on the PR → optout" "optout" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" \
     PR_LABELS="$OPTOUT" run 100)"

check "opt-out label on the linked issue → optout" "optout" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" \
     PR_BODY="Bumps ruff to 0.16.0. Closes #1982" \
     ISSUE_LABELS="dependencies,$OPTOUT" run 100)"

# Checked FIRST: opt-out wins even while CI is still running.
check "opt-out short-circuits pending CI" "optout" \
  "$(CHECKS_EC=8 PR_LABELS="dependencies,$OPTOUT" run 100)"

# Dependabot's own labels must not be read as an opt-out.
check "dependabot labels without the opt-out → ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" \
     PR_LABELS="dependencies,python" BEHIND_BY=0 run 100)"

# Exact label match: a label that merely CONTAINS the opt-out name is not one.
check "label containing the opt-out name is not an opt-out" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" \
     PR_LABELS="$OPTOUT-after-review" BEHIND_BY=0 run 100)"

# Linking an issue is not itself an opt-out — only the label on it is.
check "linked issue without the opt-out label → ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" \
     PR_BODY="Closes #1982" ISSUE_LABELS="dependencies" BEHIND_BY=0 run 100)"

# --- an UNDETERMINABLE hold is a tooling error, never "no hold" -------------
# Every world below is an otherwise-perfect ready lane, so the failed lookup is
# the only difference: swallowing it would let a rate limit, a 5xx, or an expired
# token auto-merge the very PR a human reserved.
rc=0
out="$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
   PR_LABELS_EC=1 run 100)" || rc=$?
check "PR label lookup failure exits 2" "2" "$rc"
check "PR label lookup failure prints no verdict" "" "$out"

rc=0
out="$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
   PR_BODY_EC=1 run 100)" || rc=$?
check "PR body lookup failure exits 2" "2" "$rc"
check "PR body lookup failure prints no verdict" "" "$out"

rc=0
out="$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
   PR_BODY="Closes #1982" ISSUE_LABELS_EC=1 run 100)" || rc=$?
check "linked-issue label lookup failure exits 2" "2" "$rc"
check "linked-issue label lookup failure prints no verdict" "" "$out"

# Control: failing closed did not break the happy path.
rc=0
out="$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
   PR_LABELS="dependencies,python" PR_BODY="Closes #1982" ISSUE_LABELS="dependencies" \
   run 100)" || rc=$?
check "all three lookups succeed with no hold → ready" "ready" "$out"
check "a classified lane exits 0" "0" "$rc"

# --- the hold lookup resolves the LAST issue link, not the first ------------
# A bot PR body embeds the dependency's own changelog, whose "* Fixes #456" lines
# sit BEFORE the bridge's appended Closes. Reading the first link would point the
# hold lookup at an unrelated tracker's issue and miss the hold on the bridge one.
CHANGELOG_BODY="Bumps ruff from 0.15.0 to 0.16.0.

Release notes:
* Fixes #456 panic in the formatter
* Resolves #789 for the import sorter

Closes #1982"

check "hold on the last-linked issue outranks a changelog link" "optout" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
     PR_BODY="$CHANGELOG_BODY" ISSUE_LABELS_FOR=1982 \
     ISSUE_LABELS="dependencies,$OPTOUT" run 100)"

# The twin: exactly one link is read, and it is the last — a hold on an issue the
# changelog merely mentions governs somebody else's repository, not this PR.
check "hold on a changelog-linked issue is not this PR's hold" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
     PR_BODY="$CHANGELOG_BODY" ISSUE_LABELS_FOR=456 ISSUE_LABELS="$OPTOUT" run 100)"

# --- the merge gate is a CONFLICT check, not a freshness check -------------
# Owner rule (2026-10-31): PRs do not need to be brought up to the current main
# before merging; with no merge conflict, a PR that passed every other gate
# merges. So a reviewed lane's readiness never depends on `behind_by` — however
# far behind, and even when the compare API cannot be asked at all.
check "green + CLEAN + fresh LGTM but 17 commits behind → ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" \
     BEHIND_BY=17 run 100)"

check "green + CLEAN + fresh LGTM + behind_by 0 → ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" \
     BEHIND_BY=0 run 100)"

check "a broken compare API cannot hold back a reviewed lane" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" \
     COMPARE_EC=1 BEHIND_BY='' run 100)"

check "green + BEHIND + fresh LGTM + behind_by 17 → ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=BEHIND HEAD_DATE=$H VERDICT="$FRESH|true" \
     BEHIND_BY=17 run 100)"

# A conflict is still a hard stop, behind or not: it must merge main in and
# resolve first. DIRTY and CONFLICTING are GitHub's two spellings of it.
check "behind AND conflicting (DIRTY) + fresh LGTM → conflicted" "conflicted" \
  "$(CHECKS_EC=0 MERGE_STATE=DIRTY HEAD_DATE=$H VERDICT="$FRESH|true" \
     BEHIND_BY=17 run 100)"
check "behind AND conflicting (CONFLICTING) + fresh LGTM → conflicted" "conflicted" \
  "$(CHECKS_EC=0 MERGE_STATE=CONFLICTING HEAD_DATE=$H VERDICT="$FRESH|true" \
     BEHIND_BY=17 run 100)"

# Mergeability GitHub has not finished computing is "not yet known", never clear.
check "uncomputed mergeability (UNKNOWN) + fresh LGTM → unknown, never ready" "unknown" \
  "$(CHECKS_EC=0 MERGE_STATE=UNKNOWN HEAD_DATE=$H VERDICT="$FRESH|true" \
     BEHIND_BY=0 run 100)"

# --- laziness: only a would-be-ready-UNREVIEWED lane pays for the compare probe
# The compare probe survives only as part of `ready-unreviewed`'s review
# substitute (see below). Every reviewed lane — ready, ready-comments — and every
# lane that is not one step from merging must never call it.
S_PENDING="$WORK/compare-pending"
check "pending stays pending with a stale branch" "pending" \
  "$(CHECKS_EC=8 BEHIND_BY=17 COMPARE_SENTINEL="$S_PENDING" run 100)"
probed "pending lane never probes freshness" "no" "$S_PENDING"

S_FAILED="$WORK/compare-ci-failed"
check "ci-failed stays ci-failed with a stale branch" "ci-failed" \
  "$(CHECKS_EC=1 CI_CONFIRM_JSON="$FAILED_ROLLUP" BEHIND_BY=17 \
     COMPARE_SENTINEL="$S_FAILED" run 100)"
probed "ci-failed lane never probes freshness" "no" "$S_FAILED"

S_REVIEW="$WORK/compare-awaiting-review"
check "stale verdict stays awaiting-review with a stale branch" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$STALE|true" \
     BEHIND_BY=17 COMPARE_SENTINEL="$S_REVIEW" run 100)"
probed "unreviewed lane never probes freshness" "no" "$S_REVIEW"

S_READY="$WORK/compare-ready"
check "a reviewed lane behind main classifies as ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" \
     BEHIND_BY=17 COMPARE_SENTINEL="$S_READY" run 100)"
probed "a reviewed would-be-ready lane never probes freshness" "no" "$S_READY"

S_RCOMMENTS="$WORK/compare-ready-comments"
check "a COMMENTS lane behind main classifies as ready-comments" "ready-comments" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|false|true" \
     BEHIND_BY=17 COMPARE_SENTINEL="$S_RCOMMENTS" run 100)"
probed "a ready-comments lane never probes freshness" "no" "$S_RCOMMENTS"

S_OPTOUT="$WORK/compare-optout"
check "opt-out lane classifies as optout" "optout" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" \
     PR_LABELS="$OPTOUT" BEHIND_BY=17 COMPARE_SENTINEL="$S_OPTOUT" run 100)"
probed "opt-out lane never probes freshness" "no" "$S_OPTOUT"

S_CHANGES="$WORK/compare-changes-requested"
check "fresh non-LGTM stays changes-requested with a stale branch" "changes-requested" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|false" \
     BEHIND_BY=17 COMPARE_SENTINEL="$S_CHANGES" run 100)"
probed "changes-requested lane never probes freshness" "no" "$S_CHANGES"

# --- ready-unreviewed: the PR class whose review gate cannot exist -----------
# `claude-code-review.yml` never runs while Dependabot is the only pusher (GitHub
# withholds the OAuth secret from runs it triggers), so the job reports SKIPPED,
# no verdict is ever posted, and `awaiting-review` would hang the lane forever.
DEPENDABOT="app/dependabot"
# The commit form of the same identity. `pr view --json author` reports the app
# slug above; a commit's `authors[].login` reports this — both read off a live bump.
DEPENDABOT_COMMIT="dependabot[bot]"
SKIPPED="SKIPPED"
NO_VERDICT="|false"

# A bot PR whose body carries no issue link reaches its hold only through the
# bridge issue's durable marker, so every bot lane below that expects a MERGE token
# has to be given a resolvable, hold-free bridge issue — that is the realistic
# rewritten-body world. Without it these are the fail-closed case pinned at the end
# of this file, not the token they are here to test. Do not drop it.
BRIDGED='[{"number":1982,"body":"<!-- dependabot-pr:100 -->"}]'

check "reviewless dependabot bump + green + CLEAN + behind_by 0 → ready-unreviewed" "ready-unreviewed" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" ISSUE_LIST_JSON="$BRIDGED" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" BEHIND_BY=0 run 100)"

# The rollup carries one entry per triggering event (push + pull_request), so a
# repeated SKIPPED is the ordinary live shape, not an anomaly.
check "duplicate SKIPPED rollup entries → ready-unreviewed" "ready-unreviewed" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" ISSUE_LIST_JSON="$BRIDGED" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED,$SKIPPED" BEHIND_BY=0 run 100)"

# `ready` keeps its full four-part meaning: a reviewed PR is never downgraded to
# the token that asks the orchestrator to decide.
check "reviewless setup but WITH a fresh LGTM → plain ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" ISSUE_LIST_JSON="$BRIDGED" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" BEHIND_BY=0 run 100)"

# With the review gate gone, "green CI verified against CURRENT main" IS the
# review substitute for this one PR class, so the freshness probe is part of its
# review gate (not a merge-currency rule) and still binds here — the owner's
# behind-is-fine rule clears behind PRs that passed every OTHER gate, and an
# unreviewed bump that is behind has not passed its review gate. A sync makes the
# real review runnable and lands it on the normal `ready` path.
check "reviewless + 17 commits behind → behind, never ready-unreviewed" "behind" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" ISSUE_LIST_JSON="$BRIDGED" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" BEHIND_BY=17 run 100)"

check "reviewless + GitHub BEHIND → behind, never ready-unreviewed" "behind" \
  "$(CHECKS_EC=0 MERGE_STATE=BEHIND HEAD_DATE=$H VERDICT="$NO_VERDICT" ISSUE_LIST_JSON="$BRIDGED" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" BEHIND_BY=0 run 100)"

check "reviewless + compare API error → behind (fail closed)" "behind" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" ISSUE_LIST_JSON="$BRIDGED" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" COMPARE_EC=1 BEHIND_BY=0 run 100)"

S_UNREVIEWED="$WORK/compare-ready-unreviewed"
check "a current reviewless bump → ready-unreviewed" "ready-unreviewed" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" ISSUE_LIST_JSON="$BRIDGED" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" BEHIND_BY=0 \
     COMPARE_SENTINEL="$S_UNREVIEWED" run 100)"
probed "the would-be-ready-unreviewed lane does probe freshness" "yes" "$S_UNREVIEWED"

# Was `behind` until the non-actionable states were split out. The property this
# case exists for is unchanged and is what the name states: a conflicting bot PR
# must never reach `ready-unreviewed`. `conflicted` says that more precisely --
# and unlike `behind` it does not send the orchestrator to a sync that cannot
# resolve a conflict.
check "reviewless + DIRTY → conflicted, never ready-unreviewed" "conflicted" \
  "$(CHECKS_EC=0 MERGE_STATE=DIRTY HEAD_DATE=$H VERDICT="$NO_VERDICT" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" BEHIND_BY=0 run 100)"

# The tightness guard: should a future skip condition land on that workflow, a
# human PR reporting SKIPPED must NOT start auto-merging unreviewed.
check "human-authored PR with a SKIPPED claude-review → awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" \
     PR_AUTHOR="Geoffe-Ga" REVIEW_CONCLUSIONS="$SKIPPED" BEHIND_BY=0 run 100)"

# One entry that did run means the job DID review this code and a verdict is owed.
check "not every claude-review conclusion SKIPPED → awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED,SUCCESS" BEHIND_BY=0 run 100)"

# A still-queued run reports an empty conclusion: that differs from SKIPPED, and
# must not be read as "there was no entry".
check "a queued (empty) conclusion alongside SKIPPED → awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED," BEHIND_BY=0 run 100)"

# No claude-review entry at all is unproven, not proof of absence — fail closed.
check "dependabot PR with no claude-review entry → awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="" BEHIND_BY=0 run 100)"

# An unreadable answer may only ever hold the lane, never release it.
check "review-gate lookup failure → awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" REVIEW_EC=1 BEHIND_BY=0 run 100)"

# --- "green" must mean CI RAN, not that nothing ran -------------------------
# A `github-actions` ecosystem bump touches only `.github/workflows/*.yml`, which
# matches no test workflow's `paths:` filter — so every check skips, `gh pr checks`
# exits 0 anyway, and this token would merge an unreviewed, untested rewrite of the
# workflows that hold our PAT and API tokens.
check "reviewless bump where NO non-review check succeeded → awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" NON_REVIEW_SUCCESSES=0 \
     BEHIND_BY=0 run 100)"

# The positive twin: one non-review check that actually passed is the whole claim
# behind the token, so the guard discriminates rather than refusing every bump.
check "same bump with one non-review SUCCESS → ready-unreviewed" "ready-unreviewed" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" ISSUE_LIST_JSON="$BRIDGED" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" NON_REVIEW_SUCCESSES=1 \
     BEHIND_BY=0 run 100)"

# Same pair through the REAL rollup jq, so the `conclusion == SUCCESS` filter is
# exercised rather than stubbed: a scalar count would mask a filter that counts
# every non-review check regardless of how it ended.
if command -v jq >/dev/null 2>&1; then
  rj() { printf '{"author":{"login":"%s"},"statusCheckRollup":[%s]}' "$DEPENDABOT" "$1"; }
  REVIEW_ENTRY='{"name":"claude-review","conclusion":"SKIPPED"}'

  # Present but not SUCCESS — a skipped job and a still-queued one (null) — is
  # exactly the all-skipped rollup, so neither may count toward the requirement.
  check "non-review checks present but none SUCCESS → awaiting-review" "awaiting-review" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" BEHIND_BY=0 \
       ROLLUP_JSON="$(rj "$REVIEW_ENTRY,{\"name\":\"backend\",\"conclusion\":\"SKIPPED\"},{\"name\":\"frontend\",\"conclusion\":null}")" \
       run 100)"

  check "real rollup with one non-review SUCCESS → ready-unreviewed" "ready-unreviewed" \
    "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" BEHIND_BY=0 \
       ROLLUP_JSON="$(rj "$REVIEW_ENTRY,{\"name\":\"backend\",\"conclusion\":\"SUCCESS\"},{\"name\":\"frontend\",\"conclusion\":null}")" \
       run 100)"
else
  echo "  skip - real-jq rollup cases (jq not installed)"
fi

# --- the bot must also have pushed HEAD -------------------------------------
# `statusCheckRollup` is per-HEAD-commit: a `@dependabot recreate` force-push over
# our adaptation commits hands back a fresh all-SKIPPED rollup while the PR author
# stays the bot, re-clearing hand-written code as never-touched.
check "reviewless rollup but OUR commit is HEAD → awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" HEAD_AUTHOR="Geoffe-Ga" \
     BEHIND_BY=0 run 100)"

# The two spellings are distinct on purpose: the app slug is what `--json author`
# reports and is never what a commit's `authors[].login` says.
check "the PR-author spelling as HEAD-commit author → awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" HEAD_AUTHOR="$DEPENDABOT" \
     BEHIND_BY=0 run 100)"

# --- both answers are parsed by FIELD COUNT, so a stray `|` fails closed -----
# A login, an enum, an RFC3339 stamp and a count can none of them contain `|`, so a
# surplus field means a malformed answer — trimming it to fit is the `|` bypass
# already found and fixed once in fleet.sh.
check "a surplus field in the review-gate answer → awaiting-review" "awaiting-review" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" NON_REVIEW_SUCCESSES='1|x' \
     BEHIND_BY=0 run 100)"

no_merge_token "a surplus field in the mergeState answer yields no merge token (any refusal will do)" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" \
     HEAD_AUTHOR="$DEPENDABOT_COMMIT|x" BEHIND_BY=0 run 100)"

# The human hold outranks the new token exactly as it outranks `ready`.
check "opt-out on a would-be ready-unreviewed PR → optout" "optout" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" BEHIND_BY=0 \
     PR_LABELS="dependencies,$OPTOUT" run 100)"

# --- laziness: the review-gate probe costs nothing on lanes it cannot help ---
# Same contract as the compare probe. PR_AUTHOR stays set to the one value that
# WOULD clear the gate, so a fired sentinel is the only thing under test.
S_GATE_LGTM="$WORK/gate-fresh-lgtm"
check "fresh LGTM still classifies as ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
     ISSUE_LIST_JSON="$BRIDGED" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" REVIEW_SENTINEL="$S_GATE_LGTM" run 100)"
probed "a fresh verdict never probes the review gate" "no" "$S_GATE_LGTM"

# A fresh non-LGTM verdict answers the review question by itself: the review
# ran and wants changes, so ready-unreviewed can never apply and the gate probe
# would be a wasted API call on every lane awaiting its fix worker.
S_GATE_CHANGES="$WORK/gate-changes-requested"
check "fresh non-LGTM still classifies as changes-requested" "changes-requested" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|false" BEHIND_BY=0 \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" REVIEW_SENTINEL="$S_GATE_CHANGES" run 100)"
probed "a fresh non-LGTM verdict never probes the review gate" "no" "$S_GATE_CHANGES"

S_GATE_PENDING="$WORK/gate-pending"
check "reviewless lane with pending CI stays pending" "pending" \
  "$(CHECKS_EC=8 PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" \
     REVIEW_SENTINEL="$S_GATE_PENDING" run 100)"
probed "pending lane never probes the review gate" "no" "$S_GATE_PENDING"

S_GATE_FAILED="$WORK/gate-ci-failed"
check "reviewless lane with red CI stays ci-failed" "ci-failed" \
  "$(CHECKS_EC=1 CI_CONFIRM_JSON="$FAILED_ROLLUP" PR_AUTHOR="$DEPENDABOT" \
     REVIEW_CONCLUSIONS="$SKIPPED" REVIEW_SENTINEL="$S_GATE_FAILED" run 100)"
probed "ci-failed lane never probes the review gate" "no" "$S_GATE_FAILED"

S_GATE_OPTOUT="$WORK/gate-optout"
check "reviewless lane under a hold stays optout" "optout" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" BEHIND_BY=0 \
     PR_LABELS="$OPTOUT" PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" \
     REVIEW_SENTINEL="$S_GATE_OPTOUT" run 100)"
probed "opt-out lane never probes the review gate" "no" "$S_GATE_OPTOUT"

S_GATE_NONE="$WORK/gate-no-verdict"
check "no-verdict lane classifies as ready-unreviewed" "ready-unreviewed" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" BEHIND_BY=0 \
     ISSUE_LIST_JSON="$BRIDGED" \
     PR_AUTHOR="$DEPENDABOT" REVIEW_CONCLUSIONS="$SKIPPED" \
     REVIEW_SENTINEL="$S_GATE_NONE" run 100)"
probed "no-verdict lane does probe the review gate" "yes" "$S_GATE_NONE"

# --- the hold must outlive Dependabot rewriting its own PR body -------------
# A rebase or group recomputation regenerates that body from the bot's template,
# taking the bridge's appended `Closes #N` with it — so on exactly the bot PRs a
# human reserves, the body-link route to the hold silently disappears and reading
# "no link" as "no hold" fails OPEN. The bridge also stamps a marker into the
# ISSUE body, which the PR rewrite cannot reach because it lives on another
# object; that is the durable route. A rewritten body still carries the upstream
# changelog's bare "Fixes" headings, so detection has to key on the reference
# form, never the keyword alone.
REWRITTEN_BODY="Bumps ruff from 0.15.0 to 0.16.0.

<h3>Bug fixes</h3>
<h3>Fixes</h3>
Dependabot will resolve any conflicts with this PR."

check "hold reached through the issue marker when the body link is gone → optout" "optout" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
     PR_AUTHOR="$DEPENDABOT" PR_BODY="$REWRITTEN_BODY" ISSUE_LIST_JSON="$BRIDGED" \
     ISSUE_LABELS_FOR=1982 ISSUE_LABELS="dependencies,$OPTOUT" run 100)"

# The marker route is checked as EARLY as the body route, so the hold outranks
# every other token. Lazier placement would let a held bot PR still be synced or
# handed a ci-debugging worker that pushes commits onto a branch a human owns.
check "the marker hold short-circuits pending CI" "optout" \
  "$(CHECKS_EC=8 PR_AUTHOR="$DEPENDABOT" PR_BODY="$REWRITTEN_BODY" \
     ISSUE_LIST_JSON="$BRIDGED" ISSUE_LABELS_FOR=1982 \
     ISSUE_LABELS="dependencies,$OPTOUT" run 100)"

# Marker matching is on the WHOLE marker: a bare `100` also occurs inside `1002`,
# so a loose containment test would inherit a hold from an unrelated bump.
NEAR_MISS='[{"number":1002,"body":"<!-- dependabot-pr:1002 -->"},{"number":1982,"body":"<!-- dependabot-pr:100 -->"}]'

check "a hold on a longer PR number is not this PR's hold" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
     PR_AUTHOR="$DEPENDABOT" PR_BODY="$REWRITTEN_BODY" ISSUE_LIST_JSON="$NEAR_MISS" \
     ISSUE_LABELS_FOR=1002 ISSUE_LABELS="dependencies,$OPTOUT" run 100)"

# The twin: with only the longer number present nothing matches, which is silence
# about a hold, not proof of none — so the merge is refused, not granted.
NEAR_MISS_ONLY='[{"number":1002,"body":"<!-- dependabot-pr:1002 -->"}]'

rc=0
out="$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
   PR_AUTHOR="$DEPENDABOT" PR_BODY="$REWRITTEN_BODY" ISSUE_LIST_JSON="$NEAR_MISS_ONLY" run 100)" || rc=$?
check "a near-miss marker leaves the hold unproven and exits 2" "2" "$rc"
check "a near-miss marker prints no verdict" "" "$out"

# The bridge can leave more than one issue pointing at a bump (a re-run, a manual
# duplicate), and a hold on ANY of them is still a human saying no.
TWO_BRIDGES='[{"number":1982,"body":"<!-- dependabot-pr:100 -->"},{"number":1990,"body":"superseded\n<!-- dependabot-pr:100 -->"}]'

check "a hold on the second marker match still wins → optout" "optout" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
     PR_AUTHOR="$DEPENDABOT" PR_BODY="$REWRITTEN_BODY" ISSUE_LIST_JSON="$TWO_BRIDGES" \
     ISSUE_LABELS_FOR=1990 ISSUE_LABELS="dependencies,$OPTOUT" run 100)"

# Neither route resolving does not mean there is no hold: the scan is filtered by
# the `dependencies` label, which this repo has watched fail to stick (hence
# ensure-issue-label.sh). Merging on that silence is the fail-open being fixed.
rc=0
out="$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" BEHIND_BY=0 \
   PR_AUTHOR="$DEPENDABOT" PR_BODY="$REWRITTEN_BODY" REVIEW_CONCLUSIONS="$SKIPPED" \
   ISSUE_LIST_JSON='[]' run 100)" || rc=$?
check "an unprovable hold blocks ready-unreviewed with exit 2" "2" "$rc"
check "an unprovable hold prints no ready-unreviewed verdict" "" "$out"

rc=0
out="$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
   PR_AUTHOR="$DEPENDABOT" PR_BODY="$REWRITTEN_BODY" ISSUE_LIST_JSON='[]' run 100)" || rc=$?
check "an unprovable hold blocks ready with exit 2" "2" "$rc"
check "an unprovable hold prints no ready verdict" "" "$out"

# A failed scan is a tooling error like every other lookup here, and dies at once
# rather than deferring: there is nothing to defer, no answer can arrive later.
rc=0
out="$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
   PR_AUTHOR="$DEPENDABOT" PR_BODY="$REWRITTEN_BODY" ISSUE_LIST_EC=1 run 100)" || rc=$?
check "marker scan failure exits 2" "2" "$rc"
check "marker scan failure prints no verdict" "" "$out"

# --- the fallback stays off every lane that cannot need it ------------------
# Only Dependabot rewrites its own bodies, so a human PR without a link must not
# pay an API call for it — and must never be held by a scan that cannot apply.
S_ISSUE_HUMAN="$WORK/issue-list-human"
check "a human PR with no issue link still classifies as ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
     ISSUE_LIST_SENTINEL="$S_ISSUE_HUMAN" run 100)"
probed "a human PR never scans for a marker" "no" "$S_ISSUE_HUMAN"

S_ISSUE_LINKED="$WORK/issue-list-linked"
check "a bot PR whose body still links an issue classifies from the link" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
     PR_AUTHOR="$DEPENDABOT" PR_BODY="Closes #1982" ISSUE_LABELS="dependencies" \
     ISSUE_LIST_SENTINEL="$S_ISSUE_LINKED" run 100)"
# Was `"no"` until #2127. That pinned the narrower rule this issue replaces: the
# marker scan ran ONLY when the body linked nothing, so a rewritten bot body
# carrying an unrelated changelog `Fixes #456` resolved the wrong issue and the
# bridge's hold was never consulted. A bot lane now checks both routes, so the
# scan does run here. Kept rather than deleted -- it is still the pin that says
# whether the scan happened, only its expected answer moved.
probed "a bot lane checks the marker route as well as the body link" "yes" "$S_ISSUE_LINKED"

# --- #2127: a changelog link in a rewritten bot body must not hide the bridge
# `linked_issue` takes the LAST reference match, so an upstream changelog line
# resolved to an unrelated issue in this repo, the hold lookup consulted *that*,
# and the bridge marker was never reached. A parked PR would then merge.
CHANGELOG_BODY="Bumps foo from 1 to 2.
Release notes: Fixes #456
<!-- dependabot-pr:100 -->"
HELD_BRIDGE='[{"number":1982,"body":"<!-- dependabot-pr:100 -->"}]'

# ISSUE_LABELS_FOR pins the hold to the BRIDGE issue only, so #456 -- the
# changelog link -- reads unlabelled. Without it the fake answers every issue
# identically and the case would pass even with the bug present.
check "a bridge hold is honoured despite a changelog link in the body" "optout" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
     PR_AUTHOR="$DEPENDABOT" PR_BODY="$CHANGELOG_BODY" ISSUE_LIST_JSON="$HELD_BRIDGE" \
     ISSUE_LABELS="do-not-auto-merge" ISSUE_LABELS_FOR=1982 run 100)"

# The body-link route must keep working on its own -- this is #2027's case and
# it must not regress while widening to check both.
check "a hold reachable by the body link alone is still honoured" "optout" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
     PR_AUTHOR="$DEPENDABOT" PR_BODY="Closes #1982" ISSUE_LABELS="do-not-auto-merge" \
     ISSUE_LABELS_FOR=1982 run 100)"

# Named for what it actually verifies. `exit_if_issue_holds` exits on the FIRST
# hold it finds, so with the body link held the marker route is never reached --
# this pins that the body-link route still short-circuits cleanly when both are
# present, not that both are consulted. The case where both genuinely run is the
# changelog one above: the body link resolves an UNHELD issue, so evaluation
# continues into the marker scan, which is where the hold actually is.
check "a held body link short-circuits before the marker route" "optout" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
     PR_AUTHOR="$DEPENDABOT" PR_BODY="Closes #1982" ISSUE_LIST_JSON="$HELD_BRIDGE" \
     ISSUE_LABELS="do-not-auto-merge" ISSUE_LABELS_FOR=1982 run 100)"

# Neither route holds: the lane merges as before. Widening must not invent holds.
check "an unheld bot lane with a changelog link still reaches ready" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
     PR_AUTHOR="$DEPENDABOT" PR_BODY="$CHANGELOG_BODY" ISSUE_LIST_JSON="$HELD_BRIDGE" \
     ISSUE_LABELS="dependencies" run 100)"

# Human lanes keep "last link wins" and pay for no extra scan.
S_HUMAN_SCAN="$WORK/issue-list-human"
check "a human PR with a changelog link is unaffected" "ready" \
  "$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$FRESH|true" BEHIND_BY=0 \
     PR_AUTHOR="someone" PR_BODY="$CHANGELOG_BODY" ISSUE_LABELS="enhancement" \
     ISSUE_LIST_SENTINEL="$S_HUMAN_SCAN" run 100)"
probed "a human lane never pays for the marker scan" "no" "$S_HUMAN_SCAN"

# The knowing cost of checking the hold FIRST, pinned rather than hidden: an
# unlinked bot lane pays for the scan even while CI is still running. That is the
# price of a hold that outranks every other token, and it is worth it.
S_ISSUE_PENDING="$WORK/issue-list-pending"
check "an unlinked bot lane with pending CI still classifies as pending" "pending" \
  "$(CHECKS_EC=8 PR_AUTHOR="$DEPENDABOT" PR_BODY="$REWRITTEN_BODY" \
     ISSUE_LIST_SENTINEL="$S_ISSUE_PENDING" run 100)"
probed "an unlinked bot lane scans for a marker before CI settles" "yes" "$S_ISSUE_PENDING"

# An unproven hold refuses only the MERGE. Wedging a lane that is not about to
# merge would strand it: `behind`'s remedy (a sync) is safe and, by re-linking the
# body or re-labelling the issue, is often what makes the hold provable again.
rc=0
out="$(CHECKS_EC=1 CI_CONFIRM_JSON="$FAILED_ROLLUP" PR_AUTHOR="$DEPENDABOT" \
   PR_BODY="$REWRITTEN_BODY" ISSUE_LIST_JSON='[]' run 100)" || rc=$?
check "an unprovable hold still reports ci-failed" "ci-failed" "$out"
check "an unprovable hold does not fail a red lane" "0" "$rc"

# (A reviewless bump that is behind is the lane still routed to a sync.)
rc=0
out="$(CHECKS_EC=0 MERGE_STATE=CLEAN HEAD_DATE=$H VERDICT="$NO_VERDICT" BEHIND_BY=17 \
   REVIEW_CONCLUSIONS="$SKIPPED" \
   PR_AUTHOR="$DEPENDABOT" PR_BODY="$REWRITTEN_BODY" ISSUE_LIST_JSON='[]' run 100)" || rc=$?
check "an unprovable hold still reports behind" "behind" "$out"
check "an unprovable hold does not fail a stale lane" "0" "$rc"

# --- cross-file coupling: the bridge marker ---------------------------------
# The marker shape exists twice — the bridge writes it, pr-ready.sh reads it — and
# a silent drift between the two copies restores the exact fail-open being fixed,
# with nothing anywhere to report that the hold stopped being found.
MARKER_PREFIX='<!-- dependabot-pr:'
BRIDGE_WORKFLOW="$(cd "$(dirname "$0")/../.." && pwd)/.github/workflows/dependabot-to-ralph-issue.yml"

check "the bridge still stamps the marker onto the issue" "yes" \
  "$(grep -qF "$MARKER_PREFIX" "$BRIDGE_WORKFLOW" 2>/dev/null && echo yes || echo no)"
check "pr-ready.sh still looks for that same marker" "yes" \
  "$(grep -qF "$MARKER_PREFIX" "$READY" 2>/dev/null && echo yes || echo no)"

# --- cross-file coupling: the review check's NAME ---------------------------
# pr-ready.sh matches the review check by the literal string `claude-review`, which
# only holds while that job key carries no `name:` override — GitHub would then
# report the override instead and every Dependabot lane would wedge at
# awaiting-review forever, with no error anywhere to explain it.
REVIEW_WORKFLOW="$(cd "$(dirname "$0")/../.." && pwd)/.github/workflows/claude-code-review.yml"
job_keys="$(awk '$0 == "  claude-review:" {j = 1; next}
                 j && /^  [^[:space:]#]/ {exit}
                 j && /^    [^[:space:]#]/ {sub(/:.*/, "", $1); print $1}' \
            "$REVIEW_WORKFLOW" 2>/dev/null || true)"

check "the claude-review job key still exists" "yes" \
  "$(grep -qx '  claude-review:' "$REVIEW_WORKFLOW" 2>/dev/null && echo yes || echo no)"
check "the claude-review job declares no name: override" "" \
  "$(printf '%s\n' "$job_keys" | grep -x name || true)"

# --- summary ---------------------------------------------------------------
echo
echo "pr-ready tests: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
