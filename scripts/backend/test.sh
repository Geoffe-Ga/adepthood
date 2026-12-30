#!/usr/bin/env bash
# scripts/test.sh - Run tests with Pytest
# Usage: ./scripts/test.sh [--unit|--integration|--e2e|--all] [--coverage]
#                          [--reuse-verified-unit] [--skip-unaffected-push]
#                          [--shard K/N]
#                          [--verbose] [--help] [PATH...]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../../backend" && pwd)"
# The lock is keyed per tree root, derived from this script's own location and
# never from `git rev-parse`, which inside a linked worktree names a different
# tree. Per tree is the point: the parallel worktree lanes contend over nothing,
# so only an agent racing itself inside one lane is refused.
TREE_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

readonly LOCK_DIR="$TREE_ROOT/.gate-state/locks"
readonly LOCK_FILE="$LOCK_DIR/backend-suite.lock"
# Stealing a lock from a dead holder is a read-decide-replace sequence, and
# nothing about a plain file makes those three steps one. `mkdir` is the
# portable atomic primitive: exactly one of two racing runs creates the
# directory, so the steal can be re-verified under it and the loser sees the
# winner's brand-new lock instead of deleting it.
readonly STEAL_MUTEX_DIR="$LOCK_DIR/backend-suite.steal"
readonly STEAL_MUTEX_HOLDER="$STEAL_MUTEX_DIR/holder"
# The mutex is held only long enough to re-read one small file, so a handful of
# short attempts is generous. A run that still cannot take it is contending
# with something that is not going to finish.
readonly STEAL_MUTEX_ATTEMPTS=5
readonly STEAL_MUTEX_RETRY_SECONDS=0.05

readonly TEST_FAILURE_EXIT_CODE=1
readonly USAGE_EXIT_CODE=2
# Distinct from a test failure on purpose: "your tests failed" and "this result
# would not have been trustworthy" call for opposite responses.
readonly REFUSED_EXIT_CODE=3
# Distinct again, and for the same reason: a missing pytest is a result we
# failed to obtain. This script used to answer `pytest: command not found` with
# "✗ Tests failed", which reports a red suite nobody ran.
readonly MISSING_RUNNER_EXIT_CODE=4
# pytest's own "no tests collected". Tolerated in exactly one place - the
# reused run's remainder pass, below - and a failure everywhere else.
readonly PYTEST_NO_TESTS_COLLECTED_EXIT_CODE=5

# The whole-tree receipt check-all.sh banks after a fully green run, and the one
# exit code from the receipt primitive that licenses reusing it. "Not verified"
# (1) and "cannot evaluate" (2) both mean: run everything.
readonly VERIFIED_SCRIPT="$SCRIPT_DIR/../quality/verified.sh"
readonly UNIT_RECEIPT_GATE="backend-suite"
readonly RECEIPT_HIT_EXIT_CODE=0
# The complement of check-all's unit selection ("not integration and not e2e").
# Together with the Postgres pass over tests/integration, it is everything the
# full SQLite pass would have run that the receipt does not already prove.
readonly REMAINDER_MARKER_EXPRESSION="integration or e2e"

# The only paths a push may be made of for --skip-unaffected-push to skip the
# suite: an allowlist, so anything new or unforeseen runs it. Backend CI does not
# start for these either (test_pre_push_receipt_reuse.py holds the two together).
readonly UNAFFECTING_PATH_PREFIXES=("frontend/src/" "frontend/e2e/")
readonly MAIN_BRANCH="main"

TEST_TYPE="unit"
COVERAGE=false
COVERAGE_DATA=false
REUSE_VERIFIED_UNIT=false
REUSING_UNIT_VERDICT=false
SKIP_UNAFFECTED_PUSH=false
SHARD=""
VERBOSE=false
TARGETS=()
LOCK_HELD=false
STEAL_MUTEX_HELD=false

# Whole-suite runs are distributed across cores with pytest-xdist: 16,300 tests
# under coverage in about 10 minutes on a 4-core box (December 2026).
# ``--dist loadfile`` keeps every test in a file on one worker, which is what
# the module-scoped async DB fixtures in backend/conftest.py assume.
# Overridable so a constrained runner can pin a smaller number.
PYTEST_WORKERS="${PYTEST_WORKERS:-auto}"

