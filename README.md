# Quantra

Quantra is a self-hosted derivatives pricing platform. You run it with one
`docker compose up`, then build curves and volatility surfaces from public
market data or your own numbers, save trades, and price them in the browser
or through a REST API. Every price is computed by
[quantraserver](https://github.com/joseprupi/quantraserver), an open-source
C++ pricing engine built on [QuantLib](https://www.quantlib.org/).

> **Quantra runs in single-user mode with no authentication**
> (`AUTH_MODE=single_user`): there is no login and every request acts as the
> one local user, who can change everything, shared market data included.
> By default it listens on 127.0.0.1 only. Do not expose it to a network
> without an authenticating reverse proxy in front. There is no supported
> multi-user mode yet. See [SECURITY.md](SECURITY.md).

> Prices are model outputs on whatever data you give the platform. They are
> illustrations, not quotes and not investment advice.

## What it does

- **Products.** Interest-rate swaps (fixed/float, IBOR and overnight
  indices), swaptions (European and Bermudan, Black, Bachelier and
  Hull-White), fixed and floating-rate bonds, credit default swaps, equity
  options, zero-coupon and year-on-year inflation swaps. FX forwards are
  available through the API.
- **Curves.** Bootstrapped yield curves (deposits, FRAs, swaps, OIS with
  payment lag, lookback and lockout), curves from values (zero rates,
  discount factors or forward rates), inflation curves, credit curves, curve
  sets, with a live bootstrap preview.
- **Rates volatility.** Swaption surfaces: constant, ATM matrix, smile cube,
  SABR parameters and SABR calibration to a vol cube; Hull-White calibration.
- **Equity volatility.** Option sheets (saved tables of option quotes) feed
  implied forwards and dividend curves, SVI, eSSVI and Andreasen-Huge
  calibrations, and a validation step (fit to quotes, arbitrage scan, Monte
  Carlo repricing). A sheet lab lets you edit quotes and refit.
- **Commodities.** Commodity curves built from futures and
  average-price quotes, spot prices (optionally as a basis to another spot
  price), and commodity swaps (fixed against floating, or two floating
  legs on futures or spot prices, with optional common pricing). See
  [docs/commodities.md](docs/commodities.md).
- **Market data.** A catalogue of daily public series (US Treasury, ECB,
  FRED with a free key, and the Bank of England when switched on) refreshed
  by a cron job; manual
  and CSV import of your own series; curves can reference series by id and
  the API resolves the values at the pricing date.
- **Audit.** Every saved entity keeps its full version history (who, when,
  why); deleted entities can be restored; each pricing request can be
  inspected stage by stage, down to the request the engine received.
- **API.** Everything the portal does goes through a documented REST API
  (OpenAPI at `/docs` on the API port).

## Requirements

- Docker with the compose plugin (Docker Desktop, or Docker Engine 24+).
- About 6 GB of disk for the images (the engine image alone is about 3 GB)
  and 4 GB of memory while building the portal.
- Internet access on first start, to pull the engine image and load the
  public market data. Without it the platform still starts; data-backed
  curves price once the feeds are reachable.
- The engine image is built for linux/amd64. On Apple Silicon it runs under
  emulation (slower, but it works).

## Quickstart

```bash
git clone https://github.com/joseprupi/quantra.git
cd quantra
cp .env.example .env        # optional: every value has a working default
docker compose up -d
```

The first start builds four images from this tree (a few minutes), then
migrates the database, loads the last ten days of public market data and
seeds reference curves, example curves and surfaces, option sheets, and one
example trade per product. Open **http://localhost:5173** and pick any trade
named `Example · ...` on a product page to price it.

| Port (127.0.0.1) | Service |
|---|---|
| 5173 | Portal (browser UI) |
| 8080 | API; interactive OpenAPI docs at http://localhost:8080/docs |

Postgres, the engine and the market-data service stay inside the Docker
network; `docker-compose.dev.yml` publishes them for development.

Stop with `docker compose down`. Your data lives in the `postgres_data`
volume; `docker compose down -v` deletes it.

Prebuilt images of every release are published on GHCR; to run them without
building, use the bundle attached to each
[release](https://github.com/joseprupi/quantra/releases) (`install.sh`, or
`install-offline.sh` with the offline tarball). See
[docs/install.md](docs/install.md).

## Screenshots

An interest-rate swap priced on the example curves:

![Interest-rate swap priced in the portal](docs/img/portal-swap.png)

An equity volatility surface calibrated to a synthetic option sheet:

![Equity volatility surface on a synthetic option sheet](docs/img/equity-vol-surface.png)

A commodity curve built from synthetic futures quotes:

![Commodity curve build](docs/img/commodity-curve.png)

All data in these screenshots is synthetic example data.

## Market data

Out of the box Quantra loads keyless public feeds: US Treasury (nominal and
real par curves, bill rates) and ECB (euro FX reference rates, HICP). With a
free `FRED_API_KEY` it adds US rates and inflation series from FRED. The Bank
of England feeds (SONIA OIS curve, SONIA fixings, gilt curve) are off by
default; `QUANTRA_BOE_DATA=1` turns them on (the Bank publishes them under its
website terms, and you are responsible for your use of the data). Each feed has
its own terms of use and attribution rules; some series are opt-in because
their owners restrict redistribution. Read
[docs/market-data-sources.md](docs/market-data-sources.md) before exposing a
catalogue to other people.

## Compatibility

Each platform release is generated against one engine release and talks to
it over a binary protocol that is not backward compatible: run the pair
listed in [docs/compatibility.md](docs/compatibility.md) (the compose files
pin it).

The default engine image of this release is `0.17.5`, the engine's 0.17
line with load control (requests over capacity are refused at once instead of
queueing), its capacity and schema hash reported in `/meta`, and price-only
requests; the valuation runner reads both, packs its large requests with the
engine's Python client of the same tag (vendored in the image) and assembles
them from stored per-trade blocks. Do not point a newer platform
at an older engine; the pairs in compatibility.md are the only supported
combinations.

## Documentation

- [Install](docs/install.md), [upgrade](docs/upgrading.md),
  [configuration](docs/configuration.md)
- [Architecture](docs/architecture.md), the rules the code relies on
- [API errors](docs/api-errors.md); the API itself is described at `/docs`
- [Commodities](docs/commodities.md)
- [What the platform needs from the engine](docs/engine-requests.md)
- [Market-data sources](docs/market-data-sources.md)
- [Development](docs/development.md), [adding a product](docs/adding-a-product.md)
- Per component: [backend](backend/README.md) ([orchestrator](backend/services/orchestrator/README.md),
  [market_data](backend/services/market_data/README.md),
  [md_ingester](backend/services/md_ingester/README.md)),
  [frontend](frontend/README.md), [release bundle](deploy/README.md)
- [Changelog](CHANGELOG.md)

## Support

Questions and bug reports: [GitHub Issues](https://github.com/joseprupi/quantra/issues).
Security problems: see [SECURITY.md](SECURITY.md); please do not open a
public issue.

## Licence

Copyright (C) 2026 Josep Rubió Piqué and contributors.

Quantra is open source under the BSD 3-Clause licence; see
[LICENSE](LICENSE). Third-party material and its licences are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Contributions are welcome
under the terms in [CONTRIBUTING.md](CONTRIBUTING.md).
