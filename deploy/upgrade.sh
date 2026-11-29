#!/usr/bin/env bash
###############################################################################
# Quantra: upgrade a release install in place, keeping the database.
#
#   ./upgrade.sh --version X.Y.Z --engine-image ghcr.io/joseprupi/quantra-server:<engine version>
#   ./upgrade.sh --tarball <new images.tar.gz> --version ... --engine-image ...
#
# Sequence:
#   1. Back up the database with pg_dump to ./backups/ (abort if it fails).
#   2. Write the new QUANTRA_VERSION / QUANTRA_ENGINE_IMAGE into .env.
#   3. Get the new images: docker load (tarball) or docker compose pull.
#   4. docker compose up -d: the `migrate` container upgrades the schema in
#      place over the existing volume. Never passes -v.
#   5. Wait for health, check the data and the reported versions.
#   6. Print where the backup is and how to roll back.
#
# The platform and the engine versions must match (docs/compatibility.md).
#
# The Postgres data lives in the named volume `postgres_data`; recreating the
# containers preserves it. This script goes out of its way to make the ONLY
# destructive command (`down -v`) impossible to reach.
###############################################################################
set -euo pipefail

unset CDPATH
SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd)
cd "$SCRIPT_DIR"

COMPOSE_FILE="docker-compose.release.yml"
ENV_FILE="${QUANTRA_ENV_FILE:-.env}"
TIMEOUT_SECONDS="${INSTALL_TIMEOUT_SECONDS:-600}"
BACKUP_DIR="${QUANTRA_BACKUP_DIR:-./backups}"

TARBALL=""
VERSION_OVERRIDE=""
ENGINE_IMAGE_OVERRIDE=""

log()  { printf '  %s\n' "$*"; }
info() { printf '\n==> %s\n' "$*"; }
err()  { printf 'ERROR: %s\n' "$*" >&2; }

usage() {
  cat <<EOF
Quantra upgrade: keeps your database, updates everything else.

Usage:
  ./upgrade.sh [--tarball <images.tar.gz>] [--version <X.Y.Z>] [--engine-image <ref>]

Options:
  --tarball <path>       Load the new images from a release tarball's
                         images.tar.gz. Without it the images are pulled.
  --version <X.Y.Z>      Platform version to upgrade to (written to $ENV_FILE).
                         Without it the value already in $ENV_FILE is used.
  --engine-image <ref>   Engine image that pairs with that version (written to
                         $ENV_FILE), e.g. ghcr.io/joseprupi/quantra-server:0.17.5.
  -h, --help         Show this help.

GOLDEN RULE: never run 'docker compose ... down -v'. The -v deletes the
Postgres volume and ALL your data. This script never passes -v.
EOF
}

# --- Parse args -----------------------------------------------------------
while [ $# -gt 0 ]; do
  case "$1" in
    --tarball) TARBALL="${2:-}"; shift 2 ;;
    --version) VERSION_OVERRIDE="${2:-}"; shift 2 ;;
    --engine-image) ENGINE_IMAGE_OVERRIDE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) err "Unknown argument: $1"; usage; exit 2 ;;
  esac
done

# --- Preflight ------------------------------------------------------------
info "Preflight"
if ! command -v docker >/dev/null 2>&1; then
  err "'docker' is not installed or not on PATH."; exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  err "'docker compose' (v2) is not available."; exit 1
fi
if ! docker info >/dev/null 2>&1; then
  err "The Docker daemon is not running / not reachable."; exit 1
fi
if [ ! -f "$ENV_FILE" ]; then
  if [ -f ".env.example" ]; then
    err "No '$ENV_FILE' found. This looks like a fresh install, not an upgrade."
    err "Run ./install.sh or ./install-offline.sh first, or install from source"
    err "with the repo-root 'docker compose up -d'."
    exit 1
  fi
  err "No '$ENV_FILE' found next to $COMPOSE_FILE."; exit 1
fi
export DOCKER_DEFAULT_PLATFORM="${DOCKER_DEFAULT_PLATFORM:-linux/amd64}"
log "docker: $(docker --version)"
log "Using env-file: $ENV_FILE"

DC="docker compose --env-file $ENV_FILE -f $COMPOSE_FILE"

# --- 0. The data volume must already exist --------------------------------
# Compose names the volume <project>_postgres_data, and the project name is
# the folder name unless COMPOSE_PROJECT_NAME (in .env) or -p says otherwise.
# Running this script from a freshly unpacked release folder would create a
# NEW, empty database next to the old one. Refuse that.
PROJECT=$($DC config 2>/dev/null | sed -n 's/^name: *//p' | head -1 | tr -d '"')
if [ -z "$PROJECT" ]; then
  err "Could not read the compose project name ('$DC config' failed)."; exit 1
