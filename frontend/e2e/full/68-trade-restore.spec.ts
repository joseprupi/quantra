/**
 * Restore from the page of a deleted trade. A deleted trade keeps its
 * address: opening it shows the trade as deleted (not "not found") with
 * Restore as a button and in the ⋯ menu; Restore opens the trade again in
 * place. Checked on the seven products of the trade page frame and on
 * commodity swaps (the frame on the entity editor), from their seeded
 * examples (QUANTRA_SEED_EXAMPLES=1). The examples themselves are not
 * changed: each journey works on a "Save as" copy.
 */
import { test, expect, type Page, type APIRequestContext } from '@playwright/test'
import { gotoReady } from '../lib/ui'
import { deleteFromEditor, expectSaved, saveAs } from '../lib/entity'
import { apiGet } from '../lib/api'

interface Product {
  label: string
  list: string
  example: string
}

const PRODUCTS: Product[] = [
  { label: 'IR swap', list: '/products/ir-swap', example: 'example-ir-swap' },
  { label: 'swaption', list: '/products/swaption', example: 'example-swaption' },
  { label: 'inflation swap', list: '/products/inflation-swaps', example: 'example-inflation-swap' },
  { label: 'CDS', list: '/products/cds', example: 'example-cds' },
  { label: 'equity option', list: '/products/equity-options', example: 'example-equity-option' },
  { label: 'fixed bond', list: '/products/fixed-rate-bond', example: 'example-fixed-bond' },
  { label: 'FRN', list: '/products/floating-rate-bond', example: 'example-floating-bond' },
]

async function examplesSeeded(request: APIRequestContext): Promise<boolean> {
  const rows = (await apiGet(request, '/v1/swaps/ir?limit=50&q=example-ir-swap')) as { items: Array<{ name: string }> }
  return rows.items.some(r => r.name === 'example-ir-swap')
}

const pathOf = (url: string) => url.replace(/^https?:\/\/[^/]+/, '')

/** Open the deleted trade's address: it says deleted, with its name. */
async function expectDeletedPage(page: Page, url: string, name: string) {
  await gotoReady(page, url)
  await expect(page.getByTestId('entity-deleted-state')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('entity-title')).toHaveText(name)
  await expect(page.getByTestId('entity-status')).toHaveText('Deleted')
  await expect(page.getByTestId('entity-deleted-notice')).toContainText('was deleted')
  await expect(page.getByTestId('not-found')).toHaveCount(0)
}

test.describe('restore from the page of a deleted trade', () => {
  for (const p of PRODUCTS) {
    test(`${p.label}: deleted trade page offers Restore in the menu and restores in place`, async ({ page, request }) => {
      test.skip(!(await examplesSeeded(request)), 'install seeded without the examples')
      test.setTimeout(120_000)
      await gotoReady(page, `${p.list}/${p.example}`)
      await expectSaved(page)
      const name = `e2e restore ${p.label} ${Date.now()}`
      await saveAs(page, name)
      const url = pathOf(page.url())

      await deleteFromEditor(page, new RegExp(`${p.list}$`))
      await expectDeletedPage(page, url, name)

      await page.getByTestId('entity-menu').click()
      await page.getByTestId('entity-menu-restore').click()
      await expectSaved(page)
      await expect(page.getByTestId('entity-title')).toHaveText(name)
      expect(pathOf(page.url())).toBe(url)

      // Restored for good: the list shows it, a reload opens it.
      await page.reload()
      await expectSaved(page)
      await gotoReady(page, p.list)
      await expect(page.getByRole('link', { name, exact: true })).toBeVisible({ timeout: 20_000 })
    })
  }

  test('commodity swap: deleted swap page restores with the Restore button', async ({ page, request }) => {
    const rows = (await apiGet(request, '/v1/commodity-swaps?limit=1')) as { items: Array<{ id: string }> }
    test.skip(rows.items.length === 0, 'no commodity swap to copy')
    test.setTimeout(120_000)
    await gotoReady(page, `/products/commodity-swaps/${rows.items[0].id}`)
    await expectSaved(page)
    const name = `e2e restore commodity swap ${Date.now()}`
    await saveAs(page, name)
    const url = pathOf(page.url())

    await deleteFromEditor(page, /\/products\/commodity-swaps$/)
    await expectDeletedPage(page, url, name)

    await page.getByTestId('entity-restore').click()
    await expectSaved(page)
    await expect(page.getByTestId('entity-title')).toHaveText(name)
    await page.reload()
    await expectSaved(page)
  })

  test('an address that never held a trade is still "not found"', async ({ page }) => {
    await gotoReady(page, '/products/ir-swap/no-such-trade')
    await expect(page.getByTestId('not-found')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('entity-deleted-state')).toHaveCount(0)
  })
})
