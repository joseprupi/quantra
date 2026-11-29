/**
 * Portfolio → Runs (opt-in seed `QUANTRA_SEED_DEMO_BOOKS`, synthetic data;
 * skipped on an install without the `Example · Multi-asset desk` book or
 * without the runs API):
 *   - "Value book…" on the 1,000-trade desk, on the seeded books snapshot:
 *     the run page opens, the progress bar moves (polled every second) and
 *     the run reaches done; the KPIs equal `GET /v1/runs/{id}`;
 *   - the results table: 1,000 rows paged on the server, product / status
 *     filters and search, totals equal the API's;
 *   - the summary tab (by product equals the API) and the refused / failed
 *     tab; when any trade did not price: "Show trades" for a code, then
 *     "Rerun not valued" opens a new run over just those positions;
 *   - Export CSV downloads one line per result;
 *   - the run is in Portfolio → Runs.
 */
import { test, expect, type APIRequestContext } from '@playwright/test'
import { autoAcceptDialogs, gotoReady, selectByTextContains } from '../lib/ui'
import { apiGet } from '../lib/api'
import { PORTAL_URL } from '../lib/stack'

const DESK = 'Example · Multi-asset desk'
const SNAPSHOT_PREFIX = 'Example · Books EOD'
const RUN_TIMEOUT = 10 * 60_000

interface Run {
  id: string
  status: string
  progress: { total: number; done: number; priced: number; refused: number; failed: number; timed_out?: number }
  timing: { engine_requests?: number | null; wall_ms?: number | null }
  source_run_id?: string | null
}
interface Summary {
  by_product: Array<{ key: string; count: number }>
  errors: Array<{ status: string; code: string; count: number }>
}

async function hasRunsApi(request: APIRequestContext): Promise<boolean> {
  const res = await request.get(`${PORTAL_URL}/v1/runs?limit=1`)
  return res.ok()
}

async function deskSeeded(request: APIRequestContext): Promise<boolean> {
  const books = (await apiGet(request, '/v1/books?limit=1000')) as { items: Array<{ name: string }> }
  return books.items.some((b) => b.name === DESK)
}

test.beforeEach(async ({ page, request }) => {
  autoAcceptDialogs(page)
  test.skip(!(await hasRunsApi(request)), 'API without valuation runs')
  test.skip(!(await deskSeeded(request)), `install seeded without "${DESK}" (QUANTRA_SEED_DEMO_BOOKS)`)
})

