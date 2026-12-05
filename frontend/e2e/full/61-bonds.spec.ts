/**
 * Bonds: fixed-rate bond off the REAL USD Treasury curve (price + parity +
 * save/reload), floating-rate bond with a saved IBOR index, plus the
 * pre-flight date check when the DEFAULT As-Of predates the curve (BoE-vs-
 * Treasury latest-date mismatch). The As-Of is always set from the page's
 * pre-flight ("Set As-Of to <date>"), never typed in.
 */
import { test, expect } from '@playwright/test'
import {
  alignAsOfFromPreflight,
  fieldFor,
  gotoReady,
  pickStandaloneCurve,
  selectByTextContains,
  setAsOf,
} from '../lib/ui'
import { expectSaved } from '../lib/entity'
import { apiGet, apiPost, assertPricingParity, boeDataLoaded, capturePricing, exampleDate, waitForRealData } from '../lib/api'
import { SEEDED, uniq } from '../lib/stack'
import { createIborIndex } from '../lib/journeys'

test.beforeEach(async ({ request }) => {
  await waitForRealData(request)
})

async function ustLatestDate(request: import('@playwright/test').APIRequestContext) {
  const body = (await apiGet(
    request,
    `/v1/market-data/latest-date?prefix=${SEEDED.ustQuotePrefix}`,
  )) as { latest_date: string | null }
  expect(body.latest_date, 'UST data ingested').toBeTruthy()
  return body.latest_date as string
}

/** Every `calendar` named in a curve's points (its helpers' calendars). */
function curveCalendars(node: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(node)) node.forEach((n) => curveCalendars(n, out))
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (/calendar$/.test(k) && typeof v === 'string' && v) out.add(v)
      else curveCalendars(v, out)
    }
  }
  return out
}

/**
 * The latest day on or before `onOrBefore` that is a business day of every
 * calendar the curve's helpers use (asked of the engine, so US holidays such
 * as Thanksgiving are skipped, not only weekends).
 */
async function businessDayForCurve(request: import('@playwright/test').APIRequestContext, curveName: string, onOrBefore: string): Promise<string> {
  const list = (await apiGet(request, `/v1/curves?limit=200&q=${encodeURIComponent(curveName)}`)) as { items: Array<{ id: string; name: string }> }
  const row = list.items.find((c) => c.name === curveName)
  expect(row, `curve "${curveName}"`).toBeTruthy()
  const curve = await apiGet(request, `/v1/curves/${row!.id}`)
  const calendars = [...curveCalendars((curve as { points?: unknown }).points)]
  expect(calendars.length, `calendars of "${curveName}"`).toBeGreaterThan(0)
  const start = new Date(`${onOrBefore}T00:00:00Z`)
  start.setUTCDate(start.getUTCDate() - 21)
  let common: string[] | null = null
  for (const calendar of calendars) {
    const r = await apiPost(request, '/v1/calendar/business-days', { calendar, start_date: start.toISOString().slice(0, 10), end_date: onOrBefore })
    expect(r.status, `business days of ${calendar}: ${JSON.stringify(r.json).slice(0, 200)}`).toBe(200)
    const dates = (r.json as { dates: string[] }).dates
    common = common === null ? dates : common.filter((d) => dates.includes(d))
  }
  expect(common!.length, `a common business day of ${calendars.join(', ')}`).toBeGreaterThan(0)
  return common!.sort().at(-1)!
}

/**
 * Align the As-Of for a USD bond on the US Treasury curve. The pre-flight moves
 * an As-Of that predates the curve. With the Bank of England feeds on, the
 * portal's default As-Of is the latest BoE date, which can be a US holiday
 * (for example Thanksgiving) on which the Treasury curve cannot be built (its
 * deposit helper has fixing_days 1 on the US government bond calendar and the
 * engine refuses the request); price those journeys on the Treasury date.
 */
async function alignUsdAsOf(
  page: import('@playwright/test').Page,
  request: import('@playwright/test').APIRequestContext,
) {
  await alignAsOfFromPreflight(page)
  if (await boeDataLoaded(request)) {
    const ust = await ustLatestDate(request)
    if ((await exampleDate(request)) !== ust) await setAsOf(page, ust)
  }
}

