# Changelog

All notable changes to Quantra are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/). The API, the services and the
portal are released together under one platform version; each release names
the engine version it requires (see [docs/compatibility.md](docs/compatibility.md)).

## [Unreleased]

## [0.13.0] - 2026-12-05

Fixes found on a fresh install of 0.12.0. Requires the pricing engine
**0.17.5** (unchanged). Database migrations: none (heads stay app **0034**,
md **0014**). New setting on the API: `QUANTRA_BOE_DATA` (see below and
[docs/upgrading.md](docs/upgrading.md)).

### Market data

- **US Treasury curve loads again.** The Treasury page no longer has the
  rates in its HTML (the table is filled in the browser), so a new install
  loaded no Treasury data. The ingest now reads the yearly CSV download
  the same page offers; the HTML reader stays as a fallback.
- **Bank of England data is opt-in** (`QUANTRA_BOE_DATA=1`; default `0`).
  With `0` the three Bank of England ingests (SONIA fixing, gilt curve,
  SONIA OIS curve) log one line and exit 0, and the GBP SONIA OIS curve
  is not seeded. With `1`, the curve ingests no longer fail during the
  first days of a month: archive workbooks outside the requested window
  are not read, and one workbook that cannot be read is skipped with a
  warning instead of failing the whole source.
- **One default pricing date.** The examples, the market-data curves the
  roll job moves, the end-of-day snapshot and the portal's As-Of all use
  the same date: the latest day on which every loaded curve family (US
  Treasury, plus Bank of England SONIA OIS when switched on) has a
  complete set of values. Before, the As-Of could follow the Bank of
  England date onto a US holiday and the Treasury curve was refused. New
  route `GET /v1/market-data/default-as-of`; the portal reads its default
  As-Of from it.

### Examples and portfolios

- **Example books value every trade, today and on later days.** The
  commodity swaps in the example books were refused at every date but one
  (their market had fixed dates): the books now hold swaps on a synthetic
  commodity contract that the roll job rebuilds for the default date. The
  FX forwards, inflation swaps and fixed bonds of the books now roll with
  the examples, so a forward or a bond no longer matures in the book and
  the inflation swaps keep the CPI fixings they need (before, they were
  refused once the examples had moved by a month). The dated commodity
  examples stay as reference entities outside the books, and their
  positions are removed from `Example · Commodities`.
- **Example books from an older version are rebuilt on upgrade.** The
  `seed-demo-books` one-shot detects books written by an older seed and
  rebuilds them in place: it soft-deletes only the positions and trades it
  created there (never an example, never a trade another position holds),
  keeps the books, so earlier runs and P&L reports still open, and writes
  the current trades. Positions and trades others added to an example book
  stay.
- Seeding the `large` example books after the `small` ones no longer
  fails.
- Option sheet seeding: when the Treasury curve is missing, the one-shot
  prints one `INCOMPLETE` line with the cause and the commands to run
  later, and exits with code 3, instead of warnings and exit 0.
- **Progress over all passes.** The progress of a sensitivity run counts
  the base valuation and every scenario; a P&L report counts every
  valuation of both runs and all its passes.
- **Refusal causes.** Results that were not valued carry a structured
  cause (missing or differently dated market object and the dates,
  snapshot lacking it, missing quote or fixing and its date, engine
  text); summary groups list the causes with trade counts. The run pages
  show them in plain words; codes appear only with "Show technical
  details".
- **Inflation swap cash flows.** The pricing route and valuation runs
  return the fixed and inflation (or year-on-year) leg flows when
  `include_flows` is set; before, none came back. A zero-coupon inflation
  leg shows no rate or spread column.

### Portal

- **Restore on deleted trades.** The page of a deleted trade shows it as
  deleted with a Restore button, on all nine products, instead of "not
  found".
- **Vol workbench curve set.** The swaption sampler and pipeline start on
  a curve set that forwards the swap index's float index, and say so when
  the chosen set has none.
- **Validate uses the fitted surface.** After a calibration, the equity
  Validate step selects the surface just fitted; nothing is preselected
  otherwise, and a line warns when the selected surface differs from the
  sheet.
- **Swaption workbench: one forwarding curve per session.** Forwards use
  the curve of the set built on the float index; saved surfaces record
  both curve ids. SABR surfaces fitted in the workbench before this
  version may have been fitted on forwards from the discount curve: fit
  them again.
- Pricing date check: a tenor-based curve dated after the As-Of is listed
  with a warning (it is rebuilt at the As-Of) and a button to move the
  As-Of to its date.
- Small display fixes: cash-flow columns for fixed coupons, singular
  counts on Home, "Synthetic" and "No values yet" source labels, the save
  card of a calibration on a saved sheet, the calibration table.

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

