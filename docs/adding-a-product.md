# Adding a product

A product touches the API (request models, the assembly of the engine
request, the route), the portal (a page and its pricing service) and the
tests at each layer. Use an existing product as the template; the credit
default swap (`cds`) is a compact one.

The engine must already price the product: check its request schema in the
generated bindings (`backend/packages/common/src/quantra_common/engine_client/_generated/quantra/`)
and in the engine's documentation.

## Backend (`backend/services/orchestrator/src/quantra_orchestrator/`)

1. **Stored entity.** If users can save the trade, add a table in an `app`
   migration (`backend/migrations/alembic/versions/app/`, with an owner
   column, `deleted_at`, and the version-history hook) and register the
   entity in `data/` so it gets the standard routes (create, list, get,
   patch, delete, restore, versions).
2. **Request models** (`pricing/<product>/models.py`): the pricing request,
   strict (`extra="forbid"`), with references to saved entities or inline
   definitions.
3. **Assembler** (`pricing/<product>/assembler.py`): load the referenced
   entities for the caller (owner-scoped reads), collect every quote
   reference.
4. **Market-data resolution** (`pricing/<product>/md_resolution.py`): resolve
   the quote references at the pricing date; nothing unresolved may reach the
   engine.
5. **Translation** (`pricing/_translator.py` and `pricing/<product>/engine_io.py`):
   build the FlatBuffers request; decode the response into the API's response
   model. Inputs the engine does not support are refused with a typed 422,
   never dropped.
6. **Errors** (`pricing/<product>/errors.py`): every failure is an error
   envelope with a stable `code`.
7. **Route** (`pricing/<product>/api.py`): `POST /v1/price/<product>`; record
   the pricing history row and the trace stages like the other products, and
   register the router in `app.py`.

## Frontend (`frontend/src/`)

1. A pricing service in `lib/api/` that builds the request and maps errors.
2. A list page and an editor page under `pages/products/`, and routes in
   `App.tsx`; build the editor on the trade page frame
   ([portal-trade-page.md](portal-trade-page.md)): the product contributes
   its trade sections and its result mapping, nothing else.
3. Regenerate the API types (`scripts/regen_orchestrator_types.sh`).

## Tests

- Backend: unit tests for the assembler, the translation (golden encoded
  requests) and the route with the stub engine; an engine integration test
  that runs when `QUANTRA_ORCHESTRATOR_TEST_ENGINE_GRPC_TARGET` is set.
- Frontend: vitest tests for the request builder and the page.
- An end-to-end journey in `frontend/e2e/full/` that prices through the UI and
  checks the number against the API.
- Price a few trades on a live stack and compare with an independent
  implementation (QuantLib in Python is enough) before relying on the
  numbers.

Optionally add an example trade to the seed so new installs can price it with
one click.