test.describe('fixed-rate bond — real USD Treasury curve', () => {
  test('price + parity + save + reload from a fresh browser', async ({
    page,
    request,
    browser,
  }) => {
    const base = process.env.E2E_PORTAL_URL || 'http://localhost:5173'
    await gotoReady(page, '/products/fixed-rate-bond/new')
    await pickStandaloneCurve(page, 'Discount curve', SEEDED.usdTreasuryCurveName)
    // When the default As-Of predates the Treasury curve's (auto-rolled)
    // reference date the pre-flight offers to move it: take that offer.
    await alignUsdAsOf(page, request)

    const exchangePromise = capturePricing(page, '/v1/price/bonds/fixed')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const exchange = await exchangePromise
    expect(
      exchange.status,
      `bond pricing -> ${JSON.stringify(exchange.responseBody).slice(0, 400)}`,
    ).toBe(200)
    const npv = page.locator('div:has(> p:text-is("NPV"))').locator('p').nth(1)
    await expect(npv).toBeVisible({ timeout: 30_000 })
    await assertPricingParity(request, exchange, (await npv.textContent()) ?? '')
    // Clean/dirty price render too.
    await expect(page.getByText('Clean price (per 100)')).toBeVisible()
    await expect(page.getByText('Dirty price (per 100)')).toBeVisible()

    // Save + fresh-context reload + reprice.
    const name = uniq('E2E UST bond')
    await page.getByTestId('entity-name').fill(name)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expectSaved(page)

    const ctx = await browser.newContext()
    const fresh = await ctx.newPage()
    try {
      await fresh.goto(`${base}/products/fixed-rate-bond`)
      await expect(fresh.locator('header')).toBeVisible({ timeout: 20_000 })
      await fresh.getByText(name, { exact: true }).first().click({ timeout: 20_000 })
      await alignUsdAsOf(fresh, request)
      // FIXED (was a pinned intermittent defect): the reloaded bond editor
      // used to show the discount curve as selected while the Price button
      // stayed DISABLED forever — CurveSetSelector only auto-resolved ids on
      // mount (before the saved record loaded) so the parent never received
      // the Curve object, and the save-graph 409 meant no appGraph.bondId
      // fallback either. Both halves are fixed (id-keyed selector resolution
      // + working save-graph), so the button must now be enabled WITHOUT
      // re-picking the curve.
      const priceBtn = fresh.getByRole('button', { name: 'Price', exact: true })
      await expect(priceBtn, 'reloaded saved bond is priceable without re-picking the curve').toBeEnabled({
        timeout: 20_000,
      })
      const repricePromise = capturePricing(fresh, '/v1/price/bonds/fixed')
      await priceBtn.click()
      const reprice = await repricePromise
      const freshNpv = fresh.locator('div:has(> p:text-is("NPV"))').locator('p').nth(1)
      await expect(freshNpv).toBeVisible({ timeout: 30_000 })
      await assertPricingParity(request, reprice, (await freshNpv.textContent()) ?? '')
    } finally {
      await ctx.close()
    }
  })

  test('an As-Of before the USD curve date prices: an instrument-built curve is anchored at the As-Of', async ({
    page,
    request,
  }) => {
    // The API bootstraps curves built from instruments on the pricing As-Of,
    // so their stored date does not block pricing on an earlier day and the
    // page does not hold the click.
    // A week before the curve date, moved back to a business day of every
    // calendar the curve's helpers use (a weekday can be a US holiday).
    const ust = await ustLatestDate(request)
    const earlier = new Date(`${ust}T00:00:00Z`)
    earlier.setUTCDate(earlier.getUTCDate() - 7)
    const asOf = await businessDayForCurve(request, SEEDED.usdTreasuryCurveName, earlier.toISOString().slice(0, 10))
    expect(asOf < ust, `${asOf} is before the curve date ${ust}`).toBe(true)
    await gotoReady(page, '/products/fixed-rate-bond/new')
    await setAsOf(page, asOf)
    await pickStandaloneCurve(page, 'Discount curve', SEEDED.usdTreasuryCurveName)
    await expect(page.getByTestId('pricing-date-check')).toHaveCount(0)
    const exchangePromise = capturePricing(page, '/v1/price/bonds/fixed')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const exchange = await exchangePromise
    expect(exchange.status, `bond at ${asOf} -> ${JSON.stringify(exchange.responseBody).slice(0, 300)}`).toBe(200)
    expect((exchange.requestBody as { as_of?: string }).as_of).toBe(asOf)
  })
})

/** `date` (YYYY-MM-DD) + months + years, rolled forward off a weekend (UTC). */
function shiftWeekday(date: string, months: number, years: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() + months + 12 * years)
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

