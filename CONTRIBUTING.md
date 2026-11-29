# Contributing to Quantra

Thanks for your interest. Bug reports, fixes, documentation and new products
are all welcome. For anything larger than a fix, open an issue first so we
can agree on the approach.

## Setting up

The repository has two independent subtrees; see
[docs/development.md](docs/development.md) for running the services, the
opt-in tests against live services and the end-to-end journeys.

### `backend/` (Python 3.12, uv)

```bash
cd backend
uv sync --all-packages --group dev
uv run ruff check . && uv run ruff format --check .
uv run mypy packages services
uv run pytest
```

Do not keep a `backend/.env` pointing at real services when you run the
tests (see docs/development.md).

### `frontend/` (Node 20)

```bash
cd frontend
npm ci
npm run lint
npx tsc --noEmit
npx vitest run
npm run build
```

CI (`.github/workflows/ci.yml`) runs both gates, plus compose validation,
shellcheck and the version guard.

## Pull requests

- Keep each pull request to one change, with tests at the layer the change
  lives in (and a journey in `frontend/e2e/full/` for a user-visible flow).
- Changes that can move a price must also be checked on a running stack
  (`docker compose up -d`): the hermetic tests use a stub engine and cannot
  see what the engine receives. Put the numbers in the pull request.
- Write commit messages and comments for someone reading the code for the
  first time.
- Do not commit market data you are not allowed to redistribute. Example data
  in the repository is invented or comes from published, cited sources.

## Licence of contributions

Quantra is licensed under the BSD 3-Clause licence (see [LICENSE](LICENSE)).
By opening a pull request you agree that your contribution is licensed under
that same licence. There is no separate contributor agreement.

## Code of conduct

Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).
