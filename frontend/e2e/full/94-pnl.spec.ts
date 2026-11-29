/**
 * Portfolio → P&L (opt-in seed `QUANTRA_SEED_DEMO_BOOKS`, synthetic data;
 * skipped on an install without the `Example · Multi-asset desk` book or
 * without the P&L API). The P&L scenario, on the 1,000-trade
 * desk:
 *   - snapshot A = the seeded books snapshot; the EUR example discount curve
 *     moved +5 bp on every helper; snapshot B = A's objects pinned again (the
 *     curve at its new version), dated the next business day;
 *   - "New P&L report" with A, B and the factor split: the report page
 *     follows the report to done; the KPI total equals the API's, the legs
 *     add up to NPV B − NPV A, the waterfall has one step per factor and the
 *     EUR curve carries the market move;
 *   - Lines (largest |P&L| first), Residual & excluded, Passes & context:
 *     the roll pass opens its run page, which links back to the report;
 *   - "P&L vs previous run" on run B opens a P&L report;
 *   - Export CSV downloads one line per trade; Delete removes the report.
 * The curve is put back to its previous points afterwards (a new version).
 */
import { test, expect, type APIRequestContext } from '@playwright/test'
import { autoAcceptDialogs, gotoReady, parseUiNumber, selectByTextContains } from '../lib/ui'
import { apiGet } from '../lib/api'
import { PORTAL_URL, uniq } from '../lib/stack'

const DESK = 'Example · Multi-asset desk'
const SNAPSHOT_PREFIX = 'Example · Books EOD'
const CURVE = 'Example · EUR ESTR discount'
const REPORT_TIMEOUT = 10 * 60_000

interface Snapshot { id: string; name: string; as_of: string; status: string }
interface Item { kind: string; id: string; version: number; name?: string | null }
interface Curve { id: string; version: number; points: Array<{ point: { rate?: number } }> }
interface Report {
  id: string
  status: string
  run_b_id: string
  roll_run_id: string | null
  cash_run_id: string | null
  reporting_currency: string | null
  totals: { pnl: number | null; npv_a: number | null; npv_b: number | null }
  explain: { factors: Array<{ key: string; name: string; pnl: number | null }>; market: number | null } | null
  counts: { lines: number; excluded: number; residual: number }
}

async function hasPnlApi(request: APIRequestContext): Promise<boolean> {
  return (await request.get(`${PORTAL_URL}/v1/pnl-reports?limit=1`)).ok()
}

async function deskSeeded(request: APIRequestContext): Promise<boolean> {
  const books = (await apiGet(request, '/v1/books?limit=1000')) as { items: Array<{ name: string }> }
  return books.items.some((b) => b.name === DESK)
}

