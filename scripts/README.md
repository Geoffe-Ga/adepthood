# scripts/

Quality-gate shell scripts ported from
[`adepthood-linters`](https://github.com/Geoffe-Ga/adepthood-linters). The
original scripts assume a flat repo; these have been adapted for the
`backend/` + `frontend/` monorepo layout.

## Layout

```
scripts/
├── backend/           # Python quality gates — runs against backend/
│   ├── check-all.sh   # Drift preflight, then lint + format + typecheck + security + complexity + tests
│   ├── deps.sh        # Fail when the venv drifts from the requirements pins
│   ├── fix-all.sh     # Auto-fix linting and formatting
│   ├── lint.sh        # ruff
│   ├── format.sh      # ruff format
│   ├── typecheck.sh   # mypy
│   ├── test.sh        # pytest, xdist-distributed (--unit / --integration / --e2e / --all;
│   │                  #   --coverage to report+gate, --coverage-data to collect only)
│   │                  #   Positional paths run just those, unsharded; one whole-suite
│   │                  #   run at a time per tree (exit 3 if another is in flight)
│   ├── coverage.sh    # pytest with the coverage gate; --report-only reports on existing data
│   ├── security.sh    # bandit + pip-audit
│   ├── complexity.sh  # radon + xenon; gates at xenon A grade and MI rank ≥ B
│   └── pr-status.sh   # gh CLI workflow monitor for PRs
├── frontend/          # TypeScript quality gates — runs against frontend/
│   ├── check-all.sh
│   ├── fix-all.sh
│   ├── lint.sh        # eslint
│   ├── format.sh      # prettier
│   ├── typecheck.sh   # tsc --noEmit
│   ├── test.sh        # jest
│   └── pr-status.sh
├── quality/           # Cross-cutting gate primitives
│   └── verified.sh    # Gate receipts: fingerprint / record / check that a green
│                      #   run still describes this tree (only exit 0 licenses reuse)
├── ci/                # CI helpers (see ci/README.md)
├── graph/             # Knowledge-graph build and update (see graph/README.md)
├── ralph/             # Autonomous development-loop tooling
├── dev-setup.sh       # Idempotent dev env bootstrap
├── setup-scan-labels.sh # Create the labels the maintenance pipeline relies on
└── pre-deploy-check.sh # Deployment readiness check
```

## Adaptations from source

- `PROJECT_ROOT` in each script is resolved to `backend/` or `frontend/`
  (not the repo root) so invocations like `ruff check .` operate on the
  correct subtree.
- The Python package name `adepthood_linters` has been replaced with
  `src` (Adepthood's actual backend package).
- Frontend and backend pairs are intentionally duplicated rather than
  unified so each subsection remains independently runnable and can
  evolve separately.

## Usage

```bash
source .venv/bin/activate                  # Python scripts need the venv
scripts/backend/check-all.sh --verbose     # Run every backend gate
scripts/backend/fix-all.sh                 # Auto-fix what can be fixed
scripts/frontend/check-all.sh              # Run every frontend gate
```

Thresholds for each gate are listed in [`../CLAUDE.md`](../CLAUDE.md).