# Parse command line arguments
while [[ $# -gt 0 ]]; do
    case $1 in
        --unit)
            TEST_TYPE="unit"
            shift
            ;;
        --integration)
            TEST_TYPE="integration"
            shift
            ;;
        --e2e)
            TEST_TYPE="e2e"
            shift
            ;;
        --all)
            TEST_TYPE="all"
            shift
            ;;
        --coverage)
            COVERAGE=true
            shift
            ;;
        --coverage-data)
            COVERAGE_DATA=true
            shift
            ;;
        --reuse-verified-unit)
            REUSE_VERIFIED_UNIT=true
            shift
            ;;
        --skip-unaffected-push)
            SKIP_UNAFFECTED_PUSH=true
            shift
            ;;
        --shard)
            SHARD="${2:-}"
            if ! [[ "$SHARD" =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]] \
                || [ "${BASH_REMATCH[1]}" -gt "${BASH_REMATCH[2]}" ]; then
                echo "Error: --shard needs K/N with 1 <= K <= N, got: '$SHARD'" >&2
                exit "$USAGE_EXIT_CODE"
            fi
            shift 2
            ;;
        --verbose)
            VERBOSE=true
            shift
            ;;
        --help)
            cat << EOF
Usage: $(basename "$0") [OPTIONS]

Run tests using Pytest.

With no positional argument the whole suite runs, distributed across cores and
filtered by marker. Positional paths (relative to backend/, node ids included)
run exactly those paths instead: unsharded, unfiltered, and without taking the
whole-suite lock.

Only one whole-suite run at a time is allowed per tree. Two of them share the
coverage data file, the fixture databases and the cores that -n auto sized for
one process, so a result observed while another is in flight is unproven until
it is re-run alone.

OPTIONS:
    --unit          Run unit tests only (default)
    --integration   Run integration tests only
    --e2e           Run end-to-end tests only
    --all           Run all test types in separate SQLite/Postgres processes
    --coverage      Generate coverage report (term + html + xml) and enforce
                    the 90% threshold here
    --coverage-data Collect coverage data only - no report, no threshold. For
                    callers that report and gate separately (check-all.sh runs
                    the suite once under this flag, then coverage.sh
                    --report-only applies the threshold to the data on disk).
    --reuse-verified-unit
                    Only with --all --coverage (the pre-push hook). When a
                    fresh check-all receipt (verified.sh gate backend-suite)
                    describes this exact tree, the working tree has no staged,
                    unstaged or untracked changes, and the pushed sha (if
                    pre-commit exported PRE_COMMIT_TO_REF) is HEAD, skip the
                    unit selection and the coverage threshold check-all already
                    proved, and run only the remainder: integration/e2e-marked
                    tests outside tests/integration, then tests/integration.
                    Anything else runs the full --all --coverage suite.
    --skip-unaffected-push
                    Only with --all --coverage (the pre-push hook). Run nothing
                    when every file the pushed branch itself changes, compared
                    with where it left the remote's main, is under
                    frontend/src/ or frontend/e2e/. Anything else, including
                    not being able to tell, runs the suite.
    --shard K/N     Only with --all --coverage-data (Backend CI). Run the Kth of
                    N slices of the test files, so N machines run the whole
                    suite between them. The caller combines their coverage data
                    and applies the threshold (coverage.sh --report-only).
    --verbose       Show detailed output
    --help          Display this help message

ENVIRONMENT:
    PYTEST_WORKERS  xdist worker count for whole-suite runs (default: auto)

EXIT CODES:
    0               All tests passed
    1               Test failures
    2               Usage error
    3               Refused: another whole-suite run is in flight in this tree
    4               pytest is not installed, so no result was obtained

EXAMPLES:
    $(basename "$0")                     # Run unit tests
    $(basename "$0") --all               # Run all tests
    $(basename "$0") --unit --coverage   # Unit tests with coverage
    $(basename "$0") tests/test_x.py     # Run one file, unsharded
    $(basename "$0") tests/test_x.py::test_y  # Run one test
EOF
            exit 0
            ;;
        -*)
            # A mistyped option must not fall through to the positional list,
            # where pytest would take it for a file name and report a
            # collection error nobody can read.
            echo "Error: Unknown option: $1" >&2
            exit "$USAGE_EXIT_CODE"
            ;;
        *)
            TARGETS+=("$1")
            shift
            ;;
    esac
done

lock_holder() {
    [ -f "$LOCK_FILE" ] || return 0
    head -n 1 "$LOCK_FILE" 2> /dev/null | tr -d '[:space:]'
}

holder_is_live() {
    local holder=$1
    case "$holder" in
        "" | *[!0-9]*) return 1 ;;
        *) kill -0 "$holder" 2> /dev/null ;;
    esac
}

