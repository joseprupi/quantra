/**
 * Audit-trail journeys — the History panel of a trade.
 *
 * Create a swap on a real public curve (BoE SONIA when loaded, else US
 * Treasury + SOFR) -> save -> amend the notional with a reason -> History
 * lists create + amend with actor and reason -> the diff shows the notional
 * old -> new -> Restore v1 loads v1 into the form and saves it as v3 (reason
 * "restored to v1"), so the form, the trade record and the priced row agree
 * -> a by-reference price stamps the priced row's version onto pricing history.
 */
import { test, expect, Page } from '@playwright/test'
import { fieldFor, gotoReady, pickStandaloneCurve, selectByTextContains, setAsOf } from '../lib/ui'
import { expectSaved } from '../lib/entity'
import { apiGet, boeDataLoaded, capturePricing, exampleDate, waitForRealData } from '../lib/api'
import { SEEDED, uniq } from '../lib/stack'

test.beforeEach(async ({ request }) => {
  await waitForRealData(request)
})

const NOTIONAL_BEFORE = '5000000'
const NOTIONAL_AFTER = '6000000'

async function setupVanillaOvernight(page: Page, request: import('@playwright/test').APIRequestContext, ratePct: string) {
  const market = (await boeDataLoaded(request))
    ? { curve: SEEDED.gbpOisCurveName, index: SEEDED.soniaIndexId, currency: 'GBP' }
    : { curve: SEEDED.usdTreasuryCurveName, index: SEEDED.sofrIndexId, currency: 'USD' }
  await gotoReady(page, '/products/ir-swap/new')
  await pickStandaloneCurve(page, 'Discount curve', market.curve)
  // A new swap takes an index in the discount curve's currency.
  await expect(page.getByTestId('swap-currency')).toContainText(market.currency, { timeout: 20_000 })
  await selectByTextContains(fieldFor(page, 'Floating index'), market.index)
  await typeInto(page, '#swap-rate', ratePct)
}

async function typeInto(page: Page, selector: string, text: string) {
  const field = page.locator(selector)
  await field.click()
  await field.press('Control+a')
  await field.press('Backspace')
  await field.pressSequentially(text, { delay: 15 })
  await field.blur()
}

interface TradeRow {
  id: string
  name: string
  request: { __wrapper__?: boolean; name?: string; appId?: string }
}

async function findRecord(request: import('@playwright/test').APIRequestContext, name: string): Promise<TradeRow> {
  const rows = (await apiGet(request, `/v1/swaps/ir?limit=50&q=${encodeURIComponent(name)}`)) as { items: TradeRow[] }
  const record = rows.items.find(r => r.request.__wrapper__ === true && r.request.name === name)
  expect(record, `trade record "${name}"`).toBeTruthy()
  return record!
}

