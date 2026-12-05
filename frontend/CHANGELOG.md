# Changelog (portal)

The portal is released together with the rest of the platform under one
version; the repository root `CHANGELOG.md` covers the whole platform.

## [0.13.0] - 2026-12-05

Released with the platform 0.13.0 (see the root `CHANGELOG.md`).

- Swaption workbench: one forwarding curve per session, the curve of the
  set built on the float index; saved surfaces record both curve ids. Fit
  again SABR surfaces fitted before this version (their forwards may come
  from the discount curve).
- Vol workbench starts on a curve set that forwards the float index; equity
  Validate selects the surface just fitted.
- A deleted trade keeps its page, with Restore, on all nine products.
- Default As-Of from the backend's default pricing date.
- Run pages: progress over every valuation, refusal causes in plain words.
- Inflation swaps: cash flows of both legs; pricing date check warns on
  tenor-based curves dated after the As-Of; small display fixes.

## [0.12.0] - 2026-11-29

First public release of the portal, under the BSD 3-Clause licence.

- Single-user portal: no login screen, API calls carry no credentials;
  `src/lib/session.ts` is where a login would attach.
- Products, curves, volatility workbench, market data, portfolio (books,
  snapshots, valuation and sensitivity runs, P&L reports) and the
  Investigate page.
- Docker image: static bundle served by an unprivileged nginx, configured
  at start from environment variables.
