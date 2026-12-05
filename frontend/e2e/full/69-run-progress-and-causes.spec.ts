/**
 * Bug round (portal side), on a fresh install with the example books
 * (QUANTRA_SEED_EXAMPLES=1, seed-demo-books small):
 *
 *  - a sensitivity run's progress counts the base valuation and every
 *    scenario (`overall_done / overall_total`), on its page;
 *  - a P&L report's progress counts runs A, B and every pass while it runs;
 *  - the reasons for trades not valued and the snapshot warnings are plain
 *    sentences from the structured cause (the engine's own text for an engine
 *    refusal); codes only with "Show technical details";
 *  - the default As-Of is the backend's default date, and the data bar names
 *    the loaded feeds;
 *  - the inflation swap page asks for and shows the cash flows of both legs,
 *    with no inflation-leg BPS for a zero-coupon swap.
 *
 * Screenshots go to E2E_SHOTS (default test-results/).
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { apiGet, capturePricing } from '../lib/api'
import { PORTAL_URL } from '../lib/stack'

const SHOTS = process.env.E2E_SHOTS || 'test-results'
const BOOK = 'Example · Rates desk'
const TECHNICAL_KEY = 'quantra.ui.showTechnicalDetails'

interface Named { id: string; name: string; as_of?: string; status?: string }

async function findBook(request: APIRequestContext): Promise<Named | undefined> {
  const books = (await apiGet(request, '/v1/books?limit=200')) as { items: Named[] }
  return books.items.find((b) => b.name === BOOK)
}

async function snapshots(request: APIRequestContext): Promise<Named[]> {
  const s = (await apiGet(request, '/v1/market-snapshots?limit=200')) as { items: Named[] }
  return s.items.filter((x) => x.status === undefined || x.status === 'frozen')
}

async function post<T>(request: APIRequestContext, path: string, data: unknown): Promise<T> {
  const res = await request.post(`${PORTAL_URL}${path}`, { data })
  expect(res.ok(), `POST ${path} -> ${res.status()} ${(await res.text()).slice(0, 300)}`).toBe(true)
  return (await res.json()) as T
}

/** Open a page and wait for the app shell (run pages have a second <header>). */
async function gotoReady(page: Page, path: string) {
  await page.goto(path)
  await expect(page.getByRole('banner')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('Loading...', { exact: true })).toHaveCount(0, { timeout: 20_000 })
}

async function setTechnical(page: Page, on: boolean) {
  await page.evaluate(([k, v]) => window.localStorage.setItem(k, v), [TECHNICAL_KEY, on ? 'true' : 'false'])
}

