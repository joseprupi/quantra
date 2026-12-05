# Upgrading

An upgrade replaces the images and keeps the database. The `migrate`
container upgrades both schemas in place on every start (Alembic, forward
only), then re-applies the role passwords from the environment.

## Procedure

1. **Back up.** From the folder with your compose file:

   ```bash
   docker compose exec -T postgres pg_dump -U quantra -d quantra | gzip > quantra-$(date +%Y%m%d).sql.gz
   docker compose exec -T postgres pg_dumpall -U quantra --roles-only > quantra-roles-$(date +%Y%m%d).sql
   ```

   `pg_dump` does not include the database roles (`app_rw`, `md_ro`, ...);
   restoring into a new volume needs the second file too. Release installs
   can run `./upgrade.sh`, which takes both first and stops if either fails.
2. **Change the versions together.** The platform and the engine must match
   ([compatibility.md](compatibility.md)). Building from source: check out the
   new tag; the root compose file pins its engine. Release install: set
   `QUANTRA_VERSION` and `QUANTRA_ENGINE_IMAGE` in `.env` (or pass
   `--version` and `--engine-image` to `./upgrade.sh`), and take the new
   release's `docker-compose.release.yml`, since services can change between
   releases.
3. **Start.** `docker compose up -d --build` (source) or
   `docker compose -f docker-compose.release.yml up -d` (release). Never use
   `down -v`: it deletes the data volume.
4. **Check.** `GET /v1/version` reports the new versions; price one of your
   saved trades and compare with the pricing history. If the portal answers
   502 on every call while the API itself is healthy, the API container was
   recreated without the portal (same portal image, for example after
   changing only the engine image): the portal's proxy still points at the
   old container. `docker compose restart portal` fixes it.

## Rolling back

Migrations are forward only. To go back, restore the backup into a fresh
volume with the previous images:

```bash
# set QUANTRA_VERSION and QUANTRA_ENGINE_IMAGE back (release install), or check out the old tag
docker compose down -v                  # deletes the volume: only because you restore next
docker compose up -d postgres
docker compose exec -T postgres psql -U quantra -d postgres < quantra-roles-YYYYMMDD.sql   # "role quantra already exists" is expected
gunzip -c quantra-YYYYMMDD.sql.gz | docker compose exec -T postgres psql -U quantra -d quantra
docker compose up -d --remove-orphans
```

Restore the roles before the dump: without them the restore reports one
error per grant, the old `migrate` (already at head) does not recreate the
roles, and the services cannot log in.

## Version notes

Each release lists, in [CHANGELOG.md](../CHANGELOG.md), its engine version,
its database heads (`app` / `md` Alembic revisions) and the environment
variables it adds or changes (see [configuration.md](configuration.md)), and
says what can change for existing data.

| Platform | Engine | Database heads |
|---|---|---|
| 0.13.0 | 0.17.5 | 0034 / 0014 |
| 0.12.0 | 0.17.5 | 0034 / 0014 |

### 0.12.0 to 0.13.0

Same engine (0.17.5), no database migration (heads stay app 0034, md 0014).
Rolling back to 0.12.0 is therefore possible with the 0.12.0 images alone;
restoring the backup is still the safe way back, because 0.13.0's one-shots
move the examples and curves to a new date and add example rows.

**Environment.** One new variable, `QUANTRA_BOE_DATA` (default `0`). It
switches the three Bank of England feeds (SONIA fixing, gilt curve, SONIA
OIS curve) and makes the GBP SONIA OIS curve take part in the default
pricing date. In 0.12.0 these feeds were on with no switch.

- To keep the Bank of England data as before, add `QUANTRA_BOE_DATA=1` to
  `.env` before starting 0.13.0. The ingests and the daily jobs carry on, and
  the roll job keeps moving the `GBP SONIA OIS (BoE, daily public)` curve.
- Left at `0`: nothing is deleted. The GBP series keep their values, but no
  new values arrive, the GBP curve keeps its last date (the roll job no
  longer moves it), and the default pricing date follows the US Treasury
  curve only. A GBP curve priced at a later date is still built: each quote
  resolves to its latest value on or before the pricing date, so it prices
  on the last loaded values without a warning. Check the Bank of England's
  terms ([market-data-sources.md](market-data-sources.md#bank-of-england-data-opt-in)) before choosing `1`.

No other variable changed. Take the 0.13.0 `docker-compose.release.yml`: it
passes `QUANTRA_BOE_DATA` to the API, the ingests, the roll job and the
scheduled jobs.

**Steps** (release install, after the backup of step 1 above):

1. In `.env`: `QUANTRA_VERSION=0.13.0`, keep
   `QUANTRA_ENGINE_IMAGE=ghcr.io/joseprupi/quantra-server:0.17.5`, add
   `QUANTRA_BOE_DATA=1` or `0` (see above).
2. Replace `docker-compose.release.yml` with the 0.13.0 one.
3. `docker compose -f docker-compose.release.yml pull` (or `docker load -i`
   the image tarball), then
   `docker compose -f docker-compose.release.yml up -d --wait --remove-orphans`.
4. Every one-shot exits 0 (`docker compose ps -a`); `seed-option-sheets`
   may exit 3 with an `INCOMPLETE` line when the US Treasury feed could not
   be reached (nothing waits on it; the line gives the commands to run
   later).

**What changes in existing data.**

- The US Treasury curve and its series catch up (the ingest reads the
  yearly CSV); the examples, the `USD Treasury (public, daily)` curve and,
  with `QUANTRA_BOE_DATA=1`, the GBP curve move to the new default pricing
  date (`GET /v1/market-data/default-as-of`). Example prices change only
  because their date moves.
- New example entities: the rolling synthetic commodity contract
  `Example · SYN_ROLL futures (rolling)` and three swaps on it. The dated
  commodity examples are kept and still price at their own date
  (2026-11-13); `init-seed` removes their positions from
  `Example · Commodities`, which then holds the three rolling swaps.
- Example books written by 0.12.0 or earlier (`QUANTRA_SEED_DEMO_BOOKS`)
  are rebuilt by the `seed-demo-books` one-shot on this start, with no
  manual step: the positions and trades that seed created in them are
  soft-deleted (reason `example book rebuilt by a newer seed`) and the
  current trades are written into the same books, plus a snapshot
  `Example · Books EOD <date> (rebuilt)`. It never deletes an
  `Example · ...` trade, a trade another live position holds, or a
  position or trade someone else added. The books keep their ids, so runs
  and P&L reports made before still open; the deleted trades stay readable
  in their history. From then on the books' forwards, inflation swaps and
  fixed bonds roll with the examples every day, so the books value with
  no refused trade on the daily end-of-day snapshot.
- The end-of-day snapshot is taken at the default pricing date.
- Measured on a copy of a 0.12.0 install upgraded in place
  (`QUANTRA_BOE_DATA=1`): `Example · Multi-asset desk` 941 priced / 60
  refused before, 1,000 / 0 after (plus a position added by hand, which
  is kept); `Example · Commodities` 0 / 12 before, 3 / 0 after;
  `Example · EUR` 5 / 2 before, 7 / 0 after.
