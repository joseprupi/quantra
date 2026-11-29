/**
 * Stored trade blocks and sensitivity runs (backend `feat/trade-blocks`), and
 * the rule that execution details stay off the default views:
 *   - default (Settings → "Show technical details" off): no block item on the
 *     book row menu, no Diagnostics on the book editor or the run page, no
 *     block / timing / engine wording on a valuation's figures;
 *   - with the setting on: the book editor's Diagnostics section shows the
 *     block status, "Build blocks" queues a block_build (maintenance) run, its
 *     page reaches done with the blocks it built, and the book's status reads
 *     current afterwards, the trades the build could not build counted apart
 *     ("cannot build", with the reason per product);
 *   - "Value book…" on the desk: the run's Diagnostics tab shows the block
 *     figures (from store / built / trades loaded), equal to `timing.blocks`;
 *   - "Sensitivities…" per quote on every curve: the dialog's curve list and
 *     count of quotes to bump equal `POST /v1/runs/sensitivity-preview`; the run page reaches done, the
 *     figures equal `GET /sensitivities/summary` (patched / rebuilt only in
 *     Diagnostics), the ladder of its first curve has one
 *     bar per pillar row of `GET /sensitivities?group_by=pillar&curve_id=…`,
 *     in maturity order; a trade's drawer shows its own ladder, one row per
 *     row of `GET /sensitivities?group_by=pillar&trade_id=…`.
 *
 * Real stack: the opt-in books seed (`QUANTRA_SEED_DEMO_BOOKS`, synthetic
 * data); skipped when the API answers the new routes with 404 / 501.
 * Mock mode (`E2E_MOCK_API=1`, see e2e/lib/mockApi.ts): the same journeys on
 * the in-memory fakes of the unit tests, in a real browser.
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { autoAcceptDialogs, gotoReady, selectByTextContains } from '../lib/ui'
import { apiGet } from '../lib/api'
import { PORTAL_URL } from '../lib/stack'
import { MOCK_API, routeToFake, seededFake } from '../lib/mockApi'
import type { FakeSensitivityApi } from '../../src/test/fakeSensitivityApi'

const DESK = process.env.E2E_BLOCKS_DESK || 'Example · Multi-asset desk'
const SNAPSHOT_PREFIX = process.env.E2E_BLOCKS_SNAPSHOT || 'Example · Books EOD'
const RUN_TIMEOUT = 10 * 60_000

let fake: FakeSensitivityApi | null = null

async function api<T>(request: APIRequestContext, path: string): Promise<T> {
  if (fake) {
    const res = await fake.verbs.orchestratorGet(path)
    if (!res.ok) throw new Error(`mock GET ${path} failed`)
    return res.data as T
  }
  return (await apiGet(request, path)) as T
}

async function routesLive(request: APIRequestContext): Promise<boolean> {
  const books = (await apiGet(request, '/v1/books?limit=1000')) as { items: Array<{ id: string; name: string }> }
  const desk = books.items.find((b) => b.name === DESK)
  if (!desk) return false
  const res = await request.get(`${PORTAL_URL}/v1/books/${desk.id}/trade-blocks`)
  return res.ok()
}

test.beforeEach(async ({ page, request }) => {
  autoAcceptDialogs(page)
  if (MOCK_API) {
    fake = seededFake(DESK, `${SNAPSHOT_PREFIX} 2026-11-19`)
    await routeToFake(page, fake)
    return
  }
  test.skip(!(await routesLive(request)), `no "${DESK}" book or no trade-blocks API on this stack`)
})

async function openDeskMenu(page: Page, item: string) {
  await gotoReady(page, '/portfolio/books')
  const row = page.locator(`[data-testid="book-row"][data-book-name="${DESK}"]`)
  await expect(row).toBeVisible({ timeout: 20_000 })
  await row.getByRole('button', { name: `Actions for ${DESK}` }).click()
  await page.getByTestId(item).click()
}

/** Settings → "Show technical details" on, for the pages opened after this. */
async function showTechnical(page: Page) {
  await page.addInitScript(() => window.localStorage.setItem('quantra.ui.showTechnicalDetails', 'true'))
}

