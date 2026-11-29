/**
 * Commodities journeys (synthetic data only; the stack's seeded `Example · …`
 * commodity entities, dated 2026-11-13 and not rolled):
 *   - a commodity curve created by pasting a quote sheet, built live, saved;
 *   - quotes that leave months open: both rules overlaid, the user picks one;
 *   - a conflicting average quote fixed by "set to implied value";
 *   - the fragile monthly-average strip: one more futures quote (and dropping
 *     the average quote it now determines) brings the fragility down;
 *   - a spot price created by paste and saved;
 *   - a commodity swap priced in the UI: UI NPV == API replay == engine JSON.
 * Nothing seeded is saved over: edits to examples are left unsaved.
 */
import { test, expect, type Page } from '@playwright/test'
import { autoAcceptDialogs, gotoReady, parseUiNumber, expectRelClose } from '../lib/ui'
import { clickSave, expectSaved } from '../lib/entity'
import { apiGet, apiPost, assertPricingParity, capturePricing } from '../lib/api'
import { PORTAL_URL, uniq } from '../lib/stack'

/** The engine's own answer for the seeded swap "Fixed vs front month (Nov-26 to Mar-27, partly elapsed)" =
 * engine example `synthetic_fixed_vs_front_month_monthly_partly_elapsed.json` posted to the engine's JSON
 * gateway (/price-commodity-swap). Set E2E_ENGINE_URL to re-ask the engine instead of this constant. */
const ENGINE_FIXED_VS_FRONT_NPV = -5537.766207838198
const ENGINE_URL = process.env.E2E_ENGINE_URL
const ENGINE_EXAMPLE = process.env.E2E_ENGINE_EXAMPLE

async function seededId(request: import('@playwright/test').APIRequestContext, path: string, namePart: string): Promise<string> {
  const page = (await apiGet(request, `/v1/${path}?limit=200&q=${encodeURIComponent(namePart)}`)) as { items: Array<{ id: string; name: string }> }
  // The seeded example itself, not a copy in the large example books (same description, other terms).
  const row = page.items.find((r) => r.name.startsWith('Example · ') && r.name.includes(namePart)) ?? page.items.find((r) => r.name.includes(namePart))
  expect(row, `seeded ${path} named like "${namePart}"`).toBeTruthy()
  return row!.id
}

/** Soft-delete the entity a test created (it stays in Recently deleted). */
async function softDelete(request: import('@playwright/test').APIRequestContext, path: string, urlOrId: string) {
  const id = urlOrId.split('/').pop()!
  const res = await request.delete(`${PORTAL_URL}/v1/${path}/${id}`)
  expect(res.ok(), `DELETE /v1/${path}/${id} -> ${res.status()}`).toBe(true)
}

/** Click a control in a scrolling table: centre it first (the sticky header and the page header can cover a top row). */
async function press(loc: import('@playwright/test').Locator) {
  await loc.evaluate(e => e.scrollIntoView({ block: 'center' }))
  await loc.click()
}

async function built(page: Page) {
  await expect(page.getByTestId('build-state')).toHaveText(/Built in/, { timeout: 30_000 })
}

test.beforeEach(async ({ page }) => {
  autoAcceptDialogs(page)
})