test.describe('run progress and refusal causes', () => {
  test('sensitivity run: the bar counts base and scenarios', async ({ page, request }) => {
    const book = await findBook(request)
    const snap = (await snapshots(request)).sort((a, b) => ((a.as_of ?? '') < (b.as_of ?? '') ? 1 : -1))[0]
    test.skip(!book || !snap, 'no example books or snapshot')
    const run = await post<{ id: string }>(request, '/v1/runs', {
      kind: 'sensitivity',
      book_id: book!.id,
      market_snapshot_id: snap.id,
      sensitivity: { bump_bp: 1, mode: 'per_quote' },
      config: { allow_partial: true },
    })
    await gotoReady(page, `/portfolio/runs/${run.id}`)
    const bar = page.getByTestId('run-progress').first()
    await expect
      .poll(async () => ((await apiGet(request, `/v1/runs/${run.id}`)) as { status: string }).status, { timeout: 120_000 })
      .toBe('done')
    const api = (await apiGet(request, `/v1/runs/${run.id}`)) as { progress: { total: number; scenarios: number; overall_total: number; overall_done: number } }
    expect(api.progress.overall_total).toBeGreaterThan(api.progress.total)
    await expect(bar).toHaveAttribute('data-total', String(api.progress.overall_total), { timeout: 30_000 })
    await expect(bar).toHaveAttribute('data-done', String(api.progress.overall_done))
    await expect(bar).toContainText(
      `${api.progress.overall_total.toLocaleString('en-US')} of ${api.progress.overall_total.toLocaleString('en-US')} valuations (${api.progress.total.toLocaleString('en-US')} trades × ${api.progress.scenarios + 1}`,
    )
    await page.screenshot({ path: `${SHOTS}/1b-sensitivity-run-progress.png` })
  })

  test('P&L report: the bar counts runs A, B and every pass while it runs', async ({ page, request }) => {
    const book = await findBook(request)
    const snaps = (await snapshots(request)).sort((a, b) => ((a.as_of ?? '') < (b.as_of ?? '') ? -1 : 1))
    test.skip(!book || snaps.length < 2, 'need two snapshots of the example books')
    const report = await post<{ id: string }>(request, '/v1/pnl-reports', {
      book_id: book!.id,
      snapshot_a_id: snaps[0].id,
      snapshot_b_id: snaps[snaps.length - 1].id,
      explain_by_factor: true,
      allow_partial: true,
    })
    await gotoReady(page, `/portfolio/pnl/${report.id}`)
    // While it runs: the bar's total is the report's overall total (A + B + passes).
    const bar = page.getByTestId('pnl-progress')
    let seen = false
    await expect
      .poll(
        async () => {
          if (await bar.count()) {
            const total = Number(await bar.getAttribute('data-total'))
            const stage = await bar.getAttribute('data-stage')
            if (stage === 'roll' && total > 0) {
              const api = (await apiGet(request, `/v1/pnl-reports/${report.id}`)) as { progress: { overall_total: number; roll: { total: number } } }
              if (api.progress.overall_total === total) {
                expect(total).toBeGreaterThan(api.progress.roll.total)
                await expect(page.getByTestId('pnl-progress-overall')).toContainText(`of ${total.toLocaleString('en-US')} valuations`)
                await page.screenshot({ path: `${SHOTS}/1b-pnl-report-progress.png` })
                seen = true
              }
            }
          }
          const status = ((await apiGet(request, `/v1/pnl-reports/${report.id}`)) as { status: string }).status
          return seen || status === 'done' || status === 'failed'
        },
        { timeout: 180_000, intervals: [150] },
      )
      .toBe(true)
    expect(seen, 'the running report showed its overall progress').toBe(true)
    await expect(page.getByTestId('pnl-kpis')).toBeVisible({ timeout: 180_000 })
  })

  test('trades not valued and snapshot warnings in plain words; codes only with technical details', async ({ page, request }) => {
    const book = await findBook(request)
    const old = (await snapshots(request)).find((s) => s.name === 'Example · EOD 2025-01-15')
    test.skip(!book || !old, 'no example books or the 2025-01-15 example snapshot')
    const run = await post<{ id: string }>(request, '/v1/runs', { kind: 'valuation', book_id: book!.id, market_snapshot_id: old!.id, config: { allow_partial: true } })
    await expect
      .poll(async () => ((await apiGet(request, `/v1/runs/${run.id}`)) as { status: string }).status, { timeout: 120_000 })
      .toBe('done')
    const summary = (await apiGet(request, `/v1/runs/${run.id}/summary`)) as {
      errors: Array<{ code: string; cause?: { type: string; engine_message?: string | null; object_name?: string | null } | null }>
    }
    const detail = (await apiGet(request, `/v1/runs/${run.id}`)) as { snapshot_warnings?: Array<{ name?: string | null; date: string }> }
    test.skip(summary.errors.length === 0 && !(detail.snapshot_warnings ?? []).length, 'nothing refused and no warning on this install')

    await gotoReady(page, '/')
    await setTechnical(page, false)
    await gotoReady(page, `/portfolio/runs/${run.id}`)
    if ((detail.snapshot_warnings ?? []).length) {
      const warnings = page.getByTestId('run-snapshot-warnings')
      await expect(warnings).toContainText('dated after its own date')
      const w = detail.snapshot_warnings![0]
      await expect(warnings.getByTestId('run-snapshot-warning').first()).toContainText(`is dated ${w.date}`)
      await expect(warnings).not.toContainText('snapshot_item_after_as_of')
    }
    if (summary.errors.length) {
      await page.getByTestId('run-tab-errors').click()
      const reason = page.getByTestId('error-reason').first()
      const cause = summary.errors[0].cause
      if (cause?.type === 'engine_refused' && cause.engine_message) await expect(reason).toContainText(`“${cause.engine_message}”`)
      else if (cause?.object_name) await expect(reason).toContainText(cause.object_name)
      await expect(page.getByTestId('error-code')).toHaveCount(0)
      await expect(reason).not.toContainText(summary.errors[0].code)
      await page.screenshot({ path: `${SHOTS}/4b-reasons-plain.png`, fullPage: true })

      await setTechnical(page, true)
      await page.reload()
      await page.getByTestId('run-tab-errors').click()
      await expect(page.getByTestId('error-code').first()).toContainText(summary.errors[0].code)
      await setTechnical(page, false)
    }
  })
})

