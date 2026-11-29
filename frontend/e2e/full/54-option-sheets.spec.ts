/**
 * Option sheets as market data, on the engine's SYNTHETIC sheet (no licensed
 * data): Market Data -> Option sheets -> New sheet -> paste a CSV (vendor EOD
 * columns, built from the synthetic sheet) -> preview -> save -> the sheet is
 * in the list -> its drawer -> Open in Vol Workbench (?sheet=<id>) -> the
 * sheet is loaded from the entity -> forwards on the synthetic discounting
 * curve, the request carrying the saved sheet's quotes. Second journey:
 * Generate synthetic on a saved pricing curve (dated <= today) -> the sheet
 * is dated at the curve's reference date and references it (Curve column,
 * drawer link) -> the workbench preselects it; a curve dated after the
 * sheet's as-of is greyed and, when picked, blocks Fit forwards.
 *
 * Sheet + discounting curve: the engine example
 * `examples/data/implied_forwards/synthetic_ndx_like_2026-09-30.json`
 * (vendored in backend/services/orchestrator/tests/fixtures/equity_vol).
 * Skips when the backend has no /v1/option-sheets route.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect } from '@playwright/test'
import { apiPost, capturePricing } from '../lib/api'
import { gotoReady, selectByTextContains } from '../lib/ui'
import { PORTAL_URL, uniq } from '../lib/stack'

const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.resolve(
  here,
  '../../../backend/services/orchestrator/tests/fixtures/equity_vol/synthetic_ndx_like_forwards_request.json',
)

interface Line {
  expiry: string
  strike: number
  call_bid?: number
  call_ask?: number
  put_bid?: number
  put_ask?: number
}
interface SyntheticRequest {
  sheet: { underlying_id: string; quotes: Line[] }
  pricing: { rates: { curves: Array<Record<string, unknown>> } }
}

/** The sheet as a CSV in the vendor EOD layout: one row per (expiry, strike, side). */
function toCsv(quotes: Line[], quoteDate: string): string {
  const rows = ['underlying_symbol,quote_date,root,expiration,strike,option_type,bid_eod,ask_eod']
  for (const q of quotes) {
    if (q.call_bid !== undefined || q.call_ask !== undefined) {
      rows.push(['^SYN', quoteDate, 'SYN', q.expiry, q.strike, 'C', q.call_bid ?? 0, q.call_ask ?? 0].join(','))
    }
    if (q.put_bid !== undefined || q.put_ask !== undefined) {
      rows.push(['^SYN', quoteDate, 'SYN', q.expiry, q.strike, 'P', q.put_bid ?? 0, q.put_ask ?? 0].join(','))
    }
  }
  return rows.join('\n')
}

