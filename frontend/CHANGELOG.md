# Changelog (portal)

The portal is released together with the rest of the platform under one
version; the repository root `CHANGELOG.md` covers the whole platform.

## [0.12.0] - 2026-11-29

First public release of the portal, under the BSD 3-Clause licence.

- Single-user portal: no login screen, API calls carry no credentials;
  `src/lib/session.ts` is where a login would attach.
- Products, curves, volatility workbench, market data, portfolio (books,
  snapshots, valuation and sensitivity runs, P&L reports) and the
  Investigate page.
- Docker image: static bundle served by an unprivileged nginx, configured
  at start from environment variables.
