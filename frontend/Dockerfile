# syntax=docker/dockerfile:1
#
# Portal image: build the Vite bundle, then serve it with an unprivileged
# nginx (listens on 8080, runs as uid 101).
#
#   docker build --build-context repo=.. -t quantra-portal:local .
#
# The named context `repo` (the repository root) supplies the licence files
# copied into the image; the root .dockerignore lets only those through.
#   docker run -p 127.0.0.1:5173:8080 \
#     -e ORCHESTRATOR_PROXY_TARGET=http://orchestrator:8080 \
#     -e MD_PROXY_TARGET=http://market_data:8082 quantra-portal:local
#
# docker/entrypoint.sh writes /config.js and the nginx server block from
# environment variables at container start, so one image can point at any
# orchestrator without a rebuild. By default the browser talks only to the
# portal origin; nginx proxies /v1/ and /auth/ to the orchestrator and /_md/
# to the market-data service.

# Stage 1: build the static bundle
FROM node:26-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
# The type-check and bundle step needs more than Node's default heap on
# smaller hosts.
ENV NODE_OPTIONS=--max-old-space-size=4096
RUN npm run build

# Stage 2: serve the static files
FROM nginxinc/nginx-unprivileged:1.27-alpine AS serve

LABEL org.opencontainers.image.title="quantra-portal" \
      org.opencontainers.image.description="Quantra portal: browser UI for the Quantra derivatives pricing platform" \
      org.opencontainers.image.source="https://github.com/joseprupi/quantra" \
      org.opencontainers.image.licenses="BSD-3-Clause"

USER root
# The entrypoint rewrites config.js and the server block, so the nginx user
# owns both locations.
COPY --from=build --chown=101:101 /app/dist /usr/share/nginx/html
COPY --from=repo LICENSE THIRD_PARTY_NOTICES.md /usr/share/licenses/quantra/
# Server block template, rendered by the entrypoint (kept outside
# /etc/nginx/templates so the stock envsubst step leaves it alone).
COPY docker/nginx.conf /etc/nginx/templates-quantra/nginx.conf
COPY docker/entrypoint.sh /docker-entrypoint.d/40-quantra-config.sh
RUN rm -f /etc/nginx/conf.d/default.conf \
 && chmod 0755 /docker-entrypoint.d/40-quantra-config.sh \
 && chown 101:101 /usr/share/nginx/html /etc/nginx/conf.d
USER 101

EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD wget -qO- http://127.0.0.1:8080/ >/dev/null 2>&1 || exit 1
