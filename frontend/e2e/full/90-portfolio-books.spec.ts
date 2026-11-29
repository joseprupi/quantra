/**
 * Portfolio → Books (synthetic data only):
 *   - the Portfolio menu: Books, with Runs and Risk greyed out for the next phase;
 *   - the seeded tree (`Example · Rates desk` → `Example · EUR` holding the 7 example
 *     trades), skipped on an install seeded without the examples;
 *   - a book and a sub-book created in the UI, trades added from the pick dialog,
 *     a quantity edited inline, a position removed, the parent deleted with its
 *     contents (cascade) and restored.
 * Everything a test creates is deleted again (soft: it stays in Recently deleted).
 */
import { test, expect, type APIRequestContext } from '@playwright/test'
import { autoAcceptDialogs, gotoReady } from '../lib/ui'
import { clickSave, editorMenu } from '../lib/entity'
import { apiGet } from '../lib/api'
import { PORTAL_URL, uniq } from '../lib/stack'

interface Book {
  id: string
  name: string
  parent_book_id?: string | null
  position_count?: number | null
}

async function listBooks(request: APIRequestContext): Promise<Book[]> {
  const body = (await apiGet(request, '/v1/books?limit=1000')) as { items: Book[] }
  return body.items
}

async function bookPositions(request: APIRequestContext, id: string) {
  return ((await apiGet(request, `/v1/books/${id}/positions?limit=500`)) as { items: Array<{ id: string; trade_id: string; product_kind: string; quantity: number }> }).items
}

test.beforeEach(async ({ page }) => {
  autoAcceptDialogs(page)
})

