# syntax=docker/dockerfile:1.7
###############################################################################
# Quantra orchestrator: the HTTP API.
#
# Two stages: `builder` installs the locked dependencies into /opt/venv with
# uv; `runtime` is a slim Python image with that venv and the source, running
# as an unprivileged user (uid 10001).
#
# Build context is backend/; the named context `repo` (the repository root)
# supplies the licence files copied into the image:
#
#   docker build --build-context repo=.. -f services/orchestrator/Dockerfile .
#
# Runtime: BUILD_SHA (build argument) is reported by /health and /v1/version;
# ORCHESTRATOR_PORT defaults to 8080; everything else comes from the
# environment (see docs/configuration.md). The image also carries
# alembic.ini, migrations/ and the runtime scripts under /app so the
# one-shot migrate and seed containers run from the image alone.
###############################################################################

ARG PYTHON_VERSION=3.12
# Same uv version as CI (.github/workflows/ci.yml).
ARG UV_VERSION=0.11.14

# ----------------------------- builder stage ---------------------------------
FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv
FROM python:${PYTHON_VERSION}-slim-bookworm AS builder

ENV UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    UV_PYTHON_DOWNLOADS=never \
    UV_PROJECT_ENVIRONMENT=/opt/venv

COPY --from=uv /uv /usr/local/bin/uv

WORKDIR /app

# Workspace metadata first so the dependency layer caches across source-only
# edits. README.md files travel alongside their pyproject.toml because
# hatchling validates the `readme = "README.md"` field during the editable
# install in the next layer; missing the file fails the build with
# `OSError: Readme file does not exist`.
COPY pyproject.toml uv.lock ./
COPY packages/common/pyproject.toml packages/common/README.md packages/common/
COPY services/market_data/pyproject.toml services/market_data/README.md services/market_data/
COPY services/orchestrator/pyproject.toml services/orchestrator/README.md services/orchestrator/
COPY services/md_ingester/pyproject.toml services/md_ingester/README.md services/md_ingester/

# Dependencies only, so this layer is cached across source edits. Workspace
# members are installed in the second sync, once their source is present
# (the md-ingester package force-includes its configs directory, which a
# source-less editable build would miss). The `sheets` extra installs
# QuantLib for POST /v1/option-sheets/generate; without it that route
# answers 503.
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --package quantra-orchestrator --extra sheets --no-install-workspace

# The orchestrator imports the md-ingester package for the market-data import
# routes (shared writer and CSV parser).
COPY packages/common packages/common
COPY services/orchestrator services/orchestrator
COPY services/md_ingester services/md_ingester

RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --package quantra-orchestrator --extra sheets

# ----------------------------- runtime stage ---------------------------------
FROM python:${PYTHON_VERSION}-slim-bookworm AS runtime

LABEL org.opencontainers.image.title="quantra-orchestrator" \
      org.opencontainers.image.description="Quantra API (orchestrator) of the Quantra derivatives pricing platform" \
      org.opencontainers.image.source="https://github.com/joseprupi/quantra" \
      org.opencontainers.image.licenses="BSD-3-Clause"
COPY --from=repo LICENSE THIRD_PARTY_NOTICES.md /usr/share/licenses/quantra/

# BUILD_SHA is injected at `docker build --build-arg BUILD_SHA=...` time and
# baked into the image's environment so `GET /health` reports the SHA the
# image was cut from. Defaults to "dev" so `docker build` works without args.
ARG BUILD_SHA=dev

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:${PATH}" \
    BUILD_SHA=${BUILD_SHA}

RUN groupadd --system --gid 10001 quantra \
    && useradd --system --uid 10001 --gid quantra --create-home --home-dir /home/quantra quantra

COPY --from=builder /opt/venv /opt/venv
COPY --from=builder /app/packages/common /app/packages/common
COPY --from=builder /app/services/orchestrator /app/services/orchestrator
COPY --from=builder /app/services/md_ingester /app/services/md_ingester

# Assets for the one-shot containers that reuse this image: `migrate` runs
# Alembic from /app and then scripts/set_role_passwords.py; the seed
# containers run the seed scripts. backend/scripts holds only runtime
# scripts (maintainer tools live in backend/tools and stay out of the image).
COPY alembic.ini /app/alembic.ini
COPY migrations /app/migrations
COPY scripts /app/scripts

# Some generated source files carry restrictive permissions from the code
# generator's umask; make everything readable by the runtime user.
RUN chmod -R a+rX /app/packages /app/services /app/alembic.ini /app/migrations /app/scripts

WORKDIR /app
USER quantra

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import urllib.request, os; \
url = f'http://127.0.0.1:{os.getenv(\"ORCHESTRATOR_PORT\", \"8080\")}/health'; \
urllib.request.urlopen(url, timeout=3).read()" || exit 1

CMD ["python", "-m", "quantra_orchestrator"]
