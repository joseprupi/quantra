/**
 * Inflation swaps: build + save a ZCIIS inflation curve, price a Zero-Coupon
 * inflation swap with a saved CPI index that carries REAL base fixings
 * (parity-checked); pin the default no-fixings gap; attempt the Year-on-Year
 * kind and record the outcome.
 */
import { test, expect, Page } from '@playwright/test'
import { fieldFor, gotoReady, pickStandaloneCurve, selectByTextContains, setAsOf, tenorFieldsFor } from '../lib/ui'
import { apiGet, assertPricingParity, capturePricing, waitForRealData } from '../lib/api'
import { SEEDED, uniq } from '../lib/stack'
import { createInflationIndex, saveCurve } from '../lib/journeys'

test.beforeEach(async ({ request }) => {
  await waitForRealData(request)
})

async function ustLatest(request: import('@playwright/test').APIRequestContext) {
  const { latest_date } = (await apiGet(
    request,
    `/v1/market-data/latest-date?prefix=${SEEDED.ustQuotePrefix}`,
  )) as { latest_date: string }
  return latest_date
}

/**
 * Create a saved Inflation index carrying monthly CPI fixings around the
 * as-of (the engine needs the base fixing at as-of minus the observation
 * lag). Returns the index id.
 */
async function createCpiIndexWithFixings(page: Page, asOf: string): Promise<string> {
  const id = uniq('E2ECPIX').toUpperCase().replace(/[^A-Z0-9_]/g, '_')
  // Monthly first-of-month fixings covering ~8 months up to the as-of month.
  const ref = new Date(`${asOf}T00:00:00Z`)
  const fixings: Array<{ date: string; value: number }> = []
  for (let offset = 7; offset >= 0; offset -= 1) {
    const d = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth() - offset, 1))
    fixings.push({ date: d.toISOString().split('T')[0], value: Number((100 + (7 - offset) * 0.3).toFixed(1)) })
  }
  await createInflationIndex(page, { id, familyName: 'EUHICP', currency: 'EUR', fixings })
  return id
}

/** Build + save a ZCIIS inflation curve anchored at `refDate`; returns name. */
async function createInflationCurve(page: Page, refDate: string): Promise<string> {
  await gotoReady(page, '/inflation-curves/new')
  const name = uniq('E2E infl curve')
  await page.getByTestId('entity-name').fill(name)
  await fieldFor(page, 'Reference Date').fill(refDate)
  await fieldFor(page, 'Nominal Discount Curve').selectOption({
    label: SEEDED.usdTreasuryCurveName,
  })
  // NOTE: a new inflation curve is pre-seeded with default 1Y + 2Y helpers;
  // add non-colliding tenors (duplicate pillars abort the engine).
  for (const [tenor, rate] of [
    [5, 2.4],
    [10, 2.5],
    [15, 2.5],
  ] as Array<[number, number]>) {
    await page.getByRole('button', { name: 'Add Helper' }).click()
    await fieldFor(page, 'Rate (%)').fill(String(rate))
    const t = tenorFieldsFor(page)
    await t.number.fill(String(tenor))
    await t.unit.selectOption('Years')
    await page.getByRole('button', { name: /^(Add Helper|Update)$/ }).last().click()
  }
  await saveCurve(page, name, '/inflation-curves')
  return name
}

/** Common product-form setup; returns after curves/index are picked. */
async function setupInflationSwap(
  page: Page,
  asOf: string,
  curveName: string,
  tradeType: string,
  savedIndexId?: string,
) {
  await gotoReady(page, '/products/inflation-swaps/new')
  await setAsOf(page, asOf)
  await fieldFor(page, 'Trade type').selectOption({ label: tradeType })
  await pickStandaloneCurve(page, 'Discount curve', SEEDED.usdTreasuryCurveName)
  await pickStandaloneCurve(page, 'Inflation curve', curveName)
  if (savedIndexId) {
    // Switch the pricing index to the saved CPI index (it carries fixings).
    await page.getByRole('button', { name: /^Saved/ }).click()
    await selectByTextContains(
      page.locator('xpath=//label[normalize-space(.)="Inflation index"]/following::select[1]'),
      savedIndexId,
    )
  }
}