refuse_contended_run() {
    local holder=$1
    echo "Refusing to run: whole-suite run PID $holder is already in flight in this tree." >&2
    echo "Two of them share the coverage data file, the fixture databases and the cores" >&2
    echo "that -n auto sized for one process, so whatever either prints is unproven until" >&2
    echo "it is re-run alone. Wait for PID $holder, or kill it." >&2
    echo "Lock: $LOCK_FILE" >&2
    exit "$REFUSED_EXIT_CODE"
}

take_lock_file() {
    # `set -o noclobber` makes create-and-write a single atomic step, so two
    # runs racing here cannot both come away believing they own the suite.
    if (
        set -o noclobber
        printf '%s\n' "$$" > "$LOCK_FILE"
    ) 2> /dev/null; then
        LOCK_HELD=true
        return 0
    fi
    return 1
}

steal_mutex_holder() {
    [ -f "$STEAL_MUTEX_HOLDER" ] || return 0
    head -n 1 "$STEAL_MUTEX_HOLDER" 2> /dev/null | tr -d '[:space:]'
}

take_steal_mutex() {
    local attempt=0
    while [ "$attempt" -lt "$STEAL_MUTEX_ATTEMPTS" ]; do
        if mkdir "$STEAL_MUTEX_DIR" 2> /dev/null; then
            STEAL_MUTEX_HELD=true
            printf '%s\n' "$$" > "$STEAL_MUTEX_HOLDER"
            return 0
        fi
        # The pause comes first so a holder that has only just created the
        # directory has had its moment to name itself. What is still unnamed,
        # or named after a process that no longer exists, is residue from a run
        # that was killed - and leaving it in place would wedge every future
        # steal exactly as the stale lock it guards would.
        sleep "$STEAL_MUTEX_RETRY_SECONDS"
        if ! holder_is_live "$(steal_mutex_holder)"; then
            rm -rf "$STEAL_MUTEX_DIR"
        fi
        attempt=$((attempt + 1))
    done
    return 1
}

release_steal_mutex() {
    # Released on every path out, and by ownership rather than by path, for the
    # same reason the suite lock is.
    [ "$STEAL_MUTEX_HELD" = true ] || return 0
    STEAL_MUTEX_HELD=false
    if [ "$(steal_mutex_holder)" = "$$" ]; then
        rm -rf "$STEAL_MUTEX_DIR"
    fi
}

steal_stale_lock() {
    # A lock naming a process that no longer exists is the residue of a run
    # killed mid-suite. Obeying it would wedge the tree until somebody deleted
    # a file they have never heard of, and the step after that is a bypass.
    #
    # The steal is a compare-and-swap, not a removal: two runs that read the
    # same dead PID both conclude they may steal, and without the mutex the
    # second deletes the first's brand-new lock on the strength of a decision
    # about a file that no longer exists. Both then run pytest against one
    # coverage data file, one set of fixture databases, and cores that
    # `-n auto` handed out twice.
    local observed=$1
    take_steal_mutex || return 1
    # The lock is removed only while it still names the dead holder this run
    # judged. If it names anyone else the world moved under that decision, and
    # take_lock_file is the honest way to ask again: it succeeds when the lock
    # was simply released in the meantime, and fails - leaving the new owner's
    # file untouched - when somebody else got there first.
    if [ "$(lock_holder)" = "$observed" ]; then
        rm -f "$LOCK_FILE"
    fi
    take_lock_file || true
    release_steal_mutex
    [ "$LOCK_HELD" = true ]
}

acquire_suite_lock() {
    mkdir -p "$LOCK_DIR"
    take_lock_file && return 0
    local holder
    holder="$(lock_holder)"
    if holder_is_live "$holder"; then
        refuse_contended_run "$holder"
    fi
    steal_stale_lock "$holder" && return 0
    refuse_contended_run "$(lock_holder)"
}

release_suite_lock() {
    # Release by ownership, never by path: if this run overran and another
    # stole the lock, deleting the file would strip the new owner's protection
    # and let a third run start against a suite already in flight.
    [ "$LOCK_HELD" = true ] || return 0
    if [ "$(lock_holder)" = "$$" ]; then
        rm -f "$LOCK_FILE"
    fi
}

release_held_locks() {
    release_steal_mutex
    release_suite_lock
}