test('option sheets: paste a CSV -> save -> listed -> open in the workbench -> forwards', async ({ page, request }) => {
  test.setTimeout(240_000)
  const probe = await request.get(`${PORTAL_URL}/v1/option-sheets?limit=1`)
  test.skip(probe.status() === 404, 'backend without /v1/option-sheets')

  const fx = JSON.parse(readFileSync(FIXTURE, 'utf8')) as SyntheticRequest
  const quoteDate = '2026-09-30'
  const curve = fx.pricing.rates.curves[0]
  const discName = uniq('E2E sheets USD OIS syn')
  const created = await apiPost(request, '/v1/curves', {
    name: discName,
    currency: 'USD',
    day_counter: curve.day_counter,
    reference_date: curve.reference_date,
    points: curve.points,
    body: { role: 'discount', bootstrap_trait: curve.bootstrap_trait, interpolator: curve.interpolator },
  })
  expect(created.status, JSON.stringify(created.json)).toBe(201)

  // 1. New sheet from the pasted CSV.
  const sheetName = uniq('E2E pasted CSV sheet')
  await gotoReady(page, '/market-data/option-sheets')
  await page.getByTestId('os-new').click()
  await page.getByTestId('os-paste').fill(toCsv(fx.sheet.quotes, quoteDate))
  await page.getByTestId('os-spot').fill('24000')
  const parseP = capturePricing(page, '/v1/option-quotes/sheet/parse')
  await page.getByTestId('os-read').click()
  const parsed = await parseP
  expect(parsed.status, JSON.stringify(parsed.responseBody).slice(0, 400)).toBe(200)
  const lines = (parsed.responseBody.sheet as { quotes: unknown[] }).quotes.length
  expect(lines).toBe(fx.sheet.quotes.length)
  await expect(page.getByTestId('os-preview-lines')).toHaveText(String(lines))
  await page.getByTestId('os-name').fill(sheetName)
  const saveP = capturePricing(page, '/v1/option-sheets')
  await page.getByTestId('os-save').click()
  const saved = await saveP
  expect(saved.status, JSON.stringify(saved.responseBody).slice(0, 400)).toBe(201)
  expect(saved.requestBody.kind).toBe('pasted')
  const id = String(saved.responseBody.id)

  // 2. Listed, with its kind; the drawer opens it in the workbench.
  await expect(page.getByTestId('os-notice')).toContainText(sheetName)
  const row = page.getByTestId(`os-row-${id}`)
  await expect(row).toContainText(sheetName)
  await expect(row.getByTestId('sheet-kind-badge')).toHaveText('Pasted')
  await expect(row).toContainText(String(lines))
  await row.click()
  await expect(page.getByTestId('os-expiries')).toContainText(':', { timeout: 15_000 })
  await page.getByTestId('os-open-workbench').click()
  await expect(page).toHaveURL(new RegExp(`/vol-workbench\\?area=equity&sheet=${id}`))

  // 3. Loaded from the entity.
  await expect(page.getByTestId('eq-lines')).toHaveText(String(lines), { timeout: 30_000 })
  await expect(page.getByTestId('eq-sheet-name')).toHaveText(sheetName)
  await expect(page.getByTestId('eq-quotes').getByTestId('licence-chip')).toContainText('not licensed data')

  // 4. Forwards on the synthetic discounting curve, from the saved sheet's quotes.
  // A pasted sheet references no curve: nothing is preselected.
  await expect(page.getByTestId('eq-discount-curve')).toHaveValue('')
  await selectByTextContains(page.getByTestId('eq-discount-curve'), discName)
  const fwdP = capturePricing(page, '/v1/calibrate-implied-forwards')
  await page.getByTestId('eq-run-forwards').click()
  const fwd = await fwdP
  expect(fwd.status, JSON.stringify(fwd.responseBody).slice(0, 400)).toBe(200)
  expect((fwd.requestBody.sheet as { quotes: unknown[] }).quotes).toHaveLength(lines)
  expect(fwd.requestBody.as_of_date).toBe(quoteDate)
  const fwdResult = fwd.responseBody.result as { expiries: Array<{ usable: boolean }> }
  const usable = fwdResult.expiries.filter((e) => e.usable).length
  expect(usable).toBeGreaterThan(0)
  await expect(page.getByTestId('eq-forwards-summary')).toContainText(`${usable} of ${fwdResult.expiries.length} expiries fitted`)
})

