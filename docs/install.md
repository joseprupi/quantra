# Installing Quantra

Three ways to run the same stack. All three start the same services with the
same defaults (see [architecture.md](architecture.md)); they differ in where
the images come from.

| | Build from source | Prebuilt images | Offline tarball |
|---|---|---|---|
| Get | `git clone` this repository | the release bundle (`docker-compose.release.yml`, `.env.example`, `install.sh`) from a [release](https://github.com/joseprupi/quantra/releases) | `quantra-selfhosted-<version>.tar.gz` from a release |
| Run | `docker compose up -d` | `./install.sh` | `./install-offline.sh` |
| Needs | Docker, about 15 minutes for the first build | Docker, network access to ghcr.io | Docker; network access only for the engine and Postgres images |

Requirements for all three: Docker with the compose plugin, about 6 GB of
disk, and internet access on first start for the public market data. The
images are linux/amd64; on arm64 (Apple Silicon) they run under emulation.

## Build from source

```bash
git clone https://github.com/joseprupi/quantra.git
cd quantra
cp .env.example .env     # optional
docker compose up -d
```

## Prebuilt images

Download the bundle files of the release you want into an empty folder, then:

```bash
./install.sh
```

It creates `.env` from `.env.example` if needed, pulls the images, starts the
stack, waits until the API is healthy and the seed has run, and prints the
portal address. The images are public; no registry login is needed.

## Offline tarball

```bash
tar -xzf quantra-selfhosted-<version>.tar.gz
cd quantra-selfhosted-<version>
./install-offline.sh
```

It loads the four platform images from `images.tar.gz`; only the engine and
Postgres images are pulled.

## What happens on first start

1. `migrate` creates or upgrades the database schemas and sets the role
   passwords from `.env`.
2. The boot ingests load the last ten days of the US Treasury, ECB and
   (with a key) FRED feeds, and of the Bank of England feeds when
   `QUANTRA_BOE_DATA=1`. A feed that cannot be reached is skipped; the next
   daily run fills it in.
3. `init-seed` creates reference indices and the curves built on public
   series (USD Treasury, and GBP SONIA OIS with `QUANTRA_BOE_DATA=1`) and, with `QUANTRA_SEED_EXAMPLES=1`
   (the default), example curves, surfaces, a credit curve, models and one
   trade per product, all named `Example · ...`.
4. `roll-dates` moves those curves and the examples to one date: the latest
   day on which every loaded curve feed has a complete set of values. With no
   curve data (feeds down) nothing moves and the examples keep their seeded
   date; the portal's default As-Of follows them
   (`GET /v1/market-data/default-as-of`).
5. `seed-option-sheets` adds two published option sheets and generates five
   synthetic ones on the USD Treasury curve. When the Treasury feed did not
   load, the generated sheets cannot be priced: the one-shot prints
   `INCOMPLETE: ...` with the commands to run once the feed is back and exits
   with code 3 (`Exited (3)` in `docker compose ps -a`).
6. The `ofelia` sidecar refreshes the feeds every day (times in UTC) and
   rolls the curves forward.

`docker compose ps -a` shows the one-shot containers as `Exited (0)` when
they are done. The portal is at http://localhost:5173 (or
`PORTAL_HOST_PORT`), the API and its OpenAPI page at http://localhost:8080/docs
(or `ORCHESTRATOR_HOST_PORT`).

## Checking the install

```bash
curl -s http://localhost:8080/v1/version
cd backend && QUANTRA_ORCH_URL=http://localhost:8080 uv run python scripts/self_hosted_smoke.py
```

The smoke script prices a swap on the USD Treasury curve (and on the GBP
SONIA OIS curve when `QUANTRA_BOE_DATA=1`) at two fixed rates and checks that
the prices differ (exit code 3 means no market data has been ingested yet).

## Running a second copy

Give it a project name, ports and container names of its own:

```bash
PORTAL_HOST_PORT=5273 ORCHESTRATOR_HOST_PORT=8180 \
POSTGRES_CONTAINER_NAME=quantra2-postgres ENGINE_CONTAINER_NAME=quantra2-engine \
MD_CONTAINER_NAME=quantra2-market-data ORCHESTRATOR_CONTAINER_NAME=quantra2-orchestrator \
PORTAL_CONTAINER_NAME=quantra2-portal OFELIA_CONTAINER_NAME=quantra2-ofelia \
QUANTRA_NET_NAME=quantra2-net \
docker compose -p quantra2 up -d --build
```

Both copies use the same locally built image tags (`quantra-orchestrator:local`,
`quantra-md-ingester:local`, `quantra-market-data:local`,
`quantra-portal:local`), and the daily jobs of each copy start containers
from those tags. If the two copies come from different versions of the tree,
building one replaces the other's images: give the second copy its own image
names in a compose override file (`image:` on each built service and the
`ofelia.job-run.*.image` labels), or run it from the prebuilt images.

## Stopping and removing

`docker compose down` stops everything and keeps the data.
`docker compose down -v` also deletes the `postgres_data` volume, which holds
all saved entities, history and market data.

Before exposing an install to anyone else, read [SECURITY.md](../SECURITY.md).
