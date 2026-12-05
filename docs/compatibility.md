# Platform and engine compatibility

The orchestrator talks to the pricing engine over gRPC with FlatBuffers
messages. Its bindings are generated from one engine release
(`backend/packages/common/src/quantra_common/engine_client/_generated/`), and
FlatBuffers locates fields by position: when an engine release inserts or
removes a field in the middle of a table, an older or newer platform does not
fail, it silently reads the wrong field. Run each platform release with the
engine release it was built against. The compose files pin that pair
(`QUANTRA_ENGINE_IMAGE`); change `QUANTRA_VERSION` and `QUANTRA_ENGINE_IMAGE`
together, and roll back both together.

| Platform | Engine image `ghcr.io/joseprupi/quantra-server` |
|---|---|
| 0.13.0 | 0.17.5 |
| 0.12.0 | 0.17.5 |

Platforms 0.12.0 and 0.13.0 vendor the engine's Python client (batch packing and
request blocks) from engine tag `v0.17.5` and stores per-trade request
blocks keyed by the engine's FlatBuffers schema hash (`schema_hash` in the
engine's `GET /meta`). On an engine with another schema hash the valuation
runner does not use the stored blocks (`RUN_TRADE_BLOCKS=store` falls back to
building each request) and the block status says why (`mode_reason`).

The image is published on GHCR (`docker pull
ghcr.io/joseprupi/quantra-server:0.17.5`).

The engine's own JSON API (port 8080 of the engine container, not published
by the compose files) is versioned separately; the platform reads only its
`GET /meta` there (`capacity` and `schema_hash`; `ENGINE_HTTP_URL`).

`GET /v1/version` on the API reports the platform version and the engine
version it was built for.
