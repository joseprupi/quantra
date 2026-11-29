# Portfolio bench: pricing a book through the engine

`scripts/bench_portfolio/` measures what it costs to price a whole book of
trades with the platform as it is today, and what grouping trades by market
dependency set buys. It is a measurement tool, not a product feature: nothing
in the services changes.

## Isolated stack

Run it on a stack of its own, never on a stack someone is using. Minimal
services: Postgres, one engine, market-data, orchestrator, plus the one-shot
`migrate` and `init-seed` (examples on, no ingests, no roll: every example
curve stays on 2025-01-15 and the book prices at that date).

An env file with its own project, names and ports, e.g. `pfbench.env`:

```
COMPOSE_PROJECT_NAME=pfbench
ORCHESTRATOR_HOST_PORT=18300
MD_SERVICE_HOST_PORT=18301
POSTGRES_HOST_PORT=55300
QUANTRA_ENGINE_HOST_PORT=50300
POSTGRES_CONTAINER_NAME=pfbench-postgres
ENGINE_CONTAINER_NAME=pfbench-engine
MD_CONTAINER_NAME=pfbench-market-data
ORCHESTRATOR_CONTAINER_NAME=pfbench-orchestrator
QUANTRA_NET_NAME=pfbench-net
QUANTRA_SEED_EXAMPLES=1
QUANTRA_ENGINE_IMAGE=ghcr.io/joseprupi/quantra-server:0.17.5
LOG_LEVEL=WARNING
```

and an override that turns on the engine's curve-cache log (the bench counts
its events) and optionally declares a second engine (compose cannot `--scale`
a service that has a `container_name`):

```yaml
services:
  quantra-engine:
    environment:
      QUANTRA_CURVE_CACHE_LOG: "1"
  quantra-engine-b:            # only for the two-replica runs
    profiles: ["two"]
    image: ghcr.io/joseprupi/quantra-server:0.17.5
    container_name: pfbench-engine-b
    environment:
      QUANTRA_SERVER_BIND_HOST: "0.0.0.0"
      QUANTRA_CURVE_CACHE_LOG: "1"
    ports: ["127.0.0.1:50301:50051"]
```

```
DC="docker compose -p pfbench --env-file pfbench.env -f docker-compose.yml -f docker-compose.dev.yml -f override.yml"
$DC up -d postgres quantra-engine market_data orchestrator
$DC run --rm --no-deps init-seed
...
$DC --profile two down -v        # tear down THIS project only
```

## Build the books

From `backend/`:

```
uv run python scripts/bench_portfolio/make_book.py --size 100
uv run python scripts/bench_portfolio/make_book.py --size 1000
uv run python scripts/bench_portfolio/make_book.py --size 10000
uv run python scripts/bench_portfolio/make_book.py --size 100 --kind hw-bermudan
uv run python scripts/bench_portfolio/make_book.py --size 100 --kind hw-calibrated
```

Vanilla mix: 60 % IR swaps (EUR vs Euribor 6M on the EUR curve set, EUR vs ESTR
on the EUR discount curve, USD vs SOFR on the USD curve set), 20 % fixed bonds
(USD and EUR curve sets), 10 % CDS (EUR discount + the example credit curve,
maturities up to its 7 y pillar), 10 % European swaptions (flat normal vol,
Bachelier). Random notionals, rates, maturities 1-10 y, payer/receiver. Seeded
RNG (`--seed`), so a book is reproducible. Trades are written through the
product CRUD routes; ids go to `pfbench_out/book_<name>.json`
(`PFBENCH_OUT` moves the folder). All data is synthetic, like the examples.

## Price a book

```
P="uv run python scripts/bench_portfolio/price_book.py"
$P --book 10000 --mode per-trade -k 8                        # reference
$P --book 10000 --mode grouped -b 500 --check-against pfbench_out/results_10000_per-trade_k8_b1_e1.json
$P --book 10000 --mode grouped-fanout -b 250 -k 8 --check-against ...
PFBENCH_ENGINE_TARGETS=127.0.0.1:50300,127.0.0.1:50301 \
PFBENCH_ENGINE_CONTAINERS=pfbench-engine,pfbench-engine-b \
  $P --book 10000 --mode grouped-fanout -b 250 -k 16 --check-against ...
$P --book 10000 --mode grouped -b 500 --profile grouped.prof   # cProfile + top 40
uv run python scripts/bench_portfolio/summarize.py             # markdown table
```

* `per-trade`: one `POST /v1/price/<product>` per trade, `-k` in flight. This is
  today's path, with its trace and pricing-history write per call.
* `grouped`: in-process, with the orchestrator's own code. One SQL read per
  product table, trades grouped by (product, saved `pricing` block); each
  group runs the product's `assemble` + MD resolution once (on its first trade,
  as the route would) and goes through the product's existing
  `price_<product>_batch` in chunks of `-b` trades per engine request, one
  request at a time. No trace or history rows are written.
* `grouped-fanout`: the same, `-k` engine requests in flight, through the
  `execute` seam (a chunking policy + a semaphore). With two targets the bench
  spreads requests round robin over the two engines.
* `bundled` / `bundled-fanout`: grouped by product only. Each distinct saved
  `pricing` block is still assembled and MD-resolved once, then all the
  product's trades go to `price_<product>_bundle`
  (`pricing/market_bundle.py`), which merges the markets that can share an
  engine request (same RPC, no id defined two ways) and cuts them into requests
  of at most `-b` trades, `-k` in flight.

`--no-trace` sends `X-Quantra-Trace: off` on the per-trade route (no trace rows).
`PFBENCH_CONTAINER_PREFIX` names the stack's containers (default `pfbench`).

Each run records wall time, engine requests (Envoy's upstream counter), CPU
seconds of every container and of the bench process, the engine's curve-cache
events, failures; `--check-against` asserts each trade's NPV equals the
reference run's within 1e-9 and exits non-zero otherwise.

## Checks

The scripts import their sibling `_common.py`, so mypy needs the folder on its
path:

```
uv run ruff check scripts/bench_portfolio && uv run ruff format --check scripts/bench_portfolio
MYPYPATH=scripts/bench_portfolio uv run mypy scripts/bench_portfolio
```
