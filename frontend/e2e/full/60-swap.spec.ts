/**
 * IR Swap product journeys — the flagship real-data path: a swap priced off
 * a REAL public curve. With the Bank of England feeds on (QUANTRA_BOE_DATA=1)
 * that is a GBP swap on the BoE SONIA OIS curve with a SONIA float leg; with
 * them off (the default) a USD swap on the US Treasury curve with a SOFR float
 * leg. (Vanilla kind; the portal's OIS/Basis/CMS kinds are a documented
 * capability gap — see the last test.)
 *
 * Covers: create -> price -> NPV renders -> parity vs direct API ->
 * input sensitivity (rate change flips NPV) -> View trace -> Investigate ->
 * save -> reload from list -> reprice. Plus a vanilla swap whose float leg
 * uses a freshly created CUSTOM IBOR index.
 */
import { test, expect } from '@playwright/test'
import {
  alignAsOfFromPreflight,
  fieldFor,
  gotoReady,
  parseUiNumber,
  pickStandaloneCurve,
  selectByTextContains,
} from '../lib/ui'
import { expectSaved } from '../lib/entity'
import { BOE_OFF, apiGet, assertPricingParity, boeDataLoaded, capturePricing, waitForRealData } from '../lib/api'
import { SEEDED, uniq } from '../lib/stack'
import { createIborIndex } from '../lib/journeys'

test.beforeEach(async ({ request }) => {
  await waitForRealData(request)
})

const NPV_PANEL = 'div:has(> p:text-is("NPV"))'

async function readNpv(page: import('@playwright/test').Page): Promise<string> {
  const npv = page.locator(NPV_PANEL).locator('p').nth(1)
  await expect(npv).toBeVisible({ timeout: 30_000 })
  return (await npv.textContent()) ?? ''
}

/** The real public curve and overnight index the swap journeys use. */
async function swapMarket(request: import('@playwright/test').APIRequestContext) {
  return (await boeDataLoaded(request))
    ? { curve: SEEDED.gbpOisCurveName, index: SEEDED.soniaIndexId, currency: 'GBP' }
    : { curve: SEEDED.usdTreasuryCurveName, index: SEEDED.sofrIndexId, currency: 'USD' }
}

/** Fill the shared swap form: real public curve + overnight float index. */
async function setupVanillaOvernight(
  page: import('@playwright/test').Page,
  request: import('@playwright/test').APIRequestContext,
  ratePct: string,
) {
  const market = await swapMarket(request)
  await gotoReady(page, '/products/ir-swap/new')
  await pickStandaloneCurve(page, 'Discount curve', market.curve)
  // The As-Of comes from the page's pre-flight check (moved to the curve's
  // date when the curve is dated after it), never a hard-coded date.
  await alignAsOfFromPreflight(page)
  // Vanilla is the default kind; the float leg projects the overnight index
  // off the same curve (single-curve mode is on by default).
  await selectByTextContains(fieldFor(page, 'Floating index'), market.index)
  await fieldFor(page, 'Fixed rate (%)').fill(ratePct)
}