function nextWeekday(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`)
  do d.setUTCDate(d.getUTCDate() + 1)
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6)
  return d.toISOString().slice(0, 10)
}

test.beforeEach(async ({ page, request }) => {
  autoAcceptDialogs(page)
  test.skip(!(await hasPnlApi(request)), 'API without P&L reports')
  test.skip(!(await deskSeeded(request)), `install seeded without "${DESK}" (QUANTRA_SEED_DEMO_BOOKS)`)
})

test.describe('P&L reports', () => {
  test.setTimeout(REPORT_TIMEOUT + 240_000)

  test('two snapshots with the EUR curve +5 bp: explain, factor split, lines, passes, export', async ({ page, request }) => {
    // Snapshot A: the seeded books snapshot (newest).
    const snaps = (await apiGet(request, '/v1/market-snapshots?limit=200')) as { items: Snapshot[] }
    const a = snaps.items.filter((s) => s.status === 'frozen' && s.name.startsWith(SNAPSHOT_PREFIX)).sort((x, y) => (x.as_of < y.as_of ? 1 : -1))[0]
    test.skip(!a, `no frozen "${SNAPSHOT_PREFIX}" snapshot`)
    const items = ((await apiGet(request, `/v1/market-snapshots/${a.id}/items?limit=1000`)) as { items: Item[] }).items
    const curveId = items.find((i) => i.kind === 'curve' && i.name === CURVE)?.id
    test.skip(!curveId, `snapshot A does not pin "${CURVE}"`)
    const before = (await apiGet(request, `/v1/curves/${curveId}`)) as Curve

    const reportsToDelete: string[] = []
    try {
      // +5 bp on every helper, then snapshot B = A's objects with the curve at its new version.
      const bumped = before.points.map((p) => ({ ...p, point: { ...p.point, rate: (p.point.rate ?? 0) + 0.0005 } }))
      const patch = await request.patch(`${PORTAL_URL}/v1/curves/${curveId}`, { data: { points: bumped }, headers: { 'X-Change-Reason': 'e2e P&L: +5 bp (put back after)' } })
      expect(patch.ok(), `PATCH curve -> ${patch.status()}`).toBe(true)
      const moved = (await patch.json()) as Curve
      const bName = uniq('e2e P&L B')
      const created = await request.post(`${PORTAL_URL}/v1/market-snapshots`, {
        data: { name: bName, as_of: nextWeekday(a.as_of), items: items.map((i) => ({ kind: i.kind, id: i.id, version: i.id === curveId ? moved.version : i.version })) },
      })
      expect(created.ok(), `POST snapshot -> ${created.status()}`).toBe(true)

      // New P&L report: the desk, A, B, factor split.
      await gotoReady(page, '/portfolio/pnl')
      await page.getByTestId('pnl-new').click()
      const dialog = page.getByTestId('pnl-new-dialog')
      await selectByTextContains(dialog.getByTestId('pnl-new-book'), DESK)
      await selectByTextContains(dialog.getByTestId('pnl-new-snap-a'), a.name)
      await selectByTextContains(dialog.getByTestId('pnl-new-snap-b'), bName)
      await dialog.getByTestId('pnl-new-by-factor').check()
      await expect(dialog.getByTestId('pnl-new-problem')).toHaveCount(0)
      await dialog.getByTestId('pnl-new-submit').click()
      await expect(page).toHaveURL(/\/portfolio\/pnl\/[0-9a-f-]{36}/, { timeout: 30_000 })
      const reportId = page.url().split('/').pop()!.split('?')[0]
      reportsToDelete.push(reportId)

      // Followed to done.
      await expect(page.getByTestId('pnl-kpis')).toBeVisible({ timeout: REPORT_TIMEOUT })
      const report = (await apiGet(request, `/v1/pnl-reports/${reportId}`)) as Report
      expect(report.status).toBe('done')
      const ccy = report.reporting_currency!
      if (report.totals.pnl !== null) {
        const kpi = parseUiNumber((await page.getByTestId('pnl-kpi-total').innerText()).split('\n')[0].replace('−', '-').replace(ccy, ''))
        expect(Math.abs(kpi - report.totals.pnl)).toBeLessThan(0.01)
        expect(parseUiNumber((await page.getByTestId('pnl-legs-pnl').innerText()).replace('−', '-'))).toBeCloseTo(report.totals.pnl, 1)
      }
      await expect(page.getByTestId('pnl-legs-total')).toHaveAttribute('data-check', 'adds-up')

      // The factor split: the EUR curve is a factor and carries the market move.
      const factors = report.explain?.factors ?? []
      const eur = factors.find((f) => f.name === CURVE)
      expect(eur, 'the EUR curve is a changed object').toBeTruthy()
      await expect(page.getByTestId('pnl-factor-row').filter({ hasText: CURVE })).toHaveCount(1)
      if (eur?.pnl != null && report.explain?.market != null) {
        expect(Math.abs(eur.pnl)).toBeGreaterThan(0)
        // The other objects of B are A's pins: the curve explains (nearly) all of the market move.
        expect(Math.abs(eur.pnl - report.explain.market)).toBeLessThan(Math.abs(report.explain.market) * 0.05 + 1)
        await expect(page.getByTestId('pnl-waterfall')).toHaveAttribute('data-steps', new RegExp(`factor:${eur.key}`))
      }

      // Lines: largest |P&L| first.
      await page.getByTestId('pnl-tab-lines').click()
      const pnlCells = page.getByTestId('pnl-line-pnl')
      await expect(pnlCells.first()).toBeVisible()
      const firstTwo = await pnlCells.evaluateAll((els) => els.slice(0, 2).map((e) => e.textContent ?? ''))
      const abs = firstTwo.map((t) => Math.abs(parseFloat(t.replace(/[^0-9.-]/g, '')) || 0))
      expect(abs[0]).toBeGreaterThanOrEqual(abs[1])

      // Residual & excluded: the reasons, then every excluded line.
      await page.getByTestId('pnl-tab-refused').click()
      await expect(page.getByTestId('pnl-refused')).toBeVisible()
      if (report.counts.excluded > 0) {
        await expect(page.getByTestId('pnl-refused-row').first()).toBeVisible()
        await page.getByTestId('pnl-show-excluded').click()
        await expect(page).toHaveURL(/lstatus=excluded/)
        await expect(page.getByTestId('pnl-line-status').first()).toHaveAttribute('data-status', 'excluded')
      }

      // Passes: the roll opens its run page, which links back.
      // Rows: A, B, the roll, the cash pass (when the report has one), one per factor.
      await page.getByTestId('pnl-tab-context').click()
      await expect(page.getByTestId('pnl-pass-row')).toHaveCount(3 + (report.cash_run_id ? 1 : 0) + factors.length)
      if (report.cash_run_id) {
        await expect(page.getByTestId('pnl-pass-row').filter({ hasText: 'Cash: flows paid between A and B' })).toHaveCount(1)
      }
      await page.getByTestId('pnl-pass-link').nth(2).click()
      await expect(page).toHaveURL(new RegExp(`/portfolio/runs/${report.roll_run_id}`))
      await expect(page.getByTestId('run-title')).toContainText('P&L revaluation of')
      await page.getByTestId('run-pnl-report').click()
      await expect(page).toHaveURL(new RegExp(`/portfolio/pnl/${reportId}`))

      // Export CSV: one line per trade.
      await expect(page.getByTestId('pnl-export')).toBeEnabled()
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('pnl-export').click()])
      const csv = await (await download.createReadStream())!.toArray()
      const lines = Buffer.concat(csv).toString('utf8').trim().split('\n')
      expect(lines.length - 1).toBe(report.counts.lines)

      // "P&L vs previous run" on run B.
      // (gotoReady expects one <header>; the run and report pages have their own.)
      await page.goto(`/portfolio/runs/${report.run_b_id}`)
      await page.getByTestId('run-pnl-previous').click()
      await expect(page).toHaveURL(/\/portfolio\/pnl\/[0-9a-f-]{36}/, { timeout: 30_000 })
      const shortcut = page.url().split('/').pop()!.split('?')[0]
      if (shortcut !== reportId) reportsToDelete.push(shortcut)
      await expect(page.getByTestId('pnl-header')).toBeVisible()

      // Listed, then deleted from its page.
      await gotoReady(page, '/portfolio/pnl')
      await expect(page.getByTestId('pnl-list').getByText(`Report ${reportId.slice(0, 8)}`)).toBeVisible({ timeout: 20_000 })
      await page.goto(`/portfolio/pnl/${reportId}`)
      await page.getByTestId('pnl-delete').click()
      await page.getByTestId('confirm-dialog-confirm').click()
      await expect(page).toHaveURL(/\/portfolio\/pnl$/)
      expect((await request.get(`${PORTAL_URL}/v1/pnl-reports/${reportId}`)).status()).toBe(404)
      reportsToDelete.splice(reportsToDelete.indexOf(reportId), 1)
    } finally {
      // Put the curve's points back (a new version) and drop what is left.
      await request.patch(`${PORTAL_URL}/v1/curves/${curveId}`, { data: { points: before.points }, headers: { 'X-Change-Reason': 'e2e P&L: put back' } })
      for (const id of reportsToDelete) await request.delete(`${PORTAL_URL}/v1/pnl-reports/${id}`)
    }
  })
})
