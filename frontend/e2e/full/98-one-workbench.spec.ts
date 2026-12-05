/**
 * One Vol workbench for swaption and equity surfaces: the same five steps
 * (1 Input → 2 Fit / edit → 3 Surface → 4 Validate → 5 Save), the same
 * surface viewer and the same residual summary.
 *
 * Swaption journey: paste a quote cube (lognormal vols, synthetic numbers
 * typed for the test, not market data) → save it as an option sheet →
 * SABR calibration on the seeded example EUR curve set → the surface step
 * draws it (3D and heatmap) → validate (model − quote at every quoted node)
 * → save the surface → the list's Validate link reopens it with its cube and
 * validates again. The residuals in the UI are checked against the sampled
 * vols on the wire.
 *
 * Needs the seeded examples (QUANTRA_SEED_EXAMPLES=1): "Example · EUR curve
 * set" and the EURIBOR_6M index. The equity steps are covered by 52/53/54.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect, type Page } from '@playwright/test'
import { apiGet, apiPost, capturePricing } from '../lib/api'
import { gotoReady, selectByTextContains } from '../lib/ui'
import { PORTAL_URL, uniq } from '../lib/stack'

const here = path.dirname(fileURLToPath(import.meta.url))
/** The engine's synthetic NDX-like sheet + its discounting curve (as in 52). */
const EQUITY_FIXTURE = path.resolve(here, '../../../backend/services/orchestrator/tests/fixtures/equity_vol/synthetic_ndx_like_forwards_request.json')

const CURVE_SET = 'Example · EUR curve set'

/** Expiries 1Y, 5Y × tenors 5Y, 10Y × spreads −100..+100 bp, lognormal vols in % (a smile around 30 %). */
function cubeCsv(): string {
  const lines = ['expiry,tenor,strike_bp,vol_pct']
  const atm: Record<string, number> = { '1Y|5Y': 31, '1Y|10Y': 29, '5Y|5Y': 27, '5Y|10Y': 25.5 }
  for (const [key, a] of Object.entries(atm)) {
    const [e, t] = key.split('|')
    for (const bp of [-100, -50, 0, 50, 100]) {
      const smile = a + (bp < 0 ? 0.045 : 0.025) * Math.abs(bp) + 0.00012 * bp * bp
      lines.push(`${e},${t},${bp},${smile.toFixed(3)}`)
    }
  }
  return lines.join('\n')
}

/** The seeded EUR set: its curves' date, its discounting curve and the curve it forwards Euribor 6M on. */
async function eurSet(request: Parameters<typeof apiGet>[0]): Promise<{ asOf: string; discId: string; fwdId: string }> {
  const sets = (await apiGet(request, '/v1/curve-sets?limit=200')) as { items: Array<{ name: string; body: { curve_refs: Array<{ role: string; curve_id: string }> } }> }
  const set = sets.items.find((s) => s.name === CURVE_SET)
  test.skip(!set, `needs the seeded "${CURVE_SET}" (QUANTRA_SEED_EXAMPLES=1)`)
  const disc = set!.body.curve_refs.find((r) => r.role === 'discount')!
  const fwd = set!.body.curve_refs.find((r) => r.role !== 'discount')!
  const curve = (await apiGet(request, `/v1/curves/${disc.curve_id}`)) as { reference_date: string }
  return { asOf: curve.reference_date, discId: disc.curve_id, fwdId: fwd.curve_id }
}

async function curveDate(request: Parameters<typeof apiGet>[0]): Promise<string> {
  return (await eurSet(request)).asOf
}

/** Every query of every sample request forwards on `fwdId` and discounts on `discId`. */
function expectCurves(samples: Array<{ request: any }>, discId: string, fwdId: string) {
  const queries = samples.flatMap((s) => s.request.queries as Array<Record<string, unknown>>)
  expect(queries.length).toBeGreaterThan(0)
  for (const q of queries) expect({ d: q.discounting_curve_id, f: q.forwarding_curve_id }).toEqual({ d: discId, f: fwdId })
}