test.describe('audit history — create, amend with reason, diff, restore, priced version', () => {
  test('full audit journey on an IR swap', async ({ page, request }) => {
    test.setTimeout(180_000)
    const swapName = uniq('audit-swap')

    // ---- create + first save (version 1: create) -------------------------
    await setupVanillaOvernight(page, request, '2')
    await typeInto(page, '#swap-notional', NOTIONAL_BEFORE)
    await page.getByTestId('entity-name').fill(swapName)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expectSaved(page)
    const record = await findRecord(request, swapName)
    const pricedId = record.request.appId!
    expect(pricedId, 'the trade record names its priced row').toBeTruthy()

    // ---- amend the notional WITH a reason (version 2: amend) -------------
    await typeInto(page, '#swap-notional', NOTIONAL_AFTER)
    await page.getByLabel('Reason for change').fill('notional corrected')
    const patchPromise = page.waitForRequest(
      (r) => r.url().includes(`/v1/swaps/ir/${record.id}`) && r.method() === 'PATCH',
      { timeout: 30_000 },
    )
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    const patchReq = await patchPromise
    expect(patchReq.headers()['x-change-reason'], 'the reason rides the save as X-Change-Reason').toBe(
      'notional corrected',
    )
    await expectSaved(page)
    // A successful save clears the reason input.
    await expect(page.getByLabel('Reason for change')).toHaveValue('')

    // ---- History: create + amend, actor + reason --------------------------
    await page.getByRole('button', { name: /History/ }).click()
    const rows = page.getByTestId('history-row')
    await expect(rows).toHaveCount(2, { timeout: 20_000 })

    const amendRow = page.locator('[data-testid="history-row"][data-version="2"]')
    await expect(amendRow.getByTestId('history-chip')).toHaveText('amend')
    await expect(amendRow.getByTestId('history-reason')).toContainText('notional corrected')
    await expect(amendRow.getByTestId('history-actor')).toContainText('dev')

    const createRow = page.locator('[data-testid="history-row"][data-version="1"]')
    await expect(createRow.getByTestId('history-chip')).toHaveText('create')
    await expect(createRow.getByTestId('history-actor')).toContainText('dev')

    // Cross-check the timeline against the versions API itself.
    const versions = (await apiGet(request, `/v1/swaps/ir/${record.id}/versions`)) as {
      items: Array<{ version_no: number; change_type: string; change_reason: string | null }>
    }
    expect(versions.items.map((v) => [v.version_no, v.change_type])).toEqual([
      [2, 'amend'],
      [1, 'create'],
    ])
    expect(versions.items[0].change_reason).toBe('notional corrected')

    // ---- diff view: notional old -> new ----------------------------------
    await createRow.evaluate(e => (e as HTMLElement).click())
    await amendRow.evaluate(e => (e as HTMLElement).click())
    const diff = page.getByTestId('history-diff')
    await expect(diff).toBeVisible()
    const notionalRow = diff.locator(
      '[data-testid="history-diff-row"][data-path="request.request.swaps[0].vanilla_swap.fixed_leg.notional"]',
    )
    await expect(notionalRow).toBeVisible({ timeout: 20_000 })
    await expect(notionalRow).toHaveAttribute('data-kind', 'changed')
    await expect(notionalRow).toContainText(NOTIONAL_BEFORE)
    await expect(notionalRow).toContainText(NOTIONAL_AFTER)

    // ---- restore v1: the form shows v1 and a NEW version is saved --------
    await amendRow.evaluate(e => (e as HTMLElement).click()) // v1 alone -> snapshot view
    await expect(page.getByTestId('history-snapshot')).toBeVisible({ timeout: 20_000 })
    await page.getByTestId('history-restore').evaluate(e => (e as HTMLElement).click())
    await expect(page.getByTestId('history-notice')).toContainText('Restored to v1', { timeout: 20_000 })
    await expect(rows).toHaveCount(3, { timeout: 20_000 })
    const restoredRow = page.locator('[data-testid="history-row"][data-version="3"]')
    await expect(restoredRow.getByTestId('history-reason')).toContainText('restored to v1')
    await expect(page.locator('#swap-notional')).toHaveValue(NOTIONAL_BEFORE)

    // The priced row really is back to the v1 notional.
    const head = (await apiGet(request, `/v1/swaps/ir/${pricedId}`)) as { request: { notional: number } }
    expect(head.request.notional).toBe(Number(NOTIONAL_BEFORE))

    // ---- by-reference price carries trade_version in pricing history -----
    const latest = await exampleDate(request)
    expect(latest, 'real data ingested').toBeTruthy()
    await setAsOf(page, latest as string)
    const exchangePromise = capturePricing(page, '/v1/price/swap/ir')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const exchange = await exchangePromise
    expect(exchange.status, 'saved swap prices by-reference').toBe(200)
    expect(exchange.requestBody.swap_id, 'by-reference body').toBe(pricedId)

    const history = (await apiGet(request, '/v1/pricing-history?limit=25')) as {
      items: Array<{
        trade_entity_type: string | null
        trade_entity_id: string | null
        trade_version: number | null
      }>
    }
    const entry = history.items.find((h) => h.trade_entity_id === pricedId)
    expect(entry, 'pricing-history row for the priced swap exists').toBeTruthy()
    expect(entry!.trade_entity_type).toBe('swaps_ir')
    expect(entry!.trade_version, 'the priced entity version is stamped').toBe(3)
  })
})