test.describe('IR swap — off a real public curve (BoE SONIA when loaded, else US Treasury + SOFR)', () => {
  test('price + parity + rate sensitivity + trace -> investigate', async ({ page, request }) => {
    await setupVanillaOvernight(page, request, '2')
    let exchangePromise = capturePricing(page, '/v1/price/swap/ir')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const exchange1 = await exchangePromise
    const npvText1 = await readNpv(page)
    const { uiNpv: npv1 } = await assertPricingParity(request, exchange1, npvText1)
    expect(Math.abs(npv1), 'NPV should be materially non-zero at 2% fixed').toBeGreaterThan(1_000)

    // The wire body is the inline inline shape with the MD-referencing curve:
    // top-level curves whose points keep unresolved quote_ids (server resolves).
    const curves = exchange1.requestBody.curves as Array<Record<string, unknown>>
    expect(Array.isArray(curves) && curves.length > 0, 'wire body carries top-level curves').toBe(
      true,
    )

    // Input sensitivity: 6% fixed must flip the NPV sign (both curves sit near 4%).
    await fieldFor(page, 'Fixed rate (%)').fill('6')
    exchangePromise = capturePricing(page, '/v1/price/swap/ir')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    await exchangePromise
    const npv2 = parseUiNumber(await readNpv(page))
    expect(npv2, 'NPV must move with the fixed rate').not.toEqual(npv1)
    expect(npv1 * npv2, 'NPV must flip sign between 2% and 6% fixed').toBeLessThan(0)

    // Trace: the results panel offers "View trace" -> Investigate renders stages.
    // The trade is unsaved, so leaving asks first: leave without saving.
    const traceLink = page.getByRole('link', { name: /View trace/i })
    await expect(traceLink).toBeVisible()
    await traceLink.click()
    await page.getByRole('button', { name: 'Leave without saving' }).click()
    await expect(page).toHaveURL(/investigate\?request_id=/)
    await expect(page.getByTestId('trace-header')).toBeVisible({ timeout: 20_000 })
    const stages = page.getByTestId('stage-card')
    await expect
      .poll(async () => stages.count(), { timeout: 20_000, message: 'trace stages render' })
      .toBeGreaterThanOrEqual(3)
    await expect(page.getByTestId('trace-product')).toContainText(/swap/i)
  })

  // FIXED (was a pinned HIGH defect): the product save-graph used to persist
  // the swap's wire curves under the FIXED name "discount" (the wire curve
  // id) — the first-ever product save created a live curve row literally
  // named "discount", EVERY later save's POST /v1/curves 409'd with
  // name_conflict, and in one observed session-state a user's own unrelated
  // curve named "discount" was silently overwritten. The save-graph now
  // derives a unique product-owned name per persisted curve and re-saves
  // PATCH by remembered UUID with a name-less body (see
  // src/lib/api/saveGraphNaming.ts). Two tests: the save/reload journey, and
  // the strengthened clobber test below (formerly the annotated 409 pin).
  test('save -> reload from a fresh browser -> reprice parity', async ({
    page,
    request,
    browser,
  }) => {
    const base = process.env.E2E_PORTAL_URL || 'http://localhost:5173'
    const name = uniq('E2E swap')
    await setupVanillaOvernight(page, request, '3')

    await page.getByTestId('entity-name').fill(name)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText(/Saved/).first()).toBeVisible({ timeout: 20_000 })

    // Reload from the saved list in a FRESH browser context — the swap must
    // come back from the SERVER, not this session's localStorage.
    const freshContext = await browser.newContext()
    const fresh = await freshContext.newPage()
    try {
      await fresh.goto(`${base}/products/ir-swap`)
      await expect(fresh.locator('header')).toBeVisible({ timeout: 20_000 })
      await fresh.getByText(name, { exact: true }).first().click({ timeout: 20_000 })
      await expect(fresh).toHaveURL(/\/products\/ir-swap\/(?!new)/)
      await alignAsOfFromPreflight(fresh)

      const exchangePromise = capturePricing(fresh, '/v1/price/swap/ir')
      await fresh.getByRole('button', { name: 'Price', exact: true }).click()
      const exchange = await exchangePromise
      const npv = fresh.locator(NPV_PANEL).locator('p').nth(1)
      await expect(npv).toBeVisible({ timeout: 30_000 })
      await assertPricingParity(request, exchange, (await npv.textContent()) ?? '')
    } finally {
      await freshContext.close()
    }
  })

  test('product saves never create curves, never 409, and never touch a user curve named "discount"', async ({
    page,
    request,
  }) => {
    // Regression test for the save collisions : a product save
    // references the user's curves by id and creates no curve at all.
    //   1. a user curve literally named "discount" pre-exists,
    //   2. TWO products are saved TWICE each (create + update),
    //   3. no request ever 409s, no curve is POSTed, and the user's curve row
    //      is byte-identical afterwards.
    const base = process.env.E2E_PORTAL_URL || 'http://localhost:5173'

    // The user's own unrelated curve named "discount" (idempotent across
    // runs: reuse the existing row when a previous run created it).
    await request.post(`${base}/v1/curves`, {
      data: { name: 'discount', currency: 'GBP', body: { role: 'discount' } },
    })
    const listed = (await apiGet(request, '/v1/curves?limit=200')) as {
      items: Array<{ id: string; name: string }>
    }
    const userCurveId = listed.items.find((c) => c.name === 'discount')?.id
    expect(userCurveId, 'user curve named "discount" exists').toBeTruthy()
    const before = JSON.stringify(await apiGet(request, `/v1/curves/${userCurveId}`))

    // Wire-level tripwires for the whole journey.
    const conflicts: string[] = []
    page.on('response', (r) => {
      if (r.status() === 409) conflicts.push(`${r.request().method()} ${r.url()}`)
    })
    const postedCurveNames: string[] = []
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().includes('/v1/curves')) {
        try {
          const body = r.postDataJSON() as { name?: string }
          if (body?.name !== undefined) postedCurveNames.push(body.name)
        } catch {
          /* non-JSON */
        }
      }
    })

    const failureBanner = page.getByText(/Not saved|Cannot save/)

    // Product A: swap — save (create arm) then re-save (PATCH-by-id arm).
    await setupVanillaOvernight(page, request, '3')
    await page.getByTestId('entity-name').fill(uniq('E2E identity swap'))
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expectSaved(page)
    await expect(page).toHaveURL(/\/products\/ir-swap\/(?!new)/)
    await expect(failureBanner).toHaveCount(0)
    // Save is enabled only with a change: edit the rate, then re-save.
    await page.locator('#swap-rate').fill('3.2')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expectSaved(page)
    await expect(failureBanner).toHaveCount(0)

    // Product B: USD fixed bond — save twice as well.
    await gotoReady(page, '/products/fixed-rate-bond/new')
    await pickStandaloneCurve(page, 'Discount curve', SEEDED.usdTreasuryCurveName)
    await page.getByTestId('entity-name').fill(uniq('E2E identity bond'))
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expectSaved(page)
    await expect(page).toHaveURL(/\/products\/fixed-rate-bond\/(?!new)/)
    await expect(failureBanner).toHaveCount(0)
    await page.locator('#bond-coupon').fill('5.5')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expectSaved(page)
    await expect(failureBanner).toHaveCount(0)

    // No collisions anywhere, and no curve was created by a product save.
    expect(conflicts, 'no 409 during any save').toEqual([])
    expect(postedCurveNames, 'a product save creates no curve').toEqual([])

    // The user's unrelated curve is byte-identical (same row, same
    // updated_at — it was never PATCHed, restored or renamed).
    const after = JSON.stringify(await apiGet(request, `/v1/curves/${userCurveId}`))
    expect(after, 'user curve named "discount" untouched byte-for-byte').toBe(before)
  })
})