warn_if_suite_lock_is_held() {
    # A targeted run neither takes nor waits for the lock, but the machine
    # really is busy, so a surprising result deserves a reason.
    local holder
    holder="$(lock_holder)"
    if holder_is_live "$holder"; then
        echo "Note: whole-suite run PID $holder is in flight here; a contended result may mislead." >&2
    fi
}

unit_verdict_is_reusable() {
    # Reuse is licensed only by evidence about the commit being pushed. Each
    # refusal says why on stdout and falls back to the full run: an unusable
    # receipt is never a test failure, and never permission to skip.
    local detail="" receipt_status=0
    detail="$("$VERIFIED_SCRIPT" check "$UNIT_RECEIPT_GATE" 2> /dev/null)" || receipt_status=$?
    if [ "$receipt_status" -ne "$RECEIPT_HIT_EXIT_CODE" ]; then
        echo "No fresh check-all receipt describes this tree (verified.sh exited $receipt_status);"
        echo "running the whole suite."
        return 1
    fi

    # The receipt describes the working tree; a push describes a commit. They
    # are the same tree only when nothing is staged, unstaged or untracked.
    local changes="" status_exit=0
    changes="$(git -C "$TREE_ROOT" status --porcelain --untracked-files=all 2> /dev/null)" \
        || status_exit=$?
    if [ "$status_exit" -ne 0 ]; then
        echo "git status failed (exit $status_exit), so the tree cannot be compared with HEAD;"
        echo "running the whole suite."
        return 1
    fi
    if [ -n "$changes" ]; then
        echo "The working tree differs from HEAD, so the receipt does not describe the"
        echo "commit being pushed; running the whole suite."
        return 1
    fi

    # pre-commit exports the pushed sha. Pushing anything other than HEAD
    # pushes a tree the receipt says nothing about.
    if [ -n "${PRE_COMMIT_TO_REF:-}" ]; then
        local head="" pushed=""
        if ! head="$(git -C "$TREE_ROOT" rev-parse --verify --quiet 'HEAD^{commit}')" \
            || ! pushed="$(git -C "$TREE_ROOT" rev-parse --verify --quiet \
                "${PRE_COMMIT_TO_REF}^{commit}")" \
            || [ "$head" != "$pushed" ]; then
            echo "The pushed commit ($PRE_COMMIT_TO_REF) is not HEAD, so the receipt does not"
            echo "describe it; running the whole suite."
            return 1
        fi
    fi

    echo "Reusing the verified unit suite and coverage threshold from check-all ($detail)."
    echo "check-all ran the unit selection under coverage and enforced 90% on it, against"
    echo "this exact tree; more tests can only raise coverage, so the threshold carries."
    echo "Still running the remainder it never ran: integration/e2e-marked tests outside"
    echo "tests/integration, then tests/integration."
    return 0
}

path_cannot_affect_suite() {
    local path=$1 prefix
    for prefix in "${UNAFFECTING_PATH_PREFIXES[@]}"; do
        case "$path" in
            "$prefix"*) return 0 ;;
            *) ;;
        esac
    done
    return 1
}

push_cannot_affect_suite() {
    # pre-commit selects hooks from every file between the branch's last pushed
    # commit and the new one. After main is merged in, that range holds main's
    # backend files, so a screen-only branch used to run this whole suite against
    # a backend byte-identical to main's. What the branch adds to main is the
    # honest question, and the merge base answers it.
    #
    # A stale remote-tracking main only moves the merge base back, which lists
    # more files, never fewer. Every refusal returns 1: run the suite.
    [ -n "${PRE_COMMIT_TO_REF:-}" ] || return 1
    local main_ref="refs/remotes/${PRE_COMMIT_REMOTE_NAME:-origin}/$MAIN_BRANCH"
    local base="" changed="" path
    if ! base="$(git -C "$TREE_ROOT" merge-base "$main_ref" "$PRE_COMMIT_TO_REF" 2> /dev/null)"; then
        echo "Cannot tell where this branch left $main_ref; running the suite."
        return 1
    fi
    # --no-renames lists both sides of a move, so a file leaving backend/ counts.
    # A path git has to quote starts with a quote mark and so matches no prefix.
    if ! changed="$(git -C "$TREE_ROOT" diff --name-only --no-renames \
        "$base" "$PRE_COMMIT_TO_REF" -- 2> /dev/null)"; then
        echo "Cannot list what this branch changes; running the suite."
        return 1
    fi
    while IFS= read -r path; do
        [ -n "$path" ] || continue
        path_cannot_affect_suite "$path" || return 1
    done <<< "$changed"
    echo "Skipping the backend suite: compared with $main_ref, this branch changes"
    echo "only files under ${UNAFFECTING_PATH_PREFIXES[*]}, so the backend is main's own."
    return 0
}

