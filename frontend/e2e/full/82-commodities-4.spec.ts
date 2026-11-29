/**
 * Commodities .4 journeys (engine 0.17.0-commodities.4; synthetic data only;
 * the stack's seeded `Example · …` entities from the engine's .4 examples,
 * dated 2026-11-13):
 *   - a swap with common pricing (futures against spot): the box is ticked and
 *     enabled, and the UI NPV == API replay; a fixed-against-floating swap has
 *     the box disabled with the reason;
 *   - a fixed swap against a contract read one price per period: the leg shows
 *     "One price per period" without nearby / roll; UI NPV == API replay;
 *   - a spot price priced as a basis to another spot price (quotes by date,
 *     a spread quote on top): built, base line + basis bars on the chart, UI
 *     build == API replay;
 *   - a contract quoted as a quarter spread to its base: the average quote is
 *     "versus base", the build answers, and the sensitivities table lists the
 *     base's inputs on their curve;
 *   - a swap on a curve built from its quotes: the quote-delta chart (one per
 *     built curve) and the build cards with links render.
 * Seeded rows are found by their fields first, then by part of their name;
 * nothing seeded is saved over. No number is hard-coded: every value checked
 * is replayed through the API (the Smooth change of .4 moves seeded numbers).
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { autoAcceptDialogs, gotoReady } from '../lib/ui'
import { expectSaved } from '../lib/entity'
import { apiGet, apiPost, assertPricingParity, capturePricing } from '../lib/api'

type Row = { id: string; name: string } & Record<string, unknown>
type Leg = { price_type?: string; price?: Record<string, unknown> }

async function list(request: APIRequestContext, path: string): Promise<Row[]> {
  const rows = ((await apiGet(request, `/v1/${path}?limit=200`)) as { items: Row[] }).items
  // The seeded examples first: the large example books hold copies of the example swaps.
  return [...rows.filter(r => r.name.startsWith('Example · ')), ...rows.filter(r => !r.name.startsWith('Example · '))]
}

function pick(rows: Row[], byField: (r: Row) => boolean, byName: RegExp, what: string): Row {
  const row = rows.find(byField) ?? rows.find(r => byName.test(r.name))
  expect(row, `seeded: ${what}`).toBeTruthy()
  return row!
}

async function built(page: Page) {
  await expect(page.getByTestId('build-state')).toHaveText(/Built in/, { timeout: 30_000 })
}

async function priceSwap(page: Page, request: APIRequestContext, id: string) {
  await gotoReady(page, `/products/commodity-swaps/${id}`)
  await expectSaved(page)
  await expect(page.getByTestId('trade-asof')).toHaveValue('2026-11-13', { timeout: 20_000 })
  const exchangePromise = capturePricing(page, '/v1/price/swap/commodity')
  await page.getByTestId('price-button').click()
  const exchange = await exchangePromise
  const npvText = await page.getByTestId('result-npv').innerText()
  await assertPricingParity(request, exchange, npvText, { tol: 1e-12 })
  return exchange
}

test.beforeEach(async ({ page }) => {
  autoAcceptDialogs(page)
})

test('common pricing: a futures-vs-spot swap prices with it, UI == API; a fixed leg disables it', async ({ page, request }) => {
  const swaps = await list(request, 'commodity-swaps')
  const swap = pick(swaps, r => r.common_pricing === true, /common pricing/i, 'a swap with common pricing')
  await gotoReady(page, `/products/commodity-swaps/${swap.id}`)
  await expectSaved(page)
  const box = page.getByTestId('cs-common-pricing')
  await expect(box).toBeEnabled()
  await expect(box).toBeChecked()
  await priceSwap(page, request, swap.id)
  await expect(page.getByTestId('result-fair-spread')).toBeVisible()

  // The same flag off (unsaved edit, priced inline): another NPV, still UI == API.
  await box.uncheck()
  const offPromise = capturePricing(page, '/v1/price/swap/commodity')
  await page.getByTestId('price-button').click()
  const off = await offPromise
  expect((off.requestBody as { commodity_swap?: { common_pricing?: boolean } }).commodity_swap?.common_pricing, 'cleared on the stored swap: sent false').toBe(false)
  await assertPricingParity(request, off, await page.getByTestId('result-npv').innerText(), { tol: 1e-12 })

  // A fixed-against-floating swap: the box is disabled and says why.
  const fixed = swaps.find(r => (r.leg1 as Leg).price_type === 'CommodityFixedPrice' || (r.leg2 as Leg).price_type === 'CommodityFixedPrice')
  expect(fixed, 'a seeded fixed-against-floating swap').toBeTruthy()
  await gotoReady(page, `/products/commodity-swaps/${fixed!.id}`)
  await expect(page.getByTestId('cs-common-pricing')).toBeDisabled()
  await expect(page.getByTestId('cs-common-pricing-note')).toContainText('two floating legs')
})

test('one price per period: the leg reads one price per period without nearby / roll; UI == API', async ({ page, request }) => {
  const swaps = await list(request, 'commodity-swaps')
  const perPeriod = (l: unknown) => (l as Leg).price?.observation === 'OnePricePerPeriod'
  const swap = pick(swaps, r => perPeriod(r.leg1) || perPeriod(r.leg2), /one price per period|averaging contract/i, 'a swap with a one-price-per-period leg')
  const legNo = perPeriod(swap.leg1) ? 1 : 2
  await gotoReady(page, `/products/commodity-swaps/${swap.id}`)
  await expectSaved(page)
  await expect(page.getByTestId(`leg${legNo}-observation`)).toHaveValue('OnePricePerPeriod')
  await expect(page.getByTestId(`leg${legNo}-nearby`)).toHaveCount(0)
  await expect(page.getByTestId(`leg${legNo}-per-period-note`)).toBeVisible()
  await expect(page.getByTestId('cs-common-pricing')).toBeDisabled()
  await priceSwap(page, request, swap.id)
  await page.getByTestId(`flows-tab-${legNo}`).click()
  await expect(page.getByTestId(`flows-leg${legNo}`)).toBeVisible()
})

test('spot basis by date with a spread quote: built, base and basis on the chart, UI == API', async ({ page, request }) => {
  const spots = await list(request, 'commodity-spot-prices')
  const spot = pick(spots, r => !!r.basis, /basis/i, 'a spot price priced as a basis')
  const buildExchange = page.waitForResponse(r => r.url().includes('/v1/commodity-curves/build') && r.request().method() === 'POST')
  await gotoReady(page, `/commodity-spot-prices/${spot.id}`)
  await expect(page.getByTestId('spot-basis-toggle')).toBeChecked()
  await expect(page.getByTestId('spot-basis-base')).not.toHaveValue('')
  await built(page)
  const ex = await buildExchange
  const sent = ex.request().postDataJSON() as Record<string, unknown>
  expect((sent.commodity_spot_price as { basis?: unknown } | undefined)?.basis, 'the edited body carries its basis').toBeTruthy()
  const uiBuild = (await ex.json()) as { spot: unknown; report: unknown }
  const replay = await apiPost(request, '/v1/commodity-curves/build', sent)
  expect(replay.status).toBe(200)
  expect((replay.json as { spot: unknown }).spot).toEqual(uiBuild.spot)
  const chart = page.getByTestId('spot-build-chart')
  await expect(chart).toHaveAttribute('data-base', 'yes')
  expect(Number(await chart.getAttribute('data-basis-points'))).toBeGreaterThan(0)
  await expect(page.getByTestId('basis-months-table')).toBeVisible()
  // The spread quote is shown as one ("versus base").
  if (await page.locator('[data-testid^="average-versus-base-toggle-"]').count()) {
    await expect(page.locator('[data-testid^="average-versus-base-toggle-"]').first()).toBeChecked()
  }
  await expect(page.getByTestId('build-refusal')).toHaveCount(0)
})

test('quarter spread to the base: the quote is "versus base"; the sensitivities list the base inputs on their curve', async ({ page, request }) => {
  const curves = await list(request, 'commodity-curves')
  const spread = (r: Row) => !!r.basis && ((r.average_quotes as Array<{ versus_base?: boolean }> | undefined) ?? []).some(q => q.versus_base)
  const curve = pick(curves, spread, /spread/i, 'a basis curve with a spread quote')
  const buildExchange = page.waitForResponse(r => r.url().includes('/v1/commodity-curves/build') && r.request().method() === 'POST')
  await gotoReady(page, `/commodity-curves/${curve.id}`)
  await built(page)
  const ex = await buildExchange
  const sent = ex.request().postDataJSON() as Record<string, unknown>
  const quotes = ((sent.commodity_curve as { average_quotes?: Array<Record<string, unknown>> } | undefined)?.average_quotes ?? []).filter(q => q.versus_base)
  expect(quotes.length, 'a spread quote is sent with versus_base').toBeGreaterThan(0)
  expect(quotes[0].base_nearby, 'a contract spread quote sends the base nearby').toBeDefined()
  const replay = await apiPost(request, '/v1/commodity-curves/build', sent)
  expect(replay.status).toBe(200)
  expect((replay.json as { contract: unknown }).contract).toEqual(((await ex.json()) as { contract: unknown }).contract)
  await expect(page.locator('[data-testid^="average-versus-base-toggle-"]').first()).toBeChecked()
  await page.getByTestId('show-sensitivities').click()
  await page.getByTestId('sensitivities-view-table').click()
  const table = page.getByTestId('sensitivity-table')
  await expect(table).toBeVisible()
  expect(Number(await table.getAttribute('data-base-inputs')), 'the base inputs of a basis build').toBeGreaterThan(0)
  await expect(page.getByTestId('sensitivity-curve').filter({ hasNotText: 'this curve' }).first()).toBeVisible()
})

test('a swap on a curve built from quotes: quote deltas per curve and build cards', async ({ page, request }) => {
  const curves = await list(request, 'commodity-curves')
  const fromQuotes = new Set(curves.filter(c => ((c.average_quotes as unknown[] | undefined) ?? []).length > 0 || ((c.contract as { months?: Array<{ price?: unknown; quote_id?: unknown }> } | undefined)?.months ?? []).some(m => m.price === undefined && m.quote_id === undefined)).map(c => c.id))
  const swaps = await list(request, 'commodity-swaps')
  const onBuilt = (l: unknown) => fromQuotes.has(String((l as Leg).price?.commodity_curve_id ?? ''))
  // Seeded from the engine's `synthetic_fixed_vs_contract_built_from_quotes_in_request.json`.
  const byName = /built from (quotes|monthly averages)|quotes in the request/i
  const swap = pick(swaps, r => byName.test(r.name) && (onBuilt(r.leg1) || onBuilt(r.leg2)), byName, 'a swap on a curve built from its quotes')
  const exchange = await priceSwap(page, request, swap.id)
  const body = exchange.responseBody as { result?: { quote_deltas?: unknown[] }; curve_builds?: unknown[] }
  const deltas = body.result?.quote_deltas ?? []
  expect(body.curve_builds?.length ?? 0, 'curve_builds at the response root').toBeGreaterThan(0)
  expect(deltas.length, 'quote_deltas in the price response').toBeGreaterThan(0)
  await expect(page.getByTestId('quote-deltas')).toBeVisible()
  const bars = await page.getByTestId('quote-deltas-chart').evaluateAll(els => els.reduce((n, el) => n + Number(el.getAttribute('data-bars')), 0))
  expect(bars).toBe(deltas.length)
  await expect(page.getByTestId('curve-build-cards')).toBeVisible()
  await expect(page.getByTestId('curve-build-link').first()).toHaveAttribute('href', /\/commodity-(curves|spot-prices)\//)
})
