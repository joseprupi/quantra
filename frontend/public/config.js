// Runtime configuration placeholder.
//
// In the Docker image this file is OVERWRITTEN at container start by
// docker/entrypoint.sh, which writes `orchestratorUrl` / `marketDataUrl` /
// `defaultAsOf` (and `gaMeasurementId` only when GA_MEASUREMENT_ID is set)
// from env vars. On the dev server it stays this no-op default (no
// `gaMeasurementId` ⇒ no analytics), so every reader (src/lib/runtimeConfig.ts)
// falls back to the build-time `VITE_*` values (and `defaultAsOf` ⇒ null ⇒ the
// pricing forms keep their "today" As-Of default).
window.__QUANTRA_CONFIG__ = window.__QUANTRA_CONFIG__ || {};