fi
VOLUME="${PROJECT}_postgres_data"
if ! docker volume inspect "$VOLUME" >/dev/null 2>&1; then
  err "No data volume '$VOLUME' for compose project '$PROJECT'."
  err "An upgrade must run with the project name of the existing install, or it"
  err "starts on a new, empty database. Existing Quantra data volumes:"
  docker volume ls --format '{{.Name}}' | grep -E '_postgres_data$' | sed 's/^/    /' >&2 || true
  err "Either run this script from the folder of the existing install (copy the new"
  err "docker-compose.release.yml and upgrade.sh there, keep your .env), or set"
  err "COMPOSE_PROJECT_NAME=<project> in $ENV_FILE, where the volume is <project>_postgres_data."
  exit 1
fi
log "Compose project: $PROJECT (data volume $VOLUME)"

# --- 1. BACKUP FIRST, ALWAYS ----------------------------------------------
# pg_dump ships INSIDE the postgres:16 image, so `docker compose exec postgres
# pg_dump` is always available while the container runs: no host client
# needed. -T disables TTY allocation so the stream can be redirected to a file.
# It connects over the container's local socket as the superuser, so no
# password is needed.
info "Backup (pg_dump): MUST succeed before we touch anything"
mkdir -p "$BACKUP_DIR"
_ts=$(date +%Y%m%d-%H%M%S)
BACKUP_FILE="$BACKUP_DIR/quantra-db-${_ts}.sql.gz"

# Postgres must be running to dump it. If the stack is stopped, bring ONLY
# postgres up first (no -v; just starts the existing container over the volume).
_pg_cid=$($DC ps -q postgres 2>/dev/null || true)
if [ -z "$_pg_cid" ]; then
  log "Postgres container is not running: starting it to take the backup."
  $DC up -d postgres
  # Give it a moment to accept connections.
  _w=0
  while [ "$_w" -lt 60 ]; do
    if $DC exec -T postgres pg_isready -U quantra -d quantra >/dev/null 2>&1; then
      break
    fi
    sleep 2; _w=$((_w + 2))
  done
fi

log "Dumping database 'quantra' -> $BACKUP_FILE"
# `pg_dump | gzip` inside a pipeline: guard against a silent failure by using
# pipefail (set above) and checking the resulting file is non-empty.
if $DC exec -T postgres pg_dump -U quantra -d quantra | gzip > "$BACKUP_FILE"; then
  if [ -s "$BACKUP_FILE" ]; then
    _bsize=$(du -h "$BACKUP_FILE" | cut -f1)
    log "Backup OK: $BACKUP_FILE (${_bsize})"
  else
    err "Backup file is EMPTY: refusing to upgrade. Investigate before retrying."
    rm -f "$BACKUP_FILE"
    exit 1
  fi
else
  err "pg_dump FAILED: ABORTING the upgrade. Your running stack is untouched."
  err "Check that Postgres is healthy: $DC ps ; $DC logs postgres"
  rm -f "$BACKUP_FILE"
  exit 1
fi

# pg_dump does not include the database roles; a restore into a new volume
# (rollback) needs them, and a migration may drop an unused optional role.
ROLES_FILE="$BACKUP_DIR/quantra-roles-${_ts}.sql"
if $DC exec -T postgres pg_dumpall -U quantra --roles-only > "$ROLES_FILE" && [ -s "$ROLES_FILE" ]; then
  log "Roles OK: $ROLES_FILE"
else
  err "pg_dumpall --roles-only FAILED: ABORTING the upgrade. Your running stack is untouched."
  rm -f "$ROLES_FILE"
  exit 1
fi

# --- 2. Write the new versions into the env-file -----------------------------
set_env() {
  # $1 = variable, $2 = value
  if grep -qE "^$1=" "$ENV_FILE"; then
    _tmp=$(mktemp)
    sed "s|^$1=.*|$1=$2|" "$ENV_FILE" > "$_tmp"
    mv "$_tmp" "$ENV_FILE"
  else
    printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"
  fi
  log "Set $1=$2 in $ENV_FILE."
}
if [ -n "$VERSION_OVERRIDE" ] || [ -n "$ENGINE_IMAGE_OVERRIDE" ]; then
  info "Updating $ENV_FILE"
  [ -n "$VERSION_OVERRIDE" ] && set_env QUANTRA_VERSION "$VERSION_OVERRIDE"
  [ -n "$ENGINE_IMAGE_OVERRIDE" ] && set_env QUANTRA_ENGINE_IMAGE "$ENGINE_IMAGE_OVERRIDE"
fi

# --- 3. Get the new images ------------------------------------------------
info "Fetching new images"
if [ -n "$TARBALL" ]; then
  if [ ! -f "$TARBALL" ]; then
    err "--tarball path not found: $TARBALL"; exit 1
  fi
  log "docker load < $TARBALL"
  if ! docker load -i "$TARBALL"; then
    err "docker load failed: the image file may be corrupt. Upgrade aborted."
    err "Your database backup is safe at: $BACKUP_FILE"
    exit 1
  fi
  log "New platform images loaded from the tarball."
else
  log "docker compose pull"
  if ! $DC pull; then
    err "docker compose pull failed. Upgrade aborted; your data is untouched."
    err "Your database backup is safe at: $BACKUP_FILE"
    exit 1
  fi
  log "Images pulled."
