# Deploying Adepthood on Railway (Web App)

This guide walks you through deploying Adepthood as a **web application** on
[Railway](https://railway.com). You will end up with two Railway services (API
+ frontend) and a managed PostgreSQL database, all inside one Railway project.

> **Mobile deployment** (Expo EAS for iOS/Android) is covered in a
> [separate section](#mobile-deployment-expo-eas) at the end of this doc.

---

## Architecture

```
                 ┌──────────────────────────────────────────────┐
                 │            Railway Project                    │
                 │                                              │
 Browser ──────▶│  Frontend Service          Backend Service    │
                 │  (nginx, static files)     (FastAPI, Docker) │
                 │        │                       │             │
                 │        │   fetch /api/*         │             │
                 │        └──────────────────────▶│             │
                 │                                 │             │
                 │                          ┌──────▼──────┐     │
                 │                          │  PostgreSQL  │     │
                 │                          │  (managed)   │     │
                 │                          └─────────────┘     │
                 └──────────────────────────────────────────────┘
```

**Frontend service** — Expo web build (`npx expo export --platform web`)
served by nginx. Produces a static `dist/` folder with HTML/JS/CSS.

**Backend service** — FastAPI running on Uvicorn inside Docker. Handles all
API requests, JWT auth, and database access.

**PostgreSQL** — Railway's managed PostgreSQL add-on. Connection string is
auto-injected as `DATABASE_URL`.

### Production origins

These are the origins the live deployment is actually served from. Every other
hostname in this guide is a placeholder or an example — this table is the only
place that states what is real, and the rest of the guide points here.

| Role | Origin | Verified |
|------|--------|----------|
| Web app | `https://app.aptitude.guru` | 2026-09-01 |
| API | `https://backend-production-3ccd.up.railway.app` | 2026-09-01 |

The API origin is Railway-generated rather than a custom domain, so it changes
if that service is deleted and recreated. Re-verify it, and update the date
above, whenever the backend service is rebuilt from scratch. It is also public
by construction: it ships to every browser as `EXPO_PUBLIC_API_BASE_URL` inside
the web bundle, so recording it here discloses nothing that `view-source` does
not already.

**Two checks that look like verification and are not.**

*DNS resolution proves nothing here.* Every name under `up.railway.app` answers,
because the zone is **wildcard** DNS — a hostname nobody has ever registered
resolves to a Railway edge address exactly like a live service does, and then
returns 404. A `dig` that comes back with an address is not evidence that a
service is attached to that name, and one that comes back empty is not evidence
that it is not.

*A 200 is not a health response.* The frontend's nginx falls back to
`index.html` for any path it does not recognise, so `GET
https://app.aptitude.guru/health` answers **200** with `Content-Type:
text/html` — the web app's HTML, from a service that has no health endpoint at
all. Only the API origin serves a real probe. Assert on the JSON body, never on
the status code alone:

```bash
curl -fsS https://backend-production-3ccd.up.railway.app/health
# {"status":"healthy","database":"connected","content_version":"<sha>"}
```

---

## Prerequisites

- A [Railway](https://railway.com) account (Hobby plan recommended — $5/mo,
  includes enough resources for a production web app)
- Railway CLI installed (optional but helpful):
  ```bash
  npm i -g @railway/cli
  railway login
  ```
- Your repo pushed to GitHub (Railway deploys from GitHub)

---

## Step 1: Create the Railway Project

1. Go to [railway.com/new](https://railway.com/new)
2. Click **"Empty Project"**
3. Name it `adepthood` (or whatever you prefer)

You'll add three things to this project: a PostgreSQL database, the backend
service, and the frontend service.

---

## Step 2: Add PostgreSQL

1. Inside your Railway project, click **"+ New"** → **"Database"** → **"PostgreSQL"**
2. That's it. Railway provisions the database and makes `DATABASE_URL`
   available to any service you link.

**Important:** Keep the PostgreSQL service in the same project. Railway
automatically injects `DATABASE_URL` as an environment variable into linked
services — you never need to copy/paste connection strings.

### No standing database console

There is no standing way to inspect the production database: nobody runs
`railway connect`, or copies a connection string out of the dashboard, as a
matter of routine. When a step genuinely needs a console, it goes through
[docs/ops/platform-access.md, Break-glass](docs/ops/platform-access.md#5-break-glass), with its reason recorded
first.

---

## Step 3: Deploy the Backend

### 3a. How it works

The backend deploys via the existing `backend/Dockerfile` and `railway.toml`:

- **`railway.toml`** tells Railway to use the Dockerfile at
  `backend/Dockerfile` and to health-check `/health`
- **`backend/Dockerfile`** is a multi-stage build: installs Python
  dependencies, copies source code, runs migrations (if Alembic is configured),
  and starts Uvicorn
- **On every deploy**, the container runs
  `alembic upgrade head` (if `alembic.ini` exists) then starts the server

### 3b. Create the backend service

1. In your Railway project, click **"+ New"** → **"GitHub Repo"**
2. Select your `adepthood` repository
3. Railway detects `railway.toml` and uses it automatically
4. The service name will default to your repo name — rename it to
   **`backend`** for clarity

> **Root directory:** Since `railway.toml` already points to
> `backend/Dockerfile`, you do **not** need to set a custom root directory.
> Railway reads `railway.toml` from the repo root.

> **From January 1, 2027** Railway no longer reads `railway.toml`. The same
> settings are saved on each service in Railway and written down in
> `.railway/railway.ts`, which changes nothing until someone runs
> `railway config apply`. A new service needs them set by hand.

### 3c. Link PostgreSQL to the backend

1. Click on the **backend** service → **Variables**
2. Click **"+ Add Variable"** → **"Add Reference"** → select the PostgreSQL
   service
3. This injects `DATABASE_URL` (among others) into the backend automatically

### 3d. Set environment variables

In the backend service's **Variables** tab, add:

| Variable | Value | Required? |
|----------|-------|-----------|
| `ENV` | `production` | Yes |
| `SECRET_KEY` | *(see below)* | Yes |
| `JOURNAL_ENCRYPTION_KEYS` | *(see below)* | Yes — the backend refuses to boot in production without it (production meaning `ENV=production` *or* Railway's `RAILWAY_ENVIRONMENT_NAME=production`) |
| `PROD_DOMAIN` | `https://app.yourdomain.example` | Yes |
| `BOTMASON_PROVIDER` | `stub` | Yes (reported in the boot log only. AI features are available to writers' own keys only: every app-provider request without one is refused `402 llm_key_required`, credits included, whatever this names — ADR 0009 phase (a); see the variable reference) |
| `LLM_API_KEY` | *(leave unset)* | No — not read since ADR 0009 phase (a) (#3067); the boot log warns `llm_api_key_unused` while one is set |
| `LLM_MODEL` | *(model name)* | No (sensible defaults built in) |
| `WEB_CONCURRENCY` | `2` | No (default: 2). Rate-limit state is per worker process, so every limit -- the ambient floor, burst floors, the per-client ceiling and each declared route limit -- is effectively `WEB_CONCURRENCY` x its stated budget per deployment |
| `TRUSTED_PROXY_CIDRS` | *(Railway's ingress range)* | Recommended — without it every client shares one rate-limit bucket and https redirects break; the per-client 600/minute ceiling then becomes a site-wide 600/minute across the whole API |
| `GOOGLE_OAUTH_CLIENT_IDS` | *(comma-separated Google client IDs)* | Only for Google sign-in — unset means every Google token is rejected |
| `APPLE_OAUTH_CLIENT_IDS` | *(the iOS bundle identifier)* | Only for Apple sign-in — unset means every Apple token is rejected |
| `CLERK_ISSUER_URL` | *(the Workshop account's Clerk issuer)* | No — unset means no Workshop session is accepted and nothing changes for anyone. See the reference table below |
| `CLERK_PERMITTED_ORIGINS` | *(this deployment's web origin)* | With `CLERK_ISSUER_URL`, for the web app — unset means no browser's Workshop session is accepted |
| `CLERK_OAUTH_CLIENT_ID` | *(the client ID of Adepthood's OAuth application in Clerk)* | With `CLERK_ISSUER_URL`, to let people link from Settings and sign in with a linked account — unset means neither is offered |
| `WORKSHOP_ASSERTION_ISSUER_URL` | `https://auth.geoffe-gallinger.com` | With `CLERK_ISSUER_URL`, to let Habit Goblin show the habits of people who allow it — unset means Settings offers no switch and `/agents/habits/*` answers 404. See the reference table below |
| `OAUTH_ISSUER_URL` | `https://api.yourdomain.example` | Yes, for vault agents — the public https origin of this API, with no trailing slash. It is the `iss` of every agent token and the issuer in `/.well-known/oauth-authorization-server`, and is read from configuration, never from the request's Host header. Unset in production means the agent OAuth endpoints answer 503 |
| `OAUTH_SIGNING_KEYS` | *(see below)* | Yes, for vault agents — ES256 (P-256) PEM private keys, newest first; the first signs and all are published at `/.well-known/jwks.json`. Unset in production means the token endpoint and the key set answer 503 and nothing is signed |
| `HABIT_GOBLIN_URL` | `https://habit-goblin.yourdomain.example` | Yes, for authoritative Habit controls — the independently deployed Habit Goblin base URL. Unset leaves the adapter off and Habit routes answer 503 |
| `HABIT_GOBLIN_TOKEN_SECRET` | *(generate a shared random secret)* | With `HABIT_GOBLIN_URL` — at least 16 bytes; shared only with Habit Goblin and used to sign short-lived owner tokens |
| `HABIT_GOBLIN_TOKEN_ISSUER` | `habit-goblin` | No — must match Habit Goblin's configured token issuer |
| `HABIT_GOBLIN_TOKEN_AUDIENCE` | `habit-goblin` | No — must match Habit Goblin's configured token audience |

**Generate a SECRET_KEY:**
```bash
python -c "import secrets; print(secrets.token_urlsafe(32))"
```
Copy the output and paste it as the `SECRET_KEY` value. This is used to sign
JWT tokens — keep it secret, keep it safe.

**Generate a JOURNAL_ENCRYPTION_KEYS value:**
```bash
python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
```
This encrypts journal entry text at rest. A production boot without it **fails**
— see [Journal Encryption at Rest](#journal-encryption-at-rest) below for what
that protects and how rotation works.

**Generate an OAUTH_SIGNING_KEYS value:**
```bash
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256
```
The value is a list of unencrypted PEM P-256 private keys (PKCS#8 or SEC1),
**newest first**, separated by commas or newlines; a one-line platform value
may write the PEM's newlines as `\n`. The first key signs vault-agent access
tokens; every key is published at `/.well-known/jwks.json`, where each vault
fetches it. Rotate by prepending a new key (see
[Rotate the agent signing key (90 days)](#rotate-the-agent-signing-key-90-days)).
Never log, paste or commit a value. Once set with `OAUTH_ISSUER_URL`, both
`/.well-known/oauth-authorization-server` and `/.well-known/jwks.json` should
answer 200.

**About PROD_DOMAIN:**
This controls CORS (which origins can call your API). Set it to the URL where
your frontend will live. Comma-separated if you have multiple:
```
https://app.aptitude.guru
```
All entries **must** use `https://`. The backend will refuse to start if they
don't — this is intentional. **Every** live frontend origin must be listed: a
missing one makes the browser block all responses and the app falsely report
"offline" (#765).

> You can come back and update `PROD_DOMAIN` after you deploy the frontend and
> know its URL. The backend will need a redeploy to pick up the change.

**Variables you should NOT set manually:**
- `DATABASE_URL` — auto-injected by Railway from the linked PostgreSQL
- `PORT` — auto-injected by Railway
- `RAILWAY_*` — auto-injected by Railway

#### Rotate the agent signing key (90 days)

Rotate `OAUTH_SIGNING_KEYS` every 90 days (owner decision R3-3,
`prompts/claude-comms/2026-10-27-release-decisions.md`). The key stays a
platform variable.

1. Generate a new key with the `openssl genpkey` command above.
2. **Prepend** it to `OAUTH_SIGNING_KEYS`, keeping the current key after it.
   The new key now signs; the old one is still published, so tokens it signed
   still verify.
3. Redeploy the backend.
4. Wait at least 10 minutes (the access-token lifetime) **plus** the vaults'
   5-minute key-set cache, so every token the old key signed has expired and
   every vault has fetched the new key set.
5. Drop the old key from `OAUTH_SIGNING_KEYS` and redeploy again.

Never remove the old key before step 4 has elapsed: a token the old key signed
would stop verifying while it is still live.

### 3e. Deploy and verify

Railway auto-deploys when you push to `main`. To trigger a manual deploy:
- Railway dashboard: backend service → **"Deploy"** button
- Or CLI: `railway up`

**Verify the deploy** against your backend service's own generated URL, copied
from the Railway dashboard (this deployment's is in
[Production origins](#production-origins); `your-backend` below is a
placeholder, and because `up.railway.app` is a wildcard zone, typing a guessed
name in gets you a 404 from a host that resolves perfectly):
```bash
curl -fsS https://your-backend.up.railway.app/health
# Expected: {"status":"healthy","database":"connected","content_version":"<sha>"}
```

Read the body, not the status line. `-fsS` makes curl exit non-zero on an HTTP
error so a 404 or 503 cannot read as success in a script.

If you get `{"detail":"Database unavailable"}` (503), the PostgreSQL service
isn't linked — go back to step 3c.

---

## Step 4: Deploy the Frontend (Web)

The frontend is an Expo/React Native app that compiles to a static website
via `npx expo export --platform web`. The static files are served by nginx
in a Docker container.

The following files are already in the repo:

- **`frontend/Dockerfile`** — Multi-stage build: installs npm deps, runs the
  Expo web export, copies the resulting `dist/` into an nginx image
- **`frontend/nginx.conf`** — SPA routing (all routes fall back to
  `index.html`), gzip compression, aggressive caching for fingerprinted assets
  and an enforced Content-Security-Policy. The checked-in file is a template:
  the image build renders its `connect-src` with `frontend/web-hardening/csp.js`,
  which takes the API origin from `EXPO_PUBLIC_API_BASE_URL` (and the Sentry
  origin from `EXPO_PUBLIC_SENTRY_DSN`, when set) and refuses to build without
  an https API origin. Change the API origin and the policy follows on the
  next build; there is nothing to edit by hand
- **`frontend/web-hardening/sri.js`** — run by `npm run web:build` after
  `expo export`: stamps every script and stylesheet in the built `index.html`
  with a `sha384` Subresource Integrity hash and fails the build if any served
  asset is unhashed, mismatched, inline or from another origin
- **`frontend/metro.config.js`** — Enables Node package exports resolution
  (required for `react-native-web` to resolve `styleq` subpath imports)
- **`frontend/.dockerignore`** — Excludes `node_modules`, tests, etc. from
  the Docker build context

You can test the web build locally:
```bash
cd frontend
npm run web:build    # outputs to dist/
```

### 4a. Create the frontend service on Railway

1. In your Railway project, click **"+ New"** → **"GitHub Repo"**
2. Select the same `adepthood` repository
3. Rename the service to **`frontend`**
4. Go to the **Settings** tab for this service:
   - **Build Command:** Leave blank (Dockerfile handles it)
   - **Dockerfile Path:** `frontend/Dockerfile`
   - **Watch Paths:** `frontend/**`

### 4b. Set frontend environment variables

In the frontend service's **Variables** tab, add:

| Variable | Value | Notes |
|----------|-------|-------|
| `EXPO_PUBLIC_API_BASE_URL` | `https://your-backend.up.railway.app` | The backend service URL |
| `EXPO_PUBLIC_HABIT_DEMO_MODE` | `false` | Optional. Set to exact `true` only for a deliberate disconnected demo; never enable for a normal deployment because its habits and history are fictional |
| `EXPO_PUBLIC_GUMROAD_PRODUCT_URL` | `https://creekmasons.gumroad.com/l/aptitude` | Optional. Product page the Get Started CTA opens; defaults to this value |
| `EXPO_PUBLIC_GUMROAD_HELP_URL` | `https://help.gumroad.com/article/76-license-keys` | Optional. License-key help article linked from signup; defaults to this value |
| `EXPO_PUBLIC_GOOGLE_CLIENT_ID_WEB` | *(the Google **Web** client ID)* | Only for Google sign-in on web. Baked in at build time — see the note below |
| `EXPO_PUBLIC_SANGHA_INVITE_URL` | `https://discord.gg/<your-permanent-invite>` | Optional. Digital Sangha invite; unset means Settings shows neither the Sangha door nor its switch |
| `EXPO_PUBLIC_CREDIT_PACK_URL` | `https://<your-store>/l/<credit-pack>` | Optional. BotMason credit pack page; unset means the app neither links to it nor offers credits |
| `PORT` | `80` | nginx listens on 80 |

> **Important:** every `EXPO_PUBLIC_*` variable is baked into the JavaScript
> bundle at **build time** (not runtime). If you change one, you must
> **redeploy** the frontend for it to take effect.
>
> Each one must also be declared as an `ARG`/`ENV` pair in `frontend/Dockerfile`.
> A Docker build sees none of Railway's service variables unless the Dockerfile
> names them, so an undeclared variable produces a **green deploy with the
> feature silently missing** and nothing in any log — the value simply never
> reaches `expo export`.

### 4c. Deploy and verify

Push to `main` or trigger a manual deploy. Once Railway shows the deploy as
healthy, visit the frontend URL in your browser. You should see the app.

---

## Step 5: Connect the Services (CORS)

Now that both services are deployed, you need to tell the backend to accept
requests from the frontend's URL.

1. Copy the frontend service's **own** public URL out of the Railway dashboard
   (Settings → Networking). Railway generates it per service, so it is not
   guessable from the service's name — do not type one in from this guide.
2. Go to the backend service → **Variables**
3. Set `PROD_DOMAIN` to that frontend URL:
   ```
   https://<your-frontend-service>.up.railway.app
   ```
4. The backend will redeploy automatically and start accepting requests from
   the frontend

**If you add a custom domain later**, update `PROD_DOMAIN` to include it. Both
origins must be listed while both serve traffic — this deployment's live value
names the custom domain from [Production origins](#production-origins) first:
```
https://app.aptitude.guru,https://<your-frontend-service>.up.railway.app
```

---

## Step 6: Custom Domains (Optional)

For each service in the Railway dashboard:

1. Go to **Settings** → **Networking** → **Custom Domain**
2. Add your domain (e.g., `api.yourdomain.example` for the backend,
   `app.yourdomain.example` for the frontend — reserved placeholder names, not
   live hosts)
3. Railway shows you the DNS records to add (usually a CNAME)
4. Add the DNS records in your domain registrar
5. Railway auto-provisions HTTPS via Let's Encrypt

**Remember to update `PROD_DOMAIN`** on the backend to include any custom
domains you add for the frontend.

---

## Database Migrations (Alembic)

### Setup (already in place)

Alembic is fully configured — there is nothing to initialise:

- `backend/alembic.ini` is committed.
- `backend/migrations/versions/` holds the migration history (the live schema is
  the sum of these revisions).
- `backend/migrations/env.py` reads `DATABASE_URL` from the environment and
  normalises the scheme via `normalize_database_url` (`backend/src/database.py`):
  a `postgres://` or `postgresql://` URL is rewritten to the
  `postgresql+asyncpg://` form SQLAlchemy's async engine requires. There is no
  hardcoded URL in `alembic.ini`.

> **Do not** re-initialise Alembic from scratch, hand-edit a fresh `env.py`, or
> bolt on an auto-`create_all` startup hook. The tree is already wired, and
> auto-creating tables at startup would bypass the migration history and the CI
> drift gate below.

### Creating a migration

```bash
cd backend
source ../.venv/bin/activate
alembic revision --autogenerate -m "<describe the change>"
```

Review the generated file in `migrations/versions/` (autogenerate is a starting
point, not a guarantee), then apply it locally:

```bash
alembic upgrade head
```

### Applying migrations

- **On deploy:** the Dockerfile `CMD` runs `python -m alembic upgrade head`
  before starting uvicorn, so every deploy applies any pending migrations
  automatically.
- **Manually, outside a deploy:** there is no standing way to. Running
  `alembic upgrade head` against production by hand needs the database URL, so
  it is **break-glass, reason `data_repair`**
  ([docs/ops/platform-access.md, Break-glass](docs/ops/platform-access.md#5-break-glass)). During a restore it is
  part of the restore session, reason `restore`.

### CI safety net

The `migration-drift` job in `.github/workflows/backend-ci.yml` gates every push:

- runs `alembic upgrade head` against a real Postgres service, then a
  downgrade → re-upgrade **round-trip through both parents of a merge head**
  (so a broken `downgrade()` fails CI);
- runs `alembic check`, which fails if a model changed without a matching
  migration (model ↔ migration drift).

Because of this gate, never hand-edit an applied migration or add a model
without generating its migration — CI will reject it.

---

## Backups and Restore

The database holds every user's journal. A journal-first product that loses a
user's journal has destroyed the only thing it asked them to trust it with, so
this section is written to be followed by someone who did not set the system up,
on the worst day of the project.

### Read this first: a backup without the keys is not a backup

Journal text is stored as ciphertext (see
[Journal Encryption at Rest](#journal-encryption-at-rest)). The keys that
decrypt it are **not in the database and not in any database backup** — they
live in the `JOURNAL_ENCRYPTION_KEYS` service variable, which is part of the
Railway service configuration, not part of the Postgres volume.

**A database backup restored without those keys is unrecoverable.** Not "hard to
read", not "needs a specialist" — the ciphertext is the only copy of the user's
writing and Fernet has no recovery path. A restore that reaches this state fails
loudly rather than handing back garbage:

```
encrypted journal content found but JOURNAL_ENCRYPTION_KEYS is not configured
```

So key custody is part of backup custody, and it cuts both ways:

- **Keys must survive whatever kills the database.** The Railway variable store
  dies with the Railway account. There must be a second copy of every key ever
  used — current *and* rotated-out — held somewhere the platform outage cannot
  reach: a password manager entry or an offline escrow. `[HUMAN ACTION]` —
  establishing that escrow is not something a deploy can do for you. Issue
  #2319, which tracked it, is closed with its escrow items checked; nothing in
  this repository can confirm the escrow, so re-check that it holds every key in
  `JOURNAL_ENCRYPTION_KEYS` — current *and* retired — whenever the list changes.
- **Keys must never be stored with the backup.** A dump and its keys in the same
  bucket, archive, or download folder is one compromise away from being
  plaintext, which defeats the encryption entirely. Different system, different
  credentials.
- **Keep retired keys.** A rotation re-encrypts a column only when a write
  modifies it; every other value keeps the token of the key it was written
  under until the sweep (see [Rotation](#journal-encryption-at-rest)) moves it.
  And a restored backup carries whatever tokens the database held when the
  backup was taken, so it can need a key that production stopped using months
  ago. Discarding a key discards every row — live or in a backup — that still
  needs it.

`SECRET_KEY` is in the same category, with a smaller blast radius: losing it
invalidates every issued JWT (everyone is logged out) but destroys no data.

### What is backed up, on what schedule, and where it lands

One leg: Railway's own platform backup.

| Leg | Mechanism | Schedule | Retention | Survives |
| --- | --- | --- | --- | --- |
| Platform | Railway volume backup, configured per-database in the service's **Backups** tab | Daily | 6 days | Dropped table, bad migration, accidental delete |

The owner ratified the platform leg's retention on 2026-10-13 (#3063 AC15). On
2026-10-14 the owner retired the second, off-host leg: "No off-host copy; rely
on Railway's 6-day backups" (#3260). The decision record is
[docs/privacy/retention-proposal.md](docs/privacy/retention-proposal.md).

Retiring the off-host leg does **not** lower the journal purge floor. Its draft
runbook kept weekly dumps for up to 90 days, and a dump made under it is held
until someone deletes it, so the floor stays at 97 days (90 + 7). Lowering it to
Railway's own 7 days (6 + 1) is a separate, later change, made only once the
owner confirms no such dump is held.

**What this leaves uncovered.** Railway's backups are copy-on-write volume
backups restorable only **into the same project and environment**, with no
documented export path. They recover from the mistakes you make. They do not
recover from losing the Railway account, deleting the project, or losing the
region. With no off-host copy, those events lose the data. Railway's own
schedule choices are Daily (kept 6 days), Weekly (kept 1 month), and Monthly
(kept 3 months); pick Daily.

`[HUMAN ACTION]` to enable the platform leg: Railway dashboard → Postgres
service → **Backups** → set schedule to Daily → confirm a backup appears within
24 hours. Nothing in this repository can turn it on for you. Issue #2319, which
tracked this, closed without the Daily schedule being confirmed, so treat the
platform leg as unverified until someone has seen a Daily backup appear (#3058).

**Recovery point objective (RPO): 24 hours.** Up to a day of writing can be lost
when a platform backup is restored. **Recovery time objective (RTO): 1 hour**,
the time from deciding to restore to the app serving reads again. Both are
modest on purpose; a smaller RPO means continuous archiving (WAL shipping),
which is not configured and should not be claimed.

### Off-host dumps: retired

There is no scheduled copy of the database off Railway. The weekly encrypted
dump and its prune step, a draft (#3063), were retired on 2026-10-14 (#3260).

`[HUMAN ACTION]` If a dump of production was ever made under that draft, delete
it wherever it is kept, then say so on #3063. The 97-day purge floor rests on
the assumption that such a dump may still exist; it can come down only after
that confirmation.

### Restoring, step by step

The only backup is Railway's platform backup (see the table above). It is
restored from the Postgres service's **Backups** tab, and only **into the same
project and environment**. There is no dump to decrypt or `pg_restore`, and no
other database to restore into.

Every program the restore runs is a [One-off maintenance job](#one-off-maintenance-job): a temporary service from the
backend's image, holding the backend's own variables, so the database URL and
the journal key never leave Railway and the public TCP proxy stays off (#3998).
Only the SQL checks in "Verifying a restore" still need a database console, and
those are break-glass with reason `restore`
([docs/ops/platform-access.md, Break-glass](docs/ops/platform-access.md#5-break-glass)).

1. **Stop writes.** Take the backend service down from the Railway dashboard
   (removing the active deployment is enough) before touching the data.
   Restoring under live traffic produces a database that disagrees with itself.
2. **Create the restore job** as [One-off maintenance job](#one-off-maintenance-job) says, referencing the backend's
   `DATABASE_URL` and `JOURNAL_ENCRYPTION_KEYS` (reapply reads journal pages
   through the app's models, which decrypt on read). Attach one volume to it,
   mounted at `/run/adepthood-secrets`: it holds the tombstone file from step 3
   to step 7, because the restore replaces the database it came from. The
   image prepares that mount point for its runtime identity, owner-only, and
   the volume is deleted with the job in step 9.
3. **Export the tombstones**, while the live database can still be read. A
   restore in place replaces what is there, so this is the last chance to
   record the deletions made since the backup. Set the job's start command to
   ```bash
   python -m scripts.restore_suppression export --out /run/adepthood-secrets/tombstones.json
   ```
   and deploy it. Its deploy log reads `exported accounts=<n> entries=<n>
   intimate=<n> obligations=<n>` on exit `0`. If the live database cannot be
   read, there is nothing to export; see step 7.
4. **Restore the backup.** Railway dashboard → Postgres service → **Backups** →
   choose the backup → restore it. Railway restores it into the same project
   and environment. `[HUMAN ACTION]` This path has not been rehearsed on
   Railway (see the drill record below): the operator must confirm in the
   dashboard what the restore replaces before confirming it.
5. **Check the schema revision the backup carried.** The `alembic_version`
   table travels inside the backup, so a restored database announces its own
   revision. Set the job's start command to
   ```bash
   python -m alembic current
   ```
   and deploy it; its deploy log names the revision. Compare it to the deployed
   code's head (`alembic heads` in `backend/`), and reconcile the two as "When
   the backup and the code disagree" says.
6. **Supply the keys.** `JOURNAL_ENCRYPTION_KEYS` on the service that will read
   this database must list **every key that could have encrypted a row in this
   backup**, newest first. The current production key alone is not enough if
   the backup predates a rotation. The variable is sealed and cannot be read
   back, so the list comes from the offline escrow
   ([docs/ops/platform-access.md](docs/ops/platform-access.md#4-standing-rules)).
   Set it, and seal it again.
7. **Suppress resurrected deletions.** *DRAFT for owner review (#3063); not yet
   a ratified step of this procedure.* A backup taken before an account or a
   journal page was deleted still holds it, and the deletion's own record is
   restored away with it, so the deleted account could sign in again. The
   same goes for a page made Intimate after the backup (it would come back
   Personal) and a deletion still waiting on its vault (it would come back
   live, with no record that the vault copy is owed). The tombstone file
   (format version 3, #3214) carries all four: erased accounts, soft-deleted
   pages, Intimate pages and open vault-withdrawal obligations. Reapply
   re-stamps the Intimate tier and re-records each obligation. For a deleted or
   Intimate page it also removes what other pages kept of it: the words a margin
   quotes from it, and the letters it was shown to. The background
   sweep then finishes the withdrawals once the app is serving. A file from
   an earlier format is refused: export a fresh one. Before cutting over,
   reapply the tombstones to the restored database. Set the restore job's start
command to the line below, with `--restore-id` naming THIS restore: choose it
once (e.g. after the backup you restored) and reuse the same value on any
rerun, because a completed id is refused, which is what stops a second reapply
after cutover. Without a tombstone file (where one is kept is undecided, #3063
AC17), deletions made after the backup cannot be suppressed and must be treated
as resurrected.
   ```bash
   python -m scripts.restore_suppression reapply --in /run/adepthood-secrets/tombstones.json --restore-id restore-of-backup-YYYYMMDD
   ```
   Exit 0 prints the counts; exit 1 is a refusal (a policy gap, or a restore
   already marked complete -- never rerun a completed restore after cutover);
   exit 2 is an unreadable file. Before the restored service starts at all,
   set `RESTORE_SUPPRESSION_REQUIRED=1` and `RESTORE_ID=restore-of-backup-YYYYMMDD`
   (the same value as `--restore-id`) on it: the app then refuses to boot until that restore's reapply completed, so
   nothing writes to a resurrected page first. Both are unset by default in the
   code and change nothing until set here.
8. **Verify before cutting over** (next section). A restore is not finished when
   the dashboard says it is done; it is finished when a journal entry decrypts.
9. **Delete the job, then bring the app back.** Delete the restore job service
   and its volume, which holds the tombstone file. Then bring the backend
   service back up. Watch the boot log for `journal_encryption_enabled=True`
   and `/health` for `{"status": "healthy", "database": "connected", ...}`.

### Verifying a restore

Three questions SQL can answer, and a fourth it cannot. The fourth is the only
one that actually proves the restore.

```sql
-- 1. Did the rows arrive?
SELECT count(*) FROM "user";
SELECT count(*) FROM journalentry;

-- 2. Is the journal text still encrypted (not silently blanked or mangled)?
--    Encrypted values carry the marker `enc::v1::`; anything else is a
--    pre-encryption legacy row. The body, the title and the marks of the praxis
--    pages shown beside an entry are encrypted, so check each — a restore can
--    carry one and mangle another.
SELECT count(*) FILTER (WHERE message LIKE 'enc::v1::%') AS encrypted,
       count(*) FILTER (WHERE message NOT LIKE 'enc::v1::%') AS plaintext,
       count(*) FILTER (WHERE title LIKE 'enc::v1::%') AS encrypted_titles,
       count(*) FILTER (WHERE title IS NOT NULL
                          AND title NOT LIKE 'enc::v1::%') AS plaintext_titles,
       count(*) FILTER (WHERE praxis_shown IS NOT NULL
                          AND praxis_shown NOT LIKE 'enc::v1::%') AS plaintext_marks
FROM journalentry;

-- 3. What revision does this database think it is at?
SELECT version_num FROM alembic_version;
```

The fourth question — *did the writing survive?* — cannot be answered in SQL,
because SQL only ever sees the ciphertext. **Read one entry back through the
application with the keys configured**: the `EncryptedString` column type
decrypts on read, so an entry
that comes back as prose is proof that the dump, the restore, and the key list
all agree. An entry that raises is proof they do not.

### When the backup and the code disagree

| Situation | What you see | What to do |
| --- | --- | --- |
| Backup **older** than the deployed code | `column "display_name" of relation "user" does not exist` (or any `UndefinedColumnError`) the moment the app writes | Run `alembic upgrade head` against the restored database, as the restore job's start command (`python -m alembic upgrade head`), *before* bringing the app back. Forward migration of restored data is the supported path and was exercised in the drill below. |
| Backup **newer** than the deployed code | `alembic_version` names a revision absent from `migrations/versions/` | Deploy the commit that contains that revision first. Do **not** `alembic downgrade` to make it fit — that discards columns, and the data in them. |
| A dump restored into a **non-empty** database (no dump exists today; this row is for the next one) | `relation "…" already exists`, then `pg_restore: warning: errors ignored on restore: N`, exit code 1 | Do not try to salvage it. Drop the database, create an empty one, restore again. A partially-merged restore can look plausible and be wrong. |
| Keys missing | `encrypted journal content found but JOURNAL_ENCRYPTION_KEYS is not configured` | Set the variable and restart. The data is fine; the reader is not. |
| Keys wrong or incomplete | `journal ciphertext failed to decrypt (key rotated out?)` | A key that encrypted some rows is missing from the list. Add the retired key. There is no other fix. |

### The proven restore (drill record)

- **Date performed:** 2026-08-21
- **Schema at drill time:** `c2d3e4f5a6b8`
- **Performed against:** a scratch PostgreSQL 16.15 cluster on a developer
  laptop — *not* production, and not Railway.

What was run, and what was observed:

1. `alembic upgrade head` against an empty Postgres 16 database — the whole
   migration history applied cleanly, ending at `c2d3e4f5a6b8`.
2. Seeded one user and one journal entry through the application's own models,
   with `JOURNAL_ENCRYPTION_KEYS` set to a throwaway Fernet key. The entry
   carried a tz-aware timestamp and a `vault_tags` JSON array containing
   non-ASCII text (`✨ éñ`).
3. Read the row with raw SQL, bypassing the ORM: `message` was
   `enc::v1::gAAAAAB…` — genuinely ciphertext at rest, not a flag.
4. `pg_dump -Fc` → a 143,900-byte custom-format dump.
5. `createdb` + `pg_restore --no-owner --no-privileges --exit-on-error` into a
   fresh database — **exit 0, no warnings**.
6. In the restored database: the raw `message` ciphertext was **byte-identical**
   to the source, `vault_tags` came back as a JSON array with its non-ASCII text
   intact, the timestamp kept its UTC offset, and `alembic_version` read
   `c2d3e4f5a6b8` — the revision travelled inside the dump.
7. Read back through the ORM **with the key**: the plaintext matched the seeded
   string exactly.
8. Read back **with no key**: raised `encrypted journal content found but
   JOURNAL_ENCRYPTION_KEYS is not configured`.
9. Read back **with a different valid key**: raised `journal ciphertext failed
   to decrypt (key rotated out?)`. Steps 8 and 9 are the empirical basis for the
   warning at the top of this section.
10. Older-backup drill: seeded a second database at revision `c7d8e9f0a1b3`,
    dumped it, restored into a fresh database (exit 0), ran `alembic upgrade
    head` (9 revisions applied), and confirmed the entry written under the old
    schema still decrypted correctly at head.
11. Non-empty-target drill: re-ran `pg_restore` into the already-restored
    database. Exit 1, 249 errors ignored, 210 of them `already exists`. Row
    counts happened to survive intact, which is precisely why this state is
    dangerous — it looks fine and is not trustworthy.

**What this drill did not prove.** It ran against a local cluster, so the
Railway-side restore path (the restore job and steps 4 and 9 of the procedure) and the platform
Backups tab are documented from Railway's
reference and from the local drill's logic — not from a production rehearsal.
The next drill should be run against a Railway staging database restored from a
real platform backup, and this record updated with its date.

---

## Gumroad Webhook Registration

Gumroad sends one form-encoded "ping" per event to every URL registered for
that event's resource. The backend receives them all at
`POST /webhooks/gumroad/ping`, authenticated by the `secret` query parameter,
which must equal the backend's `GUMROAD_WEBHOOK_SECRET`. Every ping is stored
verbatim; the table below is what each one then does
(`backend/src/routers/gumroad.py`, `_EVENT_HANDLERS`).

| Resource | What the app does |
|----------|-------------------|
| `sale` | Grants course access for an APTITUDE product, or credits a token pack |
| `refund` | Reverses the sale once: revokes access (restricting AI) and claws back pack credits, flags `refunded` |
| `dispute` | Same as `refund` |
| `cancellation` | Records the click for audit only; **no access changes** (#3259) |
| `subscription_ended` | Revokes course access; operator-funded AI is refused with `403 ai_access_revoked`. Journal, course, habits, practice, export and deletion stay open |
| `subscription_restarted` | Gives back the access that sale's `subscription_ended` took. Never re-grants one revoked by a refund, a dispute or an operator |

The membership events are ordered by Gumroad's own event times
(`cancelled_at`, `ended_at`, `restarted_at`) when the ping carries them, so a
late or replayed ping never overrides a newer one.

Register each resource once, with a Gumroad API access token (Gumroad →
Settings → Advanced → Applications) and the production backend URL:

```bash
# Read both values from the password manager; do not persist them in history.
read -rs GUMROAD_ACCESS_TOKEN
read -rs GUMROAD_WEBHOOK_SECRET
BACKEND=https://<backend-domain>

for resource in sale refund dispute cancellation subscription_ended subscription_restarted; do
  curl --fail-with-body -sS https://api.gumroad.com/v2/resource_subscriptions -X PUT \
    -d "access_token=$GUMROAD_ACCESS_TOKEN" \
    -d "resource_name=$resource" \
    --data-urlencode "post_url=$BACKEND/webhooks/gumroad/ping?secret=$GUMROAD_WEBHOOK_SECRET"
  echo
done

# Verify: each resource should list exactly one subscription to the backend.
curl --fail-with-body -sS -G https://api.gumroad.com/v2/resource_subscriptions \
  -d "access_token=$GUMROAD_ACCESS_TOKEN" -d resource_name=subscription_ended
```

Register `cancellation`, `subscription_ended` and `subscription_restarted`
only on a backend that includes #3259. An older backend treats a cancellation
as an immediate revocation and ignores restarts.

Every ping is keyed on its `sale_id`; one without it is refused with
`400 malformed_payload` and Gumroad retries it. Before relying on the
membership events, send one test ping per resource from Gumroad and confirm
in the logs that it was answered `gumroad_webhook_accepted` rather than
`malformed_payload`.

To rotate the secret, set the new `GUMROAD_WEBHOOK_SECRET` on the backend,
then re-run the loop above with the new value and delete the old
subscriptions (`DELETE /v2/resource_subscriptions/:id`).

### Token packs

A `sale` ping credits a buyer only when two variables on the backend agree about
the product:

| Variable | Value |
|----------|-------|
| `GUMROAD_TOKEN_PACK_PRODUCT_IDS` | Comma-separated product ids that are token packs. Unset, no sale is one |
| `GUMROAD_TOKEN_PACK_SIZES` | `product_id:count` for each of them, comma-separated: how many offerings it is worth. A pack with no size credits nothing |

**Never remove or resize a pack that has been sold.** A refund takes back the
size configured on the day of the refund. To stop selling one, unpublish it in
Gumroad.

Creating, publishing and testing the packs is a set of steps for the owner:
[prompts/github-issues/phase-6-00-gumroad-business-setup.md](prompts/github-issues/phase-6-00-gumroad-business-setup.md).

---

## Wallet Audit Hardening (Post-Deploy)

The `walletaudit` table is the forensic record for every wallet mutation
(spends, grants, monthly resets). The schema migration deliberately does
**not** include a role-specific `GRANT`/`REVOKE` — role names differ
between CI (`aptitude`) and production (`adepthood`) and a hardcoded name
would break one of them. Apply the append-only lock manually once per
environment, immediately after the first deploy that creates the table.
Running it needs a database console, so it is **break-glass, reason
`one_time_hardening`** ([docs/ops/platform-access.md, Break-glass](docs/ops/platform-access.md#5-break-glass)):
record the reason first, run the two statements below in the same session,
and record the evidence after.

```sql
-- Run as the database owner / superuser, substituting your app role:
REVOKE UPDATE, DELETE ON walletaudit FROM adepthood;
```

After this, a compromised application credential can still *insert* audit
rows (normal operation) but cannot rewrite or erase history. Verify with:

```sql
SELECT privilege_type
FROM information_schema.role_table_grants
WHERE table_name = 'walletaudit' AND grantee = 'adepthood';
-- Expect INSERT and SELECT only — no UPDATE, no DELETE.
```

Issue #272 tracks the decision to keep this as a deploy-time recipe rather
than a migration.

## Vault Access Log Copy (Append-Only)

`vaultaccessrow` is the app's copy of each vault's content-free access log
(#3886): the record a writer is promised the app cannot quietly rewrite.
Unlike `walletaudit`, its append-only lock **is** in the migration
(`f2b8d4a6c1e9`), written role-agnostically:

- it revokes `UPDATE`, `DELETE` and `TRUNCATE` on the table from the
  migrating role (`CURRENT_USER`, whatever it is named);
- it creates the `NOLOGIN` role `vault_access_eraser`, grants it `SELECT` and
  `DELETE` on the table, and makes the migrating role a member;
- it installs a trigger that refuses every `UPDATE`, and every `DELETE` not
  made as `vault_access_eraser`. A superuser bypasses privileges but not the
  trigger.

Account deletion is the one sanctioned removal: it runs `SET LOCAL ROLE
vault_access_eraser` for its one `DELETE` on the table and `RESET ROLE`
straight after. Creating the role needs `CREATEROLE` (or a superuser). If the
deploy role has neither, create the role once before deploying, as an owner.
That is a database console, so it is **break-glass, reason
`one_time_hardening`** ([docs/ops/platform-access.md, Break-glass](docs/ops/platform-access.md#5-break-glass)):

```sql
CREATE ROLE vault_access_eraser NOLOGIN;
```

Otherwise the upgrade stops with that instruction rather than leaving the
table writable. Verify after deploy:

```sql
SELECT privilege_type FROM information_schema.role_table_grants
WHERE table_name = 'vaultaccessrow' AND grantee = current_user;
-- Expect INSERT, SELECT (and REFERENCES / TRIGGER) -- no UPDATE, DELETE or TRUNCATE.
```

**When a copy is taken (#4151).** Only after something reaches the vault, so a
managed vault nobody is using hears nothing from Adepthood and can stop itself
after its five quiet minutes. `vaultaccesscopy` holds who is owed one:

- one copy follows a stretch of use, about three minutes after the last call,
  while the vault is still awake from it; in use without a pause, one every
  quarter of an hour. None starts beside a call known to be in progress;
- a call an agent or an operator grant makes straight to a managed vault counts
  as use when the vault checks agent tokens on every call (Creek's
  `agent-token-status` settings, off by default), because it asks Adepthood
  first;
- a call Adepthood neither makes nor is asked about (a vault that does not check
  tokens, a self-hosted vault's own keys, a shell on the vault) is copied with
  the next owed copy, or when the owner opens "Who has read your Corpus". Until
  then the vault holds the only record of it;
- a vault that does not answer is tried again after 1 minute, then 2, 4 and so
  on, up to 6 hours.

## Journal Encryption at Rest

Journal text is encrypted in the database columns with Fernet keys read from
`JOURNAL_ENCRYPTION_KEYS`. That is not the entry body alone: every column that
holds a copy, a quote, or a paraphrase of an entry is encrypted with the same
keys — the body and title on `journalentry`, the anchored passage on
`promotedquote`, the passage plus the note and essay on `marginalia`, the
passage plus its label on `completionsuggestion`, the weekly answer on
`promptresponse` (mirrored into an entry byte-for-byte), and the ontologized
copy on `corpusfragment`. Three values derived from the writing are encrypted
with the same keys too: the passage's `embedding` on `corpusfragment`, and the
vault's `vault_tags` and the `praxis_shown` marks on `journalentry`, each stored
as the ciphertext of its JSON list. A single plaintext copy beside the ciphertext would be
the copy a stolen dump yields, so the set is pinned by a test rather than by this
list. **Key presence is the switch**: with no key configured the columns are
plaintext, which is the right default on a laptop and unacceptable on a server.
So a production boot with no key **fails**, naming the variable — the deploy
never goes live rather than quietly storing every user's writing in the clear.

"Production" is decided by two signals, either of which is enough: `ENV` set to
`production`, or the environment name Railway injects
(`RAILWAY_ENVIRONMENT_NAME`, or the legacy `RAILWAY_ENVIRONMENT`) equal to
`production`. `ENV` is typed by a person and can be missing or wrong; the
platform's name for the environment cannot be forgotten. A process that carries
Railway's deploy markers (`RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_ID`,
`RAILWAY_PUBLIC_DOMAIN`) but no environment name is treated as production too.
The check also runs at the write itself, not only at boot: wherever production
is in force and no key is configured, writing an encrypted column raises instead
of storing plaintext — so a script, a migration or a worker that never ran the
boot check cannot store prose in the clear either. Note that this assumes the
Railway production environment is literally named `production`; if it is named
otherwise, only `ENV` protects it.

Outside production an empty value is normal and silent: requiring a key to run a
local server or the test suite would be friction with no security benefit.
Staging (`RAILWAY_ENVIRONMENT_NAME=staging`) counts as outside production.

**What is not encrypted.** Encryption covers the columns typed `EncryptedString`,
listed by `backend/src/services/encryption_inventory.py`. Every other column that
can hold text is classified, with a reason, in
`backend/tests/test_column_classification.py`, and a new unclassified column
fails the suite. Some of those plaintext columns are derived from encrypted
writing: `corpusfragment.frequency_weights` and `tier`, and
`journalentry.classification`, `tag` and `reflection_scope_key`. Others are
short text a person typed: goal, habit and group names, a renamed practice, a
display name, the name of a file they sent to their vault. They are stored in
the clear today.

**Who can read it.** The keys live in the same Railway project as the database.
Anyone who can read the service's variables and reach the database can read
every encrypted column; anyone who can reach the database alone can read every
plaintext column above. Encryption at rest protects a stolen disk, dump or
backup that travels without the keys
([ADR 0005](docs/adr/0005-operator-side-ontologization.md)); it does not keep
the operator out.

**Generate a key:**
```bash
python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
```

Put the output in the offline escrow first, then paste it as the value and seal
the variable ([docs/ops/platform-access.md](docs/ops/platform-access.md#4-standing-rules)):
a sealed value cannot be read back, so escrow is its only other copy. Treat it
exactly like `SECRET_KEY`: it is held in the platform's variable store and the
escrow, never committed, never logged (the
startup failure names the variable and never its contents), and never shared
across environments — a staging key that reaches production means one leak
compromises both.

**Rotation.** The variable is plural because rotation is comma-separated:

```
JOURNAL_ENCRYPTION_KEYS=<new-key>,<previous-key>
```

The **first** key encrypts every new write; **every** listed key can decrypt. The
registry is cached per worker, so a change takes effect on restart — rotation is
a deploy-time operation, not a runtime one.

Prepending a key does **not** re-encrypt existing rows. A write re-encrypts only
the columns it modifies, so a value nobody edits keeps the token of the key it
was written under indefinitely, and a row written before any key was configured
stays plaintext. Dropping a key that some row still needs does not degrade to
plaintext and does not return the ciphertext as if it were the user's text — the
read raises. There is no recovery from a discarded key: the ciphertext is the
only copy. So a rotation is finished by a sweep, run as a [One-off maintenance job](#one-off-maintenance-job) with
`DATABASE_URL` and `JOURNAL_ENCRYPTION_KEYS` referenced from the backend, so the
job holds exactly what the service has and neither leaves Railway. Steps 2 to 5
are each one start command on that job, deployed and read from its deploy log;
delete the job service after step 5. No console and no public TCP proxy is
involved (#3998).

1. Generate a new key, put it in escrow, prepend it, redeploy. The new key0
   must be **deployed and escrowed before** `--apply`: the sweep encrypts the
   whole corpus under it, and a key that exists only in an operator's shell is
   a corpus production cannot read and nobody can recover. Each worker's boot
   log then carries `journal_encryption_primary_fingerprint=<12 hex>` — a
   non-secret fingerprint of key0, never the key.
2. `python -m scripts.journal_encryption_sweep audit` — prints
   `primary_key_fingerprint=<12 hex>` for the key0 the *job* holds, then, per
   `table.column`, how many values are NULL, plaintext, readable by each key
   position (`key0` is the new primary), and readable by none. Counts and names
   only: never a value or a key. The fingerprint must equal the boot log's; if
   it does not, the job does not hold the deployed keys — stop.
3. `python -m scripts.journal_encryption_sweep reencrypt` — a dry
   run that reports what would be rewritten and writes nothing.
4. `python -m scripts.journal_encryption_sweep reencrypt --apply --primary-fingerprint <12 hex>`,
   passing the fingerprint from the deployed service's boot log — the command
   refuses (exit `3`, nothing written) unless it matches the job's key0. It
   rewrites every plaintext and old-key value under the primary key, in
   batches committed one at a time. Each write is compare-and-swap, so a value a
   user edits meanwhile is skipped rather than overwritten. A value no listed key
   can read stops the run before anything in its batch is written; plaintext is
   never written. An interrupted run can be rerun (rows already on the primary
   key are skipped) or resumed from the last line in the job's deploy log with
   `--start-after table.column:ID` (a content row's id, never an account's).
5. Repeat the audit until it exits `0`.

Exit codes, for both commands: `0` clean; `1` rows remain (plaintext or
old-key values, or rows a user edited during the sweep — run it again); `2` a
malformed command line; `3` an integrity stop (no key, a malformed key, a
missing or mismatched `--primary-fingerprint` on `--apply`, or a value no
listed key can read); `4` a database stop (a failed connect, a timeout, deadlock or lost
connection mid-run — the batch in flight is rolled back, and the error is
reported by class, column and resume point only, never with the values it was
writing).

Only once the audit exits `0` with the old key still listed is that key no
longer needed by the **live** database. It is still needed by every backup taken
before the sweep (see [Backups and Restore](#backups-and-restore)), so it stays
in escrow until the last such backup has aged out.

Reads of legacy plaintext from an encrypted column while a key is configured
are also signalled at runtime: each worker logs one `journal_plaintext_read`
warning (no content, no row) the first time it sees one.

**A malformed key fails fast in every environment**, production or not. A typo
is never re-read as "encryption is off".

**Verify after deploy.** The boot log carries one line per worker:

```
journal_encryption_enabled=True
```

`False` in a production log means the deploy predates this check, or neither
`ENV` nor Railway's environment name says `production` — either way, journals
are being written in the clear.

## Environment Variables Reference

### Backend

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ENV` | Yes | `development` | `development`, `staging`, or `production` |
| `SECRET_KEY` | Yes | `replace-me` | JWT signing key. Generate with `python -c "import secrets; print(secrets.token_urlsafe(32))"` |
| `JOURNAL_ENCRYPTION_KEYS` | Yes in prod | *(empty)* | Comma-separated urlsafe-base64 Fernet keys encrypting journal text at rest. The first encrypts, every listed key can decrypt. Empty means plaintext columns, so production without it refuses to boot and refuses encrypted-column writes (production is `ENV=production` or `RAILWAY_ENVIRONMENT_NAME=production`); outside production empty is the normal local state. Rotation is finished by `scripts.journal_encryption_sweep`, not by later writes. An invalid key fails fast in every environment. See [Journal Encryption at Rest](#journal-encryption-at-rest). |
| `PROD_DOMAIN` | In prod/staging | — | Comma-separated HTTPS origins for CORS. Every live frontend origin must appear; this deployment's web origin is in [Production origins](#production-origins). |
| `BOTMASON_PROVIDER` | No | `stub` | Reported in the boot log; nothing else reads it since ADR 0009 phase (a) (#3067). A cloud model is reached only with the writer's own key (`X-LLM-API-Key`, whose prefix selects the provider). Every other AI request -- resonance pass, letter, completion check, page transcription -- is refused `402 llm_key_required` before anything is charged, credits included, unless the writer's own vault answers it. Credits pay only when the caller's vault answers; whether the vault itself uses a cloud model is the vault's boundary (`CREEK_DOWNSTREAM_MODEL`, under the Creek deployment's `CREEK_CLOUD_CONSENT`), and is not yet verified per receipt -- a known gap escalated to the owner (a managed vault with `CREEK_CLOUD_CONSENT` could answer from a cloud model on an operator-held key); frequency classification and corpus backfill degrade to unclassified with no cloud call. `openai` or `anthropic` here no longer makes the server pay for anyone. The canned stub answer survives only as the `BOTMASON_STUB_SEAM` test seam below. |
| `BOTMASON_STUB_SEAM` | Never in prod | *(unset)* | Test seam only. Exactly `true` lets the canned BotMason stub answer keyless requests on a `stub` server, as the backend suite (`backend/conftest.py`) and the end-to-end lane (`frontend/e2e/globalSetup.ts`) need. Anything else leaves it off. With it armed, the backend boots only with `ENV` set **explicitly** to `development` or `e2e` (an unset `ENV` refuses: it cannot tell a laptop from an unlabelled host) and with no platform variable present (`RAILWAY_ENVIRONMENT_NAME`, `RAILWAY_ENVIRONMENT`, `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_ID`, `RAILWAY_PUBLIC_DOMAIN`, whatever their value). Production, staging, previews and a mistyped `ENV` all refuse to boot, because the stub hands writers text-replaced sentences presented as a reflection (#3096). |
| `LLM_API_KEY` | No | — | **Not read** since ADR 0009 phase (a) (#3067): no request carrying a person's content is sent on the server's own provider account, and no other use of it exists. Leave it unset; while one is set the boot log warns `llm_api_key_unused` (by name, never the value). Sentry still scrubs the name. |
| `LLM_MODEL` | No | Provider default | `gpt-4o-mini` (OpenAI) or `claude-sonnet-5` (Anthropic). Allowlisted per provider in `backend/src/services/botmason.py`; an id outside the allowlist fails fast at startup rather than reaching the provider. See [Verifying allowlisted models still resolve](#verifying-allowlisted-models-still-resolve).  Applies to the provider the writer's own key selects on the routes that still relay it (resonance, letters, completion detection). It does **not** govern page reading: a page read with the writer's own key goes from their device straight to the vendor (ADR 0009 phase (a), #3067) and always uses that vendor's registry default (`gpt-4o-mini` or `claude-sonnet-5`), whatever this is set to. #623's server-paid refusal of `claude-opus-5`, `claude-opus-4-7` and `gpt-4-turbo` is subsumed by ADR 0009 phase (a): nothing is server-paid, so a keyless request reaches no model; a writer's own key (BYOK) still reaches those models. |
| `BOTMASON_DAILY_GENERATION_CEILING` | No | `100` | Charged generations (resonance passes, first essay letters, page transcriptions) one user may make per UTC day, net of refunded failures; past it a request answers `429 daily_generation_limit_reached` with `Retry-After` set to the seconds until 00:00 UTC, and nothing is charged. The default is the owner-ratified "configurable launch ceiling of 100 charged generations/day/user" (#623). Parsed like `BOTMASON_MONTHLY_CAP`: unset, empty, malformed or negative means 100. `0` is an emergency brake that refuses every charged generation. BYOK generations are never charged, so never counted. Counted from `walletaudit` in the database, so it holds across every worker and ignores the rate-limit kill switch. Because BYOK bypasses it, `0` does not stop external inference: `PRIVACY_SUSPEND_EXTERNAL_AI` is the control that also stops BYOK calls. |
| `WEB_CONCURRENCY` | No | `2` | Number of Uvicorn worker processes. All rate-limit state lives in each worker's memory (there is no shared store), so the effective per-deployment budget of every limit -- ambient floor, burst floors, per-client ceiling, declared route limits -- is `WEB_CONCURRENCY` x the stated limit . That includes the per-user generation limit of 5 resonance or essay generations per minute (#623): it is per worker, so a deployment admits up to `WEB_CONCURRENCY` x 5 per user per minute. The other two generation guardrails are not: the cap of 2 concurrent generations per user (a `generationslot` lease row) and the daily ceiling above are both database-backed and hold across workers |
| `ALLOWED_HOSTS` | Recommended in prod | *(empty)* | Comma-separated hostnames this deploy answers as, canonical one **first**. The authority half of the same question `TRUSTED_PROXY_CIDRS` answers for the scheme: both halves of every absolute URL the app mints are otherwise written by the caller, most visibly the router's trailing-slash `307`, which is answered before any auth check runs. A request naming an unlisted host is **not rejected** — its authority is replaced with the first entry and it proceeds normally, so a platform health prober whose `Host` you cannot predict still gets its `200` and nothing needs a path exemption; the original `Host` is recorded on that request's access-log line as `original_host`. Left empty, nothing is settled and behaviour is exactly as before, which is what keeps local dev, Expo and LAN addresses working unconfigured. Entries are bare hostnames with an optional port (`api.example.com`, `localhost:8000`) — no scheme, path or userinfo. Matching ignores the port; the substitution is verbatim. Wildcards are refused, not supported: this variable also names the host a non-matching request is settled onto, and a pattern has no single host to substitute. A malformed entry refuses the boot on every `ENV`; an unset one only warns, and only in production. |
| `TRUSTED_PROXY_CIDRS` | Recommended in prod | *(empty)* | Comma-separated IPs/CIDRs of the reverse proxies you operate, e.g. the platform ingress range. Until it is set, `X-Forwarded-For` is ignored (every client behind the ingress shares one rate-limit bucket and one audited IP) and `X-Forwarded-Proto` is untrusted, so redirects and absolute URLs stay `http://`. Unset, the per-client overall ceiling (`CLIENT_CEILING_LIMIT`, 600/minute) is shared by every client too, which makes it a site-wide 600/minute across the whole API. Never list a public range you do not control. |
| `GOOGLE_OAUTH_CLIENT_IDS` | For Google sign-in | *(empty)* | Comma-separated Google OAuth client IDs the backend will accept ID tokens for (web + iOS + Android). Empty means every Google token is rejected, which is why the buttons appear to do nothing. |
| `APPLE_OAUTH_CLIENT_IDS` | For Apple sign-in | *(empty)* | Comma-separated audiences accepted on Apple identity tokens — for this app the iOS bundle identifier, since Apple sign-in is offered only on iOS. Empty means every Apple token is rejected. |
| `CLERK_ISSUER_URL` | No | *(empty)* | The Clerk issuer whose Workshop sessions this backend accepts ([ADR 0016](docs/adr/0016-sign-in-own-or-clerk.md)), exactly as its tokens spell `iss`: `https`, no path, no trailing slash. Its keys are read from `/.well-known/jwks.json` under it. Empty, the feature is off and every route behaves as before. Any other unusable value leaves it off with one boot warning, `clerk_issuer_unusable`. A plain `http` loopback issuer is the test lanes' stand-in: a deployment that names one refuses to boot. No Clerk secret key is needed or read. |
| `CLERK_PERMITTED_ORIGINS` | With `CLERK_ISSUER_URL` | *(empty)* | Comma-separated web origins a browser's Workshop session may have been made for (the token's `azp`), compared exactly. Empty means no browser session is accepted. A session from a phone names no origin and is unaffected. |
| `CLERK_OAUTH_CLIENT_ID` | With `CLERK_ISSUER_URL` | *(empty)* | The client ID of the OAuth application registered for Adepthood in Clerk's dashboard, which is how Settings links a Workshop account and how the log-in screen signs in with a linked one ([ADR 0016](docs/adr/0016-sign-in-own-or-clerk.md)). Empty, neither is offered. Register it as a public application that requires PKCE, with the `openid` scope and two redirect addresses: this deployment's web origin followed by `/workshop-link` (linking and signing in both return there), and `adepthood://workshop-link` for the phone app. An identifier, not a secret; no client secret is used. |
| `WORKSHOP_ASSERTION_ISSUER_URL` | With `CLERK_ISSUER_URL` | *(empty)* | The Workshop account service whose one-minute notes let Habit Goblin act for a linked person who allowed it ([ADR 0017](docs/adr/0017-habit-goblin-for-linked-accounts.md)), exactly as its notes spell `iss`: `https`, no path, no trailing slash. Its keys are read from `/.well-known/workshop-assertion-keys.json` under it. Empty, `/agents/habits/*` answers `404 agent_habits_not_found` and Settings offers no switch. Any other unusable value does the same with one boot warning, `workshop_assertion_issuer_unusable`. A plain `http` loopback value is the test lanes' stand-in: a deployment that names one refuses to boot. No secret is shared with the account service or with Habit Goblin. To check it is on without an account: `curl -i $API/agents/habits/access` answers `401 unauthorized` when it is and `404` when it is not. Unsetting it switches Habit Goblin off for everybody at once and keeps each person's choice. |
| `IPV6_THROTTLE_PREFIX_LEN` | No | `64` | Bit length of the IPv6 prefix that throttle keys (the rate limiter and the invalid-license throttle) group on, so one subscriber's delegated address range can't mint one bucket per address. Audit rows always keep the full address regardless. Valid range `1`-`128`; anything else falls back to the default rather than being clamped. A smaller number covers a larger delegation: lower it to `56`/`48` if you see IPv6 abuse, raise it to `128` to restore per-address keying (which reopens the bypass). |
| `BOTMASON_SYSTEM_PROMPT` | No | Built-in | Path to prompt file or inline text |
| `EMAIL_BACKEND` | Yes in prod | `console` | `console` (logs the email locally), `resend` (delivers over the provider's HTTPS API on 443), or `smtp` (delivers via an SMTP relay on 587). `ENV=production` refuses to boot on anything else, because the console fallback writes every password-reset link to the application log while the endpoint still answers 202. **On Railway use `resend`** — Railway blocks outbound SMTP below the Pro plan, so `smtp` there hangs on every send instead of failing. |
| `RESEND_API_KEY` | With `resend` | — | Resend API key (starts `re_`). Travels in an `Authorization` header, never in a URL. The only variable `resend` needs beyond `EMAIL_FROM`. |
| `SMTP_HOST` | With `smtp` | — | SMTP relay hostname, e.g. `smtp.sendgrid.net`. Only reachable on a network that permits outbound SMTP — Railway below Pro does not. |
| `SMTP_PORT` | With `smtp` | — | SMTP port. **Only STARTTLS-on-587 is supported** -- the adapter calls `starttls()` unconditionally. Implicit-TLS port 465 (SMTPS) will silently fail to deliver because the connection negotiation skips the STARTTLS step. Use port 587. A value that is not a number, or one outside 1-65535, is refused at startup rather than defaulted. |
| `SMTP_USERNAME` | With `smtp` | — | SMTP relay username |
| `SMTP_PASSWORD` | With `smtp` | — | SMTP relay password / API key |
| `EMAIL_FROM` | Yes in prod | — | Shared by both delivering backends. RFC-5322 "From" address (e.g. `noreply@adepthood.example`). Must be a **monitored** mailbox -- the change-notification "this wasn't me" replies route here, and bounce-handling for invalid recipient addresses also lands here. |
| `APP_BASE_URL` | Yes in prod | — | HTTPS origin the web app is served from, e.g. `https://app.aptitude.guru`. Password-reset emails build their browser-followable links from it, so `ENV=production` refuses to boot without it — or with a value that does not start `https://`, a bare hostname included: the web build is the only client that ships, and a body carrying only the `adepthood://` deep link is a link every recipient's browser refuses while the endpoint still answers 202. Scheme and host only, no trailing path (a trailing slash is stripped). It is deliberately never derived from the request's `Host` / `X-Forwarded-*` headers — those are attacker-chosen, and a reset link built from them points the victim's token at the attacker's server. Outside production it defaults to `http://localhost:8081`. |
| `SECURITY_CONTACT_ADDRESS` | No (recommended in prod) | `security@adepthood.example` | Address printed inside the change-notification email body so users with a compromised account have somewhere to escalate. Set this to a real, monitored mailbox before launching publicly. |
| `SENTRY_DSN` | No (recommended in prod) | *(empty)* | Sentry DSN unhandled exceptions are reported to. Empty means no vendor: crashes are still caught, still answered with the sanitised 500 envelope, and still logged in full — only the operator inbox is lost. A value that will not parse degrades the same way with one boot warning; it never fails the deploy. See "Error monitoring" below for what a report does and does not contain. |
| `SENTRY_RELEASE` | No | `RAILWAY_GIT_COMMIT_SHA`, else `unknown` | Version string every event is tagged with, so a regression can be pinned to a deploy. `ENV` is sent as the Sentry environment, which is what keeps a production alert distinguishable from a staging one. |
| `RESTORE_SUPPRESSION_REQUIRED` | During a restore | *(empty = off)* | `1` or `true` makes the app refuse to boot until the restore `RESTORE_ID` names has had its deletions reapplied, step 7 of [Backups and Restore](#backups-and-restore). Empty, `0` or `false` is off; any other value refuses to boot. |
| `CREEK_VAULT_API_KEY` | With `CREEK_VAULT_URL` | *(empty)* | Bearer for the one deployment-wide vault that `CREEK_VAULT_URL` names, used only for the account `CREEK_VAULT_OWNER_USER_ID` names. A writer's own connected vault never uses it. Secret: seal it. |
| `GUMROAD_API_TOKEN` | For licence checks at signup | *(empty)* | Gumroad API access token the backend sends when it verifies a licence. Set it together with `GUMROAD_WEBHOOK_SECRET`: production refuses to boot with only one of the two. Secret: seal it. |
| `GUMROAD_WEBHOOK_SECRET` | For Gumroad pings | *(empty)* | Shared secret every Gumroad ping must carry; see [Gumroad Webhook Registration](#gumroad-webhook-registration), which also says how to rotate it. Unset, no ping is accepted. Secret: seal it. |
| `CREEK_PROVISIONING_URL` | For private-vault activation | *(empty)* | Creek's provisioning-control-plane base URL. It must use HTTPS except for loopback development. Empty or unusable configuration degrades activation to a retryable failure and never blocks signup or writing. |
| `CREEK_PROVISIONING_AUTH_FILE` | With provisioning | *(empty)* | Must be the exact mounted path `/run/adepthood-secrets/creek-control-bearer`, containing Adepthood's Creek service bearer. The bearer itself must not be stored in the environment. |
| `CREEK_PROVISIONING_HANDOFF_AUTH_FILE` | With provisioning | *(empty)* | Must be the exact mounted path `/run/adepthood-secrets/creek-handoff-bearer`, containing a distinct, separately rotated bearer used to authenticate Creek's one-time connection handoff callback. |
| `CREEK_MANAGED_VAULT_ALERT_EMAIL` | With managed-vault activation | *(empty)* | Monitored operator mailbox for content-free fleet alerts. Managed-vault rollout remains unavailable unless this is a valid email address. |
| `CREEK_MANAGED_VAULT_ACTIVATION_ENABLED` | With managed-vault activation | *(unset = off)* | Switch for **new** managed-vault activations. Unset, empty, `0`, `false`, `no` or `off` turns them off; `1`, `true`, `yes` or `on` turns them on, subject to the other rollout settings; any other value leaves the rollout incomplete, so no new activation is admitted. It gates new activations only: vaults that already exist keep replicating and reflecting. To stop content reaching existing vaults during an incident, use `PRIVACY_SUSPEND_VAULT_SEND`. |
| `HABIT_GOBLIN_URL` | For authoritative Habit controls | *(empty)* | Base URL of the independently deployed Habit Goblin service. Empty disables the adapter; Habit routes fail closed with `503 habit_goblin_unavailable`. |
| `HABIT_GOBLIN_TOKEN_SECRET` | With `HABIT_GOBLIN_URL` | *(empty)* | Shared signing secret for short-lived owner-scoped bearer tokens. It must contain at least 16 bytes and must match Habit Goblin's secret. |
| `HABIT_GOBLIN_TOKEN_ISSUER` | No | `habit-goblin` | Issuer placed in Habit Goblin owner tokens; must match the service configuration. |
| `HABIT_GOBLIN_TOKEN_AUDIENCE` | No | `habit-goblin` | Audience placed in Habit Goblin owner tokens; must match the service configuration. |
| `PRIVACY_SUSPEND_EXTERNAL_AI` | No | *(unset = off)* | Operator privacy-incident switch (#3075). On, it refuses every cloud language-model call, server-paid **and** BYOK, before any provider client is built. Resonance, essay letters, completion detection and page transcription answer `503 ai_suspended` and charge nothing. Journal create, read and edit, export and account deletion keep working; frequency classification on a write degrades to unclassified, and the entry is still saved. A cached essay letter and the care surface for an intimate entry are still served. **Only unset, empty or `false` (case- and whitespace-insensitive) is off; every other value, including `0`, `off` and `no`, suspends.** An unrecognised value is also logged once at boot by variable name, never by value. Read at call time; the boot log line `privacy_suspension_state` and `GET /admin/privacy-suspensions` confirm the state. The two switches are independent: this one does not stop vault sends, and `PRIVACY_SUSPEND_VAULT_SEND` does not stop cloud calls. Both together still leave habit text going to Habit Goblin (unset `HABIT_GOBLIN_URL` to stop it) and a page read already admitted to a writer's own device; `docs/ops/privacy-incident-response.md` §2 lists what they do not cover. |
| `PRIVACY_SUSPEND_VAULT_SEND` | No | *(unset = off)* | Operator privacy-incident switch (#3075). On, it refuses every content-bearing Creek vault request (any request with a body, and any `POST`, `PUT` or `PATCH`: journal ingest, reflection, upload, Voice Draft upsert, and pipeline classify/link) before it reaches the wire. The journal write, reflection and upload paths treat it as an unavailable vault, so writing is still saved locally. The entries it held back are sent on their own once it is unset (#3881). A pipeline stage it refuses ends on that attempt without further retries. It is recorded `failed` when no attempt could have reached the vault, and `ambiguous` when an earlier, unanswered attempt may have. Body-free requests continue: the capability probe, job polls, the wheel read, and the content-free journal withdrawal and Voice Draft deletion. Teardown reconciliation through the provisioning client is not affected. Same parsing as `PRIVACY_SUSPEND_EXTERNAL_AI`: only unset, empty or `false` is off. Confirm with `GET /admin/privacy-suspensions`. |
| `ACCOUNT_EGRESS_BARRIER_CROSS_WORKER_ENABLED` | No | *(unset = on)* | Switch for the **cross-worker** half of the per-account egress barrier. Unset or `true` is on; `false` suppresses the PostgreSQL advisory statements and nothing else. Any other value is refused and reported as a defect rather than read as either answer. See "Per-account egress barrier" below — this is not a feature flag for the barrier itself, which cannot be turned off. |

### Per-account egress barrier

Every path that hands an account's *stored* content outward takes a per-account
lock, and so does `DELETE /users/me`. Without it a deletion receipt could be
followed by that account's plaintext reaching Creek — or a cloud language model
— because neither destination can participate in the journal database's
transaction.

**Outward means both destinations.** The rule is *transport-neutral*: a path
takes the barrier where it transmits content adepthood has stored for this
account, whether the recipient is the account's Creek vault or the language
model behind `services.botmason`. The nine routes it covers are

| Route | Transmits |
| --- | --- |
| `POST /journal/` | vault ingest, and the corpus classifier |
| `PATCH /journal/{entry_id}` | vault ingest / retraction, and the classifier |
| `DELETE /journal/{entry_id}` | vault withdrawal |
| `POST /journal/{entry_id}/resonance` | the reflection pass, vault or cloud |
| `POST /journal/{entry_id}/suggestions/detect` | the entry body, to the cloud |
| `POST /journal/marginalia/{marginalia_id}/essay` | the entry body **and every prior letter**, to the cloud; then the mirror to the vault |
| `POST /corpus/import` | the uploaded document, to the vault and the classifier |
| `POST /corpus/import/bundle` | the uploaded ZIP of a folder's documents, to the vault |
| `PUT /corpus/consent/{source}` | the grant's backfill sweep, to the classifier |

plus the vault pass tick, which belongs to no route.
`POST /journal/transcribe-page` is deliberately outside: its bytes are supplied
by the caller in the same request, so there is nothing stored to leak and no row
an erasure could orphan. `GET /stages/wheel` and `GET /invitations` resolve a
vault client and only ever *read* from it.

The list is derived from the source rather than maintained by hand —
`backend/tests/support/egress_call_graph.py` finds the paths, and
`backend/tests/security/test_egress_barrier_totality.py` fails the build both
for a route nobody classified and for a route claimed as barriered whose dial
no `hold_account` encloses.

**Two halves, and only one of them is optional.**

* *Inside a worker*: a weakly-held `asyncio.Lock` per account. Always taken.
  There is no setting that removes it.
* *Across workers*: a PostgreSQL session advisory lock in its own two-int
  namespace. **PostgreSQL only.** On any other dialect the statements are not
  issued, the deployment reports `incomplete`, and ordering holds within each
  worker and nowhere else.

**Readiness.** `GET /health/ready` carries an `egress_barrier` field —
`ready`, `incomplete`, or `disabled` — and the same state is logged once at
boot with the names of any defects (never their values). `disabled` is a choice
somebody made; `incomplete` is a fault. The probe *reports* this and never gates
on it: a degraded barrier is not an unready pod.

**Deploy ordering — operational, not enforceable in code.** During a rolling
deploy, workers running the previous build do not take this lock at all, so
requests they serve are unordered against requests the new build serves. Nothing
in the application can detect or prevent that; a worker cannot refuse traffic on
behalf of a peer it cannot see. The deploy must therefore either complete
quickly or, if a long mixed-version window is unavoidable and the resulting
partial ordering is not wanted, run with
`ACCOUNT_EGRESS_BARRIER_CROSS_WORKER_ENABLED=false` for the duration and clear
it once every worker is on the new build.

**Failure is asymmetric, on purpose.** If the dedicated lock connection cannot
be opened at all, an egress site refuses with `503 egress_ordering_unavailable`
and sends nothing, while `DELETE /users/me` proceeds and erases. Erasure only
ever reduces exposure and must never be blocked by the ordering mechanism.

**The vault pass tick takes it per dial.** No ontologization pass lives in a
web request or in any one process's memory (#3994): every entry point records
its first stage as a durable row, takes at most one step on it, commits and
returns, and every later step is the vault pass tick's, which each worker runs
over whichever rows are due. A pass therefore outlives the request, the worker
and a deploy; a restarted worker simply ticks the rows it finds. The tick orders
each of its own outbound calls rather than holding the barrier for a whole step,
because a step may run a synchronous linker for minutes, and holding one
account's barrier for that long would make that account's *own* next journal
write, and its own deletion, wait out a step nobody asked about. The cost is one
short acquisition per tick dial instead of one per step.

**Pool pressure.** The barrier borrows no connection from the application pool —
waiting for it must not be able to exhaust the pool it would then need — but it
does open one short-lived `NullPool` connection per held region. A journal write
holds **two** of them (the account barrier and the per-entry serializer) for the
length of its Creek round trip. Budget PostgreSQL `max_connections` at
`2 x concurrent egressing requests` *beyond* the application pool, not inside it.

**Auto-injected by Railway (do not set manually):**

| Variable | Description |
|----------|-------------|
| `DATABASE_URL` | PostgreSQL connection string (from linked database) |
| `PORT` | Port the container should listen on |
| `RAILWAY_ENVIRONMENT` | Railway environment name |
| `RAILWAY_PUBLIC_DOMAIN` | Public domain assigned by Railway |

### Frontend

| Variable | Required | Description |
|----------|----------|-------------|
| `EXPO_PUBLIC_API_BASE_URL` | Yes | Origin of the backend API — scheme and host, no trailing path. This deployment's value is the API origin in [Production origins](#production-origins). Baked in at build time, so it is public in the shipped bundle. |
| `EXPO_PUBLIC_HABIT_DEMO_MODE` | No | Defaults to `false`. The exact value `true` enables fictional habit fixtures only after a failed request with no real cache. Keep disabled outside a purpose-built demo; a successful empty response is always rendered truthfully. |
| `EXPO_PUBLIC_GUMROAD_PRODUCT_URL` | No | Gumroad product page opened by the Get Started CTA. Defaults to `https://creekmasons.gumroad.com/l/aptitude`. |
| `EXPO_PUBLIC_GUMROAD_HELP_URL` | No | Gumroad help article linked from the signup form's "Where's my key?" link. Defaults to `https://help.gumroad.com/article/76-license-keys`. |
| `EXPO_PUBLIC_GOOGLE_CLIENT_ID_WEB` | For Google sign-in on web | Google **Web application** client ID. Baked in at build time and declared as an `ARG` in `frontend/Dockerfile`; unset means "Continue with Google" never renders. |
| `EXPO_PUBLIC_GOOGLE_CLIENT_ID_IOS` | For Google sign-in on iOS | Google **iOS** client ID. Consumed by EAS native builds, not the web Dockerfile. |
| `EXPO_PUBLIC_GOOGLE_CLIENT_ID_ANDROID` | For Google sign-in on Android | Google **Android** client ID. Consumed by EAS native builds, not the web Dockerfile. |
| `EXPO_PUBLIC_SANGHA_INVITE_URL` | No | Permanent, never-expiring Discord invite for the Digital Sangha, opened from Settings in the platform browser. Must be `https`; anything else resolves to nothing. There is deliberately no default — unset means the app never mentions the Sangha, which is an absent invitation rather than a dead link inside a shipped binary. |
| `EXPO_PUBLIC_CREDIT_PACK_URL` | No | Page where BotMason credits are bought, linked from the vault-reading "balance has run out" remedy with a note to buy with the same email address as the Adepthood account. Must be `https`; anything else resolves to nothing. No default — unset means the app neither links to it nor says credits can be bought. |
| `EXPO_PUBLIC_SENTRY_DSN` | No (recommended in prod) | Sentry DSN that crashes caught by the error boundaries are reported to. Baked in at build time like every other `EXPO_PUBLIC_*` value, so it is public — use a client DSN, never a server one. Unset means crashes go to the console only. |
| `EXPO_PUBLIC_SENTRY_ENVIRONMENT` | No | Sentry environment for client reports. Defaults to `development` in dev builds and `production` otherwise. |
| `EXPO_PUBLIC_SENTRY_RELEASE` | No | Version string client reports are tagged with. Defaults to `unknown`. |

---

## Web Compatibility Notes

The frontend is built with React Native + Expo, which compiles to web via
`react-native-web`. A few things to be aware of:

### Token storage
`expo-secure-store` falls back to **localStorage** on web. This is fine for
a web app — tokens are stored in the browser. On native (iOS/Android), it
uses the platform's secure keychain.

### Push notifications
`expo-notifications` and `react-native-push-notification` do **not** work on
web. If you need web push notifications later, you'll need to add a web-specific
implementation using the Web Push API. For now, notification features will
simply be unavailable in the web version.

### Navigation
React Navigation works on web out of the box. URLs map to screens
automatically. Deep links work as expected.

### Gestures and animations
`react-native-gesture-handler` and `react-native-reanimated` have web support.
Drag-and-drop (`react-native-draggable-flatlist`) may behave differently on
web — test these interactions.

---

## Password Recovery

The forgotten-password flow needs two things to work: a path that
delivers the mail, and an origin the link inside it can point at.
Neither has a safe default on a server.

### Set the variables before you deploy the code that reads them

`ENV=production` refuses to boot without a delivering `EMAIL_BACKEND` and
without `APP_BASE_URL`, and both refusals are raised from the startup
lifespan — so they stop the whole API, not just password reset. Deploying
this release onto a service that has never carried these variables is a
restart loop and a 502 across every route while somebody edits settings.

Two steps, in this order:

1. Add `EMAIL_BACKEND`, `RESEND_API_KEY`, `EMAIL_FROM` and `APP_BASE_URL`
   to the service's variables.
2. Deploy.

The refusal is deliberate and should not be softened: a boot that comes up
without them answers 202 to every reset request while nobody can recover
an account, which is the failure that reached production and stayed
invisible.

### Railway blocks outbound SMTP — read this before choosing a backend

**Railway does not permit outbound SMTP below its Pro plan, and it does
not permit it silently.** There is no connection refused, no error in the
logs, and no signal an application can read: the relay adapter opens a
socket that never completes, stalls for its 30-second connect timeout,
and `POST /auth/password-reset/request` answers 202 anyway because the
anti-enumeration contract requires it to. From the outside — and from the
deploy logs — that is indistinguishable from delivery. The user sees the
reset form hang on "Sending…", and then never receives anything.

A relay configured exactly as an earlier version of this document
recommended produced precisely that outage in production. Railway's own
guidance is to use a transactional provider's HTTPS API instead:

- <https://docs.railway.com/networking/outbound-networking>
- <https://station.railway.com/questions/outbound-smtp-blocked-on-my-deployment-732c27ed>

So on Railway, use `EMAIL_BACKEND=resend`. It POSTs to the provider's
send API over HTTPS on port 443, which the platform routes. Keep
`EMAIL_BACKEND=smtp` for hosts you know permit outbound 587.

### Delivery

The backend defaults to a console adapter that simply logs the rendered
email -- safe in dev / test, useless in production. `ENV=production`
refuses to boot on anything but a delivering backend, and builds the
chosen sender eagerly so a missing variable stops the deploy rather than
the first user to ask for a reset.

Recommended setup on Railway, with Resend:

```bash
EMAIL_BACKEND=resend
RESEND_API_KEY=<resend_api_key>     # starts "re_"
EMAIL_FROM=noreply@yourdomain.example
APP_BASE_URL=https://app.yourdomain.example
SECURITY_CONTACT_ADDRESS=security@yourdomain.example
```

Alternative on a host that permits outbound SMTP, with SendGrid:

```bash
EMAIL_BACKEND=smtp
SMTP_HOST=smtp.sendgrid.net
SMTP_PORT=587
SMTP_USERNAME=apikey                # literal string "apikey"
SMTP_PASSWORD=<sendgrid_api_key>    # the API key itself
EMAIL_FROM=noreply@yourdomain.example
APP_BASE_URL=https://app.yourdomain.example
SECURITY_CONTACT_ADDRESS=security@yourdomain.example
```

### The links inside the email

`APP_BASE_URL` is the https origin of the web app, and it is required in
production for the same reason the backend switch is. The reset email
offers each action twice: an `https://…/reset-password?token=…` link the
browser can follow, and the `adepthood://reset-password?token=…` deep
link an installed native build registers. Web is currently the only
client that ships, so without this variable every delivered email carries
only a scheme the recipient's browser refuses -- mail delivered, user
still locked out, and nothing reporting a failure. A boot without it is
refused.

Set it to scheme and host only, with no trailing path; a trailing slash
is tolerated and stripped. It must begin with `https://`, and production
refuses any value that does not — including a bare hostname such as
`app.aptitude.guru`. That is the likeliest wrong value in practice,
because `PROD_DOMAIN` sits a few rows away in the same variable editor and
is exactly that shape; it renders a link no mail client linkifies and no
browser resolves, which is this same outage arriving behind a green boot.
Plain `http://` is refused for a second reason: the link is a bearer token
with a thirty-minute life, and plaintext puts it on the wire.

It is deliberately read from configuration and
never from the request's `Host` or `X-Forwarded-*` headers: those are
chosen by whoever sent the request, so an attacker who requested a reset
for someone else's address could otherwise decide where that person's
reset link -- token included -- points.

The `EMAIL_FROM` address must be:

1. **DKIM/SPF-verified** with the provider. Without verification,
   deliverability collapses for any address the recipient's spam
   filter has not seen before -- which for password recovery means
   the user never gets the link.
2. **Monitored**. Bounce notifications for invalid recipient addresses
   route back to this mailbox, and a user replying to the
   change-notification email lands here too. An unmonitored "noreply"
   address loses both signals.

`SECURITY_CONTACT_ADDRESS` is the inbox printed inside the
change-notification email body so a user whose account was reset
without their consent has an escalation path. Set it to a real,
monitored security inbox before launching to real users; the default
(`security@adepthood.example`) is a placeholder for dev / first-deploy.

Verify the wiring after deploy by hitting `/auth/password-reset/request`
with a known-registered address and confirming the link lands in the
inbox.  The corresponding runbook lives at `RECOVERY-RUNBOOK.md`
(operator-facing: how to investigate a reset that did not arrive).

### Trusted Proxy / X-Forwarded-For

`X-Forwarded-For` is honored only when the socket peer is inside
`TRUSTED_PROXY_CIDRS` (see the variable reference above for the
exact format).  The default is empty, and the resolver **fails
closed**: with nothing configured the header is ignored entirely,
and rate limiting, the invalid-license throttle, and the login /
password-reset audit rows (`LoginAttempt.ip_address`,
`PasswordResetToken.requested_ip`) all key on the raw socket peer
instead -- which behind any real ingress means every client shares
one rate-limit bucket and one audited address.

The same variable governs whether `X-Forwarded-Proto` is trusted.
Until it is set, the app believes it is serving `http`, so the
trailing-slash redirect and any absolute URL it builds stay
`http://` -- which browsers refuse to follow cross-origin.  A
production boot without it set logs a `trusted_proxies_unconfigured`
warning at startup.

Both decisions are taken inside the application, against this one
variable: the forwarded-proto middleware for the scheme, `client_ip`
for the address.  The runtime image starts uvicorn with
`--no-proxy-headers` on purpose.  The explicit negative is required:
that switch is the flag pair `--proxy-headers/--no-proxy-headers`
and it defaults to **enabled**, so merely omitting it leaves
uvicorn's own layer mounted and trusting loopback.  While that layer
is mounted it rewrites the socket peer from the left-most,
caller-chosen `X-Forwarded-For` entry as well as the scheme, before
any application code runs and under a second trust set the app never
sees.

Do **not** set `FORWARDED_ALLOW_IPS`.  It is an environment variable
uvicorn reads directly (a common PaaS copy-paste), and it is the way
that server-side layer gets widened without any flag appearing in
the image's `CMD`.  `--no-proxy-headers` disarms it, and the
application ignores it entirely: `TRUSTED_PROXY_CIDRS` is the only
forwarding trust set that has any effect here.

The innermost trusted proxy must still **set** (replace)
`X-Forwarded-Proto` to the client-facing scheme as a single value
(`proxy_set_header X-Forwarded-Proto $scheme;` in nginx) rather than
pass the caller's through.  The middleware takes the *last* field
line, which is the proxy's only if the proxy actually writes one; a
trusted proxy -- or an L4 hop -- that forwards the caller's header
unmodified hands the caller the scheme, because the caller's line is
then the only line.  `proxy_set_header` replaces, which is why it is
the safe form.  A proxy that appends to an existing header instead
produces a comma-joined value, which is ignored, and the redirect
then falls back to `http://`.  When several field lines arrive, the
last one wins, and only `http`, `https`, `ws`, and `wss` are
accepted.

For self-managed deployments, terminate TLS at a proxy (nginx,
Caddy, Cloudflare) that strips inbound `X-Forwarded-For` and appends
the real peer address, then list only that proxy in
`TRUSTED_PROXY_CIDRS`.  That variable accepts only IP addresses and
CIDR blocks, so the proxy has to reach the app over TCP: a proxy
connected over a unix socket has no IP peer, can never be trusted,
and its `X-Forwarded-Proto` is ignored (redirects stay `http://`).
Operators investigating an abuse report should treat the audit
`ip_address` as authoritative only to the extent the ingress chain,
and this configuration, are trusted.

Once a peer address is resolved, the rate limiter and the
invalid-license throttle key on it a little differently than the
audit rows do: an IPv6 address is grouped onto its delegated prefix
(`IPV6_THROTTLE_PREFIX_LEN`, default `64`) rather than kept exact,
because a residential or cloud subscriber owns an entire delegated
prefix and could otherwise rotate through it to mint one throttle
bucket per address and never trip the cap.  IPv4 is never affected
-- one client, one address.  This changes throttle keys only: the
audit rows (`LoginAttempt.ip_address`,
`PasswordResetToken.requested_ip`) always record the exact address,
never the prefix, so an operator tracing an abusive IP in the audit
log will not find it truncated.  The value IS the prefix length, so
a *smaller* number covers a *larger* delegation.  An integer outside
`1`-`128`, or a non-integer, falls back to the default of `64`
rather than being clamped, since silently disabling the grouping is
worse than ignoring a typo.

`64` is the *smallest* delegation a subscriber receives, not the
typical one.  A customer handed a `/56` still holds 256 `/64`s and a
`/48` holds 65,536, so the hourly caps are divided by that much for
them and the same rotation works one level up.  If you see licence
grinding or signup abuse from IPv6, `IPV6_THROTTLE_PREFIX_LEN=56`
(or `48`) is the lever.  The default stays at `64` because widening
it for everyone would merge unrelated customers on any ISP that does
delegate a `/64` each -- the collateral this setting is deliberately
avoiding on the IPv4 side.

The grouping cuts the other way too, and it is worth knowing before
you debug a support ticket.  A `/64` is exactly one LAN, so an
office or campus on SLAAC, a VPN exit pool, or a NAT64/CGN pool is a
single throttle bucket for all of its users -- against the 60/minute
global default, 5/minute login, and 3/hour password reset.  The
global default is charged *per request path*, so that bucket is one
per path rather than one for the whole API: a shared site reaches it
only when its users converge on the same endpoint.  One further
consequence of the grouping: a throttle key may hold buckets for at
most 512 distinct paths at a time, and past that an unseen path is
billed to a single overflow bucket until its older buckets age out.
That ceiling bounds one key's fan-out so a flood cannot grow the
store without limit, and it is far above what any one user reaches --
but a whole office sharing one `/64` shares the ceiling too.  That is
the same treatment those users would already get behind a NATted
IPv4 address, but it is a change from per-address keying.  If such a
site is your traffic and you see spurious `429`s, setting `128`
restores exact per-address keying, at the cost of reopening the
address-rotation bypass this setting exists to close.

---

## Nightly retention sweep (Railway cron)

Every retention period the owner ratified (the decision record is
`docs/privacy/retention-proposal.md`) is applied by one script,
`backend/scripts/retention_sweep.py`. It removes, in one run, everything that
has passed its period: energy plans, feedback reports, soft-deleted journal
pages, confirmed withdrawal and retraction receipts, erasure receipts,
anonymised sales, sign-in attempts, AI metering rows, expired deny-list
tokens, dead share links, confirmed teardown receipts and finished restore
markers. Open obligations, unconfirmed teardowns, unfinished or still-named
restores and still-claimed sales are never removed. The periods live in
`backend/src/domain/retention.py`; the script restates none of them.

**Nothing is deleted until you create the cron service below.** It is a second
Railway service that runs the backend's own image, executes the script once,
and exits. It does not serve traffic and makes no backup.

### Create the cron service

1. In the Railway project, click **"+ New"** → **"GitHub Repo"** and pick the
   same `adepthood` repository as the backend. Leave the root directory unset,
   exactly as for the backend (the build context is the repository root).
2. Rename the service **`retention-sweep`**.
3. **Settings → Build:** builder **Dockerfile**, Dockerfile path
   `backend/Dockerfile` (the same image as the backend).
4. **Settings → Config-as-code:** leave the config file path **empty**. If
   Railway picked up `backend/railway.toml`, clear it: that file sets the
   backend's `/health` healthcheck, which a job that exits never answers.
5. **Settings → Deploy → Custom Start Command:**
   ```
   python -m scripts.retention_sweep
   ```
   The image's working directory is `/app` and it presets
   `PYTHONPATH=/app/src`, so no other prefix is needed. Do **not** add
   `alembic upgrade head`: the backend service owns migrations.
6. **Settings → Deploy → Cron Schedule:** `17 3 * * *`. Railway reads cron
   schedules in **UTC**, so this is 03:17 UTC every night. Any off-peak
   minute works; avoid the top of the hour, when shared infrastructure is
   busiest.
7. **Settings → Deploy → Restart Policy:** **Never**. A failed sweep should
   show as a failed run, not loop; the next night's run retries every store.

### Reference the backend's variables

In the `retention-sweep` service's **Variables** tab, click **"+ New
Variable"** → **"Add Reference"**, and reference these from the **backend**
service, so the two can never drift:

| Variable | Reference | Why |
|----------|-----------|-----|
| `DATABASE_URL` | `${{backend.DATABASE_URL}}` | The database to sweep. Required. |
| `RESTORE_ID` | `${{backend.RESTORE_ID}}` | Only if the backend sets it: the sweep then keeps the restore marker the startup gate names. |

That is all. No sweep decrypts anything, so **do not** reference
`JOURNAL_ENCRYPTION_KEYS`; nor `SECRET_KEY`, any provider key, or any
managed-vault variable. The fewer secrets the job holds, the less a leak of it
exposes.

### First run: dry run, then apply

Before the first scheduled run, look at what it would do:

1. Temporarily set the Custom Start Command to
   `python -m scripts.retention_sweep --dry-run`.
2. Deploy the service (**Deploy** button, or wait for the schedule). A dry run
   counts and changes nothing.
3. Read the counts (below). Large first-night numbers are expected: every
   period starts applying at once, to rows that may be years old.
4. Restore the start command to `python -m scripts.retention_sweep`. From then
   on, the schedule runs it every night.

This is the only way to dry-run the sweep: on the platform, with the cron
service's own referenced variables. It is never run from a checkout with a
pasted database URL (#3998).

### Reading the counts

Each run's logs (service → **Deployments** → the run → **Logs**) carry one line
per store and a closing line, and nothing else: no id, email, IP, token or
content.

```
retention_sweep_store store=loginattempt mode=apply eligible=412 deleted=412 blocked=0 duration_ms=38
retention_sweep_store store=journalwithdrawalobligation mode=apply eligible=3 deleted=3 blocked=1 duration_ms=12
retention_sweep_store_failed store=gumroadsale mode=apply error=OperationalError duration_ms=5003
retention_sweep_done mode=apply stores=13 failed=1
```

- `eligible`: rows past their period now. On a dry run, what would go.
- `deleted`: rows removed (always `0` on `--dry-run`). Equal to `eligible`
  unless a row changed between the count and the delete.
- `blocked`: rows past the period that the rules hold anyway: an open vault
  withdrawal, an unconfirmed teardown, an unfinished or still-named restore, a
  sale a course grant or licence binding still names, a soft-deleted page
  whose essay withdrawal is unsettled, or a share link that was used up but
  never expired or revoked (no column records when it ran out). A blocked
  count that grows night after night means something is stuck upstream.
- `duration_ms`: how long the store took.
- `retention_sweep_store_failed`: that store's transaction was rolled back
  and the error is named by class only. The other stores still ran, and the
  run exits `1`, so Railway marks it failed. Fix the cause; the next run picks
  up everything that store missed.

A second run straight after a successful one reports `eligible=0 deleted=0`
for every store.

---

## One-off maintenance job

Two programs that change production data run once, on demand: the journal-key
rotation sweep ([Journal Encryption at Rest](#journal-encryption-at-rest)) and
restore suppression ([Restoring, step by step](#restoring-step-by-step)). Each
needs the production database URL, and the sweep and the reapply also need the
journal key. Neither is ever run from an operator's machine: each runs as a
one-off job on Railway, a temporary service built from the backend's image that
references the backend's own variables, so neither secret leaves the platform
and the public TCP proxy stays off (#3998). The retention dry run needs no job:
it runs on the cron service ([First run](#first-run-dry-run-then-apply)).

1. **Create a temporary service** exactly as steps 1, 3 and 4 of "Create the
   cron service" say: same repository, root directory unset, Dockerfile
   `backend/Dockerfile`, and **no** config file (the backend's
   `backend/railway.toml` sets a `/health` healthcheck a job never answers).
   Name it for the work, e.g. `key-rotation-job`. Set **Restart Policy:
   Never**, set no cron schedule, and give it no public domain.
2. **Reference only what the program needs**, from the backend service
   (**Variables** → **"+ New Variable"** → **"Add Reference"**):

   | Program | References |
   |---------|------------|
   | `scripts.journal_encryption_sweep` | `DATABASE_URL`, `JOURNAL_ENCRYPTION_KEYS` |
   | `scripts.restore_suppression export` | `DATABASE_URL` |
   | `scripts.restore_suppression reapply` | `DATABASE_URL`, `JOURNAL_ENCRYPTION_KEYS` |

   `[HUMAN ACTION]` Railway's documentation (read 2026-12-11) does not say
   whether a reference to a sealed variable resolves. If the job's
   `JOURNAL_ENCRYPTION_KEYS` comes through empty, the sweep refuses with exit
   `3` before it opens a database session, and says the variable is not
   configured. In that case the operator must set the value on the job service
   itself, from the escrow, and seal it there. Either way, the sweep's
   fingerprint check confirms the job holds the keys the backend deployed.
3. **Set the start command** to the program, as the procedure gives it (for
   example `python -m scripts.journal_encryption_sweep audit`), and deploy. The
   image's working directory is `/app` and it presets `PYTHONPATH`, so no
   prefix is needed. Do **not** add `alembic upgrade head`: the backend owns
   migrations.
4. **Read the deploy log.** The program runs once and exits. Each one prints
   counts and closed status words only: never row content, key material, a
   connection string or an account identifier. It exits non-zero on any
   failure, and a failed connection is named by its class alone. The exit
   codes are given with each program.
5. **Run the next step** by changing the start command and deploying again.
6. **Delete the service**, and any volume attached to it, as soon as the last
   step has run. A standing service that holds the key is a standing way to run
   code with it.

---

## Monitoring and Operations

### Health check

Three probes are served. Point them at the API origin from
[Production origins](#production-origins) — the web origin answers every path
with the SPA's HTML, so a 200 from it means nothing.

| Path | Answers | Healthy body |
|------|---------|--------------|
| `/health/live` | Is the process responsive? | `{"status": "alive"}` |
| `/health/ready` | Process **and** database serving? | `{"status": "ready", "database": "connected"}` |
| `/health` | Both, legacy combined shape | `{"status": "healthy", "database": "connected", "content_version": "<sha>"}` |

Railway pings `GET /health` every 30 seconds. It is kept for the probes already
configured against it; new checks should use the split pair, so that liveness
and readiness can be configured independently. `/health/live` has no database
dependency on purpose — it stays 200 through a database outage, so a failing
liveness probe means the *process* is wedged and restarting it is the right
response, while a failing readiness probe means drop this instance from
rotation and leave it running.

`content_version` is the sha of the vendored content pin the running image was
built with, so a deploy that silently shipped stale content is visible without
opening a shell.

A 503 from `GET /health` or `GET /health/ready` means the database is
unreachable. A 503 from an application route does not: `ai_suspended` is the
operator's own incident switch (`PRIVACY_SUSPEND_EXTERNAL_AI`), and the
generation slot fails closed with its own code.

### When an AI provider balance runs out

**There is no shared balance any more.** Since ADR 0009 phase (a) (#3067) no
request is sent on the server's own provider account: every vendor call carries
the writer's own key, and `services.botmason._resolve_api_key` refuses any other
before a client is built. The `503 llm_service_credit_exhausted` code that once
reported a spent server balance is retired with it; no route can emit it. If a
vendor call is ever made on `LLM_API_KEY`, that is a privacy incident
(`docs/ops/privacy-incident-response.md`), not a billing one.

**A writer's own key coming back empty** is `402 llm_credit_exhausted`, logged
once at `INFO` on the `services.botmason` logger with `provider` and the
provider's own words on the attached exception. It is not an outage and not
retried: the writer has already been told, in words they can act on, to top up
their own provider account. Do not page on it; it is there so that a support
question has an answer. A page read is called from the writer's device straight
to their vendor, so a spent key there never reaches the server or its logs.

### Verifying allowlisted models still resolve

An LLM provider retires a date-pinned model on a published schedule, and after
that date every request naming it comes back `404` — which the app surfaces as
`502 llm_provider_error` on every resonance pass, reflection, and journal
transcription. The test suite cannot see this coming: it mocks the provider, so
the allowlist in `backend/src/services/botmason.py` is never compared with what
the provider actually offers.

The `live` lane closes that gap by reconciling the allowlist against the
provider's own catalogue (`GET /v1/models`). It is opt-in, costs no tokens, and
never runs in ordinary CI:

```bash
cd backend
LIVE_MODEL_CHECK=1 ANTHROPIC_API_KEY=sk-ant-... \
  python -m pytest tests/live -m live -q --no-cov
```

`.github/workflows/live-model-check.yml` runs it every Monday with the
repository's `ANTHROPIC_API_KEY` secret, and **files an issue** when a model has
been retired rather than leaving a red scheduled run for someone to notice.
Three outcomes are kept distinct on purpose:

| What happened | Job | Reported as |
| --- | --- | --- |
| An allowlisted id is gone from the catalogue | Red | Issue: *live model check found a retired Anthropic model* |
| Provider unreachable (429/5xx/transport) | Green | `::warning::` + run-summary line — no verdict was reached, so none is claimed |
| `ANTHROPIC_API_KEY` missing/expired, or the catalogue endpoint moved | Red | Issue: *live model check cannot reach a verdict* — the states in which this check would otherwise skip forever while reporting success |

When an issue is filed, remove or replace the id in **both** `allowed_models`
and `vision_models` (and `default_model` if it was the default), and update
`backend/src/services/llm_pricing.py` — a priced-but-unallowlisted model fails
its own guard.

### Vault egress ignores proxy environment variables

A vault a user connects for themselves is dialled at the IP address its
URL was checked at: the hostname is resolved once, every answer is
judged, and the approved address is written into the URL the socket
actually opens to, so no second lookup sits between the verdict and the
connect for a rebound DNS record to win. Holding that shut costs one
more thing, and it is the surprising one. The connection pool those
vaults use is built around an explicit transport, and httpx only reads
`HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` for a client built with no
transport at all — passing one leaves the proxy mounts empty. **Ambient
proxy variables are ignored on this path by design**, because a proxy
would resolve the hostname itself, which is exactly the bypass the pin
exists to close.

On a deployment where an egress proxy is the *only* route out, that has
a consequence worth knowing before you spend an hour on it: user-connected
vaults cannot be reached at all, and every vault capability degrades to
the local pipeline. Nobody loses any writing — degrading rather than
failing is the designed behavior — but the vault sits silently unused.

The symptom arrives in one of two shapes, and they are not
interchangeable. A refused or reset connection is attributed
`unreachable`; a SYN the network drops runs the deadline out first and
is attributed `timed_out`. Those two are the attribution vocabulary, not
what reaches a log aggregator. The string to grep is the one static
record this seam emits per attempt, `creek vault outcome`, whose
`outcome` field carries `vault_unavailable` for the first case and
`vault_timeout` for the second, with `capability` set to
`creek.handshake`. Looking for only one of the two sends you hunting a
network that is behaving exactly as reported.

The remedy is to allow the backend direct egress to the vault's host
and port, or to accept the local fallback. It is **not** to move the
deployment onto `CREEK_VAULT_URL`. That path is unpinned — built with no
transport, so it does still honor ambient proxy variables, and that,
rather than any special case for `localhost`, is why a developer running
a vault at `http://localhost:8000` sees none of this — but it
configures one deployment-wide vault bound to a single user and it is
**deprecated** (`backend/.env.example`, ADR 0004). Reaching for it to
get around this trades a security control for a road that is being
removed.

### Demand-provisioned managed-vault operations

Private-vault activation is explicit and asynchronous. `POST /vault/activation`
creates or replays one account-scoped activation; `GET /vault/activation`
returns only stable progress; and `POST /vault/activation/retry` reuses the same
activation or Creek job after a retryable failure. The committed
`backend/openapi.json` is the authoritative request/response contract. It never
contains the vault endpoint or credential.

The client consumes Creek provisioning contract 2.0. Ordinary Fly activation
moves directly from `pending` through `provisioning` to `ready` after the
authenticated connection handoff. Its closed `custody_mode` is
`provider_managed`: Fly and privileged Adepthood or Creek operators can access
stored bytes, and operator/provider-held material permits unattended restart.
There is no client passphrase, recovery key, wrapped artifact, download, or
confirmation step. `wrapped_artifact_only` is a historical-row marker, not a
claim that old client material ever protected Fly storage. Any future attested
mode requires a new explicit contract; never infer it from state or
`attested_confidential`.

Configure the three `CREEK_PROVISIONING_*` variables above with mounted secret
files. Adepthood commits its local job identity before contacting Creek and
releases every database transaction before network I/O. Creek posts the
completed URL and one-time credential to
`POST /internal/vault-provisioning/completions`; that endpoint authenticates the
dedicated handoff bearer before parsing the body, encrypts the credential at
rest through `UserVaultConfig`, and returns no body. Provisioned connection URLs
are never returned by the frontend-facing connection route.

Account deletion first writes a detached, content-free teardown receipt and
then requests Creek deletion outside the database transaction. Local erasure
continues during a Creek outage. A background recovery pass polls active jobs
and unconfirmed teardowns every 30 seconds; it starts without delaying server
readiness and is cancelled before the shared HTTP pool closes. Until Creek
confirms `deleted`, the receipt is
visible to administrators at `GET /admin/vault-teardowns`; it retains only the
opaque Creek job id and cleanup state, with no user id, URL, credential, or
content. A `failed` row with `retryable=true` means the next reconciliation must
reissue deletion. A non-retryable row needs operator investigation; never copy
provider response bodies or credentials into the receipt while resolving it.
Confirmed receipts are removed on reconciliation because their sole retention
purpose has ended.

### Error monitoring

Both sides report unhandled errors to **Sentry** when a DSN is configured
(`SENTRY_DSN` on the backend, `EXPO_PUBLIC_SENTRY_DSN` on the frontend), and
run normally with one startup line when it is not. Grep the boot log for
`error_monitoring_enabled` / `error_monitoring_disabled` to see which state a
deployment is in.

Sentry is therefore a **third-party recipient of adepthood error reports**, and
the privacy policy has to say so. What a report carries is deliberately narrow:
each side builds the event from an allowlist, so anything not named below is
never copied, whatever the SDK or a future change attaches.

- **Backend** (`backend/src/sentry.py`, `scrub_event`, run as `before_send`).
  The event is rebuilt, not filtered. It keeps `event_id`, `timestamp`,
  `platform`, `level`, `environment` and `release`; the SDK's name and version;
  the `request_id` tag; and the request context (request id, path and method).
  Per exception, it keeps the type and module, the mechanism's type and
  `handled` flag, and each frame's file name, function, line number and
  `in_app` flag. The exception's message is **not** sent: its value is replaced
  by a content-free reason code the exception declares, or `message_withheld`.
  Source context, local variables, `abs_path`, request bodies, log entries,
  `extra` and breadcrumbs are never copied. Credential redaction then runs over
  the strings that survived, as a second lock. If an event cannot be rebuilt,
  a minimal event naming only the environment and release is sent instead. The
  SDK is also started with `default_integrations=False`,
  `include_local_variables=False`, `max_breadcrumbs=0`,
  `attach_stacktrace=False`, `send_default_pii=False` and
  `traces_sample_rate=0.0`.
- **Frontend** (`frontend/src/observability/sentryEnvelope.ts`, `buildEvent`).
  Every key is written by hand: `event_id`, `timestamp`, `platform`, `level`,
  `environment`, `release`, the exception type (from a closed list, else a
  fallback), the value `message_withheld`, and which error boundary caught it
  (boundary and feature name, each from a closed list). The message and the
  React component stack are not sent. There are no breadcrumbs anywhere in the
  design.
- **Neither** sends journal, transcription or reflection content, request
  bodies, credentials, or user identity (not even an opaque id today).

Who can read these reports is whoever is a member of the Sentry organisation;
the quarterly review in
[docs/ops/platform-access.md](docs/ops/platform-access.md#6-quarterly-review)
checks that list.

### Logs

```bash
# Via CLI
railway logs

# Or: Railway dashboard → Service → Deployments → click a deploy → Logs
```

### Database access

There is no standing console. See
[docs/ops/platform-access.md, Break-glass](docs/ops/platform-access.md#5-break-glass).

### Restarting a service

Railway dashboard → Service → **"Restart"** button. Or push a new commit.

---

## Troubleshooting

| Problem | Cause | Fix |
|---------|-------|-----|
| Backend deploy fails immediately | Missing `SECRET_KEY` or invalid `ENV` | Check logs. The app fails fast on bad config — set all required env vars |
| `503` on `/health` | Database not connected | Verify PostgreSQL is linked (step 3c). Check `DATABASE_URL` is in the service's variables |
| CORS errors in browser console | `PROD_DOMAIN` doesn't match frontend URL | Set `PROD_DOMAIN` to the exact frontend URL (with `https://`). Redeploy backend |
| Frontend shows blank page | `EXPO_PUBLIC_API_BASE_URL` not set or wrong | Check the variable is set on the frontend service. Redeploy (it's baked at build time) |
| Frontend routes return 404 | nginx not configured for SPA | Make sure `nginx.conf` has the `try_files` fallback to `index.html` |
| `alembic upgrade head` fails on deploy | Migration files missing or DB schema mismatch | Run `railway logs` to see the error. You may need to create an initial migration |
| Slow cold starts | Free tier or single worker | Upgrade Railway plan and/or increase `WEB_CONCURRENCY` |
| Rate limit errors (429) | Too many requests from one client key: a single path's floor (60/minute, or its burst floor) or the per-client overall ceiling across every path (600/minute) | Rate limits reset on container restart. In-memory by design — not persistent across deploys, and per worker process, so the effective budget is `WEB_CONCURRENCY` x each limit. If every user is refused at once, check `TRUSTED_PROXY_CIDRS`: unset, all clients share one key and one ceiling |
| Vault features silently fall back to local; `creek vault outcome` logs show `vault_unavailable` or `vault_timeout` | Network mandates an egress proxy — user-connected vaults ignore proxy env vars by design (the destination is IP-pinned) | Allow direct egress from the backend to the vault host and port, or accept the local fallback. See [Vault egress ignores proxy environment variables](#vault-egress-ignores-proxy-environment-variables) |

---

## Pre-deploy Checklist

Run the automated checks before deploying:

```bash
./scripts/pre-deploy-check.sh
```

This runs:
1. Backend tests (90% coverage minimum)
2. Frontend tests
3. All pre-commit hooks
4. Docker image build

**Manual checklist:**
- [ ] `SECRET_KEY` is a cryptographically random string (not `replace-me`)
- [ ] `JOURNAL_ENCRYPTION_KEYS` holds a freshly generated Fernet key, unique to this environment
- [ ] `JOURNAL_ENCRYPTION_KEYS`, `SECRET_KEY` and every provider secret are in offline escrow, then
      sealed; the Postgres public TCP proxy is off ([docs/ops/platform-access.md](docs/ops/platform-access.md#4-standing-rules))
- [ ] `ENV=production` on the backend
- [ ] `PROD_DOMAIN` matches your frontend URL(s) exactly, with `https://`
- [ ] `EXPO_PUBLIC_API_BASE_URL` on the frontend matches your backend URL
- [ ] PostgreSQL is linked to the backend service
- [ ] Health check returns `{"status":"healthy","database":"connected",...}`
- [ ] Alembic migrations are up to date (if configured)
- [ ] `BOTMASON_PROVIDER` is set. `stub` is fine to start, but it means only writers with their own API key get AI
      features; everyone else is told to add credits or a key (#3096)
- [ ] `BOTMASON_STUB_SEAM` is unset (every deployed environment refuses to boot with it armed)
- [ ] `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` are unset, or each names exactly its provider's
      registered `https` host in `backend/src/privacy/recipients.py`. Production refuses to boot
      on any other value, such as an unregistered AI gateway (#3065)

---

## Cost Estimate (Railway)

Railway's Hobby plan ($5/month) includes:
- 8 GB RAM, 8 vCPU shared across services
- 100 GB outbound bandwidth
- PostgreSQL included

For a low-traffic web app, this is more than sufficient. You only pay for
actual resource usage beyond the $5 credit.

---

## Mobile Deployment (Expo EAS)

Once the web app is running, you can also ship native iOS/Android builds via
Expo Application Services (EAS). The same backend serves both web and mobile.

### Prerequisites

- An [Expo](https://expo.dev) account
- EAS CLI: `npm install -g eas-cli && eas login`

### Set the API URL

```bash
eas secret:create --name EXPO_PUBLIC_API_BASE_URL \
  --value https://your-backend.up.railway.app
```

### Build

```bash
cd frontend
eas build --platform all --profile production
```

### Submit to app stores

```bash
eas submit --platform all
```

The mobile app connects to the same Railway backend. CORS is not relevant for
native apps (only browsers enforce CORS), but the backend's rate limiting and
JWT auth apply to all clients equally.