test.describe('default As-Of and data bar', () => {
  test('the header As-Of is the backend default date; the bar names the loaded feeds', async ({ page, request }) => {
    const info = (await apiGet(request, '/v1/market-data/default-as-of')) as { as_of: string | null; market_data_date: string | null }
    test.skip(!info.as_of, 'the backend has no default date')
    await gotoReady(page, '/')
    await page.evaluate(() => window.localStorage.clear())
    await page.reload()
    await expect(page.locator('#global-as-of')).toHaveValue(info.as_of!, { timeout: 20_000 })
    const bar = page.getByTestId('self-hosted-banner')
    if (info.market_data_date) await expect(bar).toContainText(`Public market data loaded up to ${info.market_data_date}`)
    await expect(bar).not.toContainText('No public market data loaded yet')
    await page.screenshot({ path: `${SHOTS}/7-default-as-of-and-bar.png` })
  })
})

test.describe('inflation swap cash flows', () => {
  test('"Return the cash flows" asks for them and both legs show; no zero-coupon inflation BPS', async ({ page, request }) => {
    const rows = (await apiGet(request, '/v1/swaps/inflation?limit=50&q=example-inflation-swap')) as { items: Array<{ name: string }> }
    test.skip(!rows.items.some((r) => r.name === 'example-inflation-swap'), 'install seeded without the examples')
    const info = (await apiGet(request, '/v1/market-data/default-as-of')) as { as_of: string | null }
    await gotoReady(page, '/products/inflation-swaps/example-inflation-swap')
    await expect(page.getByTestId('entity-status')).toHaveText(/^Saved/, { timeout: 20_000 })
    if (info.as_of) await expect(page.locator('#global-as-of')).toHaveValue(info.as_of)
    const box = page.locator('#includeInflationFlows')
    if (!(await box.isChecked())) await box.check()
    const exchange = capturePricing(page, '/v1/price/swaps/inflation')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const ex = await exchange
    expect(ex.status, JSON.stringify(ex.responseBody).slice(0, 300)).toBe(200)
    expect(ex.requestBody.include_flows).toBe(true)
    const result = ex.responseBody.result as { fixed_leg_flows?: unknown[]; inflation_leg_flows?: unknown[] }
    expect(result.fixed_leg_flows?.length ?? 0).toBeGreaterThan(0)
    expect(result.inflation_leg_flows?.length ?? 0).toBeGreaterThan(0)
    const card = page.getByTestId('flows-card')
    await expect(card).toBeVisible()
    await expect(card.locator('tbody tr')).toHaveCount(result.fixed_leg_flows!.length)
    await page.getByTestId('flows-tab-2').click()
    await expect(card.locator('tbody tr')).toHaveCount(result.inflation_leg_flows!.length)
    // A zero-coupon inflation leg has no coupon rate: no "Rate (%)" column of zeros.
    await expect(card.getByText('Rate (%)')).toHaveCount(0)
    await expect(page.getByTestId('pricing-results')).not.toContainText('Inflation leg BPS')
    await page.screenshot({ path: `${SHOTS}/8-inflation-flows.png`, fullPage: true })
  })
})

test.describe('pricing date check', () => {
  test('a tenor-based curve dated after the As-Of is warned about before pricing', async ({ page, request }) => {
    const rows = (await apiGet(request, '/v1/swaps/ir?limit=50&q=example-ir-swap')) as { items: Array<{ name: string }> }
    test.skip(!rows.items.some((r) => r.name === 'example-ir-swap'), 'install seeded without the examples')
    await gotoReady(page, '/')
    await page.evaluate(() => window.localStorage.clear())
    await gotoReady(page, '/products/ir-swap/example-ir-swap')
    await expect(page.getByTestId('entity-status')).toHaveText(/^Saved/, { timeout: 20_000 })
    await page.locator('#global-as-of').fill('2025-01-15')
    await page.locator('#global-as-of').blur()
    const warning = page.getByTestId('pricing-date-warning')
    await expect(warning).toContainText('dated after the As-Of 2025-01-15', { timeout: 20_000 })
    await expect(page.getByRole('button', { name: 'Price', exact: true })).toBeEnabled()
    await page.screenshot({ path: `${SHOTS}/9-pricing-date-warning.png`, fullPage: true })
    await page.evaluate(() => window.localStorage.clear())
  })
})