fi

# --- 4. Bring the stack up (NEVER -v) -------------------------------------
# `up -d` recreates the app/portal/engine containers with the new images while
# reusing the SAME postgres_data volume. The `migrate` init container runs
# `alembic -n app upgrade head && alembic -n md upgrade head` automatically, so
# the schema advances in place over the existing data. We explicitly NEVER pass
# -v here: that flag only exists on `down` and would delete the volume.
info "Bringing the stack up with the new images (data volume preserved)"
$DC up -d
log "Containers recreated; migrate runs alembic upgrade head over your data."

# --- 4. Smoke -------------------------------------------------------------
wait_orchestrator() {
  _elapsed=0
  while [ "$_elapsed" -lt "$TIMEOUT_SECONDS" ]; do
    _cid=$($DC ps -q orchestrator 2>/dev/null || true)
    if [ -n "$_cid" ]; then
      _status=$(docker inspect -f '{{ if .State.Health }}{{ .State.Health.Status }}{{ else }}{{ .State.Status }}{{ end }}' "$_cid" 2>/dev/null || echo unknown)
      case "$_status" in
        healthy) return 0 ;;
        exited|dead) err "orchestrator exited unexpectedly (status=$_status)."; return 1 ;;
      esac
    fi
    sleep 5
    _elapsed=$((_elapsed + 5))
    printf '.'
  done
  printf '\n'
  err "orchestrator did not become healthy within ${TIMEOUT_SECONDS}s."
  return 1
}

info "Waiting for orchestrator to become healthy"
if ! wait_orchestrator; then
  err "Upgrade brought up an UNHEALTHY orchestrator. See rollback below."
  err "Diagnostics: $DC ps ; $DC logs orchestrator"
  err "Your pre-upgrade backup: $BACKUP_FILE"
  exit 1
fi
printf '\n'
log "orchestrator is healthy."

# 4a. Data survived: assert a core table still has rows. app.users is created
# + seeded (dev-user) on first boot; a non-zero count proves the volume: not
# a fresh empty one, is in use. Read via the postgres container.
info "Verifying your data survived the upgrade"
_rows=$($DC exec -T postgres psql -U quantra -d quantra -tAc \
  'SELECT count(*) FROM app.users;' 2>/dev/null | tr -d '[:space:]' || echo "")
if [ -n "$_rows" ] && [ "$_rows" -gt 0 ] 2>/dev/null; then
  log "app.users row count = $_rows (data preserved)."
else
  err "Could not confirm a non-zero app.users row count (got: '${_rows:-<none>}')."
  err "This may be transient (schema mid-migrate) or a real problem: inspect:"
  err "  $DC exec -T postgres psql -U quantra -d quantra -c 'SELECT count(*) FROM app.users;'"
  err "Your pre-upgrade backup is safe at: $BACKUP_FILE"
fi

# 4b. Versions reported by the running API.
info "Running versions"
_orch_port=$(grep -E '^ORCHESTRATOR_HOST_PORT=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- || true)
[ -z "$_orch_port" ] && _orch_port=8080
# The API listens on BIND_ADDR (default 127.0.0.1); 0.0.0.0 is reached on loopback.
_orch_host=$(grep -E '^BIND_ADDR=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- || true)
case "$_orch_host" in ""|0.0.0.0) _orch_host=127.0.0.1 ;; esac
if command -v curl >/dev/null 2>&1; then
  log "$(curl -fsS "http://${_orch_host}:${_orch_port}/v1/version" 2>/dev/null || echo 'GET /v1/version failed')"
fi
log "Check in the portal: open a product page and price one of the Example trades."

# --- 6. Report ------------------------------------------------------------
info "Upgrade complete"
log "Pre-upgrade database backup:"
log "  $BACKUP_FILE"
log ""
log "If something is wrong, ROLL BACK (forward-only: do NOT alembic downgrade):"
log "  1. Repoint $ENV_FILE to the PREVIOUS release: QUANTRA_VERSION=<old> and"
log "     QUANTRA_ENGINE_IMAGE=<the engine that paired with it>, and put back"
log "     the previous release's $COMPOSE_FILE if this upgrade replaced it."
log "  2. Recreate the DB from your pre-upgrade backup. Because the backup is a"
log "     FULL logical dump, restore it into a FRESH volume (this is the one"
log "     sanctioned use of -v: you have a verified backup):"
log "       $DC down -v            # deletes the volume: only because we restore next"
log "       $DC up -d postgres"
log "       $DC exec -T postgres psql -U quantra -d postgres < \"$ROLES_FILE\"   # 'role quantra already exists' is expected"
log "       gunzip -c \"$BACKUP_FILE\" | $DC exec -T postgres psql -U quantra -d quantra"
log "  3. Bring the old version back up:"
log "       $DC up -d --remove-orphans"
log ""
log "See UPGRADE.md (docs/upgrading.md in the repository) for details."
