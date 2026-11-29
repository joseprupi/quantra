/**
 * Large lists (opt-in seed `QUANTRA_SEED_DEMO_BOOKS=large`, ~28,500 synthetic
 * trades; skipped on an install without it):
 *   - every product list paints one page fast without loading the table
 *     (< 2 s to interactive, < 150 MB JS heap on the 23k-swap list);
 *   - search, currency / maturity / book filters, sort and paging run on the
 *     server and live in the URL;
 *   - a trade opens from the list;
 *   - the pick-trades dialog searches every table and adds positions to a
 *     book this test creates (deleted again at the end).
 */
import { test, expect, type APIRequestContext } from '@playwright/test'
import { autoAcceptDialogs, gotoReady } from '../lib/ui'
import { apiGet, apiPost } from '../lib/api'
import { PORTAL_URL, uniq } from '../lib/stack'

interface Book {
  id: string
  name: string
  parent_book_id?: string | null
}
interface Page {
  items: Array<Record<string, unknown>>
  page: { total?: number | null; has_more?: boolean }
}

const LARGE_MIN = 20_000

async function swapTotal(request: APIRequestContext, query = ''): Promise<number> {
  const body = (await apiGet(request, `/v1/swaps/ir?limit=1&fields=summary${query}`)) as Page
  return body.page.total ?? 0
}

async function books(request: APIRequestContext): Promise<Book[]> {
  return ((await apiGet(request, '/v1/books?limit=1000')) as { items: Book[] }).items
}

test.beforeEach(async ({ page, request }) => {
  autoAcceptDialogs(page)
  test.skip((await swapTotal(request)) < LARGE_MIN, 'install seeded without the large demo books')
})

