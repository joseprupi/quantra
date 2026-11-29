/**
 * An index that reads its fixings from a market-data series
 * (`body.fixings_source`) prices the same from the form (inline) and by id:
 *
 *  - an index created by API: the example Euribor 6M conventions + the
 *    synthetic Euribor 6M series, no manual fixings;
 *  - a SEASONED FRN on it (started two months before the curve date, so its
 *    current coupon needs a past fixing): Price on the form → 200, the
 *    request's index carries the source and the backend resolved the series;
 *  - Save → reload → Price by id: the same NPV.
 *
 * Before the fix the form dropped the source (the page refused a seasoned FRN
 * "missing fixings", or the backend answered missing_required_fixing).
 * Skips on an install seeded without the examples.
 */
import { test, expect, type APIRequestContext } from '@playwright/test'
import { autoAcceptDialogs, fieldFor, gotoReady, selectByTextContains } from '../lib/ui'
import { clickSave, expectSaved, saveAs } from '../lib/entity'
import { apiGet, apiPost, capturePricing, waitForRealData } from '../lib/api'
import { PORTAL_URL, uniq } from '../lib/stack'

const SERIES = 'EUR.RATES.SYN.EURIBOR6M.1D.RATE'
const EXAMPLE = '/products/floating-rate-bond/example-floating-bond'

interface IndexRow {
  id: string
  name: string
  kind: string
  currency: string | null
  calendar: string | null
  day_counter: string | null
  body: Record<string, unknown>
}

function shiftMonths(iso: string, months: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() + months)
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

async function examplesSeeded(request: APIRequestContext): Promise<boolean> {
  const rows = (await apiGet(request, '/v1/bonds/floating?limit=50&q=example-floating-bond')) as { items: Array<{ name: string }> }
  return rows.items.some(r => r.name === 'example-floating-bond')
}

test('a seasoned FRN on an index with a fixings source: form price == price by id', async ({ page, request }) => {
  test.setTimeout(240_000)
  autoAcceptDialogs(page)
  await waitForRealData(request)
  test.skip(!(await examplesSeeded(request)), 'install seeded without the examples')

  const series = await request.get(`${PORTAL_URL}/v1/market-data/series/${SERIES}`)
  test.skip(!series.ok(), `no series ${SERIES}`)
  const curves = (await apiGet(request, `/v1/curves?limit=50&q=${encodeURIComponent('Example · EUR Euribor 6M forward')}`)) as { items: Array<{ name: string; reference_date: string }> }
  const asOf = curves.items.find(c => c.name === 'Example · EUR Euribor 6M forward')!.reference_date

  // The index: the example's conventions, fixings from the series only.
  const indices = (await apiGet(request, '/v1/indices?limit=200&q=EURIBOR_6M')) as { items: IndexRow[] }
  const example = indices.items.find(i => i.name === 'EURIBOR_6M')!
  const id = uniq('E2E_EUR6M_SRC').toUpperCase().replace(/-/g, '_')
  // Its own id AND family name: the engine keeps fixings by family name, so a
  // copy named "Euribor" would hand its series fixings to the example index.
  const body = { ...example.body, local_id: id, source_name: id, fixings: [], fixings_source: { kind: 'series', quote_id: SERIES } }
  delete (body as Record<string, unknown>).description
  const created = await apiPost(request, '/v1/indices', {
    name: id, kind: example.kind, currency: example.currency, calendar: example.calendar, day_counter: example.day_counter, body,
  })
  expect(created.status, JSON.stringify(created.json).slice(0, 300)).toBe(201)
  const indexRowId = String(created.json.id)

  let tradeUrl = ''
  try {
    await gotoReady(page, EXAMPLE)
    await expectSaved(page)
    await saveAs(page, uniq('e2e FRN series fixings'))
    await expect(page).not.toHaveURL(/example-floating-bond$/)
    tradeUrl = page.url()

    await selectByTextContains(fieldFor(page, 'Floating index'), id)
    const start = shiftMonths(asOf, -2)
    await fieldFor(page, 'Issue date').fill(start)
    await fieldFor(page, 'Start date').fill(start)
    await fieldFor(page, 'Maturity date').fill(shiftMonths(asOf, 36))

    // Form (inline): the index rides with its source, the backend reads the series.
    let exchange = capturePricing(page, '/v1/price/bonds/floating')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const form = await exchange
    expect(form.status, JSON.stringify(form.responseBody).slice(0, 400)).toBe(200)
    const sentIndex = form.requestBody.index as { body?: Record<string, unknown> } | undefined
    expect(sentIndex?.body?.fixings_source, 'the inline index carries its fixings source').toEqual({ kind: 'series', quote_id: SERIES })
    const formResolved = ((form.responseBody.assembled_request as Record<string, any>)?.index?.body?.fixings_resolved) as { points?: number } | undefined
    expect(formResolved?.points ?? 0, 'the backend resolved the series on the form price').toBeGreaterThan(0)
    const formNpv = (form.responseBody.result as { npv: number }).npv

    // Save, reload, price by id.
    await clickSave(page)
    await expectSaved(page)
    await page.reload()
    await expect(fieldFor(page, 'Start date')).toHaveValue(start, { timeout: 20_000 })
    exchange = capturePricing(page, '/v1/price/bonds/floating')
    await page.getByRole('button', { name: 'Price', exact: true }).click()
    const byId = await exchange
    expect(byId.status).toBe(200)
    expect(Object.keys(byId.requestBody).some(k => k.endsWith('_id')), 'the saved trade prices by id').toBe(true)
    expect((byId.responseBody.result as { npv: number }).npv).toBeCloseTo(formNpv, 6)
  } finally {
    if (tradeUrl) {
      const rows = (await apiGet(request, '/v1/bonds/floating?limit=200&q=e2e%20FRN%20series%20fixings&include_graph_rows=true')) as { items: Array<{ id: string }> }
      for (const r of rows.items) await request.delete(`${PORTAL_URL}/v1/bonds/floating/${r.id}`)
    }
    await request.delete(`${PORTAL_URL}/v1/indices/${indexRowId}`)
  }
})