async function sampleVolsOnWire(page: Page, run: () => Promise<void>) {
  const responses: Array<{ request: any; response: any }> = []
  const listener = async (r: import('@playwright/test').Response) => {
    if (!r.url().endsWith('/v1/vol-surfaces/sample') || r.request().method() !== 'POST') return
    responses.push({ request: r.request().postDataJSON(), response: await r.json().catch(() => null) })
  }
  page.on('response', listener)
  await run()
  page.off('response', listener)
  return responses
}

async function sabrJourney(page: Page, request: Parameters<typeof apiGet>[0]) {
  const { asOf, discId, fwdId } = await eurSet(request)
  const surfaceName = uniq('E2E one-wb SABR')
  const cubeName = uniq('E2E one-wb cube')

  await gotoReady(page, '/vol-workbench')
  await expect(page.getByTestId('sw-pipeline')).toBeVisible()
  for (const step of ['input', 'fit', 'surface', 'validate', 'save']) await expect(page.getByTestId(`sw-steps-${step}`)).toBeVisible()
  await expect(page.getByTestId('sw-steps-fit')).toHaveAttribute('data-status', 'waiting')

  // 1 Input: paste the cube, save it as an option sheet.
  await page.getByTestId('sw-source-paste').click()
  await page.getByTestId('sw-paste-date').fill(asOf)
  await page.getByTestId('sw-paste-swap-index').fill('EUR_SWAP_6M')
  await page.getByTestId('sw-paste-vol-type').selectOption('Lognormal')
  await expect(page.getByTestId('sw-paste-unit')).toHaveValue('pct')
  await page.getByTestId('sw-paste-text').fill(cubeCsv())
  await page.getByTestId('sw-read-paste').click()
  await expect(page.getByTestId('sw-cube-summary')).toContainText('2 expiries')
  await expect(page.getByTestId('sw-cube-table')).toHaveAttribute('data-rows', '4')
  await expect(page.getByTestId('sw-cube-table')).toHaveAttribute('data-strikes', '5')
  await page.getByTestId('sw-cube-name').fill(cubeName)
  await page.getByTestId('sw-save-cube').click()
  await expect(page.getByTestId('sw-cube-origin')).toContainText(`saved sheet “${cubeName}”`)
  const sheetId = (await page.getByTestId('sw-cube-sheet-id').textContent())!.replace('sheet ', '').trim()
  const sheet = (await apiGet(request, `/v1/option-sheets/${sheetId}/sheet`)) as { kind: string; cube: { vols: number[][][] } }
  expect(sheet.kind).toBe('swaption_cube')
  expect(sheet.cube.vols[0][0][2]).toBeCloseTo(0.31, 10)

  // 2 Fit: SABR on the EUR example curve set.
  await selectByTextContains(page.getByTestId('sw-curve-set'), CURVE_SET)
  await expect(page.getByTestId('sw-float-index')).toHaveValue('EURIBOR_6M')
  await page.getByTestId('sw-method-sabr').check()
  await page.getByTestId('sw-surface-name').fill(surfaceName)
  // Forwards come from the curve built on EURIBOR_6M, whatever other sets exist.
  await expect(page.getByTestId('sw-forward-curve')).toHaveValue(fwdId)
  await expect(page.getByTestId('sw-discount-curve')).toHaveValue(discId)
  const calibrate = page.waitForResponse((r) => r.url().endsWith('/v1/calibrate-swaption-vol'))
  const surfaceSamples = sampleVolsOnWire(page, async () => {
    await page.getByTestId('sw-run-fit').click()
    const cal = await calibrate
    expect(cal.status()).toBe(200)
    expect(cal.request().postDataJSON()).toMatchObject({ discounting_curve_id: discId, forwarding_curve_id: fwdId })
    await expect(page.getByTestId('sw-fit-summary')).toContainText('SabrCalibrate')
    // 3 Surface: read automatically after the fit (probe, then one smile per node).
    await expect(page.getByTestId('sw-slices')).toBeVisible({ timeout: 60_000 })
  })
  expect((await surfaceSamples).length).toBeGreaterThanOrEqual(2)
  expectCurves(await surfaceSamples, discId, fwdId)
  await expect(page.getByTestId('sw-steps-fit')).toHaveAttribute('data-status', 'done')
  await expect(page.getByTestId('sw-surface-3d')).toHaveAttribute('data-regions', 'yes')
  await page.getByTestId('sw-surface-tenor').selectOption({ label: '10Y' })
  await expect(page.getByTestId('sw-slices')).toBeVisible()
  await page.getByTestId('sw-surface-mode-heatmap').click()
  await expect(page.getByTestId('sw-surface-heatmap')).toHaveAttribute('data-rows', '2')
  await page.getByTestId('sw-surface-mode-3d').click()
  await page.screenshot({ path: 'test-results/onewb-swaption-surface.png', fullPage: false })

  // 4 Validate: residuals at the 20 quoted nodes, from the vols on the wire.
  const validation = await sampleVolsOnWire(page, async () => {
    await page.getByTestId('sw-run-validate').click()
    await expect(page.getByTestId('sw-residuals')).toBeVisible({ timeout: 60_000 })
  })
  await expect(page.getByTestId('sw-residuals-n')).toHaveText('20')
  expectCurves(validation, discId, fwdId)
  const nodeResults = validation.at(-1)!.response.results as Array<{ vols: number[] }>
  const plan = validation.at(-1)!.request.queries as Array<{ slice_expiry_index: number; slice_tenor_index: number }>
  const quotes = sheet.cube.vols
  let sq = 0
  plan.forEach((q, n) => nodeResults[n].vols.forEach((v, k) => {
    const d = v - quotes[q.slice_expiry_index][q.slice_tenor_index][k]
    sq += d * d
  }))
  const rmsePts = Math.sqrt(sq / 20) * 100
  const uiRmse = Number(await page.getByTestId('sw-residuals').getAttribute('data-rmse')) * 100
  expect(uiRmse).toBeCloseTo(rmsePts, 9)
  expect(uiRmse).toBeLessThan(2) // a SABR fit of a smooth smile: within 2 vol points
  await page.getByTestId('sw-residuals').scrollIntoViewIfNeeded()
  await page.screenshot({ path: 'test-results/onewb-swaption-validate.png', fullPage: false })

  // 5 Save: the surface records the cube it was fitted on.
  await page.getByTestId('sw-save-surface').click()
  await expect(page.getByTestId('sw-open-in-list')).toBeVisible()
  const href = (await page.getByTestId('sw-open-in-list').getAttribute('href'))!
  const uuid = decodeURIComponent(href.split('/').pop()!)
  const row = (await apiGet(request, `/v1/vol-surfaces/${uuid}`)) as { payload: { provenance: Record<string, unknown>; base: { shape: string } } }
  expect(row.payload.base.shape).toBe('SabrCalibrate')
  expect(row.payload.provenance).toMatchObject({ method: 'SabrCalibrate', input_sheet_id: sheetId, input_sheet_name: cubeName, float_index_id: 'EURIBOR_6M', swap_index_id: 'EUR_SWAP_6M', discounting_curve_id: discId, forwarding_curve_id: fwdId, saved_from: 'vol workbench' })
  expect(String(row.payload.provenance.engine_request_id)).toMatch(/\w{8}/)

  // From the list: Validate loads the cube from the provenance and runs again.
  await gotoReady(page, `/vol-surfaces/${uuid}`)
  const fromList = await sampleVolsOnWire(page, async () => {
    await page.getByTestId('vs-validate').click()
    await expect(page).toHaveURL(/vol_surface=.*step=validate/)
    await expect(page.getByTestId('sw-link-note')).toContainText(`against the cube it was fitted on, “${cubeName}”`)
    await expect(page.getByTestId('sw-residuals-n')).toHaveText('20', { timeout: 60_000 })
  })
  expectCurves(fromList, discId, fwdId)
  const again = Number(await page.getByTestId('sw-residuals').getAttribute('data-rmse')) * 100
  expect(again).toBeCloseTo(uiRmse, 9)
  await page.screenshot({ path: 'test-results/onewb-validate-from-list.png', fullPage: false })
}

