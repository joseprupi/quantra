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
| 0.12.0 | 0.17.5 | 0034 / 0014 |
