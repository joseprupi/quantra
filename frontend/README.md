# Quantra portal

The browser UI of Quantra (React, TypeScript, Vite). It is a client of the
Quantra API: every price, calibration and saved entity goes through
`/v1/...`; market-data catalogue and history reads go to the market-data
service through `/_md/...`.

What it offers:

- **Products**: interest-rate swaps, swaptions, fixed and floating-rate
  bonds, credit default swaps, equity options, inflation swaps, commodity
  swaps, FX forwards; list pages, editors, pricing, version history and
  restore.
- **Portfolio**: books, market snapshots, valuation and sensitivity runs,
  P&L reports.
- **Curves**: yield curves (bootstrapped or from values), inflation curves,
  credit curves, commodity curves, curve sets and indices, with a live
  bootstrap preview.
- **Volatility workbench**: swaption surfaces (constant, ATM matrix, smile
  cube, SABR) with sampling and calibration, Hull-White model calibration;
  equity surfaces from option sheets (implied forwards, SVI / eSSVI /
  Andreasen-Huge calibration, validation charts, a sheet lab).
- **Market data**: Quote Book (series catalogue, history, create and edit
  series), CSV and manual import, time-series lab, option sheets.
- **Investigate**: the stages of any pricing request, down to the request
  the engine received.

## Running it

The simplest way is the whole platform from the repository root
(`docker compose up -d`), which builds this portal into an nginx image; see
[docs/install.md](../docs/install.md).

For portal development against a running API (Node 20):

```bash
npm ci
npm run dev     # http://localhost:5173
```

The dev server calls the API at `http://localhost:8080` and the market-data
service at `http://localhost:8082`; with the root stack, start it with
`docker-compose.dev.yml` so market_data is published too. Build-time
variables (`.env.local`, see `.env.example`):

| Variable | Default | Meaning |
|---|---|---|
| `VITE_ORCHESTRATOR_URL` | `http://localhost:8080` | API base URL. |
| `VITE_MARKET_DATA_API_URL` | `http://localhost:8082` in dev, `/_md` in a build | Market-data service base URL. |
| `VITE_DEFAULT_AS_OF` | unset | Initial As-Of (`YYYY-MM-DD`) for the pricing forms. |

The portal is single-user: there is no login screen and API calls carry no
credentials, so the API it talks to must run in its single-user mode (see
[docs/configuration.md](../docs/configuration.md)). `src/lib/session.ts` is
the one place a login would attach.

### The container

`Dockerfile` builds the bundle and serves it with an unprivileged nginx on
port 8080. At start, `docker/entrypoint.sh` writes `/config.js` and the nginx
server block from environment variables (`ORCHESTRATOR_URL`,
`ORCHESTRATOR_PROXY_TARGET`, `MARKET_DATA_URL`, `MD_PROXY_TARGET`,
`DEFAULT_AS_OF`, `GA_MEASUREMENT_ID`; documented at the
top of the script), so one image can point at any API without a rebuild.
nginx compresses responses, caches hashed assets for a year and sends basic
security headers. `GA_MEASUREMENT_ID` is empty by default, which loads no
analytics at all.

## Tests

```bash
npm ci
npm run lint          # ESLint, zero warnings
npx tsc --noEmit      # type check
npx vitest run        # unit and component tests
npm run build         # production build
```

End-to-end journeys (`e2e/full/`, helpers in `e2e/lib/`) drive the portal of
a running stack with Playwright and check every displayed price against a
direct API call:

```bash
docker compose up -d                  # from the repository root
npx playwright install chromium       # once
npm run test:e2e                      # E2E_PORTAL_URL defaults to http://localhost:5173
```

They take about three minutes with four workers. Journeys that need the
seeded examples skip when the stack was started with
`QUANTRA_SEED_EXAMPLES=0`.

## Layout

```
src/
├── pages/          route-level screens (products, curves, market data, ...)
├── components/     shared UI
├── lib/
│   ├── api/        API client, per-product pricing services;
│   │               _generated/orchestrator.d.ts is generated from the
│   │               API's /openapi.json (scripts/regen_orchestrator_types.sh)
│   ├── storage/    entity stores backed by the API
│   ├── session.ts  who the portal acts for (single user, no credentials)
│   └── runtimeConfig.ts   reads /config.js, falls back to VITE_* values
├── hooks/
└── test/           test setup
public/             runtime config placeholder, fonts
scripts/            API type generation
docker/             nginx template and container entrypoint
e2e/                Playwright journeys
```

## Licence

BSD 3-Clause, see [`../LICENSE`](../LICENSE). Fonts: SIL OFL 1.1
(`public/fonts/OFL-1.1.txt`).
