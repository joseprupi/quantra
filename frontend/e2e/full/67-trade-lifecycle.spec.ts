/**
 * The trade lifecycle every product page shares, checked on all seven
 * products from their seeded examples (QUANTRA_SEED_EXAMPLES=1):
 *
 *  - Save as → edit one input by typing → Save → reload → Price: the price
 *    by id equals the price of the form (what the screen shows is what is
 *    priced), and the page wrote no curve, curve set, credit curve,
 *    surface, model or index;
 *  - History → Restore v1 → the form shows v1 and the price by id is v1's;
 *  - Duplicate → edit and save the copy → the original still prices as before;
 *  - Delete from the editor → the trade and its priced row are gone (the
 *    page never wrote a reference row) → Restore brings the trade back.
 *
 * Skips on an install seeded without the examples.
 */
import { test, expect, type Page, type APIRequestContext } from '@playwright/test'
import { gotoReady } from '../lib/ui'
import { clickSave, deleteFromEditor, expectSaved, expectUnsaved, openRow, restoreFromNotice, rowAction, saveAs } from '../lib/entity'
import { apiGet, capturePricing, waitForRealData } from '../lib/api'

interface Product {
  label: string
  list: string
  table: string
  price: string
  example: string
  field: string
  value: string
  /** Used instead of `value` when the trade already holds `value`. */
  alt: string
}

const PRODUCTS: Product[] = [
  { label: 'IR swap', list: '/products/ir-swap', table: '/v1/swaps/ir', price: '/v1/price/swap/ir', example: 'example-ir-swap', field: '#swap-rate', value: '3.1', alt: '3.3' },
  { label: 'swaption', list: '/products/swaption', table: '/v1/swaptions', price: '/v1/price/swaption', example: 'example-swaption', field: '#swaption-strike', value: '3', alt: '2.8' },
  { label: 'inflation swap', list: '/products/inflation-swaps', table: '/v1/swaps/inflation', price: '/v1/price/swaps/inflation', example: 'example-inflation-swap', field: '#infl-rate', value: '2.4', alt: '2.5' },
  { label: 'CDS', list: '/products/cds', table: '/v1/cds', price: '/v1/price/cds', example: 'example-cds', field: '#cds-spread', value: '140', alt: '120' },
  { label: 'equity option', list: '/products/equity-options', table: '/v1/equity-options', price: '/v1/price/equity-option', example: 'example-equity-option', field: '#eq-strike', value: '110', alt: '105' },
  { label: 'fixed bond', list: '/products/fixed-rate-bond', table: '/v1/bonds/fixed', price: '/v1/price/bonds/fixed', example: 'example-fixed-bond', field: '#bond-coupon', value: '6.5', alt: '6' },
  { label: 'FRN', list: '/products/floating-rate-bond', table: '/v1/bonds/floating', price: '/v1/price/bonds/floating', example: 'example-floating-bond', field: '#bond-spread', value: '65', alt: '70' },
]

const REFERENCE_TABLES = ['curves', 'curve-sets', 'credit-curves', 'vol-surfaces', 'swaption-models', 'indices']

async function typeInto(page: Page, selector: string, text: string) {
  const field = page.locator(selector)
  await field.click()
  await field.press('Control+a')
  await field.press('Backspace')
  await field.pressSequentially(text, { delay: 15 })
  await field.blur()
}

/** Click Price and return the wire request + NPV. */
async function price(page: Page, path: string): Promise<{ body: Record<string, unknown>; npv: number }> {
  const exchange = capturePricing(page, path)
  await page.getByRole('button', { name: 'Price', exact: true }).click()
  const ex = await exchange
  expect(ex.status, `${path} -> ${JSON.stringify(ex.responseBody).slice(0, 300)}`).toBe(200)
  const npv = (ex.responseBody.result as { npv: number }).npv
  return { body: ex.requestBody, npv }
}

async function save(page: Page) {
  await clickSave(page)
}

async function examplesSeeded(request: APIRequestContext): Promise<boolean> {
  // q matches the row name exactly (the example's route key), on any table size.
  const rows = (await apiGet(request, '/v1/swaps/ir?limit=50&q=example-ir-swap')) as { items: Array<{ name: string }> }
  return rows.items.some(r => r.name === 'example-ir-swap')
}