test.describe('floating-rate bond — USD Treasury curve + saved IBOR index', () => {
  test('price + parity (forward-start FRN, USD_LIBOR_6M)', async ({ page, request }) => {
    test.info().annotations.push({
      type: 'known-gap',
      description:
        'A DEFAULT (spot-start) floating bond 422s with missing_required_fixing (historical index fixings are not yet market data). The error is clean and actionable; this journey prices a forward-start FRN instead.',
    })
    // USD_LIBOR_6M is in the backend's known-IBOR catalog; create the saved
    // index if a previous run has not already.
    await gotoReady(page, '/indices')
    if ((await page.getByText('USD_LIBOR_6M', { exact: true }).count()) === 0) {
      await createIborIndex(page, {
        id: 'USD_LIBOR_6M',
        family: 'USDLibor',
        currency: 'USD',
        tenorNumber: 6,
        tenorUnit: 'Months',
        calendar: 'UnitedStates',
        dayCounter: 'Actual360',
      })
    }

    // Schedule dates are relative to the curve's date (never stale); the
    // pricing As-Of itself comes from the pre-flight check.
    const asOf = await ustLatestDate(request)
    await gotoReady(page, '/products/floating-rate-bond/new')
    await pickStandaloneCurve(page, 'Discount curve', SEEDED.usdTreasuryCurveName)
    await alignUsdAsOf(page, request)
    await selectByTextContains(fieldFor(page, 'Floating index'), 'USD_LIBOR_6M')
    // Forward-start: a spot-start FRN needs a historical fixing (see the
    // annotation above); issue/effective 3 months after the As-Of, maturity
    // 5 years later (relative, so the journey never goes stale).
    const start = shiftWeekday(asOf, 3, 0)
    const maturity = shiftWeekday(asOf, 3, 5)
    await fieldFor(page, 'Issue date').fill(start)
    await fieldFor(page, 'Start date').fill(start)
    await fieldFor(page, 'Maturity date').fill(maturity)

    const exchangePromise = capturePricing(page, '/v1/price/bonds/floating')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const exchange = await exchangePromise
    expect(
      exchange.status,
      `floating bond pricing -> ${JSON.stringify(exchange.responseBody).slice(0, 500)}`,
    ).toBe(200)
    const npv = page.locator('div:has(> p:text-is("NPV"))').locator('p').nth(1)
    await expect(npv).toBeVisible({ timeout: 30_000 })
    await assertPricingParity(request, exchange, (await npv.textContent()) ?? '')

    // The coupon frequency follows the index tenor (6M -> Semiannual),
    // and switching to a 3M index moves it to Quarterly unless overridden.
    expect((exchange.requestBody as { bond: Record<string, unknown> }).bond.frequency).toBe('Semiannual')
    await expect(page.getByTestId('frn-frequency-mode')).toContainText('Follows index')
    await gotoReady(page, '/indices')
    if ((await page.getByText('USD_LIBOR_3M', { exact: true }).count()) === 0) {
      await createIborIndex(page, {
        id: 'USD_LIBOR_3M',
        family: 'USDLibor',
        currency: 'USD',
        tenorNumber: 3,
        tenorUnit: 'Months',
        calendar: 'UnitedStates',
        dayCounter: 'Actual360',
      })
    }
    await gotoReady(page, '/products/floating-rate-bond/new')
    await pickStandaloneCurve(page, 'Discount curve', SEEDED.usdTreasuryCurveName)
    await alignUsdAsOf(page, request)
    await selectByTextContains(fieldFor(page, 'Floating index'), 'USD_LIBOR_3M')
    await fieldFor(page, 'Issue date').fill(start)
    await fieldFor(page, 'Start date').fill(start)
    await fieldFor(page, 'Maturity date').fill(maturity)
    await expect(page.getByTestId('frn-frequency-mode')).toContainText('Follows index')
    const quarterlyPromise = capturePricing(page, '/v1/price/bonds/floating')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const quarterly = await quarterlyPromise
    expect(quarterly.status, JSON.stringify(quarterly.responseBody).slice(0, 400)).toBe(200)
    expect((quarterly.requestBody as { bond: Record<string, unknown> }).bond.frequency).toBe('Quarterly')
    const npv3m = page.locator('div:has(> p:text-is("NPV"))').locator('p').nth(1)
    await expect(npv3m).toBeVisible({ timeout: 30_000 })
    await assertPricingParity(request, quarterly, (await npv3m.textContent()) ?? '')
  })
})

test.describe('fixed-rate bond — the conventions on screen are the ones priced', () => {
  test('changing the coupon frequency reaches the wire and moves the NPV', async ({ page, request }) => {
    await gotoReady(page, '/products/fixed-rate-bond/new')
    await pickStandaloneCurve(page, 'Discount curve', SEEDED.usdTreasuryCurveName)
    await alignUsdAsOf(page, request)

    const priceOnce = async () => {
      const exchangePromise = capturePricing(page, '/v1/price/bonds/fixed')
      await page.getByRole('button', { name: 'Price', exact: true }).click()
      const exchange = await exchangePromise
      expect(exchange.status, JSON.stringify(exchange.responseBody).slice(0, 400)).toBe(200)
      const npv = page.locator('div:has(> p:text-is("NPV"))').locator('p').nth(1)
      await expect(npv).toBeVisible({ timeout: 30_000 })
      return { exchange, npv: (await npv.textContent()) ?? '' }
    }

    const semi = await priceOnce()
    const semiBond = (semi.exchange.requestBody as { bond: Record<string, unknown> }).bond
    expect(semiBond.frequency).toBe('Semiannual')
    expect(semiBond.yield).toMatchObject({ compounding: 'Compounded' })

    // The schedule Frequency field comes first (the yield block has its own).
    await fieldFor(page, 'Frequency').selectOption('Annual')
    const annual = await priceOnce()
    const annualBond = (annual.exchange.requestBody as { bond: Record<string, unknown> }).bond
    expect(annualBond.frequency).toBe('Annual')
    expect(annual.npv, 'Annual vs Semiannual coupons must price differently').not.toBe(semi.npv)
    await assertPricingParity(request, annual.exchange, annual.npv)
  })
})