test.describe('Commodity curves', () => {
  test('the Curves menu leads to commodity curves; Market data keeps spot prices', async ({ page }) => {
    await gotoReady(page, '/')
    const nav = page.locator('header')
    await nav.getByRole('button', { name: 'Market data', exact: true }).click()
    await expect(nav.getByRole('link', { name: 'Spot prices', exact: true })).toBeVisible()
    await expect(nav.getByRole('link', { name: 'Commodity curves', exact: true })).toHaveCount(0)
    await nav.getByRole('button', { name: 'Curves', exact: true }).click()
    await nav.getByRole('link', { name: 'Commodity curves', exact: true }).click()
    await expect(page).toHaveURL(/\/commodity-curves$/)
    await expect(nav.getByRole('button', { name: 'Curves', exact: true })).toHaveClass(/text-accent/)
  })

  test('stored quotes are visible in their inputs', async ({ page, request }) => {
    const id = await seededId(request, 'commodity-curves', 'SYN_Q months and quarter')
    await gotoReady(page, `/commodity-curves/${id}`)
    await built(page)
    await expect(page.getByTestId('average-price-0')).toBeVisible()
    await expect(page.getByTestId('average-price-0')).toHaveValue('50')
    await expect(page.getByTestId('average-price-1')).toHaveValue('52')
    await expect(page.getByTestId('average-price-2')).toHaveValue('53')
    await expect(page.getByLabel('Price 2027-01', { exact: true })).toBeVisible()
  })

  test('create by paste -> live build -> save', async ({ page, request }) => {
    const name = uniq('e2e commodity curve')
    await gotoReady(page, '/commodity-curves/new')
    await page.getByPlaceholder(/Name, e\.g\./).fill(name)
    await page.getByTestId('cc-asof').fill('2026-11-13')
    await page.getByTestId('cc-contract').fill(uniq('E2E_CL').replace(/[^A-Za-z0-9_]/g, '_'))
    await page.getByTestId('cc-unit').fill('bbl')
    await page.getByTestId('quote-paste-open').click()
    await page
      .getByTestId('quote-paste-text')
      .fill(
        ['Month\tLast trade\tPrice', '2026-12\t2026-11-20\t60.00', '2027-01\t2026-12-21\t60.40', '2027-02\t2027-01-20\t', '2027-03\t2027-02-22\t61.00'].join('\n'),
      )
    await expect(page.getByTestId('quote-paste-preview')).toContainText('4 months read')
    await page.getByTestId('quote-paste-apply').click()
    await built(page)
    await expect(page.getByTestId('build-status')).toContainText('Unique')
    await expect(page.getByTestId('commodity-curve-chart')).toHaveAttribute('data-points', '4')
    await expect(page.getByTestId('build-sentence')).toContainText('1 month filled')
    await clickSave(page)
    await expect(page).toHaveURL(/\/commodity-curves\/[0-9a-f-]{36}$/)
    await softDelete(request, 'commodity-curves', page.url())
  })

  test('underdetermined: both rules drawn, the user picks one', async ({ page, request }) => {
    const id = await seededId(request, 'commodity-curves', 'SYN_Q months and quarter')
    await gotoReady(page, `/commodity-curves/${id}`)
    await built(page)
    // Drop the February quote: January + the quarter leave February and March open.
    await page.getByRole('button', { name: 'Remove average quote 2' }).click()
    await expect(page.getByTestId('rule-choice')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId('build-refusal')).toHaveAttribute('data-reason', 'RuleRequired')
    await expect(page.getByTestId('rule-choice')).toContainText('February 2027 and March 2027')
    await expect(page.getByTestId('commodity-curve-chart')).toHaveAttribute('data-overlays', '2')
    await page.getByTestId('use-rule-Smooth').click()
    await built(page)
    await expect(page.getByTestId('build-status')).toContainText('Underdetermined')
    await expect(page.getByTestId('build-status')).toContainText('Smooth')
    await expect(page.getByTestId('rule-choice')).toHaveCount(0)
  })

  test('conflicting average quote -> set to implied value', async ({ page, request }) => {
    const id = await seededId(request, 'commodity-curves', 'SYN_Q months and quarter')
    await gotoReady(page, `/commodity-curves/${id}`)
    await built(page)
    await page.getByTestId('add-average-quote').click()
    await page.getByTestId('average-month-3').fill('2027-03')
    await page.getByTestId('average-price-3').fill('58')
    await expect(page.getByTestId('average-conflict-3')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId('average-conflict-3')).toContainText('implied 57.024603')
    await expect(page.getByTestId('average-conflict-lead-3')).toHaveText(
      'This quote (March 2027, 58) disagrees with the others: January 2027, February 2027 and Q1 2027 already imply 57.0246. Gap 0.9754.',
    )
    await expect(page.getByTestId('average-title-3')).toContainText('4')
    await expect(page.getByTestId('build-refusal-engine')).toContainText('Engine message: curves[0].average_quotes[3]')
    await expect(page.getByTestId('average-row-0')).toHaveAttribute('data-highlighted', 'yes')
    await page.getByTestId('set-implied-3').click()
    await built(page)
    await expect(page.getByTestId('build-refusal')).toHaveCount(0)
    await expect(page.getByTestId('average-redundant-3')).toBeVisible()
  })

  test('fragile strip: one more futures quote brings the fragility down', async ({ page, request }) => {
    const id = await seededId(request, 'commodity-curves', '(fragile)')
    await gotoReady(page, `/commodity-curves/${id}`)
    await built(page)
    const badge = page.getByTestId('fragility-badge')
    await expect(badge).toHaveAttribute('data-fragility', 'fragile')
    const before = parseUiNumber(await badge.locator('span').first().innerText())
    expect(before).toBeGreaterThan(1000)
    await page.getByLabel('Price 2027-07', { exact: true }).fill('61.6')
    // The July average is now determined by the other inputs and disagrees: drop it.
    await expect(page.getByTestId('average-conflict-5')).toBeVisible({ timeout: 30_000 })
    await page.getByTestId('remove-conflicting-5').click()
    await built(page)
    await expect(page.getByTestId('build-refusal')).toHaveCount(0)
    await expect(badge).not.toHaveAttribute('data-fragility', 'fragile')
    const after = parseUiNumber(await badge.locator('span').first().innerText())
    expect(after).toBeLessThan(before / 10)
    await page.getByTestId('show-sensitivities').click()
    await expect(page.getByTestId('sensitivity-heatmap')).toBeVisible()
  })
})

