/**
 * Saved option sheet + Sheet lab, on a SYNTHETIC seeded option sheet
 * (/v1/option-sheets, seeded from the bundled sheets; no licensed data):
 * open the workbench on the sheet (?sheet=<id>) -> its discounting curve is
 * preselected from the sheet's `discount_curve_id` -> open the lab (eSSVI, auto: one forwards + calibrate + validate) -> nudge
 * a quote one tick with the keyboard -> the lab reruns on the EDITED sheet
 * (inline) after the debounce -> diff shown -> undo.
 *
 * Skips when the backend has no option-sheets route.
 * Synthetic sheets are generated at seed time on the install's seeded USD
 * discounting curve and reference it: the workbench preselects
 * it, with no sheet-specific scaffolding (no one-click flat curve). A sheet
 * from older installs references no curve: the journey then builds a flat
 * 4 % curve at the sheet date and picks it like any other curve.
 */
import { test, expect } from '@playwright/test'
import { apiPost, capturePricing } from '../lib/api'
import { gotoReady, selectByTextContains } from '../lib/ui'
import { PORTAL_URL, uniq } from '../lib/stack'

interface SheetMeta {
  id: string
  name: string
  kind: string
  as_of_date: string
  lines: number
  discount_curve_id?: string | null
}

test('saved option sheet -> sheet lab: nudge a quote, refit, diff, undo', async ({ page, request }) => {
  test.setTimeout(240_000)
  const list = await request.get(`${PORTAL_URL}/v1/option-sheets?kind=synthetic&limit=200`)
  test.skip(list.status() === 404, 'backend without /v1/option-sheets')
  expect(list.status()).toBe(200)
  const sheets = ((await list.json()) as { items: SheetMeta[] }).items
  // The smallest synthetic sheet keeps the journey quick.
  const ex = sheets.filter((e) => e.kind === 'synthetic').sort((a, b) => a.lines - b.lines)[0]
  expect(ex, 'a seeded synthetic option sheet').toBeTruthy()

  const asOf = ex.as_of_date
  let discName: string | null = null
  if (!ex.discount_curve_id) {
    // A sheet that references no curve: build one at the sheet date (no portal scaffolding does it).
    const y = (n: number) => `${Number(asOf.slice(0, 4)) + n}${asOf.slice(4)}`
    discName = uniq('E2E lab USD flat 4%')
    const created = await apiPost(request, '/v1/curves', {
      name: discName,
      currency: 'USD',
      day_counter: 'Actual365Fixed',
      reference_date: asOf,
      points: [0, 1, 5, 10].map((n) => ({
        point_type: 'ZeroRatePoint',
        point: { date: y(n), zero_rate: 0.04, compounding: 'Continuous', frequency: 'Annual' },
      })),
      body: { role: 'discount', bootstrap_trait: 'InterpolatedZero', interpolator: 'Linear' },
    })
    expect(created.status, JSON.stringify(created.json)).toBe(201)
  }

  await gotoReady(page, `/vol-workbench?area=equity&sheet=${ex.id}`)
  await expect(page.getByTestId('eq-lines')).toHaveText(String(ex.lines), { timeout: 30_000 })
  await expect(page.getByTestId('eq-sheet-name')).toHaveText(ex.name)
  await expect(page.getByTestId(`eq-sheet-row-${ex.id}`)).toHaveAttribute('data-highlighted', 'true')
  await expect(page.getByTestId('eq-quotes').getByTestId('licence-chip')).toContainText('synthetic (Quantra)')
  // No example scaffolding: no one-click flat curve, no rates hint.
  await expect(page.getByTestId('eq-sheet-flat-curve')).toHaveCount(0)
  await expect(page.getByTestId('eq-sheet-rates')).toHaveCount(0)
  if (ex.discount_curve_id) {
    // Preselected from the sheet's reference, and usable (dated on or before the sheet's as-of).
    await expect(page.getByTestId('eq-discount-curve')).toHaveValue(ex.discount_curve_id, { timeout: 15_000 })
    await expect(page.getByTestId('eq-discount-curve-date-guard')).toHaveCount(0)
  } else {
    await selectByTextContains(page.getByTestId('eq-discount-curve'), discName!)
  }

  // Open the lab: the first run (auto, eSSVI).
  const cal1P = capturePricing(page, '/v1/calibrate-vol-surface')
  await page.getByTestId('lab-open').click()
  const cal1 = await cal1P
  expect(cal1.status, JSON.stringify(cal1.responseBody).slice(0, 400)).toBe(200)
  expect(cal1.requestBody.method).toBe('Ssvi')
  await expect(page.getByTestId('lab-timings')).toContainText('run 1', { timeout: 60_000 })
  await expect(page.getByTestId('lab-kind')).toContainText('synthetic (Quantra)')

  // Nudge the first visible call ask one tick up with the keyboard.
  const cell = page.locator('[data-testid^="lab-cell-"][data-testid$="-call_ask"]').first()
  const testId = String(await cell.getAttribute('data-testid'))
  const id = Number(testId.split('-')[2])
  const before = Number(await cell.inputValue())
  await cell.focus()
  const cal2P = capturePricing(page, '/v1/calibrate-vol-surface')
  await cell.press('ArrowUp')
  await expect(page.getByTestId(testId)).toHaveAttribute('data-changed', 'yes')
  // Auto refit runs only when the last full run took under 3 s (machine
  // dependent); otherwise the lab says so and the user recalibrates by hand.
  if (await page.getByTestId('lab-auto').isDisabled()) {
    await expect(page.getByTestId('lab-auto-reason')).toContainText('recalibrate by hand')
    await page.getByTestId('lab-recalibrate').click()
  }
  const cal2 = await cal2P
  expect(cal2.status).toBe(200)
  const sent = (cal2.requestBody.sheet as { quotes: Array<{ call_ask?: number }> }).quotes[id].call_ask!
  expect(sent).toBeGreaterThan(before)
  expect(sent - before).toBeLessThanOrEqual(0.1 + 1e-9)
  await expect(page.getByTestId('lab-timings')).toContainText('run 2', { timeout: 60_000 })
  await expect(page.getByTestId('lab-diff')).toContainText('run 1 (baseline) → run 2')
  await expect(page.getByTestId('lab-diff-grid')).toContainText('max |Δvol|')

  await page.getByTestId('lab-undo').click()
  await expect(page.getByTestId(testId)).toHaveValue(String(before))
  await expect(page.getByTestId('lab-edited-count')).toHaveText('0')
})