trap release_held_locks EXIT INT TERM

if { $REUSE_VERIFIED_UNIT || $SKIP_UNAFFECTED_PUSH; } \
    && { [ "$TEST_TYPE" != "all" ] || ! $COVERAGE || $COVERAGE_DATA || [ ${#TARGETS[@]} -gt 0 ]; }; then
    echo "Error: --reuse-verified-unit and --skip-unaffected-push apply only to the" >&2
    echo "whole-suite --all --coverage run, the one the pre-push hook makes." >&2
    exit "$USAGE_EXIT_CODE"
fi

if [ ${#TARGETS[@]} -gt 0 ] && { $COVERAGE || $COVERAGE_DATA; }; then
    echo "Error: coverage cannot be combined with a positional path." >&2
    echo "A partial run measures a fraction of the codebase against a whole-repo" >&2
    echo "threshold, so it fails for a reason that has nothing to do with the test being" >&2
    echo "written. Run the named path without coverage, or the whole suite with it." >&2
    exit "$USAGE_EXIT_CODE"
fi

if [ -n "$SHARD" ] \
    && { [ "$TEST_TYPE" != "all" ] || ! $COVERAGE_DATA || $COVERAGE || [ ${#TARGETS[@]} -gt 0 ]; }; then
    echo "Error: --shard applies only to the whole-suite --all --coverage-data run." >&2
    echo "A slice measures a slice of the coverage, so no threshold can apply to it." >&2
    exit "$USAGE_EXIT_CODE"
fi

if $SKIP_UNAFFECTED_PUSH && push_cannot_affect_suite; then
    exit 0
fi

cd "$PROJECT_ROOT"

# Set verbosity
if $VERBOSE; then
    set -x
fi

select_shard_files() {
    # Every Nth file of the sorted list, so each file is in exactly one slice and
    # a new one lands in a slice without anybody assigning it. Whole files, never
    # tests: --dist loadfile keeps a file's module-scoped fixtures together.
    local index=${SHARD%/*} count=${SHARD#*/} position=0 file
    PYTEST_TARGETS=()
    while IFS= read -r file; do
        if [ $((position % count + 1)) -eq "$index" ]; then
            PYTEST_TARGETS+=("$file")
        fi
        position=$((position + 1))
    done < <(find tests \( -name 'test_*.py' -o -name '*_test.py' \) \
        -not -path 'tests/integration/*' | LC_ALL=C sort)
    if [ ${#PYTEST_TARGETS[@]} -eq 0 ]; then
        echo "Error: slice $SHARD holds no test files; use fewer slices." >&2
        exit "$USAGE_EXIT_CODE"
    fi
    echo "Slice $SHARD: ${#PYTEST_TARGETS[@]} of $position test files"
}

# Build pytest arguments. A targeted run inherits none of the whole-suite argv:
# xdist would shard one file across workers whose module-scoped database
# fixtures assume a single worker per file, the marker expression would silently
# drop a test named explicitly, and appending tests/ would quietly restore the
# full run the caller was avoiding.
PYTEST_ARGS=(-v)

if [ ${#TARGETS[@]} -gt 0 ]; then
    echo "=== Running Targeted Tests ==="
    warn_if_suite_lock_is_held
    PYTEST_TARGETS=("${TARGETS[@]}")
else
    acquire_suite_lock
    PYTEST_TARGETS=("tests/")
    PYTEST_ARGS+=(-n "$PYTEST_WORKERS" --dist loadfile)
    case "$TEST_TYPE" in
        unit)
            echo "=== Running Unit Tests ==="
            PYTEST_ARGS+=(-m "not integration and not e2e")
            ;;
        integration)
            echo "=== Running Integration Tests ==="
            PYTEST_ARGS+=(-m "integration")
            ;;
        e2e)
            echo "=== Running End-to-End Tests ==="
            PYTEST_ARGS+=(-m "e2e")
            ;;
        all)
            echo "=== Running All Tests ==="
            SQLITE_ARGS=("${PYTEST_ARGS[@]}" --ignore=tests/integration)
            ;;
    esac
    if [ -n "$SHARD" ]; then
        select_shard_files
    fi
    # Decided under the lock, so no check-all in this tree is mid-run while the
    # receipt is read.
    if $REUSE_VERIFIED_UNIT && unit_verdict_is_reusable; then
        REUSING_UNIT_VERDICT=true
        # The threshold is already proven; applying it to a partial run would
        # fail for a reason unrelated to the code under test.
        COVERAGE=false
        SQLITE_ARGS+=(-m "$REMAINDER_MARKER_EXPRESSION")
    fi
fi

# Add coverage if requested.
#
# Both modes pass a bare ``--cov`` so the measured set comes from the single
# declaration in [tool.coverage.run] source (= {src, scripts}) rather than
# being restated here. Naming a source explicitly (``--cov=src``) would
# OVERRIDE that config and silently drop scripts/ from the measurement that
# backend-ci.yml's branch-coverage step asserts over {src, scripts}.
if $COVERAGE; then
    echo "Coverage enabled"
    PYTEST_ARGS+=(
        --cov
        --cov-branch
        --cov-report=term-missing
        --cov-report=html
        --cov-report=xml
        --cov-fail-under=90
    )
elif $COVERAGE_DATA; then
    # Data only: ``--cov-report=`` disables every report, and no threshold is
    # applied, because the caller gates on the data afterwards. Reporting here
    # too would render the same numbers twice per check-all run.
    echo "Coverage data collection enabled (no report, no threshold)"
    PYTEST_ARGS+=(
        --cov
        --cov-branch
        --cov-report=
    )
fi

# An absent runner is not a red suite. Without this check the line below
# answers `pytest: command not found` with "✗ Tests failed", which is a verdict
# on code that was never executed -- the same defect the pre-commit entry above
# it had, and the same shape complexity.sh:80-88 guards against.
if ! command -v pytest &> /dev/null; then
    echo "Error: pytest is not installed, so the tests cannot be run" >&2
    echo "Install with: pip install -r backend/requirements-dev.txt" >&2
    exit "$MISSING_RUNNER_EXIT_CODE"
fi

run_pytest() {
    if $VERBOSE; then
        echo "Running pytest with args: $*"
    fi
    pytest "$@" || {
        echo "✗ Tests failed" >&2
        exit "$TEST_FAILURE_EXIT_CODE"
    }
}

run_remainder_pytest() {
    # The reused run's SQLite pass. Its marker can legitimately select nothing,
    # and pytest reports that as exit 5; every other non-zero code is a failure.
    local status=0
    if $VERBOSE; then
        echo "Running pytest with args: $*"
    fi
    pytest "$@" || status=$?
    if [ "$status" -eq "$PYTEST_NO_TESTS_COLLECTED_EXIT_CODE" ]; then
        echo "No integration- or e2e-marked tests outside tests/integration; nothing to run there."
        return 0
    fi
    if [ "$status" -ne 0 ]; then
        echo "✗ Tests failed" >&2
        exit "$TEST_FAILURE_EXIT_CODE"
    fi
}

if [ "$TEST_TYPE" = "all" ] && [ ${#TARGETS[@]} -eq 0 ] && $REUSING_UNIT_VERDICT; then
    run_remainder_pytest "${SQLITE_ARGS[@]}" "${PYTEST_TARGETS[@]}"
    run_pytest "${PYTEST_ARGS[@]}" tests/integration
elif [ "$TEST_TYPE" = "all" ] && [ ${#TARGETS[@]} -eq 0 ]; then
    # SQLite fixtures rewrite process-global ARRAY metadata to JSON. Keep the
    # live Postgres package pristine, as CI does. Other integration-marked
    # HTTP tests use SQLite too, so the marker alone is not the boundary.
    # The same whole-suite lock protects both processes and their coverage data.
    if $COVERAGE || $COVERAGE_DATA; then
        # Collect first; only the combined result may report/enforce the grade.
        SQLITE_ARGS+=(--cov --cov-branch --cov-report= --cov-fail-under=0)
    fi
    run_pytest "${SQLITE_ARGS[@]}" "${PYTEST_TARGETS[@]}"

    # tests/integration stays one process, so it belongs to the first slice.
    if [ -n "$SHARD" ] && [ "${SHARD%/*}" -ne 1 ]; then
        echo "✓ Tests passed"
        exit 0
    fi

    POSTGRES_ARGS=("${PYTEST_ARGS[@]}")
    if $COVERAGE || $COVERAGE_DATA; then
        POSTGRES_ARGS+=(--cov-append)
    fi
    run_pytest "${POSTGRES_ARGS[@]}" tests/integration
else
    run_pytest "${PYTEST_ARGS[@]}" "${PYTEST_TARGETS[@]}"
fi

echo "✓ Tests passed"

exit 0