test('spot price: create by paste and save', async ({ page, request }) => {
  await gotoReady(page, '/commodity-spot-prices/new')
  await page.getByPlaceholder(/Name, e\.g\./).fill(uniq('e2e spot'))
  await page.getByTestId('sp-asof').fill('2026-11-13')
  await page.getByTestId('spot-points-paste-open').click()
  await page.getByTestId('spot-points-paste-text').fill('2026-11-15\t59.5\n2026-12-15\t59.75\n2027-01-15\t60.0')
  await page.getByTestId('spot-points-paste-apply').click()
  await expect(page.getByTestId('spot-chart')).toHaveAttribute('data-points', '3')
  await clickSave(page)
  await expect(page).toHaveURL(/\/commodity-spot-prices\/[0-9a-f-]{36}$/)
  await softDelete(request, 'commodity-spot-prices', page.url())
})

test('commodity swap: UI NPV == API replay == engine JSON', async ({ page, request }) => {
  const id = await seededId(request, 'commodity-swaps', 'Fixed vs front month (Nov-26 to Mar-27')
  await gotoReady(page, `/products/commodity-swaps/${id}`)
  await expectSaved(page)
  // The As-Of follows the date of the swap's commodity prices.
  await expect(page.getByTestId('trade-asof')).toHaveValue('2026-11-13', { timeout: 20_000 })
  const exchangePromise = capturePricing(page, '/v1/price/swap/commodity')
  await page.getByTestId('price-button').click()
  const exchange = await exchangePromise
  expect(exchange.requestBody).toMatchObject({ commodity_swap_id: id, as_of: '2026-11-13' })
  const npvText = await page.getByTestId('result-npv').innerText()
  const { uiNpv, apiNpv } = await assertPricingParity(request, exchange, npvText, { tol: 1e-12 })
  let engineNpv = ENGINE_FIXED_VS_FRONT_NPV
  if (ENGINE_URL && ENGINE_EXAMPLE) {
    const fs = await import('node:fs')
    const res = await request.post(`${ENGINE_URL}/price-commodity-swap`, { data: JSON.parse(fs.readFileSync(ENGINE_EXAMPLE, 'utf8')) })
    engineNpv = ((await res.json()) as { swaps: Array<{ npv: number }> }).swaps[0].npv
  }
  expectRelClose(uiNpv, engineNpv, 1e-10, 'UI NPV vs engine JSON')
  expectRelClose(apiNpv, engineNpv, 1e-10, 'API replay vs engine JSON')
  // Deltas, the curve used with its build status, and the pricing days on demand.
  await expect(page.getByTestId('deltas-chart')).toBeVisible()
  await expect(page.getByTestId('curves-used')).toContainText('Unique')
  await page.getByTestId('flows-tab-2').click()
  await page.getByTestId('flow-expand-2-0').click()
  await expect(page.getByTestId('observations-2-0')).toContainText('Fixing', { timeout: 30_000 })
  await expect(page.getByTestId('observations-2-0')).toContainText('Curve')
})

