/**
 * Valuations of one trade over time (seeded examples, synthetic data; skipped
 * on an install without them or without the valuations API):
 *   - the seeded IR swap is priced twice from its page, on two As-Of dates
 *     (the trade's own date, "Follow workspace date" unticked), by reference;
 *   - the Valuations tab (beside History) lists both rows with the NPV the
 *     page showed and the API's rows; the chart draws the priced ones;
 *   - when a book run has valued the trade, its row is there too, linked to
 *     the run page;
 *   - two rows compare side by side; CSV export has one line per row;
 *   - the source filter asks the server.
 */
import { test, expect, type APIRequestContext } from '@playwright/test'
import { autoAcceptDialogs, gotoReady, parseUiNumber } from '../lib/ui'
import { apiGet, capturePricing, exampleDate } from '../lib/api'
import { PORTAL_URL } from '../lib/stack'

const LIST = '/products/ir-swap'
const TABLE = '/v1/swaps/ir'
const NAME = 'Example · EUR 5Y payer swap vs Euribor 6M'

interface Valuation {
  history_id: string
  as_of: string | null
  npv: number | null
  status: string
  source: 'run' | 'manual'
  run_id?: string | null
}
interface ValuationPage {
  items: Valuation[]
  page: { total: number }
}

async function exampleRecordId(request: APIRequestContext): Promise<string | null> {
  const body = (await apiGet(request, `${TABLE}?limit=50&q=${encodeURIComponent(NAME)}`)) as {
    items: Array<{ id: string; request?: Record<string, unknown> }>
  }
  const row = body.items.find((i) => i.request?.__wrapper__ === true && i.request?.name === NAME)
  return row?.id ?? null
}

/** The next weekday after `iso`, `days` calendar days on. */
function weekdayAfter(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

test.beforeEach(async ({ page }) => {
  autoAcceptDialogs(page)
})

test.describe('Trade valuations', () => {
  test('price a trade on two dates, read its valuations', async ({ page, request }) => {
    const recordId = await exampleRecordId(request)
    test.skip(!recordId, 'install seeded without the demo examples')
    const probe = await request.get(`${PORTAL_URL}${TABLE}/${recordId}/valuations?limit=1`)
    test.skip(!probe.ok(), 'API without the valuations route')
    const before = ((await probe.json()) as ValuationPage).page.total

    // The date the examples roll to (BoE SONIA OIS when loaded, else US Treasury).
    const latest = await exampleDate(request)
    test.skip(!latest, 'no market data date')
    const dates = [latest!, weekdayAfter(latest!, 3)]

    await gotoReady(page, `${LIST}?q=${encodeURIComponent(NAME)}`)
    await page.getByText(NAME, { exact: true }).first().click({ timeout: 20_000 })
    await expect(page).toHaveURL(new RegExp(`${LIST}/example-`))
    await expect(page.getByTestId('trade-asof')).toHaveValue(/\d{4}-\d{2}-\d{2}/, { timeout: 20_000 })

    // Two prices by reference, on the trade's own As-Of.
    await page.getByTestId('trade-asof-follow').uncheck()
    const shown: Record<string, string> = {}
    for (const asOf of dates) {
      await page.getByTestId('trade-asof').fill(asOf)
      await expect(page.getByTestId('trade-asof')).toHaveValue(asOf)
      const priced = capturePricing(page, '/v1/price/swap/ir')
      await page.getByRole('button', { name: /^Price( [A-Za-z -]+)?$/ }).click()
      const exchange = await priced
      expect(exchange.requestBody.swap_id, 'priced by reference').toBeTruthy()
      expect(exchange.requestBody.as_of).toBe(asOf)
      if (exchange.status === 200) {
        const npv = page.locator('div:has(> p:text-is("NPV"))').locator('p').nth(1)
        await expect(npv).toBeVisible({ timeout: 30_000 })
        shown[asOf] = (await npv.textContent()) ?? ''
      }
    }

    const api = (await apiGet(request, `${TABLE}/${recordId}/valuations?limit=1000`)) as ValuationPage
    // At least the two prices of this test: other journeys (the seeded
    // examples) may price the same example trade in parallel.
    expect(api.page.total).toBeGreaterThanOrEqual(before + 2)
    const runRows = api.items.filter((r) => r.source === 'run')

    // The Valuations tab.
    await page.getByTestId('trade-tab-valuations').click()
    const panel = page.getByTestId('valuations-panel')
    await expect(panel).toBeVisible({ timeout: 20_000 })
    const rows = panel.getByTestId('valuation-row')
    await expect
      .poll(async () => rows.count(), { timeout: 20_000, message: 'one row per valuation' })
      .toBeGreaterThanOrEqual(api.items.length)
    for (const asOf of dates) {
      // Newest first within a date: the row this test just wrote.
      const mine = panel.locator(`[data-testid="valuation-row"][data-source="manual"][data-as-of="${asOf}"]`)
      await expect(mine.first()).toBeVisible()
      if (shown[asOf]) {
        const uiNpv = parseUiNumber(shown[asOf])
        const tabNpv = parseUiNumber((await mine.first().getByTestId('valuation-npv').textContent()) ?? '')
        expect(Math.abs(tabNpv - uiNpv)).toBeLessThan(0.01)
      }
    }
    if (Object.keys(shown).length) await expect(panel.getByTestId('valuations-chart')).toBeVisible()

    // A run of a book holding the trade, when there is one.
    if (runRows.length) {
      const runRow = panel.locator('[data-testid="valuation-row"][data-source="run"]').first()
      await expect(runRow.getByTestId('valuation-run-link')).toHaveAttribute('href', `/portfolio/runs/${runRows[0].run_id}`)
    }

    // Compare the two prices of this test.
    for (const asOf of dates) {
      await panel.locator(`[data-testid="valuation-row"][data-source="manual"][data-as-of="${asOf}"]`).first().getByTestId('valuation-pick').check()
    }
    await panel.getByTestId('valuations-compare-button').click()
    await expect(panel.getByTestId('valuations-compare')).toContainText(`Compare ${dates[0]}`)
    await expect(panel.getByTestId('compare-row').first()).toContainText('npv')

    // CSV: header + one line per row.
    const [download] = await Promise.all([page.waitForEvent('download'), panel.getByTestId('valuations-csv').click()])
    const chunks = await (await download.createReadStream())!.toArray()
    const lines = Buffer.concat(chunks as Buffer[]).toString('utf8').trim().split('\n')
    expect(lines[0]).toContain('as_of,priced_at,status,npv')
    expect(lines.length).toBeGreaterThanOrEqual(api.items.length + 1)

    // The source filter is a server query.
    const runsOnly = page.waitForRequest((r) => r.url().includes('/valuations?') && r.url().includes('source=run'))
    await panel.getByTestId('valuations-source').selectOption('run')
    await runsOnly
    if (runRows.length) await expect(rows).toHaveCount(runRows.length)
    else await expect(panel.getByTestId('valuations-empty')).toContainText('No valuation matches')
  })
})
