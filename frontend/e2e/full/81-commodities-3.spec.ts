/**
 * Commodities .3 journeys (engine 0.17.0-commodities.3; synthetic data only;
 * the stack's seeded `Example · …` entities from the engine's
 * `synthetic_spot_*` / `synthetic_basis_*` examples, dated 2026-11-13):
 *   - a spot price built from average quotes: built points by source, the
 *     report, "Use built points" fills the empty points (left unsaved);
 *   - a basis curve: base strip + basis per month, months table with the base
 *     price and the basis;
 *   - a basis cycle: two curves based on each other, refused in plain words on
 *     the basis card;
 *   - a swap on a basis curve priced in the UI: UI NPV == API replay (and the
 *     engine's JSON when E2E_ENGINE_URL + E2E_ENGINE_BASIS_EXAMPLE are set).
 * Seeded names are matched by part; nothing seeded is saved over.
 *
 * Written against the portal's stub of the .3 contract, reconciled with the
 * backend on integration/commodities (generated types; a stored curve's id is
 * sent with its edited body, so a cycle through it is always BasisCycle).
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { autoAcceptDialogs, gotoReady, expectRelClose } from '../lib/ui'
import { expectSaved, saveAs } from '../lib/entity'
import { apiGet, apiPost, assertPricingParity, capturePricing } from '../lib/api'
import { PORTAL_URL, uniq } from '../lib/stack'

const ENGINE_URL = process.env.E2E_ENGINE_URL
const ENGINE_BASIS_EXAMPLE = process.env.E2E_ENGINE_BASIS_EXAMPLE

async function seeded(request: APIRequestContext, path: string, match: (name: string) => boolean, what: string): Promise<{ id: string; name: string } & Record<string, unknown>> {
  const page = (await apiGet(request, `/v1/${path}?limit=200`)) as { items: Array<{ id: string; name: string } & Record<string, unknown>> }
  // The seeded example first, not a copy in the large example books.
  const row = page.items.find(r => r.name.startsWith('Example · ') && match(r.name)) ?? page.items.find(r => match(r.name))
  expect(row, `seeded ${path}: ${what}`).toBeTruthy()
  return row!
}

async function softDelete(request: APIRequestContext, path: string, id: string) {
  const res = await request.delete(`${PORTAL_URL}/v1/${path}/${id}`)
  expect(res.ok(), `DELETE /v1/${path}/${id} -> ${res.status()}`).toBe(true)
}

async function built(page: Page) {
  await expect(page.getByTestId('build-state')).toHaveText(/Built in/, { timeout: 30_000 })
}

/** A stored curve body without the server fields (for a copy). */
function bodyOf(row: Record<string, unknown>): Record<string, unknown> {
  const { id: _id, created_at: _c, updated_at: _u, deleted_at: _d, version: _v, ...rest } = row
  return rest
}

test.beforeEach(async ({ page }) => {
  autoAcceptDialogs(page)
})

test('spot price built from average quotes: points by source, report, use built points', async ({ page, request }) => {
  const spot = await seeded(request, 'commodity-spot-prices', n => /spot/i.test(n) && /built|average/i.test(n), 'a spot built from averages')
  const buildExchange = page.waitForResponse(r => r.url().includes('/v1/commodity-curves/build') && r.request().method() === 'POST')
  await gotoReady(page, `/commodity-spot-prices/${spot.id}`)
  await built(page)
  // UI == API: the page's build request replayed through the API gives the same points, shown on the rows.
  const ex = await buildExchange
  const sent = ex.request().postDataJSON() as Record<string, unknown>
  expect(sent.commodity_spot_price_id, 'a stored spot sends its id with the edited body').toBe(spot.id)
  const uiBuild = (await ex.json()) as { spot: { points: Array<{ date: string; price: number }> } }
  const replay = await apiPost(request, '/v1/commodity-curves/build', sent)
  expect(replay.status).toBe(200)
  expect((replay.json as { spot: unknown }).spot).toEqual(uiBuild.spot)
  for (const [i, p] of uiBuild.spot.points.entries()) {
    expectRelClose(Number((await page.getByTestId(`spot-point-built-${i}`).innerText()).replace(/[^0-9.-]/g, '')), p.price, 1e-6, `point ${p.date} built price on the row`)
  }
  const chart = page.getByTestId('spot-build-chart')
  await expect(chart).toBeVisible()
  expect(Number(await chart.getAttribute('data-points'))).toBeGreaterThan(1)
  expect(Number(await chart.getAttribute('data-segments'))).toBeGreaterThan(0)
  await expect(page.getByTestId('build-status')).toHaveText(/Unique|Underdetermined/)
  await expect(page.getByTestId('build-sentence')).toContainText('point')
  // The built price of every point is shown on its row.
  await expect(page.getByTestId('spot-point-built-0')).not.toHaveText('—')
  const toBuild = page.getByTestId('spot-points-to-build')
  if (await toBuild.count()) {
    await page.getByTestId('use-built-points').click()
    await expect(page.getByTestId('spot-used-built')).toContainText('Built prices copied')
    await expect(page.getByTestId('spot-points-to-build')).toHaveCount(0)
    // Rebuilt on the priced points, the quotes still agree (redundant, no refusal).
    await built(page)
    await expect(page.getByTestId('build-refusal')).toHaveCount(0)
    // Saved as a copy: every point of the copy carries its built price (the seeded example is not changed).
    const name = uniq('e2e spot built points')
    await saveAs(page, name)
    await expectSaved(page)
    const copy = (await apiGet(request, `/v1/commodity-spot-prices?limit=200`)) as { items: Array<{ id: string; name: string; points: Array<{ date: string; price?: number }> }> }
    const row = copy.items.find(r => r.name === name)
    expect(row, 'the saved copy').toBeTruthy()
    expect(row!.points.every(p => typeof p.price === 'number'), JSON.stringify(row!.points)).toBe(true)
    await softDelete(request, 'commodity-spot-prices', row!.id)
  }
})