test('swaption: paste cube → SABR → surface → validate → save → Validate from the list', async ({ page, request }) => {
  test.setTimeout(240_000)
  await sabrJourney(page, request)
})

test('swaption: the same journey with other EUR curve sets listed first (newest first) forwards on the same curve', async ({ page, request }) => {
  test.setTimeout(240_000)
  const { discId, fwdId } = await eurSet(request)
  // A set with only the ESTR discount curve, and one that lists the Euribor
  // 6M curve first: the forwards must not depend on which set the page
  // happens to start on or on the order of the curves.
  const created: string[] = []
  const mk = async (name: string, refs: Array<{ curve_id: string; role: string }>) => {
    const r = await apiPost(request, '/v1/curve-sets', { name, currency: 'EUR', body: { curve_refs: refs, credit_curve_ids: [], quote_ids: [] } })
    expect(r.status, JSON.stringify(r.json)).toBe(201)
    created.push(String((r.json as { id: string }).id))
  }
  try {
    await mk(uniq('E2E fwd ESTR only'), [{ curve_id: discId, role: 'discount' }])
    await mk(uniq('E2E fwd reversed'), [{ curve_id: fwdId, role: 'forward' }, { curve_id: discId, role: 'discount' }])
    await sabrJourney(page, request)
  } finally {
    for (const id of created) await request.delete(`${PORTAL_URL}/v1/curve-sets/${id}`).catch(() => undefined)
  }
})

