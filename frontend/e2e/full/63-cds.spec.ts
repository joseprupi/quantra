/**
 * CDS: create a saved credit curve (flat hazard) -> price a CDS against the
 * REAL USD Treasury discount curve with it -> parity + save/reload.
 */
import { test, expect } from '@playwright/test'
import { fieldFor, gotoReady, pickStandaloneCurve, selectByTextContains, setAsOf } from '../lib/ui'
import { createCreditCurve } from '../lib/journeys'
import { apiGet, assertPricingParity, capturePricing, waitForRealData } from '../lib/api'
import { SEEDED, uniq } from '../lib/stack'

test.beforeEach(async ({ request }) => {
  await waitForRealData(request)
})

test('credit curve (flat hazard) -> CDS price + parity', async ({ page, request }) => {
  // 1. Saved credit curve with a flat hazard rate (2 %, recovery 40 %).
  const curveId = uniq('e2e_credit').replace(/[^a-z0-9_]/g, '_')
  await createCreditCurve(page, { id: curveId, name: `E2E credit ${curveId}`, currency: 'USD', flatHazardPct: 2, recoveryPct: 40 })
  await gotoReady(page, '/credit-curves')
  await expect(page.getByText(curveId).first()).toBeVisible({ timeout: 15_000 })

  // 2. CDS against the real USD Treasury discount curve + that credit curve.
  const { latest_date: asOf } = (await apiGet(
    request,
    `/v1/market-data/latest-date?prefix=${SEEDED.ustQuotePrefix}`,
  )) as { latest_date: string }
  await gotoReady(page, '/products/cds/new')
  await setAsOf(page, asOf)
  await pickStandaloneCurve(page, 'Discount curve', SEEDED.usdTreasuryCurveName)
  await fieldFor(page, 'Credit curve').selectOption({ label: 'Use saved credit curve' })
  await selectByTextContains(page.locator('#cds-credit-curve'), curveId)

  const exchangePromise = capturePricing(page, '/v1/price/cds')
  await page.getByRole('button', { name: 'Price', exact: true }).click()
  const exchange = await exchangePromise
  expect(
    exchange.status,
    `CDS pricing -> ${JSON.stringify(exchange.responseBody).slice(0, 500)}`,
  ).toBe(200)
  const npv = page.locator('div:has(> p:text-is("NPV"))').locator('p').nth(1)
  await expect(npv).toBeVisible({ timeout: 30_000 })
  const { uiNpv } = await assertPricingParity(request, exchange, (await npv.textContent()) ?? '')
  expect(Math.abs(uiNpv), 'CDS NPV must be materially non-zero (real hazard + spread)').toBeGreaterThan(1)
  // Leg NPVs render.
  await expect(page.getByText('Default leg NPV', { exact: true })).toBeVisible()
  await expect(page.getByText('Premium leg NPV', { exact: true })).toBeVisible()
})