test.describe('Linked prices (market-data series)', () => {
  test('the linked gas example shows the values read; Flat and back to Smooth', async ({ page, request }) => {
    const id = await seededId(request, 'commodity-curves', 'SYN_GAS months, quarters and a calendar year')
    await gotoReady(page, `/commodity-curves/${id}`)
    await built(page)
    await expect(page.getByTestId('price-2026-12-linked')).toHaveAttribute('data-quote-id', 'USD.COMMOD.SYN_GAS.FUT.2026-12.PRICE')
    await expect(page.getByTestId('price-2026-12-resolved')).toHaveText('read 3.6 on 2026-11-13 · synthetic')
    await expect(page.getByTestId('average-price-0-resolved')).toContainText('2026-11-13 · synthetic')
    await expect(page.getByTestId('build-status')).toContainText('Smooth')
    // Typed <-> linked round trip: nothing is lost, and back on the original link the curve is unchanged.
    await press(page.getByTestId('price-2026-12-unlink'))
    await expect(page.getByTestId('price-2026-12')).toHaveValue('3.6')
    await press(page.getByTestId('price-2026-12-link'))
    await expect(page.getByTestId('price-2026-12-series')).toHaveValue('USD.COMMOD.SYN_GAS.FUT.2026-12.PRICE')
    await press(page.getByTestId('price-2026-12-unlink'))
    await expect(page.getByTestId('price-2026-12')).toHaveValue('3.6')
    await press(page.getByTestId('price-2026-12-link'))
    await expect(page.getByTestId('price-2026-12-resolved')).toContainText('read 3.6 on 2026-11-13', { timeout: 30_000 })
    await expectSaved(page)
    // An average quote's link reads in full on its own line.
    await expect(page.getByTestId('average-price-0-series')).toHaveAttribute('title', 'USD.COMMOD.SYN_GAS.AVG.2027Q2.PRICE')
    const fragility = page.getByTestId('fragility-badge').first().locator('span').first()
    const smoothFragility = await fragility.innerText()
    await page.getByTestId('cc-rule').selectOption('Flat')
    await expect(page.getByTestId('build-status')).toContainText('Flat', { timeout: 30_000 })
    await expect(fragility).not.toHaveText(smoothFragility)
    await page.getByTestId('cc-rule').selectOption('Smooth')
    await expect(page.getByTestId('build-status')).toContainText('Smooth', { timeout: 30_000 })
    await expect(fragility).toHaveText(smoothFragility)
    // The sensitivities show their values in the cells.
    await page.getByTestId('show-sensitivities').click()
    await expect(page.getByTestId('sensitivity-heatmap')).toHaveAttribute('data-cell-text', 'yes')
  })

  test('a value changed in the Quote Book moves the build; unlink and type; a missing value shows on the row', async ({ page, request }) => {
    const contract = `E2E_${Date.now().toString(36).toUpperCase()}`
    const seriesId = `USD.COMMOD.${contract}.FUT.2027-01.PRICE`
    const created = await apiPost(request, '/v1/market-data/series', { canonical_id: seriesId, asset_class: 'COMMOD', currency: 'USD', units: 'price', description: 'e2e commodity link test' })
    expect(created.status, JSON.stringify(created.json)).toBe(201)
    let curveId = ''
    try {
      const first = await apiPost(request, '/v1/market-data/import', { quotes: [{ canonical_id: seriesId, as_of: '2026-11-13', value: 50 }] })
      expect(first.status, JSON.stringify(first.json)).toBeLessThan(300)
      const curve = await apiPost(request, '/v1/commodity-curves', {
        name: uniq('e2e linked curve'),
        currency: 'USD',
        unit: 'bbl',
        as_of_date: '2026-11-13',
        contract: {
          id: contract,
          pricing_calendar: 'WeekendsOnly',
          months: [
            { month: '2027-01', last_trade_date: '2026-12-21', quote_id: seriesId },
            { month: '2027-02', last_trade_date: '2027-01-20', price: 51 },
          ],
        },
        average_quotes: [],
      })
      expect(curve.status, JSON.stringify(curve.json)).toBe(201)
      curveId = curve.json.id as string

      await gotoReady(page, `/commodity-curves/${curveId}`)
      await built(page)
      await expect(page.getByTestId('price-2027-01-resolved')).toContainText('read 50 on 2026-11-13')

      // Change the value in the Quote Book (same date, new value).
      await gotoReady(page, '/quote-book')
      await page.getByText(seriesId, { exact: true }).click()
      await page.getByLabel('add value date').fill('2026-11-13')
      await page.getByLabel('add value amount').fill('55')
      await page.getByRole('button', { name: '+ Add value' }).click()
      await expect(page.getByText(/Added value for 2026-11-13/)).toBeVisible({ timeout: 15_000 })

      // The rebuild reads the new value.
      await gotoReady(page, `/commodity-curves/${curveId}`)
      await built(page)
      await expect(page.getByTestId('price-2027-01-resolved')).toContainText('read 55 on 2026-11-13')

      // Unlink: the row becomes a typed value (prefilled with the value read), sent as a price.
      await page.getByTestId('price-2027-01-unlink').click()
      const field = page.getByTestId('price-2027-01')
      await expect(field).toHaveValue('55')
      const buildReq = page.waitForRequest(r => r.url().includes('/v1/commodity-curves/build') && r.method() === 'POST' && (r.postData() ?? '').includes('"price":57'))
      await field.fill('57')
      await field.blur()
      const sent = JSON.parse((await buildReq).postData() ?? '{}') as { commodity_curve: { contract: { months: Array<Record<string, unknown>> } } }
      expect(sent.commodity_curve.contract.months[0]).toEqual({ month: '2027-01', last_trade_date: '2026-12-21', price: 57 })
      await built(page)

      // Link again (the naming rule finds the series), then the value disappears from market data.
      await page.getByTestId('price-2027-01-link').click()
      await expect(page.getByTestId('price-2027-01-series')).toHaveValue(seriesId)
      await expect(page.getByTestId('price-2027-01-resolved')).toContainText('read 55', { timeout: 30_000 })
      const del = await request.delete(`${PORTAL_URL}/v1/market-data/series/${encodeURIComponent(seriesId)}/points/2026-11-13`)
      expect(del.ok()).toBe(true)
      await page.getByTestId('reread-market-data').click()
      await expect(page.getByTestId('price-2027-01-missing')).toContainText(`no value of ${seriesId} at 2026-11-13`, { timeout: 30_000 })
      await page.getByTestId('price-2027-01-type-instead').click()
      await expect(page.getByTestId('price-2027-01')).toBeVisible()
    } finally {
      if (curveId) await softDelete(request, 'commodity-curves', curveId)
      await request.delete(`${PORTAL_URL}/v1/market-data/series/${encodeURIComponent(seriesId)}`)
    }
  })
})

