/**
 * Market data → Snapshots (synthetic data only):
 *   - "New snapshot" with every live market object: built and frozen, items with
 *     names and versions, quotes paged and searchable, Refreeze;
 *   - the seeded example swap priced live and with the snapshot: the request
 *     carries `market_snapshot_id`, the result card names the snapshot, the
 *     number equals the live one today and replays identically (UI == wire ==
 *     API);
 *   - a snapshot without the swap's curve refuses it (422 `snapshot_missing_item`).
 * The snapshots a test builds are deleted again (soft).
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { autoAcceptDialogs, gotoReady, parseUiNumber } from '../lib/ui'
import { apiGet, apiPost, assertPricingParity, capturePricing, waitForRealData } from '../lib/api'
import { PORTAL_URL, uniq } from '../lib/stack'

const EXAMPLE_SWAP = 'Example · EUR 5Y payer swap vs Euribor 6M'

async function softDelete(request: APIRequestContext, id: string) {
  const res = await request.delete(`${PORTAL_URL}/v1/market-snapshots/${id}`)
  expect(res.ok(), `DELETE snapshot ${id} -> ${res.status()}`).toBe(true)
}

/** The seeded example swap exists (searched by name: it is not on the first page of a large install). */
async function exampleSwapSeeded(request: APIRequestContext): Promise<boolean> {
  const found = (await apiGet(request, `/v1/swaps/ir?limit=5&fields=summary&q=${encodeURIComponent(EXAMPLE_SWAP)}`)) as {
    items: Array<{ display_name?: string | null; request?: Record<string, unknown> }>
  }
  return found.items.some((i) => (i.display_name ?? i.request?.name) === EXAMPLE_SWAP)
}

async function npvText(page: Page) {
  const npv = page.getByTestId('result-npv')
  await expect(npv).toBeVisible({ timeout: 30_000 })
  return (await npv.textContent()) ?? ''
}

test.beforeEach(async ({ page }) => {
  autoAcceptDialogs(page)
})

