/**
 * Equity vol from option quotes, on the engine's SYNTHETIC sheet (no
 * licensed data needed): paste the sheet -> fit forwards -> save the implied
 * dividend curve -> SVI calibration -> save the SVI surface -> validate it
 * (fit + arbitrage) -> price an equity option on it from the link, with the
 * UI numbers checked against the wire responses and the price replayed.
 *
 * Sheet + discounting curve: the engine example
 * `examples/data/implied_forwards/synthetic_ndx_like_2026-09-30.json`
 * (vendored in backend/services/orchestrator/tests/fixtures/equity_vol).
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect } from '@playwright/test'
import { assertPricingParity, apiPost, capturePricing } from '../lib/api'
import { fieldFor, gotoReady, selectByTextContains } from '../lib/ui'
import { uniq } from '../lib/stack'

const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.resolve(
  here,
  '../../../backend/services/orchestrator/tests/fixtures/equity_vol/synthetic_ndx_like_forwards_request.json',
)

interface SyntheticRequest {
  sheet: { quotes: unknown[] }
  pricing: { rates: { curves: Array<Record<string, unknown>> } }
}

test('equity vol: paste synthetic sheet -> forwards -> SVI -> save -> validate -> price', async ({ page, request }) => {
  test.setTimeout(240_000)
  const fx = JSON.parse(readFileSync(FIXTURE, 'utf8')) as SyntheticRequest
  const curve = fx.pricing.rates.curves[0]
  const discName = uniq('E2E eqvol USD OIS syn')
  const created = await apiPost(request, '/v1/curves', {
    name: discName,
    currency: 'USD',
    day_counter: curve.day_counter,
    reference_date: curve.reference_date,
    points: curve.points,
    body: { role: 'discount', bootstrap_trait: curve.bootstrap_trait, interpolator: curve.interpolator },
  })
  expect(created.status, JSON.stringify(created.json)).toBe(201)

  await gotoReady(page, '/vol-workbench?area=equity')
  await expect(page.getByTestId('equity-vol-workbench')).toBeVisible()

  // 1. Quotes: paste the engine JSON sheet.
  await page.getByTestId('eq-mode-paste').click()
  await page.getByTestId('eq-paste').fill(JSON.stringify(fx.sheet))
  await page.getByTestId('eq-paste-date').fill('2026-09-30')
  await page.getByTestId('eq-paste-spot').fill('24000')
  await page.getByTestId('eq-parse-sheet').click()
  await expect(page.getByTestId('eq-lines')).toHaveText(String(fx.sheet.quotes.length), { timeout: 30_000 })
  await expect(page.getByTestId('licence-chip')).toContainText('not licensed data')
  await expect(page.getByTestId('eq-quotes-table')).toHaveAttribute('data-rows', String(fx.sheet.quotes.length))

  // 2. Forwards on the synthetic discounting curve.
  await selectByTextContains(page.getByTestId('eq-discount-curve'), discName)
  const fwdP = capturePricing(page, '/v1/calibrate-implied-forwards')
  await page.getByTestId('eq-run-forwards').click()
  const fwd = await fwdP
  expect(fwd.status, JSON.stringify(fwd.responseBody).slice(0, 400)).toBe(200)
  const fwdResult = fwd.responseBody.result as { expiries: Array<{ usable: boolean; forward?: number }> }
  const usable = fwdResult.expiries.filter((e) => e.usable).length
  await expect(page.getByTestId('eq-forwards-summary')).toContainText(`${usable} of ${fwdResult.expiries.length} expiries fitted`)
  await expect(page.getByTestId('eq-forwards-table')).toContainText(fwdResult.expiries[0].forward!.toFixed(4))
  await expect(page.getByTestId('eq-forwards').getByTestId('pricing-request-id')).toHaveText(String(fwd.responseBody.request_id))
  await page.getByTestId('eq-dividend-name').fill(`${discName} implied dividend`)
  await page.getByTestId('eq-save-dividend').click()
  await expect(page.getByTestId('eq-dividend-curve-id')).toBeVisible({ timeout: 15_000 })

  // 3. Calibrate SVI per expiry (the step-2 forwards pasted) and save the SVI payload.
  await expect(page.getByTestId('eq-method')).toHaveValue('SviPerExpiry')
  const calP = capturePricing(page, '/v1/calibrate-vol-surface')
  await page.getByTestId('eq-run-calibrate').click()
  const cal = await calP
  expect(cal.status, JSON.stringify(cal.responseBody).slice(0, 400)).toBe(200)
  // the step-2 expiries, pasted as is (JSON round trip: -0 prints as 0)
  expect(JSON.stringify(cal.requestBody.forwards)).toBe(JSON.stringify(fwdResult.expiries))
  await expect(page.getByTestId('eq-calibrate-summary')).toContainText('method SviPerExpiry')
  await page.getByTestId('eq-surface-name-SviVolSpec').fill(`${discName} SVI surface`)
  const saveP = capturePricing(page, '/v1/vol-surfaces')
  await page.getByTestId('eq-save-surface-SviVolSpec').click()
  const saved = await saveP
  expect(saved.status).toBe(201)
  const surfaceId = String(saved.responseBody.id)
  await expect(page.getByTestId('eq-price-link-SviVolSpec')).toBeVisible()

  // 4. Validate the saved surface (fit + arbitrage), implied dividend curve.
  await expect(page.getByTestId('eq-validate-surface')).toHaveValue(`saved:${surfaceId}`, { timeout: 15_000 })
  const valP = capturePricing(page, '/v1/validate-vol-surface')
  await page.getByTestId('eq-run-validate').click()
  const val = await valP
  expect(val.status, JSON.stringify(val.responseBody).slice(0, 400)).toBe(200)
  expect(val.requestBody.surface).toEqual({ id: surfaceId })
  expect(val.requestBody.checks).toEqual({ fit: true, arbitrage: true, simulation: false })
  const vr = val.responseBody.result as { fit: { verdict: string }; arbitrage: { verdict: string } }
  await expect(page.getByTestId('eq-verdict-fit')).toHaveText(vr.fit.verdict)
  await expect(page.getByTestId('eq-verdict-arbitrage')).toHaveText(vr.arbitrage.verdict)
  await expect(page.getByTestId('eq-fit-bands')).toBeVisible()

  // 4b. Validation charts drawn from that response (plotly mounted, one point per quote).
  const fitBody = val.responseBody.result as {
    fit: { quotes: Array<{ inside_spread?: boolean }>; atm_error_per_expiry?: unknown[] }
  }
  const residuals = page.getByTestId('eq-residuals-plot')
  await expect(residuals).toHaveAttribute('data-points', String(fitBody.fit.quotes.length))
  await expect(residuals.locator('.js-plotly-plot')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('eq-residuals-count')).toContainText(
    `${fitBody.fit.quotes.length} quotes shown, ${fitBody.fit.quotes.filter((q) => q.inside_spread === false).length} outside`,
  )
  await page.getByTestId('eq-residuals-outside').check()
  await expect(residuals).toHaveAttribute('data-points', String(fitBody.fit.quotes.filter((q) => q.inside_spread === false).length))
  await page.getByTestId('eq-residuals-outside').uncheck()
  await expect(page.getByTestId('eq-heatmap-fit').locator('.js-plotly-plot')).toBeVisible()
  await expect(page.getByTestId('eq-atm-plot')).toHaveAttribute('data-points', String(fitBody.fit.atm_error_per_expiry?.length ?? 0))
  await expect(page.getByTestId('eq-atm-plot').locator('.js-plotly-plot')).toBeVisible()

  // 4c. Monte Carlo: its chart and heatmap appear next to the fit ones.
  await page.getByTestId('eq-mc-paths').fill('1024')
  const mcP = capturePricing(page, '/v1/validate-vol-surface')
  await page.getByTestId('eq-run-mc').click()
  const mc = await mcP
  expect(mc.status, JSON.stringify(mc.responseBody).slice(0, 400)).toBe(200)
  const mcBody = mc.responseBody.result as { simulation: { quotes: unknown[] } }
  await expect(page.getByTestId('eq-mc-plot')).toHaveAttribute('data-points', String(mcBody.simulation.quotes.length), { timeout: 30_000 })
  await expect(page.getByTestId('eq-mc-plot').locator('.js-plotly-plot')).toBeVisible()
  await expect(page.getByTestId('eq-heatmap-mc').locator('.js-plotly-plot')).toBeVisible()

  // 5. Price an equity option on the saved surface (link carries the market).
  await page.getByTestId('eq-price-link-SviVolSpec').click()
  await expect(page.getByTestId('calibrated-surface-note')).toBeVisible({ timeout: 20_000 })
  await fieldFor(page, 'Expiry date').fill('2026-12-18')
  await fieldFor(page, 'Strike').fill('24000')
  const priceP = capturePricing(page, '/v1/price/equity-option')
  await page.getByRole('button', { name: /^Price/ }).click()
  const priced = await priceP
  expect(priced.status, JSON.stringify(priced.responseBody).slice(0, 500)).toBe(200)
  expect(priced.requestBody.vol_surface).toEqual({ id: surfaceId })
  expect(priced.requestBody.as_of).toBe('2026-09-30')
  const npv = page.locator('div:has(> p:text-is("NPV"))').locator('p').nth(1)
  await expect(npv).toBeVisible({ timeout: 30_000 })
  const { uiNpv } = await assertPricingParity(request, priced, (await npv.textContent()) ?? '')
  expect(uiNpv).toBeGreaterThan(0)
})