test.describe('IR swap — vanilla with a CUSTOM IBOR index on the float leg', () => {
  test('create custom GBP 6M IBOR index and price a vanilla swap with it', async ({
    page,
    request,
  }) => {
    test.skip(!(await boeDataLoaded(request)), BOE_OFF)
    const indexId = uniq('E2EGBP6M').toUpperCase().replace(/[^A-Z0-9_]/g, '_')
    await createIborIndex(page, {
      id: indexId,
      family: 'GBPLibor',
      tenorNumber: 6,
      tenorUnit: 'Months',
      calendar: 'UnitedKingdom',
      dayCounter: 'Actual365Fixed',
    })

    await gotoReady(page, '/products/ir-swap/new')
    await pickStandaloneCurve(page, 'Discount curve', SEEDED.gbpOisCurveName)
    await alignAsOfFromPreflight(page)
    await selectByTextContains(fieldFor(page, 'Floating index'), indexId)
    await fieldFor(page, 'Fixed rate (%)').fill('4')

    const exchangePromise = capturePricing(page, '/v1/price/swap/ir')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const exchange = await exchangePromise
    expect(
      exchange.status,
      `pricing with custom index ${indexId} -> ${JSON.stringify(exchange.responseBody).slice(0, 400)}`,
    ).toBe(200)
    const npvText = await readNpv(page)
    await assertPricingParity(request, exchange, npvText)
  })
})

test.describe('IR swap — only kinds that price are offered', () => {
  test('the editor has no OIS/Basis/CMS kind (they could not price); an overnight index prices as a vanilla float leg', async ({
    page,
    request,
  }) => {
    await setupVanillaOvernight(page, request, '4')
    await expect(page.getByText('Swap Kind')).toHaveCount(0)
    const priced = capturePricing(page, '/v1/price/swap/ir')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const ex = await priced
    expect(ex.status).toBe(200)
  })
})