test.describe('Market snapshots', () => {
  test.beforeEach(async ({ request }) => {
    await waitForRealData(request)
  })

  test('build a snapshot of every market object, read it, refreeze', async ({ page, request }) => {
    const name = uniq('e2e snapshot')
    await gotoReady(page, '/market-data/snapshots')
    await page.getByTestId('entity-list-new').click()
    await expect(page).toHaveURL(/\/market-data\/snapshots\/new$/)
    await page.getByTestId('snapshot-name').fill(name)
    await page.getByTestId('snapshot-scope-all').check()
    await page.getByTestId('snapshot-create').click()
    await expect(page).toHaveURL(/\/market-data\/snapshots\/[0-9a-f-]{8,}$/, { timeout: 60_000 })
    const id = page.url().split('/').pop()!

    await expect(page.getByTestId('snapshot-status')).toHaveText('Frozen')
    await expect(page.getByTestId('snapshot-readonly')).toBeVisible()
    const items = page.getByTestId('snapshot-item-row')
    await expect(items.first()).toBeVisible({ timeout: 30_000 })
    // Every item names its object and the version it pins.
    await expect(items.first()).toContainText(/v\d+/)
    await expect(items.first().getByRole('link')).toHaveCount(1)

    const quotes = page.getByTestId('snapshot-quote-row')
    const quoteCount = Number((await page.getByTestId('snapshot-quote-count').textContent())?.replace(/,/g, ''))
    if (quoteCount > 0) {
      await expect(quotes.first()).toBeVisible()
      const series = ((await quotes.first().locator('td').first().textContent()) ?? '').trim()
      await page.getByTestId('snapshot-quotes-search').fill(series)
      await expect(quotes.first()).toContainText(series)
    }

    await page.getByTestId('snapshot-refreeze').click()
    await page.getByTestId('confirm-dialog-confirm').click()
    await expect(page.getByText(/Refroze the quote values at/)).toBeVisible({ timeout: 60_000 })

    await gotoReady(page, '/market-data/snapshots')
    const row = page.getByTestId('entity-list-row').filter({ hasText: name })
    await expect(row).toContainText('Frozen')
    await expect(row).toContainText('Manual')
    await softDelete(request, id)
  })

  test('price the example swap with a snapshot: same number as live today, reproducible', async ({ page, request }) => {
    test.skip(!(await exampleSwapSeeded(request)), 'install seeded without the demo examples')

    const latest = (await apiGet(request, '/v1/market-data/latest-date')) as { latest_date: string }
    const created = await apiPost(request, '/v1/market-snapshots', { name: uniq('e2e pricing snapshot'), as_of: latest.latest_date, scope: 'all' })
    expect(created.status, JSON.stringify(created.json).slice(0, 300)).toBeLessThan(300)
    const snapshotId = String(created.json.id)

    // Found by search: a large install lists thousands of newer swaps first.
    await gotoReady(page, `/products/ir-swap?q=${encodeURIComponent(EXAMPLE_SWAP)}`)
    await page.getByText(EXAMPLE_SWAP, { exact: true }).first().click({ timeout: 20_000 })

    // Live, at the snapshot's date (the portal's default As-Of can be an earlier source's latest day).
    // The trade's own date (untick "Follow workspace date").
    await page.getByTestId('trade-asof-follow').uncheck()
    await page.getByLabel('As-Of date').fill(latest.latest_date)
    let exchangePromise = capturePricing(page, '/v1/price/swap/ir')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const live = await exchangePromise
    expect(live.requestBody.market_snapshot_id).toBeUndefined()
    const liveNpv = parseUiNumber(await npvText(page))
    await expect(page.getByTestId('result-snapshot-chip')).toHaveCount(0)

    // With the snapshot: the As-Of follows it and is locked.
    await page.getByTestId('pricing-snapshot').selectOption(snapshotId)
    await expect(page.getByLabel('As-Of date')).toBeDisabled()
    await expect(page.getByLabel('As-Of date')).toHaveValue(latest.latest_date)
    exchangePromise = capturePricing(page, '/v1/price/swap/ir')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const pinned = await exchangePromise
    expect(pinned.requestBody.market_snapshot_id).toBe(snapshotId)
    expect(pinned.responseBody.market_snapshot_id).toBe(snapshotId)
    const chip = page.getByTestId('result-snapshot-chip')
    await expect(chip).toBeVisible()
    await expect(chip).toHaveAttribute('href', `/market-data/snapshots/${snapshotId}`)
    const { uiNpv } = await assertPricingParity(request, pinned, await npvText(page), { tol: 0 })
    expect(Math.abs(uiNpv - liveNpv)).toBeLessThanOrEqual(0.01)

    // Back to live data: the As-Of is editable again.
    await page.getByTestId('pricing-snapshot').selectOption('')
    await expect(page.getByLabel('As-Of date')).toBeEnabled()
    await softDelete(request, snapshotId)
  })

  test('a snapshot without the curves of the swap refuses it', async ({ page, request }) => {
    test.skip(!(await exampleSwapSeeded(request)), 'install seeded without the demo examples')
    const indices = (await apiGet(request, '/v1/indices?limit=1')) as { items: Array<{ id: string; version?: number }> }
    test.skip(!indices.items.length, 'no index to pin')
    const latest = (await apiGet(request, '/v1/market-data/latest-date')) as { latest_date: string }
    const created = await apiPost(request, '/v1/market-snapshots', {
      name: uniq('e2e partial snapshot'),
      as_of: latest.latest_date,
      items: [{ kind: 'index', id: indices.items[0].id }],
    })
    expect(created.status).toBeLessThan(300)
    const snapshotId = String(created.json.id)

    // Found by search: a large install lists thousands of newer swaps first.
    await gotoReady(page, `/products/ir-swap?q=${encodeURIComponent(EXAMPLE_SWAP)}`)
    await page.getByText(EXAMPLE_SWAP, { exact: true }).first().click({ timeout: 20_000 })
    await page.getByTestId('pricing-snapshot').selectOption(snapshotId)
    const exchangePromise = capturePricing(page, '/v1/price/swap/ir')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const refused = await exchangePromise
    expect(refused.status).toBe(422)
    expect(refused.responseBody.code).toBe('snapshot_missing_item')
    await expect(page.getByTestId('pricing-results')).toHaveCount(0)
    await softDelete(request, snapshotId)
  })
})
