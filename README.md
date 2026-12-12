# Adepthood

Adepthood is a React Native + FastAPI app whose floor is a **journal-first
personal knowledge base**. Your writing becomes a private corpus that can
reflect your own words back to you in the language of the **APTITUDE** program
and the Archetypal Wavelength. Around that floor sit optional, self-chosen
**depths** — habit scaffolding, a practice ramp, the Course reading, and the
Digital Sangha. Nothing is mandatory and there is no gamified pressure: **you
choose your depth**, and deeper rings are offered only as declinable
invitations. Some readings follow a schedule.

One program calendar paces whichever depths are turned on: eight stages of
three weeks followed by two of six, for a 36-week cycle that can begin again.
The Map reads as a wheel of wholeness, not a ladder to climb.

The product thesis ("Graduated Engagement") lives in
[`NORTH-STAR.md`](./NORTH-STAR.md). It is a vision document: it describes where
the product is headed, and not everything in it is built. The implemented
"Candle & Ink" design system is documented in
[`frontend/src/design/DESIGN.md`](./frontend/src/design/DESIGN.md). Root
[`DESIGN.md`](./DESIGN.md) is an external inspiration reference, not the
app's own design system.

## Features

### The floor — always on

- **Journal** — The home tab. Write in a live Markdown editor, or photograph a
  handwritten or printed page and have it transcribed into a draft entry.
  Lift quotes from your entries or from Course chapters into a
  promoted-quotes collection.
- **Get Resonance** — On request, anchored margin notes reflect your own past
  writing back to you; expanded notes collect on a Voice drafts shelf.
  Resonance draws on a monthly free allowance, purchased credits, or a
  provider key you supply in Settings.
- **Check-it-off suggestions** — Writing about a habit or practice you did
  surfaces a one-tap, declinable suggestion to log it.
- **Reflections** — As each layer of the program calendar closes, the journal
  offers a review that gathers what you wrote during it.
- **Prompts** — A tab collecting what is waiting for you: reflection prompts
  and notices.
- **Bring in what you've written** — Import existing documents into your corpus
  so reflections read from everything you have written, not only what you typed
  in the app.
- **Map** — A wheel of wholeness across the stages and Aspects, showing which
  are full and which are thin, plus your progress through the program.

### Optional depths — turn any on or off under Settings → Choose your depths

- **Habits** — Cumulative habits with energy scaffolding, streaks, and tiered
  goals, so the stack never overwhelms.
- **Practice** — A catalog of stage practices and your own custom ones, an
  immersive session player with timed cues and bells, and share links for
  passing a custom practice to another user.
- **Course** — The teachings in a native Markdown reader, released chapter by
  chapter at the stage cadence, with read tracking.
- **Digital Sangha** — A Settings link to the community's Discord, shown only
  when an invite is configured and the Sangha ring is on.

### Also in the app

- **The Return** — A declinable five-week Metta arc, offered once the Blue stage
  has been passed, which can be paused, resumed, or left at any time.
- **Your data** — Export everything as JSON or your journal as Markdown, decide
  which sources may enter your corpus, and delete your account. See
  [`docs/your-data.md`](./docs/your-data.md).
- **Private vault** — Activate a managed Creek vault for your corpus, see its
  pipeline and Praxis pages, and authorize external agents to it over OAuth.
- **Sign-in** — Email and password, Google, and Sign in with Apple. Every new
  account requires a Gumroad-verified APTITUDE license.
- **Feedback** — Send feedback from any tab.

## Tech stack

