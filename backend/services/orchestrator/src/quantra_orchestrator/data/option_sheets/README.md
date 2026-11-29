# Option sheets shipped with the orchestrator (published or synthetic data, no vendor data)

Package data of the orchestrator: two sheets converted from published papers
and the catalogue `index.json` (written by `backend/tools/make_example_index.py`).
`backend/scripts/seed_option_sheets.py` (the `seed-option-sheets` start-up
job) seeds them as `app.option_sheets` entities:

* the two **published** sheets below, each linked to its paper's curve (seeded
  as a value curve: "Andreasen-Huge 2010 flat 0%", "DAX 2002 zero curve (Sepp)");
* the five **synthetic** catalogue entries, GENERATED at seed time
  (`POST /v1/option-sheets/generate`, the catalogue's profile / regime / seed)
  on a dated copy of the deployment's USD curve. They are not stored in this
  folder; the tests and `sheets.bundled.load_document` build them in memory
  with the same generator on flat rates as of 2025-06-16.

No route serves these files directly. No licensed vendor quote, and nothing
that could recreate one, may ever be added to this folder.

| sheet | imitates | model / regime / seed | expiries | what is real |
|---|---|---|---|---|
| `synthetic_index_a_calm` | SPX-like (spot 5000; dailies 6 w, Fridays 6 m, monthlies 2 y, quarterlies + Decembers 5 y) | Heston / calm / 101 | 78 | nothing |
| `synthetic_index_a_stressed` | same listing, sell-off | Bates (Heston + jumps) / stressed / 102, spreads x2 | 78 | nothing |
| `synthetic_index_b` | NDX-like (spot 20000; dailies 1 w, Fridays 3 m, monthlies 2 y, quarterlies 3 y, Decembers 4 y), wide spreads | Heston / calm_high / 201 | 43 | nothing |
| `synthetic_index_c` | RUT-like (spot 2500; Fridays 3 m, monthlies 2 y, quarterlies 3 y) | Heston / calm_small / 301 | 39 | nothing |
| `synthetic_broken` | index_a calm with injected defects (`_provenance.defects`) | Heston / calm / 101 + defect seed 999 | 78 | nothing |
| `andreasen_huge_2010.json` | the paper's SPX example | Black-76 at the paper's mid vols | 12 | the published mid-vol table, spot, maturities |
| `dax_sepp_2002.json` | Sepp's DAX example (QuantLib's Heston calibration set) | Black-Scholes at the paper's mid vols and zero rates | 8 | the published mid-vol table, strikes, spot, maturities in days, zero rates |

Line counts are in `index.json`.

## Synthetic sheets

**No market data.** Built by `quantra_orchestrator/sheets/generator.py`
(QuantLib 1.41, in the uv dev environment and in the orchestrator image's
`sheets` extra). Fixed seeds: a sheet regenerates byte-identically; the tests
pin a fingerprint of each one. `backend/tools/make_synthetic_sheet.py
--out-dir <dir>` writes them (with the noise-free `*.truth.json`) to files.

- **Prices**: Heston (calm, QuantLib `AnalyticHestonEngine`) or Bates
  (stressed, `BatesEngine`) with the textbook parameters written in the
  generator, on the flat rates of the profile (r = 4 %, q 1.3 % / 0.7 % /
  1.5 %, continuous, Actual365Fixed) or, in the service, on the discount
  factors of a curve. The out-of-the-money side is the model price, the other
  side put-call parity.
- **Noise**: 0.1 vol point at the money, x3 in the wings, a 3-strike moving
  average so neighbouring strikes move together.
- **Observation layer**: hand-set, invented parameters
  (`generator.observation_parameters`), not measured on any data: a relative
  half-spread at the money of 2.0 % / 0.8 % / 0.4 % / 0.6 % for expiries of up
  to 7 days / 8-60 days / 61-365 days / longer, times 1.6-1.8 near the money
  and 4-5 in the wings, with a lognormal dispersion of 0.4-0.6; zero bids only
  in the wings of short expiries (calls up to 15 %, puts up to 5 %); 3 % of
  wing sides unquoted; ticks 0.05 below a price of 3 and 0.10 above, minimum
  widths one tick / 0.25; volume and open interest lognormal around
  hand-set medians. Per profile: Index A as above, Index B spreads x4 (it
  needs a 15 % relative-spread filter), Index C spreads x1.6.
- **Listing**: US (NYSE) business days; strikes over ln(K/F) in
  [-k_put, +k_call] x sigma x sqrt(T) on a per-maturity spacing; both sides
  at every strike.
- **Defects in `synthetic_broken`** (listed in `_provenance.defects`): 20
  crossed sides (bid > ask), the expiry nearest 6 months re-quoted at 0.7 x
  vol (a calendar-arbitrage violation), 6 near-the-money lines of the third
  expiry priced off a spot 2 % lower (stale; put-call parity breaks).
- Volumes and open interest are informational draws, not market figures.

## `andreasen_huge_2010.json` — Andreasen-Huge (2010) example market data