test('a link to a series that does not exist: the Quote Book opens its new-series form prefilled', async ({ page, request }) => {
  const contract = `E2E_NOSERIES_${Date.now().toString(36).toUpperCase()}`
  const seriesId = `USD.COMMOD.${contract}.FUT.2027-01.PRICE`
  const curve = await apiPost(request, '/v1/commodity-curves', {
    name: uniq('e2e no series curve'),
    currency: 'USD',
    unit: 'bbl',
    as_of_date: '2026-11-13',
    contract: { id: contract, pricing_calendar: 'WeekendsOnly', months: [{ month: '2027-01', last_trade_date: '2026-12-21', quote_id: seriesId }, { month: '2027-02', last_trade_date: '2027-01-20', price: 51 }] },
    average_quotes: [],
  })
  expect(curve.status, JSON.stringify(curve.json)).toBe(201)
  try {
    await gotoReady(page, `/commodity-curves/${curve.json.id}`)
    await expect(page.getByTestId('price-2027-01-no-series')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId('build-state')).toHaveAttribute('data-state', 'failed')
    await expect(page.getByTestId('build-state')).toContainText('Not built: market data missing')
    await page.getByTestId('price-2027-01-create-series').click()
    const dialog = page.getByRole('dialog', { name: 'New series' })
    await expect(dialog.getByLabel('canonical_id')).toHaveValue(seriesId)
    await expect(dialog.getByLabel('asset_class')).toHaveValue('COMMOD')
    await expect(dialog.getByLabel('currency')).toHaveValue('USD')
    await page.keyboard.press('Escape')
  } finally {
    await softDelete(request, 'commodity-curves', curve.json.id as string)
  }
})