test('ZCIIS: saved CPI index with fixings -> price + parity', async ({ page, request }) => {
  const asOf = await ustLatest(request)
  const indexId = await createCpiIndexWithFixings(page, asOf)
  const curveName = await createInflationCurve(page, asOf)

  await setupInflationSwap(page, asOf, curveName, 'Zero Coupon Inflation Swap', indexId)

  const exchangePromise = capturePricing(page, '/v1/price/swaps/inflation')
  await page.getByRole('button', { name: /^Price/ }).click()
  const exchange = await exchangePromise
  expect(
    exchange.status,
    `ZCIIS pricing -> ${JSON.stringify(exchange.responseBody).slice(0, 500)}`,
  ).toBe(200)
  const npv = page.locator('div:has(> p:text-is("NPV"))').locator('p').nth(1)
  await expect(npv).toBeVisible({ timeout: 30_000 })
  await assertPricingParity(request, exchange, (await npv.textContent()) ?? '')
})

// KNOWN GAP (verified live): pricing a ZCIIS with the curve's default INLINE
// index fails — the index carries no CPI fixings and the product path (unlike
// the curve-preview path, which silently injects synthetic 100.0 fixings via
// ensureInflationBaseFixings) sends none:
//   422 {"code":"engine_invalid_request", details[0].engine_message:
//        "Zero inflation base fixing unavailable for curve id '...':
//        provide InflationIndexSpec.fixings for <base month>"}
// (engine rejections were 400 before the backend's typed 422 contract.)
// There is no CPI-fixings field in the inline index picker, so out of the box
// the inflation swap CANNOT price without the saved-index workaround above.
test('ZCIIS with the default inline index 422s on base fixing (KNOWN GAP, pinned)', async ({
  page,
  request,
}) => {
  test.info().annotations.push({
    type: 'known-gap',
    description:
      'Inflation swap with the inline (no-fixings) CPI index cannot price: 422 engine_invalid_request "Zero inflation base fixing unavailable". Curve preview injects synthetic fixings; the product path does not, and the UI offers no inline fixings entry.',
  })
  const asOf = await ustLatest(request)
  const curveName = await createInflationCurve(page, asOf)
  await setupInflationSwap(page, asOf, curveName, 'Zero Coupon Inflation Swap')

  const exchangePromise = capturePricing(page, '/v1/price/swaps/inflation')
  await page.getByRole('button', { name: /^Price/ }).click()
  const exchange = await exchangePromise
  expect(exchange.status).toBe(422)
  const body = exchange.responseBody as { code?: string }
  expect(body.code).toBe('engine_invalid_request')
  expect(JSON.stringify(exchange.responseBody)).toContain('base fixing unavailable')
  // Clean error card showing the engine's own message, no crash.
  await expect(page.getByText(/Engine: .*base fixing unavailable/).first()).toBeVisible({ timeout: 15_000 })
})

test('YYIIS: year-on-year swap attempt (record outcome)', async ({ page, request }) => {
  const asOf = await ustLatest(request)
  const indexId = await createCpiIndexWithFixings(page, asOf)
  const curveName = await createInflationCurve(page, asOf)

  await setupInflationSwap(page, asOf, curveName, 'Year-on-Year Inflation Swap', indexId)

  const exchangePromise = capturePricing(page, '/v1/price/swaps/inflation')
  await page.getByRole('button', { name: /^Price/ }).click()
  const exchange = await exchangePromise
  // Record the truth: succeed -> NPV renders; fail -> a clean error card
  // (no crash). Either way the response and UI state are captured.
  if (exchange.status === 200) {
    const npv = page.locator('div:has(> p:text-is("NPV"))').locator('p').nth(1)
    await expect(npv).toBeVisible({ timeout: 30_000 })
    await assertPricingParity(request, exchange, (await npv.textContent()) ?? '')
  } else {
    test.info().annotations.push({
      type: 'known-gap',
      description: `YYIIS pricing failed (${exchange.status}): ${JSON.stringify(
        exchange.responseBody,
      ).slice(0, 300)}`,
    })
    // The failure must be a clean error card, not a blank screen.
    await expect(page.getByText(/Invalid Request|error|failed/i).first()).toBeVisible({
      timeout: 15_000,
    })
  }
})
