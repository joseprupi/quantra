# Market-data sources

Quantra stores market data as daily series in `md.*`, under canonical ids
such as `USD.RATES.UST.OFFICIAL.5Y.YIELD`. Series come from three places: public
feeds loaded by the `md_ingester` jobs, your own imports (portal Market Data
→ Import, or `POST /v1/market-data/import`), and series you create by hand.
Every quote keeps its source tag.

**The feeds are third-party data with their own terms.** Quantra only
fetches them on your behalf; it does not grant you any right to the data.
Read each publisher's terms before you show the data to other people, and
keep the attribution they ask for. The list below is a summary, not legal
advice, and terms change: the publisher's page is authoritative.

## Default feeds

A fresh install loads, at boot and then every day: the US Treasury curves
(`treasury`), the ECB reference rates and HICP (`ecb`), the synthetic Euribor
6M fixings (`synthetic_fixings`) and, only with a `FRED_API_KEY`, the FRED
series (`fred`). The Bank of England feeds are off by default (see below).

"Redistribution" says whether you may show the data to other people (a
shared instance, a published screenshot, an export) without asking the
publisher. When it says **check the terms before redistributing**, the
default install is fine for your own internal use; anything beyond that
needs the publisher's permission.

| Source id | Publisher | Series | Key | Terms and attribution | Redistribution |
|---|---|---|---|---|---|
| `boe_ois` | Bank of England | SONIA OIS curve, 6M to 25Y (par rates derived from the published zero curve) | none | These are the Bank's yield-curve files, published under the Bank of England **website terms**, not the Open Government Licence: they may be downloaded for personal use or internal use within an organisation for non-commercial purposes, and re-use needs the Bank's permission (https://www.bankofengland.co.uk/legal). Attribute "Source: Bank of England". | **Check the terms before redistributing.** |
| `boe` (gilt curve) | Bank of England | UK government nominal zero curve (gilts), 6 tenors | none | Same yield-curve files and website terms as `boe_ois`. | **Check the terms before redistributing.** |
| `boe` (SONIA fixing) | Bank of England | SONIA daily fixing | none | From the Bank of England Database, licensed under the Open Government Licence v3.0. Attribution: "Contains Bank of England data licensed under the Open Government Licence v3.0". | Yes, with the attribution. |
| `treasury` | U.S. Department of the Treasury | Daily par yield curve (nominal, including 3Y), real yield curve, bill rates | none | Works of the U.S. government, generally free to reuse (https://home.treasury.gov/). Attribute "Source: U.S. Department of the Treasury". | Yes. |
| `ecb` | European Central Bank | Euro foreign exchange reference rates; euro area HICP annual rate (monthly) | none | ECB statistics may be reused with the source acknowledged: "Source: ECB statistics" (usage policy: https://www.ecb.europa.eu/stats/ecb_statistics/governance_and_quality_framework/html/usage_policy.en.html). | Yes, with the attribution. |
| `fred` | Federal Reserve Bank of St. Louis (FRED) | US Treasury yields, SOFR, EFFR, SONIA and €STR as published by FRED, CPI and PCE, breakevens | free key (`FRED_API_KEY`) | FRED terms: https://fred.stlouisfed.org/legal/. Each series also carries the terms of its original owner, shown on its FRED page. | Depends on the series owner: check each series page. |

Without `FRED_API_KEY` the FRED jobs log one line and skip.

### Bank of England data (opt-in)

The three Bank of England sources (`boe_ois`, `boe`, `boe_sonia`) are off
by default. Set `QUANTRA_BOE_DATA=1` in `.env` to turn on their boot ingests
and daily jobs, and to seed the "GBP SONIA OIS (BoE, daily public)" curve
and the SONIA index's fixings series. With the switch off those jobs log one
line and exit 0, the GBP curve and the SONIA fixings series are not seeded
(the SONIA index convention is), and the examples and the portal's default
date follow the latest US Treasury date instead. The data is published by the
Bank of England under its website terms (and, for the SONIA fixing, the Open
Government Licence); Quantra only downloads it on your behalf, and you are
responsible for your use of it. To turn it on in an existing install, set the
switch and run `docker compose up -d` again, then
`docker compose run --rm init-seed` to add the GBP curve.

Two more sources serve index fixings (see
[market-data.md](market-data.md#index-fixings)): `boe_sonia` (the Bank of
England SONIA fixing alone, without the gilt-curve workbooks, for a long
backfill) and `synthetic_fixings` (a **synthetic** daily Euribor 6M series,
`EUR.RATES.SYN.EURIBOR6M.1D.RATE`, one value per TARGET business day, tagged
`source=synthetic`; Euribor has no free daily publisher). Both are opt-in;
the compose files run them in the `fixings-backfill` one-shot (two years,
`FIXINGS_BACKFILL_DAYS`) with FRED, and `synthetic_fixings` daily at 21:15
UTC. `boe_sonia` runs only with `QUANTRA_BOE_DATA=1`.

Monthly series (HICP, CPI, PCE) are stored on the first day of the month
they refer to, not on their publication date: the January HICP value is
dated 1 January although it is published in February.

To load a longer Treasury history once:

```bash
docker compose run --rm treasury-ingest ingest --source treasury --start-date 2024-01-02
```

## Opt-in series

Some series that the ingester knows about are owned by index providers or
exchanges that restrict reproduction (on FRED their pages say "Reproduction
of ... in any form is prohibited except with the prior written permission of
..." or "for your internal use only"): equity index closes (S&P 500, Nasdaq
100, Dow Jones), credit index spreads (ICE BofA option-adjusted spreads),
volatility indices (VIX and its siblings, MOVE), and the index-close CSVs
published by exchanges. They are not loaded by default and not scheduled by
the compose files. If your use is covered by their terms, enable them
explicitly and run the jobs yourself:

```bash
# equity index closes (exchange CSVs and FRED graph CSVs, no key)
docker compose run --rm treasury-ingest ingest --source index_closes --lookback-days 10
# the restricted FRED series (needs FRED_API_KEY)
docker compose run --rm fred-ingest ingest --source fred --include-restricted --lookback-days 10
```

`MD_INCLUDE_RESTRICTED_SERIES=true` in a job's environment has the same
effect as `--include-restricted`. To schedule them, add an `ofelia` job
label like the existing ones (see the md_ingester README).

Anything you load this way is visible to everyone who can reach your portal
and API.

## Running the jobs yourself

The jobs are subcommands of the md-ingester image; any of the one-shot
services can run them:

```bash
docker compose run --rm treasury-ingest ingest --source treasury --lookback-days 10
docker compose run --rm roll-dates roll-curve-dates
```

`--lookback-days N` reloads the last N days (published data is often revised
or published late; re-loading is idempotent). On a host where you prefer not
to run the `ofelia` sidecar (it needs the Docker socket), run these from the
host's cron instead and start the stack with `--scale ofelia=0`.

## Adding a connector

See [the md_ingester README](../backend/services/md_ingester/README.md):
a connector maps a publisher's series to canonical ids in a JSON config and
implements a fetch function; the shared writer stores the quotes.

## Option quotes

Option sheets (equity option quote tables used by the volatility workbench)
are user entities, not feed data. The seeded ones are either published
academic tables (Andreasen and Huge 2010; Sepp's DAX data, both via QuantLib's
test suite, see [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)) or
generated from a model. If you hold a licence for listed-option end-of-day
quotes you can load them into the optional table `md.option_eod_quotes`
(`POSTGRES_OPTION_QUOTES_PASSWORD`, `POSTGRES_DSN_OPTION_QUOTES`); respect
your licence when you share anything computed from it.
