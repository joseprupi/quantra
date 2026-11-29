# Security

## Reporting a vulnerability

Please report security problems privately, either through GitHub's
"Report a vulnerability" button on the repository's Security tab or by email
to josep@quantra.io. Do not open a public issue. You should get an answer
within a week; fixes are released as a new platform version and noted in the
changelog.

The pricing engine is a separate project
(https://github.com/joseprupi/quantraserver); report engine issues there.

## What the default install protects, and what it does not

Quantra is built to run on your own machine for one person.

- **No authentication.** The supported mode is single-user
  (`AUTH_MODE=single_user`, what the compose files set): there is no login,
  every request acts as the one local user, who can read, change and delete
  everything, including the shared market data. The API must only be
  reachable from the machine running it, or through an authenticating
  reverse proxy.
- **Host and origin checks.** The API answers only requests addressed to
  `localhost`, an IP address, a single-label name or a name listed in
  `ALLOWED_HOSTS` (403 `host_not_allowed` otherwise), which blocks DNS
  rebinding from a web page. State-changing requests from a browser must come
  from the API's own origin or one listed in `TRUSTED_ORIGINS` (403
  `cross_origin_refused`), and the market-data import needs a JSON or
  multipart body, so a page on another site cannot submit a form to it.
  Request bodies are capped (`MAX_REQUEST_BODY_BYTES`) and the expensive
  calibration routes limited in concurrency.
- **Loopback only.** Every published port is bound to `BIND_ADDR`, default
  `127.0.0.1`. Only the portal (5173) and the API (8080) are published.
  Postgres, the engine (gRPC, no authentication) and the market-data service
  are reachable only inside the Docker network unless you add
  `docker-compose.dev.yml`, which publishes them on `BIND_ADDR` too.
- **Database passwords** come from `.env` (`POSTGRES_PASSWORD`,
  `POSTGRES_APP_RW_PASSWORD`, `POSTGRES_APP_RO_PASSWORD`,
  `POSTGRES_MD_RW_PASSWORD`, `POSTGRES_MD_RO_PASSWORD`). The defaults are
  public; change them before Postgres is reachable from anywhere but this
  machine. The service-role passwords are re-applied on every start; the
  superuser password only when the data volume is created (see
  [docs/configuration.md](docs/configuration.md)).
- **The cron sidecar (`ofelia`) mounts the Docker socket.** That gives it
  full control of the Docker daemon, which is equivalent to root on the
  host; a read-only mount does not limit Docker API calls. The image is
  pinned by digest. If you do not want that, start the stack with
  `--scale ofelia=0` and run the ingest jobs yourself (cron on the host,
  see [docs/market-data-sources.md](docs/market-data-sources.md)).
- **Browser hardening.** The portal sends `X-Content-Type-Options`,
  `Referrer-Policy` and a `frame-ancestors 'self'` policy, and calls the API
  on its own origin only.

## Exposing Quantra to other people

Do not set `BIND_ADDR` to a public or LAN address as it is. To share an
instance:

1. Put an authenticating reverse proxy in front of the portal port (for
   example an identity-aware proxy, or basic authentication over HTTPS) and
   publish only that proxy.
2. Remember that everyone who gets through the proxy is the same user with
   full write access.
3. Change every database password in `.env`, keep Postgres, the engine and
   the market-data service unpublished, and keep the API port behind the
   proxy as well (the portal proxies `/v1/` to it).
4. Check the terms of the market-data feeds you serve
   ([docs/market-data-sources.md](docs/market-data-sources.md)): some series
   may not be redistributed.

Reached through a DNS name, the API needs that name in `ALLOWED_HOSTS`.

The API-key mode (`AUTH_MODE=api_key`: every request carries an `X-API-Key`
header, stored hashed in `app.api_keys`) is not a supported multi-user mode:
there is no route to issue API keys (rows are inserted in the database by
hand), there are no roles (any key can change the shared market data),
tenant isolation is enforced in application SQL only, and a new key's user
must call `POST /auth/provision` before its first write.

## Supported versions

Only the latest release receives security fixes.