test('swaption: a normal-vol smile cube used as the surface reads back its own quotes', async ({ page, request }) => {
  test.setTimeout(180_000)
  const asOf = await curveDate(request)
  // Normal vols in bp, typed for the test (not market data).
  const csv = ['expiry,tenor,strike_bp,vol_bp', '1Y,5Y,-50,76.5', '1Y,5Y,0,74', '1Y,5Y,50,75.2', '5Y,5Y,-50,72.1', '5Y,5Y,0,70.4', '5Y,5Y,50,71.0'].join('\n')
  await gotoReady(page, '/vol-workbench')
  await page.getByTestId('sw-source-paste').click()
  await page.getByTestId('sw-paste-date').fill(asOf)
  await page.getByTestId('sw-paste-swap-index').fill('EUR_SWAP_6M')
  await page.getByTestId('sw-paste-text').fill(csv)
  await page.getByTestId('sw-read-paste').click()
  await expect(page.getByTestId('sw-cube-summary')).toContainText('Normal vols in bp')
  await selectByTextContains(page.getByTestId('sw-curve-set'), CURVE_SET)
  await expect(page.getByTestId('sw-float-index')).toHaveValue('EURIBOR_6M')
  await expect(page.getByTestId('sw-method-sabr')).toBeDisabled()
  await page.getByTestId('sw-surface-name').fill(uniq('E2E one-wb cube'))
  await page.getByTestId('sw-run-fit').click()
  await expect(page.getByTestId('sw-fit-summary')).toContainText('SmileCube3D')
  await expect(page.getByTestId('sw-slices')).toBeVisible({ timeout: 60_000 })
  await page.getByTestId('sw-run-validate').click()
  await expect(page.getByTestId('sw-residuals-n')).toHaveText('6', { timeout: 60_000 })
  // The smile cube interpolates through its nodes: the engine reads the quotes back (well under 0.1 bp).
  const rmseBp = Number(await page.getByTestId('sw-residuals').getAttribute('data-rmse')) * 1e4
  expect(rmseBp).toBeLessThan(0.1)
})

