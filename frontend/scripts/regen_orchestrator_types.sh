#!/usr/bin/env bash
# Regenerate src/lib/api/_generated/orchestrator.d.ts from the running
# orchestrator's /openapi.json.
#
# Usage:
#   ./scripts/regen_orchestrator_types.sh            # uses http://localhost:8080
#   ORCH_URL=http://my-orchestrator-host:8080 ./scripts/regen_orchestrator_types.sh
#
# The generated file is committed; it is NOT .gitignored. Regenerate whenever
# the orchestrator schema changes and commit the result.

set -euo pipefail

ORCH_URL="${ORCH_URL:-http://localhost:8080}"
SCHEMA_URL="${ORCH_URL}/openapi.json"
OUT="src/lib/api/_generated/orchestrator.d.ts"

echo "Fetching schema from ${SCHEMA_URL} ..."
TMP=$(mktemp /tmp/orchestrator_openapi_XXXXXX.json)
trap 'rm -f "$TMP"' EXIT

curl --fail --silent --show-error "$SCHEMA_URL" -o "$TMP"

# A schema referenced by a hand-written openapi_extra block but not
# registered under components/schemas makes openapi-typescript abort. Report
# each such reference and stub it as a free-form object so the rest still
# generates; fix the backend so the list is empty.
# The single quotes are intended: ${name} below is a JavaScript template
# literal, not a shell expansion.
# shellcheck disable=SC2016
node -e '
const fs = require("fs");
const p = process.argv[1];
const doc = JSON.parse(fs.readFileSync(p, "utf8"));
const schemas = (doc.components ??= {}).schemas ??= {};
const refs = new Set(JSON.stringify(doc).match(/"#\/components\/schemas\/[^"]+"/g) ?? []);
for (const r of refs) {
  const name = r.slice(1, -1).split("/").pop();
  if (!(name in schemas)) {
    console.warn(`warning: ${name} is referenced but not defined; typed as a free-form object`);
    schemas[name] = { type: "object", additionalProperties: true };
  }
}
fs.writeFileSync(p, JSON.stringify(doc));
' "$TMP"

echo "Running openapi-typescript ..."
# Fields with a server-side default are optional in requests: without
# --default-non-nullable false they would be typed as required.
npx openapi-typescript "$TMP" --default-non-nullable false -o "$OUT"

echo "Generated: $OUT"