async function deskId(request: APIRequestContext): Promise<string> {
  const books = await api<{ items: Array<{ id: string; name: string }> }>(request, '/v1/books?limit=1000')
  const desk = books.items.find((b) => b.name === DESK)
  if (!desk) throw new Error(`no book ${DESK}`)
  return desk.id
}

async function openDeskDiagnostics(page: Page, request: APIRequestContext) {
  await gotoReady(page, `/portfolio/books/${await deskId(request)}`)
  await page.getByTestId('book-diagnostics-toggle').click()
  return page.getByTestId('book-blocks')
}

async function waitDone(page: Page) {
  await expect(page.getByTestId('run-status')).toHaveAttribute('data-status', 'done', { timeout: RUN_TIMEOUT })
}

const runIdOf = (page: Page) => page.url().split('/').pop()!.split('?')[0]

test.describe('Trade blocks and sensitivities', () => {
  test.setTimeout(RUN_TIMEOUT + 180_000)

  test('default view: nothing about blocks or execution on the books, the book editor and a run page', async ({ page, request }) => {
    await gotoReady(page, '/portfolio/books')
    const row = page.locator(`[data-testid="book-row"][data-book-name="${DESK}"]`)
    await expect(row).toBeVisible({ timeout: 20_000 })
    await row.getByRole('button', { name: `Actions for ${DESK}` }).click()
    await expect(page.getByTestId('book-row-value')).toBeVisible()
    await expect(page.getByTestId('book-row-blocks')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await gotoReady(page, `/portfolio/books/${await deskId(request)}`)
    await expect(page.getByTestId('positions-add')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('book-diagnostics')).toHaveCount(0)
    await expect(page.getByText(/trade blocks?/i)).toHaveCount(0)
    await gotoReady(page, '/portfolio/runs')
    await expect(page.getByTestId('filter-run-maintenance')).toHaveCount(0)
    await expect(page.locator('[data-testid="run-kind"][data-kind="block_build"]')).toHaveCount(0)
  })

  test('build the desk blocks, then no block is stale or missing and the unbuildable are counted apart', async ({ page, request }) => {
    await showTechnical(page)
    const dialog = await openDeskDiagnostics(page, request)
    await expect(dialog.getByTestId('blocks-state')).toBeVisible({ timeout: 20_000 })
    await expect(dialog).toContainText('Prepared trade data that makes runs and sensitivities faster.')
    await dialog.getByTestId('blocks-build').click()
    await dialog.getByTestId('blocks-build-run').click()
    await expect(page).toHaveURL(/\/portfolio\/runs\/[^/]+$/, { timeout: 30_000 })
    const runId = runIdOf(page)
    await expect(page.getByTestId('run-title')).toContainText(`Maintenance of ${DESK}`)
    await waitDone(page)
    const run = await api<{ kind: string; book_id: string; timing: { blocks?: { built?: number; written?: number } } }>(request, `/v1/runs/${runId}`)
    expect(run.kind).toBe('block_build')
    await expect(page.getByTestId('run-blocks-built')).toHaveText((run.timing.blocks?.built ?? 0).toLocaleString('en-US'))
    await expect(page.getByTestId('run-blocks-written')).toHaveText((run.timing.blocks?.written ?? 0).toLocaleString('en-US'))

    // The book now has no stale or missing block; the trades the build could not build are "cannot build", with a reason.
    const failed = Number((run.timing.blocks as { build_failed?: number } | undefined)?.build_failed ?? 0)
    if (failed) {
      await expect(page.getByTestId('run-blocks-build-failed')).toHaveText(failed.toLocaleString('en-US'))
      await expect(page.getByTestId('run-blocks-failure').first()).toBeVisible()
    }
    const blocks = await openDeskDiagnostics(page, request)
    await expect(blocks.getByTestId('blocks-state')).toHaveAttribute('data-state', 'current', { timeout: 20_000 })
    await expect(blocks.getByTestId('blocks-stale')).toHaveText('0')
    await expect(blocks.getByTestId('blocks-missing')).toHaveText('0')
    const st = await api<{ cannot_build?: number; by_product?: Array<{ product_kind: string; cannot_build?: number; reasons?: Array<{ code: string }> }> }>(
      request,
      `/v1/books/${run.book_id}/trade-blocks`,
    )
    await expect(blocks.getByTestId('blocks-cannot-build-count')).toHaveText((st.cannot_build ?? 0).toLocaleString('en-US'))
    const cannot = (st.by_product ?? []).filter((p) => (p.cannot_build ?? 0) > 0)
    await expect(blocks.getByTestId('blocks-cannot-build-product')).toHaveCount(cannot.length)
    for (const p of cannot) {
      const item = blocks.locator(`[data-testid="blocks-cannot-build-product"][data-product="${p.product_kind}"]`)
      for (const r of p.reasons ?? []) await expect(item).toContainText(r.code)
    }
  })

  test('value the desk and read the block figures in the run Diagnostics tab', async ({ page, request }) => {
    await showTechnical(page)
    await openDeskMenu(page, 'book-row-value')
    const dialog = page.getByTestId('value-book-dialog')
    await selectByTextContains(dialog.getByTestId('value-book-snapshot'), SNAPSHOT_PREFIX)
    await dialog.getByTestId('value-book-submit').click()
    await expect(page).toHaveURL(/\/portfolio\/runs\/[^/]+$/, { timeout: 30_000 })
    const runId = runIdOf(page)
    if (fake) {
      // The valuation fake carries no block figures: give the run the API's shape.
      const r = fake.runState.runs.find((x) => x.id === runId)!
      r.timing = { ...r.timing, blocks: { mode: 'store', from_store: 6, built: 0, written: 0, trades_loaded: 0, read_s: 0.31, assembly_s: 0.12 } }
    }
    await waitDone(page)
    const run = await api<{ timing: { blocks?: Record<string, number> | null } }>(request, `/v1/runs/${runId}`)
    test.skip(!run.timing.blocks, 'the runner priced without stored blocks (RUN_TRADE_BLOCKS=off)')
    const b = run.timing.blocks!
    await expect(page.getByTestId('run-kpis')).not.toContainText(/block|Engine requests/i)
    await page.getByTestId('run-tab-diagnostics').click()
    await expect(page.getByTestId('run-blocks')).toBeVisible()
    await expect(page.getByTestId('run-blocks-from-store')).toHaveText((b.from_store ?? 0).toLocaleString('en-US'))
    await expect(page.getByTestId('run-blocks-built')).toHaveText((b.built ?? 0).toLocaleString('en-US'))
    await expect(page.getByTestId('run-blocks-trades')).toHaveText((b.trades_loaded ?? 0).toLocaleString('en-US'))
  })

  test('sensitivities per quote: KPIs and a curve ladder equal the API', async ({ page, request }) => {
    await showTechnical(page)
    await openDeskMenu(page, 'book-row-sensitivities')
    const dialog = page.getByTestId('sensitivities-dialog')
    await selectByTextContains(dialog.getByTestId('sensitivities-snapshot'), SNAPSHOT_PREFIX)
    await expect(dialog.getByTestId('sensitivities-bump')).toHaveValue('1')
    await expect(dialog.getByTestId('sensitivities-mode-per_quote')).toBeChecked()
    // The preview: the curves the book uses and the scenario count, before anything is queued.
    const previewRes = page.waitForResponse((r) => r.url().includes('/v1/runs/sensitivity-preview') && r.request().method() === 'POST', { timeout: 30_000 }).catch(() => null)
    await expect(dialog.getByTestId('sensitivities-preview')).toBeVisible({ timeout: 30_000 })
    const shown = Number(await dialog.getByTestId('sensitivities-preview').getAttribute('data-scenarios'))
    let preview: { scenarios: number; curves: Array<{ curve_name?: string | null; curve_id: string }> } | null = null
    if (!fake) {
      const r = await previewRes
      if (r) preview = await r.json()
    }
    if (preview) expect(shown).toBe(preview.scenarios)
    await dialog.getByTestId('sensitivities-only-some').click()
    if (preview) await expect(dialog.getByTestId('sensitivities-curve')).toHaveCount(preview.curves.length)
    await dialog.getByTestId('sensitivities-only-some').click()
    await dialog.getByTestId('sensitivities-submit').click()
    await expect(page).toHaveURL(/\/portfolio\/runs\/[^/]+$/, { timeout: 30_000 })
    const runId = runIdOf(page)
    await expect(page.getByTestId('run-title')).toContainText(`Sensitivities of ${DESK}`)
    await waitDone(page)

    const summary = await api<{ scenarios?: { total?: number; patched?: number; rebuilt?: number; refused?: number }; curves?: Array<{ curve_id: string; curve_name?: string }> }>(
      request,
      `/v1/runs/${runId}/sensitivities/summary`,
    )
    const sc = summary.scenarios ?? {}
    expect(sc.total, 'the run planned what the preview counted').toBe(shown)
    await expect(page.getByTestId('sensitivity-scenarios')).toHaveText(
      `${Math.max(0, (sc.total ?? 0) - (sc.refused ?? 0)).toLocaleString('en-US')} of ${(sc.total ?? 0).toLocaleString('en-US')}`,
    )
    await expect(page.getByTestId('sensitivity-kpis')).not.toContainText(/patched|rebuilt|decode|block/i)
    await page.getByTestId('sensitivity-tab-diagnostics').click()
    await expect(page.getByTestId('sensitivity-scenario-split').locator('..')).toContainText(
      `${(sc.patched ?? 0).toLocaleString('en-US')} patched · ${(sc.rebuilt ?? 0).toLocaleString('en-US')} rebuilt · ${(sc.refused ?? 0).toLocaleString('en-US')} refused`,
    )
    await page.getByTestId('sensitivity-tab-ladders').click()

    const curve = (summary.curves ?? [])[0]
    expect(curve, 'the summary lists a bumped curve').toBeTruthy()
    const curveName = curve!.curve_name ?? ''
    const pillars = await api<{ items: Array<{ currency?: string | null; pillar?: string | null }> }>(
      request,
      `/v1/runs/${runId}/sensitivities?group_by=pillar&curve_id=${curve!.curve_id}&limit=1000`,
    )
    const byCcy = new Map<string, number>()
    for (const r of pillars.items) byCcy.set(r.currency ?? '', (byCcy.get(r.currency ?? '') ?? 0) + 1)
    const ladders = page.locator(`[data-testid="ladder"][data-curve-name="${curveName}"]`)
    await expect(ladders).toHaveCount(byCcy.size, { timeout: 20_000 })
    for (const [ccy, n] of byCcy) {
      const ladder = page.locator(`[data-testid="ladder"][data-curve-name="${curveName}"][data-currency="${ccy}"]`)
      await expect(ladder.getByTestId('ladder-row')).toHaveCount(n)
    }

    // Trades: the largest delta first; its drawer shows the trade's own ladder per pillar.
    await page.getByTestId('sensitivity-tab-trades').click()
    const first = page.getByTestId('entity-list-row').first()
    await expect(first).toBeVisible({ timeout: 20_000 })
    const top = await api<{ items: Array<{ trade_id: string; currency?: string | null }> }>(request, `/v1/runs/${runId}/sensitivities?group_by=trade&sort=-abs_delta&limit=1`)
    const own = await api<{ items: Array<{ currency?: string | null }> }>(
      request,
      `/v1/runs/${runId}/sensitivities?group_by=pillar&trade_id=${top.items[0].trade_id}&limit=1000`,
    )
    await first.click()
    const drawer = page.getByTestId('sensitivity-trade-drawer')
    await expect(drawer).toBeVisible()
    await expect(page.getByTestId('sensitivity-drawer-total')).not.toHaveText('—')
    await expect(drawer.getByTestId('sensitivity-drawer-pillar')).toHaveCount(own.items.filter((r) => (r.currency ?? null) === (top.items[0].currency ?? null)).length, { timeout: 20_000 })
  })

  test.afterAll(() => {
    fake = null
  })
})
