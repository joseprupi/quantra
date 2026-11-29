#!/bin/sh
# Portal container start-up: writes the runtime configuration and the nginx
# server block from environment variables, before nginx starts (the nginx
# image runs every executable in /docker-entrypoint.d/).
#
#   1. /config.js, loaded by index.html before the app bundle and read by
#      src/lib/runtimeConfig.ts, so one prebuilt image can point anywhere.
#   2. /etc/nginx/conf.d/default.conf, rendered from docker/nginx.conf.
#
#   ORCHESTRATOR_URL          Base URL the browser puts in front of API paths.
#                             Default "" = same origin (nginx proxies /v1/ and
#                             /auth/). Set an absolute URL only for an
#                             orchestrator on another origin that serves CORS.
#   ORCHESTRATOR_PROXY_TARGET Upstream for /v1/ and /auth/.
#                             Default http://orchestrator:8080.
#   MARKET_DATA_URL           Base URL for market-data reads. Default "/_md"
#                             (same origin, proxied to MD_PROXY_TARGET).
#   MD_PROXY_TARGET           Upstream for /_md/ (prefix stripped).
#                             Default http://market_data:8082.
#   DEFAULT_AS_OF             Optional YYYY-MM-DD initial As-Of for the pricing
#                             forms before any market data has been ingested.
#                             Invalid or empty = no override.
#   GA_MEASUREMENT_ID         Optional Google Analytics 4 id (G-XXXXXXXXXX).
#                             Empty or invalid = no analytics script at all.
#                             When set: page views (path only, anonymised IP)
#                             and event names for pricing and calibration runs.
set -eu

: "${ORCHESTRATOR_URL:=}"
: "${ORCHESTRATOR_PROXY_TARGET:=http://orchestrator:8080}"
: "${MARKET_DATA_URL:=/_md}"
: "${MD_PROXY_TARGET:=http://market_data:8082}"
: "${DEFAULT_AS_OF:=}"
: "${GA_MEASUREMENT_ID:=}"

# Validate DEFAULT_AS_OF as a strict ISO YYYY-MM-DD; emit a JSON string when
# valid, else JSON null (no override). Guarding here keeps a typo from silently
# feeding a garbage date into the forms.
if printf '%s' "$DEFAULT_AS_OF" | grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'; then
  DEFAULT_AS_OF_JSON="\"${DEFAULT_AS_OF}\""
else
  DEFAULT_AS_OF_JSON=null
fi

# Optional GA4 id: strict G-XXXX shape or the key is left out entirely (no
# analytics). The validation also keeps arbitrary text out of the JS file.
GA_ID="$(printf '%s' "$GA_MEASUREMENT_ID" | tr -d '[:space:]')"
if printf '%s' "$GA_ID" | grep -Eq '^G-[A-Z0-9]{4,20}$'; then
  GA_LINE=",
  gaMeasurementId: \"${GA_ID}\""
  GA_LOG="$GA_ID"
else
  GA_LINE=""
  GA_LOG="off"
fi

# ── 1. Runtime config.js ─────────────────────────────────────────────────────
CONFIG_PATH=/usr/share/nginx/html/config.js

cat > "$CONFIG_PATH" <<EOF
// Generated at container start by docker/entrypoint.sh; do not edit.
window.__QUANTRA_CONFIG__ = {
  orchestratorUrl: "${ORCHESTRATOR_URL}",
  marketDataUrl: "${MARKET_DATA_URL}",
  defaultAsOf: ${DEFAULT_AS_OF_JSON}${GA_LINE}
};
EOF

# ── 2. nginx reverse-proxy conf ──────────────────────────────────────────────
# Substitute ONLY the proxy targets so nginx's own $-variables ($uri, $host,
# $remote_addr, …) in the template survive untouched.
export ORCHESTRATOR_PROXY_TARGET MD_PROXY_TARGET
# shellcheck disable=SC2016  # the literal variable list is intended
envsubst '${ORCHESTRATOR_PROXY_TARGET} ${MD_PROXY_TARGET}' \
  < /etc/nginx/templates-quantra/nginx.conf \
  > /etc/nginx/conf.d/default.conf

echo "[quantra-portal] wrote ${CONFIG_PATH}: orchestratorUrl='${ORCHESTRATOR_URL}' marketDataUrl='${MARKET_DATA_URL}' defaultAsOf=${DEFAULT_AS_OF_JSON} analytics=${GA_LOG}"
echo "[quantra-portal] reverse-proxy /v1/ + /auth/ -> ${ORCHESTRATOR_PROXY_TARGET}; /_md/ -> ${MD_PROXY_TARGET}"