**Source.** The example market data of Andreasen J., Huge B. (2010),
*Volatility Interpolation*, https://ssrn.com/abstract=1694972, as tabulated in
QuantLib's test suite: `test-suite/andreasenhugevolatilityinterpl.cpp`,
function `AndreasenHugeExampleData()` (Copyright (C) 2017, 2018 Klaus
Spanderen). QuantLib is distributed under the QuantLib license (modified BSD,
https://www.quantlib.org/license.shtml); the table itself is published in the
paper.

**Generator.** `backend/tools/make_ah_sheet.py` embeds the table verbatim
and writes this file (`--check` verifies it is current; `--cpp <file>` asserts
the embedded table equals the one in a QuantLib checkout).

### What is real (from the paper / the QuantLib test)

- spot 2772.7, as-of 1 March 2010;
- the 12 maturities in years: 0.025, 0.101, 0.197, 0.274, 0.523, 0.772, 1.769,
  2.267, 2.784, 3.781, 4.778, 5.774;
- the 29 moneyness rows (0.5131 … 1.4660) and the **mid implied vols**: 155
  non-zero points (0.0 = no quote);
- flat zero curves r = q = 0 with Actual365Fixed, which is how the QuantLib
  test builds the curves (so forwards = spot).

### What is ours

- **expiry dates**: as-of + round(T × 365) calendar days (Actual365Fixed):

  | T | days | expiry | QuantLib test (`Size(365*T)`) |
  |---|---|---|---|
  | 0.025 | 9 | 2010-03-10 | same |
  | 0.101 | 37 | 2010-04-07 | 36 |
  | 0.197 | 72 | 2010-05-12 | 71 |
  | 0.274 | 100 | 2010-06-09 | same |
  | 0.523 | 191 | 2010-09-08 | 190 |
  | 0.772 | 282 | 2010-12-08 | 281 |
  | 1.769 | 646 | 2011-12-07 | 645 |
  | 2.267 | 827 | 2012-06-05 | same |
  | 2.784 | 1016 | 2012-12-11 | same |
  | 3.781 | 1380 | 2013-12-10 | same |
  | 4.778 | 1744 | 2014-12-09 | 1743 |
  | 5.774 | 2108 | 2015-12-08 | 2107 |

  (The test truncates, we round: 8 of 12 dates are one day later. The vols are
  unchanged; prices are computed on our dates, so each price reprices to the
  paper's vol exactly.)
- **strikes**: moneyness × 2772.7 rounded to 2 dp;
- **prices**: undiscounted Black-76 with r = q = 0 (forward = spot), the year
  fraction of our expiry date, the paper's mid vol, for BOTH call and put at
  every quoted point (QuantLib calibrates on the out-of-the-money side only);
- **bid / ask**: the paper gives mid vols only, so the spread is synthetic:
  `bid/ask = mid ∓ h`, `h = max(1 % × mid, 0.05 index points)` — a 1 % relative
  half-spread in price, floored at 0.05 points for cheap options; a bid that
  would fall to or below 0 is set to 0 (2 deep out-of-the-money calls at the
  first expiry). Relative full spread: 2 % for options with mid ≥ 5 points,
  wider below; a `max_relative_spread` filter must allow for that.
- no volumes / open interest (the paper has none).

The JSON is the engine converter's output shape `{as_of_date, spot, sheet}`
(plus `_note` / `_source` keys that the parse route ignores); post it to
`POST /v1/option-quotes/sheet/parse` as `{"sheet": <file>}`.

## `dax_sepp_2002.json` — Sepp's DAX example market data

**Source.** The DAX option data of A. Sepp, *Pricing European-Style Options
under Jump Diffusion Processes with Stochastic Volatility: Applications of
Fourier Transform*, http://math.ut.ee/~spartak/papers/stochjumpvols.pdf, as
tabulated in QuantLib's test suite: `test-suite/hestonmodel.cpp`, function
`getDAXCalibrationMarketData()` (QuantLib license, modified BSD). It is the
data set QuantLib's Heston calibration tests run on.

**Generator.** `backend/tools/make_dax_sheet.py` embeds the table verbatim
(`--check` verifies the file, `--cpp <hestonmodel.cpp>` asserts the embedded
table equals a QuantLib checkout's).

### What is real
- spot 4468.17; 8 maturities 13, 41, 75, 165, 256, 345, 524, 703 calendar days;
- a zero rate per maturity (3.57 %, 3.49 %, 3.41 %, 3.55 %, 3.59 %, 3.68 %,
  3.86 %, 4.01 %; QuantLib builds a `ZeroCurve` on them: continuous,
  Actual365Fixed, linear, first node = 3.57 % at settlement), dividend yield 0;
- 13 strikes 3400 … 5600 and the 104 **mid implied vols** (every point quoted).

### What is ours
- **as-of date 2002-11-05**: QuantLib runs on its evaluation date; the paper's
  DAX data is from 2002; the date is chosen for the example;
- **expiry dates**: as-of + t calendar days (QuantLib's helpers round the
  maturities to whole weeks; we keep the days), so every expiry sits on a
  curve node and the discount factor is exp(-r t/365);
- **prices**: Black-Scholes with that zero rate and dividend 0 at the mid vol,
  both call and put at every point;
- **bid / ask**: the same synthetic half-spread as the Andreasen-Huge sheet,
  `h = max(1 % × mid, 0.05 points)`, bid floored at 0.
- the zero curve is in the file (`_source.rates.nodes`) and in `index.json`
  (`rates`): price forwards / surfaces on it, not on a flat rate.

## Not added: the other QuantLib Andreasen-Huge data sets

`andreasenhugevolatilityinterpl.cpp` also has `BorovkovaExampleData()` and
`arbitrageData()`. Neither is a market table: the Borovkova set evaluates a
five-coefficient parametric vol formula (b1 … b5, from Borovkova & Permana,
*Implied volatility in oil markets*) on a made-up grid (spot 100, 2018), and
`arbitrageData()` is four hand-picked points built to contain an arbitrage.
They are not published quotes, so they are not shipped as "published" sheets.