test('option sheets: generate on a pricing curve -> dated at it, referenced, preselected; date guard', async ({ page, request }) => {
  test.setTimeout(240_000)
  const probe = await request.get(`${PORTAL_URL}/v1/option-sheets?limit=1`)
  test.skip(probe.status() === 404, 'backend without /v1/option-sheets')

  const fx = JSON.parse(readFileSync(FIXTURE, 'utf8')) as SyntheticRequest
  const curve = fx.pricing.rates.curves[0]
  const refDate = String(curve.reference_date)
  const discName = uniq('E2E gen USD OIS syn')
  const created = await apiPost(request, '/v1/curves', {
    name: discName,
    currency: 'USD',
    day_counter: curve.day_counter,
    reference_date: refDate,
    points: curve.points,
    body: { role: 'discount', bootstrap_trait: curve.bootstrap_trait, interpolator: curve.interpolator },
  })
  expect(created.status, JSON.stringify(created.json)).toBe(201)
  const curveId = String((created.json as { id: string }).id)

  // 1. Generate: Index C on the curve, the profile's default dividend yield.
  const sheetName = uniq('E2E generated sheet')
  await gotoReady(page, '/market-data/option-sheets')
  await page.getByTestId('os-new').click()
  await page.getByTestId('os-tab-generate').click()
  await page.getByTestId('os-gen-profile').selectOption('index_c')
  await expect(page.getByTestId('os-gen-dividend-yield')).toHaveValue('1.5')
  await page.getByTestId('os-gen-currency').selectOption('USD')
  await selectByTextContains(page.getByTestId('os-gen-curve'), discName)
  await expect(page.getByTestId('os-gen-sheet-date')).toContainText(refDate)
  await page.getByTestId('os-gen-name').fill(sheetName)
  const genP = capturePricing(page, '/v1/option-sheets/generate')
  await page.getByTestId('os-generate').click()
  const gen = await genP
  test.skip(gen.status === 503, 'generator not installed on this deployment')
  expect(gen.status, JSON.stringify(gen.responseBody).slice(0, 400)).toBe(201)
  expect(gen.requestBody.discount_curve_id).toBe(curveId)
  expect(gen.requestBody.dividend_yield).toBeCloseTo(0.015, 12)
  expect(gen.responseBody.as_of_date).toBe(refDate)
  expect(gen.responseBody.discount_curve_id).toBe(curveId)
  const id = String(gen.responseBody.id)

  // 2. The list's Curve column and the drawer link name the curve.
  const row = page.getByTestId(`os-row-${id}`)
  await expect(row.getByTestId(`os-curve-${id}`)).toHaveText(discName)
  await row.click()
  await expect(page.getByTestId('os-discount-curve')).toHaveText(discName)
  await expect(page.getByTestId('os-discount-curve')).toHaveAttribute('href', `/curves/${curveId}`)
  await page.getByTestId('os-open-workbench').click()

  // 3. The workbench preselects the referenced curve; forwards run on it.
  await expect(page.getByTestId('eq-sheet-name')).toHaveText(sheetName, { timeout: 30_000 })
  await expect(page.getByTestId('eq-discount-curve')).toHaveValue(curveId)
  const fwdP = capturePricing(page, '/v1/calibrate-implied-forwards')
  await page.getByTestId('eq-run-forwards').click()
  const fwd = await fwdP
  expect(fwd.status, JSON.stringify(fwd.responseBody).slice(0, 400)).toBe(200)
  expect(fwd.requestBody.discounting_curve).toEqual({ id: curveId })

  // 4. Date guard: a curve dated after the sheet's as-of is greyed with the reason.
  const y = Number(refDate.slice(0, 4)) + 1
  const lateName = uniq('E2E gen USD late')
  const late = await apiPost(request, '/v1/curves', {
    name: lateName,
    currency: 'USD',
    day_counter: 'Actual365Fixed',
    reference_date: `${y}${refDate.slice(4)}`,
    points: [0, 1, 5].map((n) => ({
      point_type: 'ZeroRatePoint',
      point: { date: `${y + n}${refDate.slice(4)}`, zero_rate: 0.04, compounding: 'Continuous', frequency: 'Annual' },
    })),
    body: { role: 'discount', bootstrap_trait: 'InterpolatedZero', interpolator: 'Linear' },
  })
  expect(late.status, JSON.stringify(late.json)).toBe(201)
  await page.reload()
  await expect(page.getByTestId('eq-sheet-name')).toHaveText(sheetName, { timeout: 30_000 })
  const lateOpt = page.getByTestId('eq-discount-curve').locator('option', { hasText: lateName })
  await expect(lateOpt).toBeDisabled()
  await expect(lateOpt).toContainText("after the sheet's as-of")
})
