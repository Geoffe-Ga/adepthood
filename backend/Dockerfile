# --- Build stage ---
FROM python:3.12-slim AS builder

WORKDIR /app

# Install system dependencies for asyncpg
RUN apt-get update && \
    apt-get install -y --no-install-recommends gcc libpq-dev && \
    rm -rf /var/lib/apt/lists/*

# NOTE: Railway's build context for this Dockerfile is the repo root (the
# `dockerfilePath` in backend/railway.toml is `backend/Dockerfile`, and
# Railway does not override the service root directory).  All COPY paths
# below are therefore rooted at the repo root and reference `backend/`
# explicitly.  See backend/Dockerfile.dockerignore for context exclusions.
COPY backend/requirements-lock.txt .
RUN pip install --no-cache-dir --prefix=/install -r requirements-lock.txt

# --- Runtime stage ---
FROM python:3.12-slim

WORKDIR /app

# Runtime dependencies for asyncpg and the one-shot privilege drop. ``setpriv``
# applies no-new-privileges while clearing supplementary groups, so neither the
# migration nor application process can regain the bootstrap identity.
RUN apt-get update && \
    apt-get install -y --no-install-recommends libpq5 util-linux && \
    rm -rf /var/lib/apt/lists/*

COPY --from=builder /install /usr/local
COPY backend/src/ src/

# Source files use top-level absolute imports (`from database import ...`,
# `from routers.auth import ...`) — consistent with the test harness, which
# prepends `backend/src` to sys.path in conftest.py.  Mirror that for the
# container by exposing /app/src on PYTHONPATH so `python -m uvicorn main:app`
# can resolve those imports at runtime.
ENV PYTHONPATH=/app/src

# Alembic config + migration scripts.  ``alembic upgrade head`` is invoked in
# the CMD below and applies any pending schema changes on every deploy.
# migrations/env.py itself reads DATABASE_URL (normalized to the asyncpg
# driver) and sets ``sqlalchemy.url`` on the Alembic config.
COPY backend/alembic.ini ./
COPY backend/migrations/ migrations/

# Vendored course content (manifest + chapter markdown bodies + assets).  The
# content repository and the startup seeder resolve this at /app/content
# (``parents[2]/content`` from src/services); omitting it leaves the running
# image with no manifest, so ``/health`` reports ``content_version: none`` and
# every stage seeds empty (#773 — the prod symptom of #767).  The matching
# ``!backend/content`` negation in Dockerfile.dockerignore keeps the .md bodies
# from the blanket ``*.md`` exclusion.
COPY backend/content/ content/

# The maintenance programs a one-off job runs from this same image. The nightly
# retention sweep is a Railway cron service (#3266); the key-rotation sweep and
# restore suppression are temporary job services (#3998), so the database URL
# and the journal key never leave the platform. Each start command is
# ``python -m scripts.<name>`` (DEPLOYMENT.md, "One-off maintenance job"). Only
# these ship; the rest of backend/scripts is operator and CI tooling.
COPY backend/scripts/__init__.py \
     backend/scripts/retention_sweep.py \
     backend/scripts/journal_encryption_sweep.py \
     backend/scripts/restore_suppression.py \
     scripts/

# Keep runtime file-mount ownership deterministic across Railway deployments.
# The operator installs each credential for this identity with mode 0400; the
# bootstrap changes only the mount directory. Pinning both ids prevents a
# base-image allocation change from locking the application out or making a
# differently owned credential look trustworthy.
RUN groupadd --gid 10001 appuser && \
    useradd --uid 10001 --gid 10001 --create-home appuser

# Railway volumes are root-owned when first attached. The entrypoint performs
# one root-only operation: it initializes the fixed secret mount directory.
# It then irreversibly drops to the pinned identity before running CMD; bearer
# files and the rest of the volume are never recursively changed.
COPY --chmod=0555 backend/docker/backend-entrypoint.sh /usr/local/bin/adepthood-backend-entrypoint
COPY --chmod=0555 backend/docker/verify-secrets-mount.sh /usr/local/bin/adepthood-verify-secrets-mount
ENTRYPOINT ["/usr/local/bin/adepthood-backend-entrypoint"]

EXPOSE 8000

# Run migrations then start the server.  We import `main:app` (not
# `src.main:app`) because PYTHONPATH is set to /app/src; this matches the
# module layout used in tests.
#
# --no-proxy-headers explicitly disables uvicorn's ProxyHeadersMiddleware.  The
# switch is the pair --proxy-headers/--no-proxy-headers and it defaults to
# ENABLED, so leaving it out is not the same as turning it off: the layer would
# still mount, trusting whatever FORWARDED_ALLOW_IPS names (default 127.0.0.1).
# That matters because the layer rewrites scope["client"] from the left-most --
# i.e. caller-chosen -- X-Forwarded-For entry as well as the scheme from
# X-Forwarded-Proto, before any application code runs and under a second trust
# set the app never sees.  With it off, the application owns the whole
# forwarding policy against TRUSTED_PROXY_CIDRS: the forwarded-proto middleware
# for the scheme, client_ip for the address.  One trust set, one parser.  The
# flag also disarms FORWARDED_ALLOW_IPS, which would otherwise re-arm that layer
# from the environment without any flag appearing in this CMD.
#
# --no-access-log: uvicorn's own access line is the raw request line, query
# string included -- and a journal search travels as ?search=<the user's words>
# (#3064). The app's adepthood.access record (method, route template, status,
# latency, trace id) is the only access record; observability.configure_logging
# also disables the uvicorn.access logger, for a host that starts uvicorn
# without this CMD.
CMD ["sh", "-c", "python -m alembic upgrade head && python -m uvicorn main:app --host 0.0.0.0 --port ${PORT:-8000} --workers ${WEB_CONCURRENCY:-2} --no-proxy-headers --no-access-log"]