test.describe('Books', () => {
  test('the Portfolio menu leads to Books, Runs and P&L; Risk is for the next phase', async ({ page }) => {
    await gotoReady(page, '/')
    const nav = page.locator('header')
    await nav.getByRole('button', { name: 'Portfolio', exact: true }).click()
    await expect(nav.getByRole('link', { name: 'Runs', exact: true })).toHaveAttribute('href', '/portfolio/runs')
    await expect(nav.getByRole('link', { name: 'P&L', exact: true })).toHaveAttribute('href', '/portfolio/pnl')
    await expect(nav.getByTestId('nav-disabled')).toHaveText(['Risk (next phase)'])
    await nav.getByRole('link', { name: 'Books', exact: true }).click()
    await expect(page).toHaveURL(/\/portfolio\/books$/)
    await expect(page.getByRole('heading', { name: 'Books', level: 1 })).toBeVisible()
  })

  test('the seeded example tree', async ({ page, request }) => {
    const books = await listBooks(request)
    const desk = books.find((b) => b.name === 'Example · Rates desk')
    test.skip(!desk, 'install seeded without the demo examples')
    const eur = books.find((b) => b.name === 'Example · EUR' && b.parent_book_id === desk!.id)
    expect(eur, 'Example · EUR under the rates desk').toBeTruthy()
    expect(await bookPositions(request, eur!.id)).toHaveLength(7)

    await gotoReady(page, '/portfolio/books')
    const deskRow = page.locator('[data-testid="book-row"][data-book-name="Example · Rates desk"]')
    await expect(deskRow.getByTestId('book-total-positions')).toHaveText(/^[\d,]+$/)
    const eurRow = page.locator('[data-testid="book-row"][data-book-name="Example · EUR"]')
    await expect(eurRow.getByTestId('book-positions')).toHaveText('7')
    await deskRow.getByTestId('book-toggle').click()
    await expect(eurRow).toHaveCount(0)
    await deskRow.getByTestId('book-toggle').click()
    await eurRow.getByRole('link', { name: 'Example · EUR', exact: true }).click()
    await expect(page.getByTestId('position-row')).toHaveCount(7)
    // Every example position names its trade with a link to the trade's page.
    await expect(page.getByTestId('position-trade').getByRole('link')).toHaveCount(7)
  })

  test('create a book and a sub-book, add trades, edit, remove, delete with contents, restore', async ({ page, request }) => {
    const deskName = uniq('e2e desk')
    const bookName = uniq('e2e book')

    // A top-level book.
    await gotoReady(page, '/portfolio/books/new')
    await page.getByPlaceholder('Name, e.g. Rates desk').fill(deskName)
    await page.getByTestId('book-currency').selectOption('USD')
    await clickSave(page)
    await expect(page).toHaveURL(/\/portfolio\/books\/[0-9a-f-]{8,}/)
    const deskId = page.url().split('/').pop()!

    // A sub-book from the tree's row menu.
    await gotoReady(page, '/portfolio/books')
    await page.getByRole('button', { name: `Actions for ${deskName}`, exact: true }).click()
    await page.getByRole('menuitem', { name: 'New sub-book' }).click()
    await expect(page.getByTestId('book-parent')).toHaveValue(deskId)
    await page.getByPlaceholder('Name, e.g. Rates desk').fill(bookName)
    await clickSave(page)
    const bookId = page.url().split('/').pop()!

    // Add two trades from the pick dialog (any saved trades: the stack seeds some).
    await page.getByTestId('positions-add').click()
    const dialog = page.getByTestId('pick-trades-dialog')
    const picks = dialog.getByTestId('pick-trade')
    await expect(picks.first()).toBeVisible({ timeout: 30_000 })
    test.skip((await picks.count()) < 2, 'needs two saved trades')
    const firstPicked = (await picks.nth(0).getAttribute('data-trade-name')) ?? ''
    await picks.nth(0).check()
    await picks.nth(1).check()
    await dialog.getByLabel('Quantity for each').fill('-1')
    await dialog.getByTestId('pick-trades-add').click()
    await expect(page.getByTestId('position-row')).toHaveCount(2)
    let held = await bookPositions(request, bookId)
    expect(held.map((p) => p.quantity)).toEqual([-1, -1])

    // The same trade cannot be picked twice: the search leaves out the trades the book holds.
    await page.getByTestId('positions-add').click()
    await dialog.getByTestId('pick-trades-search').fill(firstPicked)
    await expect(dialog.getByTestId('pick-trades-count')).not.toContainText('searching', { timeout: 10_000 })
    await expect(dialog.locator(`[data-testid="pick-trade"][data-trade-name="${firstPicked}"]`)).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Cancel' }).click()

    // Inline quantity edit.
    const qty = page.getByTestId('position-quantity').first()
    await qty.fill('2.5')
    await qty.press('Enter')
    await expect.poll(async () => (await bookPositions(request, bookId)).map((p) => p.quantity).sort()).toEqual([-1, 2.5])

    // Remove one position.
    await page.getByTestId('position-row').nth(1).getByRole('checkbox').check()
    await page.getByTestId('positions-remove').click()
    await page.getByTestId('confirm-dialog-confirm').click()
    await expect(page.getByTestId('position-row')).toHaveCount(1)
    held = await bookPositions(request, bookId)
    expect(held).toHaveLength(1)

    // The desk is not empty: delete only with its contents.
    await gotoReady(page, '/portfolio/books')
    const deskRow = page.locator(`[data-testid="book-row"][data-book-name="${deskName}"]`)
    await expect(deskRow.getByTestId('book-total-positions')).toHaveText('1')
    await page.getByRole('button', { name: `Actions for ${deskName}`, exact: true }).click()
    await page.getByTestId('book-row-delete').click()
    await expect(page.getByTestId('book-delete-confirm')).toBeDisabled()
    await page.getByTestId('book-delete-cascade').check()
    await page.getByTestId('book-delete-confirm').click()
    await expect(page.getByTestId('deleted-notice')).toContainText(`Deleted “${deskName}”.`)
    await expect(deskRow).toHaveCount(0)
    expect((await listBooks(request)).some((b) => b.id === bookId)).toBe(false)

    // Restore brings the desk back.
    await page.getByTestId('deleted-notice').getByRole('button', { name: 'Restore' }).click()
    await expect(page.getByTestId('restored-notice')).toContainText(`Restored “${deskName}”.`)
    await expect(deskRow).toHaveCount(1)

    // Clean up through the editor's Delete… (cascade again if the API restored the contents).
    await gotoReady(page, `/portfolio/books/${deskId}`)
    await editorMenu(page, 'book-delete')
    const cascade = page.getByTestId('book-delete-cascade')
    if (await cascade.count()) await cascade.check()
    await page.getByTestId('book-delete-confirm').click()
    await expect(page).toHaveURL(/\/portfolio\/books$/)
    const res = await request.get(`${PORTAL_URL}/v1/books/${deskId}`)
    expect(res.status()).toBe(404)
  })
})
