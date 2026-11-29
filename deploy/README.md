# Release bundle

Files attached to every [release](https://github.com/joseprupi/quantra/releases)
to run Quantra from the prebuilt images instead of building it. Full
instructions: [docs/install.md](../docs/install.md); upgrades:
[docs/upgrading.md](../docs/upgrading.md).

| File | Purpose |
|---|---|
| `docker-compose.release.yml` | The platform from prebuilt images. Same services and defaults as the root `docker-compose.yml` (CI checks this). |
| `.env.example` | Settings, including the required `QUANTRA_VERSION` (set to the release in a bundle). |
| `install.sh` | Creates `.env`, pulls the images, starts the stack, waits for health. |
| `install-offline.sh` | Same, loading the platform images from the release tarball. |
| `upgrade.sh` | Backs up the database, switches versions, upgrades in place. |
| `make-release-tarball.sh` | Builds the offline tarball (run by the release workflow). |

```bash
cp .env.example .env
./install.sh                     # or: docker compose -f docker-compose.release.yml up -d
```

Ports are bound to 127.0.0.1 and the stack has no authentication; read
[SECURITY.md](../SECURITY.md) before exposing it.

## Images

| Image | Built from |
|---|---|
| `ghcr.io/joseprupi/quantra-orchestrator:<version>` | `backend/services/orchestrator/Dockerfile` |
| `ghcr.io/joseprupi/quantra-market-data:<version>` | `backend/services/market_data/Dockerfile` |
| `ghcr.io/joseprupi/quantra-md-ingester:<version>` | `backend/services/md_ingester/Dockerfile` |
| `ghcr.io/joseprupi/quantra-portal:<version>` | `frontend/Dockerfile` |
| `ghcr.io/joseprupi/quantra-server:<engine version>` | the engine repository |

All are linux/amd64. To build the platform images yourself (the repository
root is passed as the `repo` build context for the licence files):

```bash
docker build --build-context repo=. -f backend/services/orchestrator/Dockerfile -t quantra-orchestrator:local backend
docker build --build-context repo=. -t quantra-portal:local frontend
```

## Making a release (maintainers)

1. Bump the version everywhere `.github/scripts/check-release-version.sh`
   checks (it lists each place), add the `## [X.Y.Z]` section to
   `CHANGELOG.md`, and update [docs/compatibility.md](../docs/compatibility.md)
   and [docs/upgrading.md](../docs/upgrading.md) if the engine or the database
   changes.
2. Tag `vX.Y.Z` and push the tag. `.github/workflows/release.yml` checks the
   versions, builds and pushes the four images, builds the offline tarball,
   and creates the GitHub release with the bundle and the changelog section.