test('spot: an underdetermined edit offers Flat and Smooth; Smooth is used', async ({ page, request }) => {
  const spot = await seeded(request, 'commodity-spot-prices', n => /spot/i.test(n) && /built|average/i.test(n), 'a spot built from averages')
  await gotoReady(page, `/commodity-spot-prices/${spot.id}`)
  await built(page)
  const n = await page.locator('[data-testid^="average-row-"]').count()
  expect(n).toBeGreaterThan(2)
  // Without the last monthly average the last point lies beyond what the quotes determine: refused on that day's row.
  await page.getByRole('button', { name: `Remove average quote ${n}` }).click()
  await expect(page.getByTestId('build-refusal')).toHaveAttribute('data-reason', 'DateOutsideRange', { timeout: 30_000 })
  await expect(page.getByTestId('spot-point-note')).toContainText('2027-03-31')
  // Back to the stored spot; without a middle monthly average one point more than the quotes determine.
  await gotoReady(page, `/commodity-spot-prices/${spot.id}`)
  await built(page)
  await page.getByRole('button', { name: 'Remove average quote 2' }).click()
  await expect(page.getByTestId('rule-choice')).toBeVisible({ timeout: 30_000 })
  // Both options are built; here Flat cannot resolve the open points (its card says why), Smooth can.
  await expect(page.getByTestId('rule-option-Flat')).toBeVisible()
  await expect(page.getByTestId('use-rule-Smooth')).toBeEnabled()
  await page.getByTestId('use-rule-Smooth').click()
  await expect(page.getByTestId('sp-rule')).toHaveValue('Smooth')
  await built(page)
  await expect(page.getByTestId('rule-choice')).toHaveCount(0)
  await expect(page.getByTestId('build-status')).toHaveText(/Underdetermined/)
  // Left unsaved.
})

test('spot: a quarter that disagrees with the monthly averages is refused on its row', async ({ page, request }) => {
  const spot = await seeded(request, 'commodity-spot-prices', n => /spot/i.test(n) && /built|average/i.test(n), 'a spot built from averages')
  await gotoReady(page, `/commodity-spot-prices/${spot.id}`)
  await built(page)
  const n = await page.locator('[data-testid^="average-row-"]').count()
  await page.getByTestId('add-average-quote').click()
  await page.getByLabel(`Period kind ${n + 1}`).selectOption('quarter')
  await page.getByTestId(`average-month-${n}`).fill('2027-01')
  await page.getByTestId(`average-price-${n}`).fill('62')
  await expect(page.getByTestId(`average-conflict-${n}`)).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('build-refusal')).toHaveAttribute('data-reason', 'QuoteConflict')
  await expect(page.getByTestId(`average-conflict-lead-${n}`)).toContainText('disagrees with the others')
  await expect(page.locator('[data-testid^="average-row-"][data-highlighted="yes"]').first()).toBeAttached()
})

test('basis curve: base strip, basis per month, base price and basis in the report', async ({ page, request }) => {
  const curve = await seeded(request, 'commodity-curves', n => /basis/i.test(n) && !/average quote on top/i.test(n), 'a basis curve')
  await gotoReady(page, `/commodity-curves/${curve.id}`)
  await built(page)
  await expect(page.getByTestId('basis-toggle')).toBeChecked()
  await expect(page.getByTestId('basis-base')).not.toHaveValue('')
  await expect(page.getByTestId('basis-sign-note')).toContainText('basis = this − base')
  const chart = page.getByTestId('commodity-curve-chart')
  expect(Number(await chart.getAttribute('data-basis-months'))).toBeGreaterThan(0)
  const table = page.getByTestId('basis-months-table')
  await expect(table).toBeVisible()
  await expect(table).toContainText('Base price')
  await expect(table).toContainText('Basis')
  // The list says what it is a basis to.
  await gotoReady(page, '/commodity-curves')
  await expect(page.getByTestId('curve-basis-label').first()).toContainText('basis to')
})