test.describe('Valuation runs', () => {
  test.setTimeout(RUN_TIMEOUT + 180_000)

  test('value the 1,000-trade desk, watch it finish, read the results', async ({ page, request }) => {
    // Value book from Books.
    await gotoReady(page, '/portfolio/books')
    const row = page.locator(`[data-testid="book-row"][data-book-name="${DESK}"]`)
    await expect(row).toBeVisible({ timeout: 20_000 })
    await row.getByRole('button', { name: `Actions for ${DESK}` }).click()
    await page.getByTestId('book-row-value').click()
    const dialog = page.getByTestId('value-book-dialog')
    await expect(dialog).toBeVisible()
    await selectByTextContains(dialog.getByTestId('value-book-snapshot'), SNAPSHOT_PREFIX)
    const t0 = Date.now()
    await dialog.getByTestId('value-book-submit').click()
    await expect(page).toHaveURL(/\/portfolio\/runs\/[0-9a-f-]{8,}/, { timeout: 30_000 })
    const runId = page.url().split('/').pop()!.split('?')[0]

    // Progress moves while it runs, then done.
    const progress = page.getByTestId('run-progress')
    await expect(progress).toBeVisible()
    const seen = new Set<string>()
    const status = page.getByTestId('run-status')
    await expect
      .poll(
        async () => {
          seen.add((await progress.getAttribute('data-done')) ?? '')
          return status.getAttribute('data-status')
        },
        { timeout: RUN_TIMEOUT, intervals: [500] },
      )
      .toMatch(/^(done|failed|cancelled)$/)
    const wallUi = Date.now() - t0
    await expect(status).toHaveAttribute('data-status', 'done')

    const run = (await apiGet(request, `/v1/runs/${runId}`)) as Run
    expect(run.status).toBe('done')
    // With stored trade blocks a repeat valuation of the desk can finish before the
    // page polls twice; the bar must move only when the run lasted a few polls.
    const wallMs = run.timing.wall_ms ?? null
    if (wallMs === null || wallMs > 3000) expect(seen.size, 'the progress bar moved through several values').toBeGreaterThan(1)
    expect(run.progress.total).toBeGreaterThanOrEqual(1000)
    expect(run.progress.done).toBe(run.progress.total)
    await expect(progress).toHaveAttribute('data-done', String(run.progress.done))
    await expect(page.getByTestId('run-kpi-counts')).toContainText(`${run.progress.priced.toLocaleString('en-US')} of ${run.progress.total.toLocaleString('en-US')}`)
    const notValued = run.progress.refused + run.progress.failed + (run.progress.timed_out ?? 0)
    await expect(page.getByTestId('run-kpi-not-valued')).toContainText(notValued ? `${notValued.toLocaleString('en-US')} not valued` : 'every trade valued')
    // Execution figures are not on the default view (Settings → Show technical details is off).
    await expect(page.getByTestId('run-kpis')).not.toContainText(/Engine requests|In flight|Trades \/ s|block/i)
    await expect(page.getByTestId('run-tab-diagnostics')).toHaveCount(0)
    await expect(page.getByTestId('run-npv-total')).not.toHaveText('—')
    test.info().annotations.push({
      type: 'measure',
      description: `run ${runId}: ${run.progress.total} trades, priced ${run.progress.priced}, refused ${run.progress.refused}, failed ${run.progress.failed}, wall ${run.timing.wall_ms} ms (UI ${wallUi} ms), ${run.timing.engine_requests} engine requests`,
    })

    // Results: one page, counted and filtered on the server.
    const rows = page.getByTestId('entity-list-row')
    await expect(rows).toHaveCount(50, { timeout: 20_000 })
    await expect(page.getByTestId('entity-list-count')).toHaveText(`${run.progress.total.toLocaleString('en-US')} results`)
    await page.getByTestId('filter-result-product').selectOption('cds')
    const cds = (await apiGet(request, `/v1/runs/${runId}/results?product_kind=cds&limit=1`)) as { page: { total: number } }
    await expect(page.getByTestId('entity-list-count')).toHaveText(`${cds.page.total.toLocaleString('en-US')} ${cds.page.total === 1 ? 'result' : 'results'} match`)
    await expect(page).toHaveURL(/product=cds/)
    await page.getByTestId('filter-result-status').selectOption('priced')
    await expect(page).toHaveURL(/rstatus=priced/)
    const firstName = (await rows.first().getByTestId('result-trade').textContent())?.trim() ?? ''
    await page.getByTestId('filter-clear').click()
    await page.getByTestId('entity-list-search').fill(firstName)
    await expect(rows.first().getByTestId('result-trade')).toHaveText(firstName, { timeout: 10_000 })
    await page.getByTestId('filter-clear').click()
    await page.getByTestId('sort-npv').click()
    await expect(page).toHaveURL(/sort=npv/)

    // Summary equals the API.
    const summary = (await apiGet(request, `/v1/runs/${runId}/summary`)) as Summary
    await page.getByTestId('run-tab-summary').click()
    await expect(page.getByTestId('summary-table-product').getByTestId('summary-row')).toHaveCount(summary.by_product.length)
    await expect(page.getByTestId('summary-chart-product')).toBeVisible()

    // Export CSV: header + one line per result.
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('run-export').click()])
    const csv = await (await download.createReadStream())!.toArray()
    const lines = Buffer.concat(csv as Buffer[]).toString('utf8').trim().split('\n')
    expect(lines[0]).toContain('position_id')
    expect(lines.length).toBeGreaterThanOrEqual(run.progress.total + 1)

    // Not valued: grouped by reason in plain words (codes kept as data-code); rerun them.
    await page.getByTestId('run-tab-errors').click()
    const unpriced = run.progress.refused + run.progress.failed
    if (unpriced === 0) {
      await expect(page.getByTestId('errors-none')).toBeVisible()
    } else {
      await expect(page.getByTestId('error-row')).toHaveCount(summary.errors.length)
      await expect(page.getByTestId('error-code')).toHaveCount(0)
      const top = summary.errors.sort((a, b) => b.count - a.count)[0]
      await page.locator(`[data-testid="error-row"][data-code="${top.code}"]`).first().getByTestId('error-show').click()
      await expect(page.getByTestId('run-tab-results')).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByTestId('entity-list-count')).toContainText('match')
      await page.getByTestId('run-rerun').click()
      await expect(page).not.toHaveURL(new RegExp(runId))
      await expect(page.getByTestId('run-source')).toBeVisible({ timeout: 20_000 })
      const rerunId = page.url().split('/').pop()!.split('?')[0]
      await expect(page.getByTestId('run-status')).toHaveAttribute('data-status', /done|failed|cancelled/, { timeout: RUN_TIMEOUT })
      const rerun = (await apiGet(request, `/v1/runs/${rerunId}`)) as Run
      expect(rerun.source_run_id).toBe(runId)
      expect(rerun.progress.total).toBe(unpriced)
    }

    // The run is listed.
    await gotoReady(page, '/portfolio/runs')
    await expect(page.getByTestId('entity-list-row').filter({ hasText: DESK }).first()).toBeVisible({ timeout: 20_000 })
  })
})
