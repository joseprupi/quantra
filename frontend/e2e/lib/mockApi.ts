/**
 * Mock mode for journeys whose API is not live yet (`E2E_MOCK_API=1`): the
 * portal runs from the Vite dev server with `VITE_ORCHESTRATOR_URL` pointing
 * at `MOCK_ORIGIN`, and every request to it is answered in the browser by the
 * in-memory fakes the unit tests use (`src/test/fake*Api.ts`), shaped as the
 * backend contract. Nothing leaves the browser; no stack is needed.
 *
 *   VITE_ORCHESTRATOR_URL=http://mock-api.invalid \
 *     npx vite --port 5398 --strictPort
 *   E2E_MOCK_API=1 E2E_PORTAL_URL=http://127.0.0.1:5398 npx playwright test e2e/full/99-trade-blocks.spec.ts
 */
import type { Page } from '@playwright/test'
import { createFakeSensitivityApi, seedSensitivity, type FakeSensitivityApi } from '../../src/test/fakeSensitivityApi'
import { makeTrades } from '../../src/test/fakeRunsApi'

export const MOCK_API = process.env.E2E_MOCK_API === '1'
export const MOCK_ORIGIN = process.env.E2E_MOCK_ORIGIN || 'http://mock-api.invalid'

const T = '2026-11-20T00:00:00Z'

/** A fake API seeded with one desk (two sub-books), two snapshots and two curves. */
export function seededFake(deskName: string, snapshotName: string): FakeSensitivityApi {
  const a = createFakeSensitivityApi()
  a.state.books.push(
    { id: 'desk', name: deskName, currency: 'EUR', parent_book_id: null, created_at: T, updated_at: T, version: 1 },
    { id: 'eur', name: 'Example · EUR swaps', currency: 'EUR', parent_book_id: 'desk', created_at: T, updated_at: T, version: 1 },
    { id: 'bonds', name: 'Example · Bonds', currency: 'EUR', parent_book_id: 'desk', created_at: T, updated_at: T, version: 1 },
  )
  const trades = makeTrades(6)
  for (const t of trades) a.state.positions.push({ id: `pos-${t.trade_id}`, book_id: t.book_id, product_kind: t.product_kind as never, trade_id: t.trade_id, quantity: 1, created_at: T, updated_at: T })
  a.state.snapshots.push({ id: 'snap-new', name: snapshotName, as_of: '2026-11-19', status: 'frozen', source: 'auto_eod', created_at: T, updated_at: T } as never)
  a.state.items['snap-new'] = [
    { kind: 'curve', id: 'c-eur', version: 3, name: 'EUR ESTR (books)' },
    { kind: 'curve', id: 'c-usd', version: 1, name: 'USD SOFR (books)' },
  ]
  a.runState.trades = trades
  a.runState.step = 2
  a.sens.blocks.desk = { book_id: 'desk', mode: 'store', trades: 6, current: 0, stale: 0, missing: 6, bytes: 0, schema_key: 'mock', last_built_at: null, by_product: [] }
  seedSensitivity(a)
  return a
}

/** Answer every call to MOCK_ORIGIN from the fake (JSON, CSV for the exports, the error envelope on failures). */
export async function routeToFake(page: Page, fake: FakeSensitivityApi): Promise<void> {
  await page.route(`${MOCK_ORIGIN}/**`, async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname + url.search
    if (url.pathname.endsWith('.csv')) {
      fake.calls.push({ method: 'DOWNLOAD', path: url.pathname })
      await route.fulfill({ status: 200, contentType: 'text/csv', body: 'scenario,curve_id,delta\n0,c-eur,-1.0\n' })
      return
    }
    let res
    const method = req.method()
    const body = req.postData() ? JSON.parse(req.postData()!) : undefined
    if (method === 'GET') res = await fake.verbs.orchestratorGet(path)
    else if (method === 'POST') res = await fake.verbs.orchestratorPost(path, body)
    else if (method === 'PATCH') res = await fake.verbs.orchestratorPatch(path, body)
    else if (method === 'DELETE') res = await fake.verbs.orchestratorDelete(path)
    else res = { ok: true, data: {} }
    if (res && 'ok' in res && res.ok) {
      await route.fulfill({ status: method === 'POST' ? 200 : 200, contentType: 'application/json', body: JSON.stringify(res.data ?? {}) })
    } else {
      const r = res as { httpStatus?: number; envelope?: unknown }
      await route.fulfill({ status: r.httpStatus || 500, contentType: 'application/json', body: JSON.stringify(r.envelope ?? {}) })
    }
  })
}