test('basis with an average quote on top builds; its quote reprices', async ({ page, request }) => {
  const curve = await seeded(request, 'commodity-curves', n => /average quote on top/i.test(n), 'basis with an average quote on top')
  await gotoReady(page, `/commodity-curves/${curve.id}`)
  await built(page)
  await expect(page.getByTestId('average-row-0')).toHaveAttribute('data-status', /Used|Redundant/)
  await expect(page.getByTestId('basis-months-table')).toBeVisible()
})

test('a basis cycle is refused in plain words on the basis card', async ({ page, request }) => {
  // A = a copy of a plain curve; B = basis to A; then A as basis to B in the page.
  const basis = await seeded(request, 'commodity-curves', n => /basis/i.test(n) && !/average quote on top/i.test(n), 'a basis curve')
  const basisBody = bodyOf((await apiGet(request, `/v1/commodity-curves/${basis.id}`)) as Record<string, unknown>)
  const baseId = (basisBody.basis as { base_commodity_curve_id: string }).base_commodity_curve_id
  const baseBody = bodyOf((await apiGet(request, `/v1/commodity-curves/${baseId}`)) as Record<string, unknown>)
  const created = async (body: unknown) => {
    const res = await apiPost(request, '/v1/commodity-curves', body)
    expect(res.status, `create curve: ${JSON.stringify(res.json)}`).toBe(201)
    return { id: String(res.json.id) }
  }
  const a = await created({ ...baseBody, name: uniq('e2e cycle A'), contract: { ...(baseBody.contract as object), id: 'E2E_CYC_A' } })
  const b = await created({
    ...basisBody,
    name: uniq('e2e cycle B'),
    contract: { ...(basisBody.contract as object), id: 'E2E_CYC_B' },
    basis: { ...(basisBody.basis as object), base_commodity_curve_id: a.id },
  })
  try {
    await gotoReady(page, `/commodity-curves/${a.id}`)
    await built(page)
    await page.getByTestId('basis-toggle').check()
    await page.getByTestId('basis-base').selectOption(b.id)
    const refusal = page.getByTestId('build-refusal')
    await expect(refusal).toBeVisible({ timeout: 30_000 })
    // A's id goes with its edited body, so the chain B -> A reaches the edit: a cycle, named by the curves.
    await expect(refusal).toHaveAttribute('data-reason', 'BasisCycle')
    const message = page.getByTestId('basis-message')
    await expect(message).toContainText('circle')
    await expect(message).toContainText('e2e cycle A')
    await expect(message).toContainText('e2e cycle B')
    await expect(page.getByTestId('build-refusal-engine')).toContainText('Engine message')
  } finally {
    await softDelete(request, 'commodity-curves', b.id)
    await softDelete(request, 'commodity-curves', a.id)
  }
})

test('swap on a basis curve: UI NPV == API replay (== engine JSON when given)', async ({ page, request }) => {
  const curves = (await apiGet(request, '/v1/commodity-curves?limit=200')) as { items: Array<{ id: string; basis?: unknown }> }
  const basisIds = new Set(curves.items.filter(c => c.basis).map(c => c.id))
  const swaps = (await apiGet(request, `/v1/commodity-swaps?limit=200&q=${encodeURIComponent('Example · ')}`)) as { items: Array<{ id: string; name: string; leg1: Record<string, unknown>; leg2: Record<string, unknown> }> }
  const onBasis = (leg: Record<string, unknown>) => basisIds.has(String((leg.price as { commodity_curve_id?: string } | undefined)?.commodity_curve_id ?? ''))
  const swap = swaps.items.find(s => onBasis(s.leg1) || onBasis(s.leg2))
  expect(swap, 'a seeded swap with a futures leg on a basis curve').toBeTruthy()
  await gotoReady(page, `/products/commodity-swaps/${swap!.id}`)
  await expectSaved(page)
  await expect(page.getByTestId('trade-asof')).toHaveValue('2026-11-13', { timeout: 20_000 })
  const exchangePromise = capturePricing(page, '/v1/price/swap/commodity')
  await page.getByTestId('price-button').click()
  const exchange = await exchangePromise
  const npvText = await page.getByTestId('result-npv').innerText()
  const { uiNpv, apiNpv } = await assertPricingParity(request, exchange, npvText, { tol: 1e-12 })
  if (ENGINE_URL && ENGINE_BASIS_EXAMPLE) {
    const fs = await import('node:fs')
    const res = await request.post(`${ENGINE_URL}/price-commodity-swap`, { data: JSON.parse(fs.readFileSync(ENGINE_BASIS_EXAMPLE, 'utf8')) })
    const engineNpv = ((await res.json()) as { swaps: Array<{ npv: number }> }).swaps[0].npv
    expectRelClose(uiNpv, engineNpv, 1e-10, 'UI NPV vs engine JSON')
    expectRelClose(apiNpv, engineNpv, 1e-10, 'API replay vs engine JSON')
  }
  // The futures leg picker shows the curve as a basis.
  await expect(page.locator('option', { hasText: 'basis to' }).first()).toBeAttached()
})
