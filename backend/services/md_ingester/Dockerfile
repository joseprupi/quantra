# syntax=docker/dockerfile:1.7
###############################################################################
# Quantra market-data ingester (command-line jobs).
#
# Two stages: `builder` installs the locked dependencies into /opt/venv with
# uv; `runtime` is a slim Python image with that venv and the source, running
# as an unprivileged user (uid 10001).
#
# Build context is backend/; the named context `repo` (the repository root)
# supplies the licence files copied into the image:
#
#   docker build --build-context repo=.. -f services/md_ingester/Dockerfile .
#
# Runtime: the entry point is the `quantra-md-ingester` command; pass a
# subcommand and its arguments as the container command, e.g.
# `ingest --source treasury --lookback-days 10`.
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
# install; missing the file fails the build with
# `OSError: Readme file does not exist`.
COPY pyproject.toml uv.lock ./
COPY packages/common/pyproject.toml packages/common/README.md packages/common/
COPY services/market_data/pyproject.toml services/market_data/README.md services/market_data/
COPY services/orchestrator/pyproject.toml services/orchestrator/README.md services/orchestrator/
COPY services/md_ingester/pyproject.toml services/md_ingester/README.md services/md_ingester/

# Dependencies only, so this layer is cached across source edits. The package
# itself is installed in the second sync, once its source (and the configs
# directory it force-includes) is present.
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --package quantra-md-ingester --no-install-workspace

# Members the ingester links against: itself + the shared library.
COPY packages/common packages/common
COPY services/md_ingester services/md_ingester

RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --package quantra-md-ingester

# ----------------------------- runtime stage ---------------------------------
FROM python:${PYTHON_VERSION}-slim-bookworm AS runtime

LABEL org.opencontainers.image.title="quantra-md-ingester" \
      org.opencontainers.image.description="Market-data ingester jobs of the Quantra derivatives pricing platform" \
      org.opencontainers.image.source="https://github.com/joseprupi/quantra" \
      org.opencontainers.image.licenses="BSD-3-Clause"
COPY --from=repo LICENSE THIRD_PARTY_NOTICES.md /usr/share/licenses/quantra/

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:${PATH}"

RUN groupadd --system --gid 10001 quantra \
    && useradd --system --uid 10001 --gid quantra --create-home --home-dir /home/quantra quantra

COPY --from=builder /opt/venv /opt/venv
COPY --from=builder /app/packages/common /app/packages/common
COPY --from=builder /app/services/md_ingester /app/services/md_ingester

RUN chmod -R a+rX /app/packages /app/services

WORKDIR /app
USER quantra

ENTRYPOINT ["quantra-md-ingester"]
CMD ["--help"]