test.describe('trade lifecycle on every product', () => {
  test.beforeAll(async ({ request }) => {
    await waitForRealData(request)
  })

  for (const p of PRODUCTS) {
    test(`${p.label}: saved trade prices what the form shows; restore, duplicate, delete`, async ({ page, request }) => {
      test.skip(!(await examplesSeeded(request)), 'install seeded without the examples')
      test.setTimeout(240_000)
      // Every write the page makes to a reference table (none expected: the
      // examples use saved entities only, referenced by id).
      const referenceWrites: string[] = []
      page.on('request', r => {
        const path = new URL(r.url()).pathname
        if (r.method() !== 'GET' && REFERENCE_TABLES.some(t => path.startsWith(`/v1/${t}`))) {
          referenceWrites.push(`${r.method()} ${path}`)
        }
      })

      // Save the example as a new trade (the example itself is not changed).
      await gotoReady(page, `${p.list}/${p.example}`)
      await expectSaved(page)
      const name = `e2e ${p.label} ${Date.now()}`
      await saveAs(page, name)
      await expect(page).not.toHaveURL(new RegExp(`${p.example}$`))
      const recordUrl = page.url()
      const v1 = await price(page, p.price)
      expect(Object.keys(v1.body).some(k => k.endsWith('_id')), 'a saved trade prices by id').toBe(true)
      const v1Value = await page.locator(p.field).inputValue()
      const value = v1Value === p.value ? p.alt : p.value

      // Edit by typing, price the form, save, reload, price by id.
      await typeInto(page, p.field, value)
      await expectUnsaved(page)
      const edited = await price(page, p.price)
      await save(page)
      await page.reload()
      await expect(page.locator(p.field)).toHaveValue(value, { timeout: 20_000 })
      const byId = await price(page, p.price)
      expect(Object.keys(byId.body).some(k => k.endsWith('_id'))).toBe(true)
      expect(byId.npv).toBeCloseTo(edited.npv, 6)
      expect(referenceWrites, 'a product save writes no reference row').toEqual([])

      // Restore v1: the form and the price by id are v1's.
      await page.getByRole('button', { name: /History/ }).click()
      await page.locator('[data-testid=history-row][data-version="1"]').evaluate(e => (e as HTMLElement).click())
      await page.getByTestId('history-restore').evaluate(e => (e as HTMLElement).click())
      await expect(page.getByTestId('history-notice')).toHaveText('Restored to v1.', { timeout: 20_000 })
      await expect(page.locator(p.field)).toHaveValue(v1Value)
      const restored = await price(page, p.price)
      expect(restored.npv).toBeCloseTo(v1.npv, 6)

      // Duplicate from the list, change the copy, the original keeps its price.
      await gotoReady(page, p.list)
      await rowAction(page, name, 'Duplicate')
      await expect(page.getByTestId('list-done-notice')).toContainText(`Created “${name} (copy)”.`, { timeout: 20_000 })
      await openRow(page, `${name} (copy)`)
      await expectSaved(page)
      await typeInto(page, p.field, value)
      await save(page)
      const copyUrl = page.url()
      await gotoReady(page, recordUrl.replace(/^https?:\/\/[^/]+/, ''))
      await expectSaved(page)
      const original = await price(page, p.price)
      expect(original.npv).toBeCloseTo(v1.npv, 6)

      // Delete both from their editors: nothing is left in the reference lists; Restore.
      for (const url of [copyUrl, recordUrl]) {
        await gotoReady(page, url.replace(/^https?:\/\/[^/]+/, ''))
        await expectSaved(page)
        await deleteFromEditor(page, new RegExp(`${p.list}$`))
      }
      expect(referenceWrites, 'nothing was created, so nothing is left behind').toEqual([])
      await restoreFromNotice(page, name)
      await openRow(page, name)
      await expectSaved(page)
      const back = await price(page, p.price)
      expect(back.npv).toBeCloseTo(v1.npv, 6)
    })
  }
})
