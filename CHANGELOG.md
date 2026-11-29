# Changelog

All notable changes to Quantra are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/). The API, the services and the
portal are released together under one platform version; each release names
the engine version it requires (see [docs/compatibility.md](docs/compatibility.md)).

## [Unreleased]

## [0.12.0] - 2026-11-29

First public release, under the BSD 3-Clause licence. Requires the pricing
engine [quantraserver](https://github.com/joseprupi/quantraserver) **0.17.5**
(image `ghcr.io/joseprupi/quantra-server:0.17.5`). Database migrations: app
**0034**, md **0014**.

What the platform does in this release:

- **Products**: interest-rate swaps (IBOR and overnight indices), swaptions
  (European and Bermudan; Black, Bachelier, Hull-White), fixed and
  floating-rate bonds, credit default swaps, equity options, zero-coupon and
  year-on-year inflation swaps, commodity swaps, and FX forwards through the
  API. Trades are saved with their full version history and priced by id or
  inline.
- **Curves and volatility**: bootstrapped yield curves (deposits, FRAs,
  swaps, OIS with payment lag, lookback and lockout), curves from values,
  inflation and credit curves, curve sets, a live bootstrap preview;
  swaption surfaces (constant, ATM matrix, smile cube, SABR) and Hull-White
  calibration; equity option sheets with implied forwards, SVI, eSSVI and
  Andreasen-Huge calibrations and a validation step; commodity curves from
  futures and average-price quotes, spot prices and basis contracts.
- **Market data**: a catalogue of daily series loaded from public feeds (US
  Treasury, ECB, FRED with a free key; Bank of England opt-in with
  `QUANTRA_BOE_DATA=1`), manual and CSV import, series created by hand, and
  quote references in curves resolved at the pricing date; index fixings read
  from series; market snapshots that freeze the data a valuation uses.
- **Portfolios**: books and positions, valuation runs on a queue with one or
  more runners (requests assembled from stored per-trade engine blocks),
  sensitivity runs (curve-quote bumps, delta ladder), P&L reports between two
  runs or snapshots with an attribution waterfall, and end-of-day jobs.
- **Operations**: one `docker compose up` from source, or prebuilt images
  with `deploy/install.sh`; single-user mode by default, an API-key mode
  for scripted access; every pricing request can be inspected stage by
  stage; every saved entity can be restored from its history.

See [docs/install.md](docs/install.md) to get started and
[SECURITY.md](SECURITY.md) before exposing an instance to other people.