test('equity: a surface fitted on a saved sheet → Validate from the list loads that sheet and its curve', async ({ page, request }) => {
  test.setTimeout(240_000)
  const fx = JSON.parse(readFileSync(EQUITY_FIXTURE, 'utf8')) as { sheet: { quotes: unknown[] }; pricing: { rates: { curves: Array<Record<string, unknown>> } } }
  const curve = fx.pricing.rates.curves[0]
  const discName = uniq('E2E one-wb USD OIS syn')
  const c = await apiPost(request, '/v1/curves', {
    name: discName,
    currency: 'USD',
    day_counter: curve.day_counter,
    reference_date: curve.reference_date,
    points: curve.points,
    body: { role: 'discount', bootstrap_trait: curve.bootstrap_trait, interpolator: curve.interpolator },
  })
  expect(c.status, JSON.stringify(c.json)).toBe(201)
  // A saved sheet that does NOT reference the curve: the surface's provenance brings it back.
  const sheetName = uniq('E2E one-wb NDX-like sheet')
  const sh = await apiPost(request, '/v1/option-sheets', { name: sheetName, kind: 'pasted', sheet_json: { as_of_date: '2026-09-30', sheet: fx.sheet }, spot: 24000, filter: { max_relative_spread: 0.15 } })
  expect(sh.status, JSON.stringify(sh.json)).toBe(201)
  const sheetId = String(sh.json.id)

  await gotoReady(page, `/vol-workbench?area=equity&sheet=${sheetId}`)
  await expect(page.getByTestId('eq-lines')).toHaveText(String(fx.sheet.quotes.length), { timeout: 30_000 })
  await selectByTextContains(page.getByTestId('eq-discount-curve'), discName)
  await page.getByTestId('eq-run-forwards').click()
  await expect(page.getByTestId('eq-forwards-summary')).toBeVisible({ timeout: 60_000 })
  await page.getByTestId('eq-run-calibrate').click()
  await expect(page.getByTestId('eq-calibrate-summary')).toContainText('method SviPerExpiry', { timeout: 60_000 })
  await expect(page.getByTestId('eq-steps-surface')).toHaveAttribute('data-status', 'done')
  await expect(page.getByTestId('eq-slices')).toBeVisible()
  await expect(page.getByTestId('eq-save-sheet')).toContainText(sheetName)
  await page.getByTestId('eq-surface-name-SviVolSpec').fill(`${discName} SVI`)
  const saveP = capturePricing(page, '/v1/vol-surfaces')
  await page.getByTestId('eq-save-surface-SviVolSpec').click()
  const saved = await saveP
  expect(saved.status).toBe(201)
  const prov = (saved.requestBody.payload as { provenance: Record<string, unknown> }).provenance
  expect(prov).toMatchObject({ input_sheet_id: sheetId, input_sheet_name: sheetName })
  expect(String(prov.engine_request_id)).toMatch(/\w{8}/)
  const uuid = String(saved.responseBody.id)

  // From the list: Validate opens the equity area with the sheet and the curve; Validate runs at once.
  await gotoReady(page, `/vol-surfaces/${uuid}`)
  await expect(page.getByTestId('vs-validate')).toHaveAttribute('href', `/vol-workbench?area=equity&vol_surface=${uuid}&sheet=${sheetId}&step=validate`)
  await page.getByTestId('vs-validate').click()
  await expect(page.getByTestId('eq-lines')).toHaveText(String(fx.sheet.quotes.length), { timeout: 30_000 })
  await expect(page.getByTestId('eq-validate-surface')).toHaveValue(`saved:${uuid}`, { timeout: 15_000 })
  await expect(page.getByTestId('eq-validate-preselected')).toHaveCount(0)
  await expect(page.getByTestId('eq-discount-curve')).toHaveValue(String(c.json.id))
  // No forwards fitted in this visit: validate on no dividend curve (the choice a user makes here).
  await page.getByTestId('eq-validate-dividend').selectOption('none')
  const valP = capturePricing(page, '/v1/validate-vol-surface')
  await page.getByTestId('eq-run-validate').click()
  const val = await valP
  expect(val.status, JSON.stringify(val.responseBody).slice(0, 400)).toBe(200)
  expect(val.requestBody.surface).toEqual({ id: uuid })
  await expect(page.getByTestId('eq-residuals-n')).toHaveText(String((val.responseBody.result as { fit: { quotes: Array<{ market_vol?: number }> } }).fit.quotes.filter((q) => typeof q.market_vol === 'number').length))
  await page.getByTestId('eq-residuals').scrollIntoViewIfNeeded()
  await page.screenshot({ path: 'test-results/onewb-equity-validate-from-list.png', fullPage: false })
})

test('equity area: the same stepper and steps', async ({ page }) => {
  await gotoReady(page, '/vol-workbench?area=equity')
  await expect(page.getByTestId('equity-vol-workbench')).toBeVisible()
  for (const [step, label] of [['input', '1 Input'], ['fit', '2 Fit / edit'], ['surface', '3 Surface'], ['validate', '4 Validate'], ['save', '5 Save']]) {
    await expect(page.getByTestId(`eq-steps-${step}`)).toContainText(label)
  }
  await expect(page.getByTestId('eq-surface-step')).toContainText('Calibrate in step 2 first.')
  await expect(page.getByTestId('eq-save-step')).toBeVisible()
  await page.getByTestId('eq-steps-validate').click()
  await expect(page).toHaveURL(/step=validate/)
})