test.describe('Linked prices: conflicts', () => {
  test('a linked average quote that disagrees: replace the link with the implied value, then remove it', async ({ page, request }) => {
    const id = await seededId(request, 'commodity-curves', 'SYN_GAS months, quarters and a calendar year')
    await gotoReady(page, `/commodity-curves/${id}`)
    await built(page)
    const n = await page.locator('[data-testid^="average-row-"]').count()
    // A Q1-28 quote linked to the Q4-27 series (3.30) while Q1-28 itself reads 3.80: nothing is written to market data.
    await page.getByTestId('add-average-quote').click()
    await page.getByLabel(`Period kind ${n + 1}`).selectOption('quarter')
    await page.getByTestId(`average-month-${n}`).fill('2028-01')
    await press(page.getByTestId(`average-price-${n}-link`))
    await page.getByTestId(`average-price-${n}-series`).selectOption('USD.COMMOD.SYN_GAS.AVG.2027Q4.PRICE')
    const conflict = page.getByTestId(`average-conflict-${n}`)
    await expect(conflict).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId(`average-conflict-lead-${n}`)).toContainText('read from USD.COMMOD.SYN_GAS.AVG.2027Q4.PRICE on 2026-11-13')
    await expect(page.getByTestId(`average-conflict-lead-${n}`)).toContainText('(series USD.COMMOD.SYN_GAS.AVG.2028Q1.PRICE) already imply 3.8')
    await expect(page.getByTestId('build-state')).toHaveAttribute('data-state', 'refused')
    await expect(page.getByTestId(`set-implied-${n}`)).toHaveText('Replace the link with the implied value')
    await press(page.getByTestId(`set-implied-${n}`))
    await expect(page.getByTestId(`average-price-${n}`)).toHaveValue('3.8')
    await built(page)
    await expect(page.getByTestId('build-refusal')).toHaveCount(0)
    await expect(page.getByTestId(`average-redundant-${n}`)).toBeVisible()
    // Back to the link (the row remembers it): the conflict returns; remove the quote.
    await press(page.getByTestId(`average-price-${n}-link`))
    await expect(page.getByTestId(`average-price-${n}-series`)).toHaveValue('USD.COMMOD.SYN_GAS.AVG.2027Q4.PRICE')
    await expect(conflict).toBeVisible({ timeout: 30_000 })
    await press(page.getByTestId(`remove-conflicting-${n}`))
    await built(page)
    await expect(page.locator('[data-testid^="average-row-"]')).toHaveCount(n)
    await expect(page.getByTestId('build-refusal')).toHaveCount(0)
    await expectSaved(page)
  })
})