test.describe('Large lists', () => {
  test('every product list paints one page quickly and holds little memory', async ({ page, request }) => {
    const total = await swapTotal(request)
    const listCalls: string[] = []
    page.on('request', (r) => {
      if (/\/v1\/swaps\/ir\?/.test(r.url()) && !r.url().includes('deleted=')) listCalls.push(r.url())
    })
    const t0 = Date.now()
    await page.goto('/products/ir-swap')
    await expect(page.getByTestId('entity-list-row')).toHaveCount(50, { timeout: 10_000 })
    await expect(page.getByTestId('entity-list-count')).toHaveText(new RegExp(`^${total.toLocaleString('en-US')}\\+? IR swaps`))
    const interactiveMs = Date.now() - t0
    const heapMb = await page.evaluate(() => {
      const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
      return m ? m.usedJSHeapSize / 1048576 : 0
    })
    test.info().annotations.push({ type: 'measure', description: `ir-swap list: ${interactiveMs} ms to interactive, ${heapMb.toFixed(1)} MB heap, ${total} swaps` })
    expect(interactiveMs).toBeLessThan(2_000)
    expect(heapMb).toBeLessThan(150)
    // One page, never the table.
    expect(listCalls).toHaveLength(1)
    expect(listCalls[0]).toContain('fields=summary')

    for (const path of ['/products/swaption', '/products/fixed-rate-bond', '/products/floating-rate-bond', '/products/cds', '/products/equity-options', '/products/inflation-swaps', '/products/commodity-swaps']) {
      const t = Date.now()
      await page.goto(path)
      await expect(page.getByTestId('entity-list-row').first()).toBeVisible({ timeout: 10_000 })
      expect(Date.now() - t, path).toBeLessThan(2_000)
    }
  })

  test('search, filters, sort and paging run on the server and live in the URL', async ({ page, request }) => {
    await gotoReady(page, '/products/ir-swap')
    await expect(page.getByTestId('entity-list-row')).toHaveCount(50)

    // Search by trade ref prefix.
    const sample = ((await apiGet(request, '/v1/swaps/ir?limit=1&fields=summary&sort=trade_ref')) as Page).items[0]
    const ref = String(sample.trade_ref ?? sample.display_name)
    const prefix = ref.slice(0, ref.length - 2)
    await page.getByTestId('entity-list-search').fill(prefix)
    await expect(page).toHaveURL(new RegExp(`q=${encodeURIComponent(prefix).replace(/%20/g, '\\+')}`))
    const expected = await swapTotal(request, `&q=${encodeURIComponent(prefix)}`)
    await expect(page.getByTestId('entity-list-count')).toHaveText(`${expected.toLocaleString('en-US')} ${expected === 1 ? 'IR swap' : 'IR swaps'} match`)
    await page.getByTestId('filter-clear').click()

    // Currency + maturity range, sorted by maturity.
    await page.getByTestId('filter-currency').selectOption('USD')
    await page.getByTestId('filter-maturity-from').fill('2030-01-01')
    await page.getByTestId('filter-maturity-to').fill('2035-12-31')
    await page.getByTestId('sort-maturity').click()
    await expect(page).toHaveURL(/ccy=USD/)
    await expect(page).toHaveURL(/sort=maturity/)
    const filtered = await swapTotal(request, '&currency=USD&maturity_from=2030-01-01&maturity_to=2035-12-31')
    await expect(page.getByTestId('entity-list-count')).toHaveText(`${filtered.toLocaleString('en-US')} IR swaps match`)
    const rows = page.getByTestId('entity-list-row')
    const ccys = await rows.locator('td:nth-child(5)').allInnerTexts()
    expect(new Set(ccys)).toEqual(new Set(['USD']))
    const mats = await rows.locator('td:nth-child(8)').allInnerTexts()
    expect(mats.every((m) => m >= '2030-01-01' && m <= '2035-12-31')).toBe(true)
    expect([...mats].sort()).toEqual(mats)

    // Paging: next, last, and back (the URL restores the state).
    await page.getByTestId('paged-list-next').click()
    await expect(page.getByTestId('paged-list-range')).toHaveText(new RegExp(`^51–100 of ${filtered.toLocaleString('en-US')}`))
    await page.getByTestId('paged-list-last').click()
    await expect(page.getByTestId('paged-list-next')).toBeDisabled()
    await page.goBack()
    await expect(page.getByTestId('paged-list-range')).toHaveText(/^51–100/)
    await page.reload()
    await expect(page.getByTestId('paged-list-range')).toHaveText(/^51–100/)
    await expect(page.getByTestId('filter-currency')).toHaveValue('USD')

    // Book filter: the seeded EUR swaps book.
    const eur = (await books(request)).find((b) => b.name === 'EUR swaps' || b.name.endsWith('· EUR swaps'))
    if (eur) {
      await page.getByTestId('filter-clear').click()
      await page.getByTestId('filter-book').selectOption(eur.id)
      const inBook = await swapTotal(request, `&book_id=${eur.id}`)
      await expect(page.getByTestId('entity-list-count')).toHaveText(`${inBook.toLocaleString('en-US')} IR swaps match`)
    }
  })

  test('a trade opens from the list', async ({ page }) => {
    await gotoReady(page, '/products/ir-swap?sort=trade_ref')
    const first = page.getByTestId('entity-list-row').first()
    const name = (await first.locator('td').first().innerText()).trim()
    await first.locator('td').first().getByRole('link').click()
    await expect(page).toHaveURL(/\/products\/ir-swap\/[^/?]+/)
    await expect(page.getByText(name).first()).toBeVisible({ timeout: 15_000 })
  })

  test('the pick-trades dialog searches every table and adds positions', async ({ page, request }) => {
    const name = uniq('e2e-large-pick')
    const made = await apiPost(request, '/v1/books', { name, currency: 'EUR' })
    expect(made.status).toBeLessThan(300)
    const bookId = String(made.json.id)
    try {
      const sample = ((await apiGet(request, '/v1/trades/search?q=IRS&limit=2')) as Page).items
      test.skip(sample.length < 2, 'no IRS trades to search')
      await gotoReady(page, `/portfolio/books/${bookId}`)
      await page.getByTestId('positions-add').click()
      const dialog = page.getByTestId('pick-trades-dialog')
      for (const t of sample.slice(0, 2)) {
        await dialog.getByTestId('pick-trades-search').fill(String(t.trade_ref ?? t.display_name))
        // Wait for this search's row (the previous one stays shown while the next search runs).
        const row = dialog.locator(`[data-testid="pick-trade"][data-trade-name="${String(t.display_name)}"]`)
        await expect(row).toHaveCount(1)
        await expect(dialog.getByTestId('pick-trade')).toHaveCount(1)
        await row.check()
      }
      await expect(dialog.getByTestId('pick-trades-add')).toHaveText('Add 2 positions')
      await dialog.getByTestId('pick-trades-add').click()
      await expect(page.getByTestId('position-row')).toHaveCount(2)
      const positions = (await apiGet(request, `/v1/books/${bookId}/positions?limit=50`)) as Page
      expect(positions.page.total).toBe(2)
    } finally {
      await request.delete(`${PORTAL_URL}/v1/books/${bookId}?cascade=true`)
    }
  })
})
