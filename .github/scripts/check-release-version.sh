#!/usr/bin/env bash
###############################################################################
# Version guard: every place the platform version is written must agree.
#
# Usage: check-release-version.sh <version>   (e.g. 0.12.0, no leading v)
#
# Checked:
#   - the four Python packages' pyproject.toml and their entries in uv.lock
#   - ORCHESTRATOR_VERSION (reported by /v1/version)
#   - __version__ in the three packages that define it as a literal
#     (a package that derives it from its metadata is skipped)
#   - frontend/package.json and both version fields of package-lock.json
#   - a "## [<version>]" heading in CHANGELOG.md
#   - QUANTRA_VERSION in deploy/.env.example
#
# The release workflow runs it with the pushed tag; CI runs it with the
# version in frontend/package.json. Runnable locally from anywhere:
#
#   .github/scripts/check-release-version.sh 0.12.0
###############################################################################
set -euo pipefail

if [ $# -ne 1 ] || [ -z "$1" ]; then
  echo "usage: $0 <version>   (e.g. 0.12.0, the tag without the leading 'v')" >&2
  exit 2
fi
EXPECTED="$1"

REPO_ROOT=$(cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$REPO_ROOT"

fail=0
check() {
  # $1 = label, $2 = found value
  if [ -z "$2" ]; then
    echo "FAIL  $1: no version found" >&2
    fail=1
  elif [ "$2" != "$EXPECTED" ]; then
    echo "FAIL  $1: found '$2', expected '$EXPECTED'" >&2
    fail=1
  else
    echo "ok    $1: $2"
  fi
}

echo "Version guard, expecting $EXPECTED"

for pyproject in backend/packages/common/pyproject.toml backend/services/*/pyproject.toml; do
  check "$pyproject" "$(sed -n 's/^version = "\([^"]*\)".*/\1/p' "$pyproject" | head -1)"
done

for pkg in quantra-common quantra-market-data quantra-md-ingester quantra-orchestrator; do
  locked=$(awk -v name="name = \"$pkg\"" '$0 == name {getline; gsub(/version = |"/, ""); print; exit}' backend/uv.lock)
  check "backend/uv.lock ($pkg)" "$locked"
done

check "ORCHESTRATOR_VERSION" \
  "$(sed -n 's/^ORCHESTRATOR_VERSION = "\([^"]*\)".*/\1/p' backend/services/orchestrator/src/quantra_orchestrator/api/version.py | head -1)"

for init in backend/packages/common/src/quantra_common/__init__.py \
            backend/services/market_data/src/quantra_market_data/__init__.py \
            backend/services/md_ingester/src/quantra_md_ingester/__init__.py; do
  literal=$(sed -n 's/^__version__ = "\([^"]*\)".*/\1/p' "$init" | head -1)
  if [ -n "$literal" ]; then
    check "$init (__version__)" "$literal"
  fi
done

read -r pkg_version lock_version lock_root_version < <(python3 - <<'PY'
import json
pkg = json.load(open("frontend/package.json"))
lock = json.load(open("frontend/package-lock.json"))
print(pkg["version"], lock.get("version", ""), lock["packages"][""].get("version", ""))
PY
)
check "frontend/package.json" "$pkg_version"
check "frontend/package-lock.json (version)" "$lock_version"
check "frontend/package-lock.json (packages[\"\"].version)" "$lock_root_version"

if grep -q "^## \[$EXPECTED\]" CHANGELOG.md; then
  check "CHANGELOG.md heading" "$EXPECTED"
else
  check "CHANGELOG.md heading" ""
fi

check "deploy/.env.example (QUANTRA_VERSION)" \
  "$(sed -n 's/^QUANTRA_VERSION=\(.*\)$/\1/p' deploy/.env.example | head -1)"

if [ "$fail" -ne 0 ]; then
  echo >&2
  echo "The tree is not consistently at $EXPECTED. Bump every place listed above" >&2
  echo "(and run 'uv lock' in backend/ and 'npm install --package-lock-only' in" >&2
  echo "frontend/), commit, then tag." >&2
  exit 1
fi
echo "Version guard passed: the tree is at $EXPECTED."