- **Frontend:** [React Native](https://reactnative.dev/) with
  [Expo](https://expo.dev/) — TypeScript, Zustand, React Navigation. Runs on
  iOS, Android, and the web.
- **Backend:** [FastAPI](https://fastapi.tiangolo.com/) on PostgreSQL —
  async SQLModel, Alembic migrations.
- **Deployment:** Railway; see [`DEPLOYMENT.md`](./DEPLOYMENT.md) and
  [`RECOVERY-RUNBOOK.md`](./RECOVERY-RUNBOOK.md).

## Repository structure

```text
.
├── backend/           # FastAPI service (src/routers, src/models, src/domain, ...)
├── frontend/          # React Native + Expo client (design system in src/design/)
├── docs/              # ADRs, curriculum and content guides, privacy, ops, QA
├── prompts/           # Specification documents, roadmap issues, scan prompts
├── scripts/           # Quality gates and development helpers (see scripts/README.md)
├── Makefile           # Course-content vendoring shortcuts
├── AGENTS.md          # Development philosophy for collaborators
├── CLAUDE.md          # Project configuration, commands, and quality thresholds
├── NORTH-STAR.md      # Product thesis — "Graduated Engagement"
├── DEPLOYMENT.md      # Deploying to Railway
└── DESIGN.md          # External inspiration reference
```

## 🚀 Getting Started

### Prerequisites

- Node.js — the version in [`frontend/.nvmrc`](./frontend/.nvmrc)
- Python 3.11 or newer
- PostgreSQL, running with the configured development database

### One-step setup

```bash
bash scripts/dev-setup.sh
```

The script creates `.venv`, installs the backend requirements, upgrades the
configured PostgreSQL database to the Alembic head, installs the frontend
dependencies, and installs the git hooks. PostgreSQL must be running and
`DATABASE_URL` must point at the local database (otherwise the backend default
is used).

The API refuses traffic until the database's `alembic_version` matches the
checked-out migration graph. If startup says the schema is behind — for example
after pulling commits that add migrations — upgrade it and restart:

```bash
cd backend
alembic upgrade head
```

### Frontend

```bash
cd frontend
npm ci
npm start
```

To run the web build, pass a port the backend's CORS allowlist accepts:

```bash
npm run web -- --port 8080
```

`DEV_ORIGINS` in `backend/src/main.py` allows ports 3000 and 8080, each under
both `http://localhost:<port>` and `http://127.0.0.1:<port>`. Expo's default
web port is not on that list, so a bare `npm run web` is CORS-blocked — and the
browser reports that to the app as an unreachable server rather than naming the
real cause. Adding a port means adding both spellings;
`backend/tests/test_cors.py` fails if only one is listed.

Client configuration (`EXPO_PUBLIC_*` variables) is documented in
[`frontend/README.md`](./frontend/README.md).

### Backend

```bash
source .venv/bin/activate
cd backend
PYTHONPATH=src uvicorn main:app --reload
```

### A local account

Every account-creation path — password signup and both social sign-ins —
requires a Gumroad-verified APTITUDE license, so a fresh local database has no
way in. Seed one account instead:

```bash
cd backend
PYTHONPATH=src python -m scripts.create_dev_account --email dev@example.com
```

It creates the user, grants it course access as a comp with no sale link (so it
stays distinguishable from a real purchase), and prints a generated password;
pass `--password` to choose your own. The address is normalised and validated
exactly as the login route does it, so an address the API would reject — such
as reserved names like `dev@localhost.test` — is refused rather than stored.

The command refuses to run unless the machine proves it is local: `ENV` must be
`development`, `DATABASE_URL` must resolve to loopback (or a SQLite file), no
`GUMROAD_API_TOKEN` or `GUMROAD_WEBHOOK_SECRET` may be set, and no
platform-injected `RAILWAY_*` variable may be present. A refusal writes nothing.

To exercise the Gumroad integration (license verification and the sale
webhook), set the `GUMROAD_*` variables described in
[`backend/.env.example`](./backend/.env.example); the
[Gumroad API docs](https://gumroad.com/api) explain how to obtain a seller
token.

## Quality gates

Each side has one entry point that runs lint, formatting, type checks,
security scans, complexity, and tests:

```bash
source .venv/bin/activate
./scripts/backend/check-all.sh
./scripts/frontend/check-all.sh
```

Git hooks installed by `pre-commit install` run the same gates on commit and
push. The thresholds and the full development workflow are in
[`CLAUDE.md`](./CLAUDE.md) and [`AGENTS.md`](./AGENTS.md); the individual gate
scripts are listed in [`scripts/README.md`](./scripts/README.md). Critical user
journeys are registered in
[`frontend/e2e/journeys.json`](./frontend/e2e/journeys.json) and exercised by the
end-to-end lane described in [`frontend/e2e/README.md`](./frontend/e2e/README.md).

## 🔒 Security scanning

Three DAST checks run against a running instance, all documented in
[`backend/scripts/dast/README.md`](./backend/scripts/dast/README.md):

| Check | When | Verdict |
| --- | --- | --- |
| Authorization matrix (`dast-authz`) | PRs touching `backend/` | fails |
| Contract fuzz (`dast-contract`) | PRs touching `backend/` | fails |
| OWASP ZAP deep scan (`dast-deep`) | nightly, on demand | advisory |

The nightly ZAP scan boots an ephemeral instance against Postgres, imports its
live `/openapi.json`, and attacks every published operation. Findings land in
the repository's **Security tab** as code-scanning alerts. It never blocks a
branch, but a harness failure — the instance not starting, ZAP writing no
report, or every request answered `401` — opens a tracking issue, because in
those states a clean result would mean nothing was scanned.

## Program background

APTITUDE is a 36-week developmental program informed by Ken Wilber's _Integral
Theory_ and Clare Graves' _Spiral Dynamics_. Each stage introduces habits,
practices, and readings that build stability, resilience, and alignment. The
curriculum and how the app sources its content are described in
[`docs/curriculum.md`](./docs/curriculum.md) and
[`docs/content.md`](./docs/content.md).

## Contributing

Pull requests are welcome. For significant changes, open an issue first to
discuss what you would like to add.

## License

MIT, as declared in [`frontend/package.json`](./frontend/package.json).

---

> "Hospice the old world, midwife the new."
