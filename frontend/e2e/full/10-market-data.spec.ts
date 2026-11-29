/**
 * Market data: Quote Book (real series + provider chips + series CRUD +
 * inline manual value), CSV import, Time Series Lab chart, real-data As-Of
 * default.
 */
import { test, expect } from '@playwright/test'
import { gotoReady } from '../lib/ui'
import { boeDataLoaded, exampleDate, waitForRealData } from '../lib/api'
import { SEEDED, uniqCanonicalId } from '../lib/stack'

test.beforeEach(async ({ request }) => {
  await waitForRealData(request)
})

test.describe('quote book', () => {
  test('lists the real UST series (and the BoE OIS series when loaded) with provider source chips', async ({
    page,
    request,
  }) => {
    const boe = await boeDataLoaded(request)
    await gotoReady(page, '/quote-book')
    await expect(page.getByText(`${SEEDED.ustQuotePrefix}10Y.YIELD`).first()).toBeVisible({
      timeout: 20_000,
    })
    // Provider chips carry the connector source names
    await expect(page.getByText('US Treasury').first()).toBeVisible()
    // The legend names only the feeds that have data.
    const feeds = page.getByTestId('quote-book-loaded-feeds')
    await expect(feeds).toContainText('US Treasury')
    if (boe) {
      await expect(page.getByText(`${SEEDED.boeQuotePrefix}10Y.PAR`).first()).toBeVisible()
      await expect(page.getByText('Bank of England').first()).toBeVisible()
      await expect(feeds).toContainText('Bank of England')
    } else {
      await expect(feeds).not.toContainText('Bank of England')
    }
  })

  test('series CRUD: create -> add manual value -> history shows it -> edit -> delete', async ({
    page,
  }) => {
    const id = uniqCanonicalId('5Y')
    await gotoReady(page, '/quote-book')

    // CREATE
    await page.getByRole('button', { name: '+ New series' }).click()
    const dialog = page.getByRole('dialog', { name: 'New series' })
    await dialog.getByLabel('canonical_id').fill(id)
    await dialog.getByLabel('asset_class').fill('RATES')
    await dialog.getByLabel('currency').fill('USD')
    await dialog.getByRole('button', { name: 'Create series' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByText(id, { exact: true })).toBeVisible({ timeout: 15_000 })

    // ADD VALUE inline (row expand -> + Add value)
    await page.getByText(id, { exact: true }).click()
    await page.getByLabel('add value date').fill('2026-01-02')
    // Rate series take percent: 4.56 is stored as 0.0456.
    await page.getByLabel('add value amount').pressSequentially('4.56')
    await page.getByRole('button', { name: '+ Add value' }).click()
    await expect(page.getByText('4.5600%').first()).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('Imported', { exact: true }).first()).toBeVisible()

    // EDIT (description)
    await page.getByLabel(`edit ${id}`).click()
    const editDialog = page.getByRole('dialog', { name: `Edit series` })
    await editDialog.getByLabel('description').fill('e2e edited description')
    await editDialog.getByRole('button', { name: 'Save changes' }).click()
    await expect(editDialog).toHaveCount(0)

    // DELETE is soft: the dialog says the values are kept; Restore brings it back.
    await page.getByLabel(`delete ${id}`).click()
    const delDialog = page.getByRole('dialog', { name: 'Delete series' })
    await expect(delDialog.getByText(/values are kept/)).toBeVisible()
    await delDialog.getByLabel('confirm delete').click()
    await expect(delDialog).toHaveCount(0)
    await expect(page.getByText(id, { exact: true })).toHaveCount(0, { timeout: 15_000 })
    await page.getByTestId('series-restore').click()
    await expect(page.getByText(id, { exact: true }).first()).toBeVisible({ timeout: 15_000 })

    // Delete again; the series is listed under Recently deleted and restores from there.
    await page.getByLabel(`delete ${id}`).click()
    await page.getByRole('dialog', { name: 'Delete series' }).getByLabel('confirm delete').click()
    await expect(page.getByText(id, { exact: true })).toHaveCount(0, { timeout: 15_000 })
    const deleted = page.getByTestId('recently-deleted')
    await deleted.locator('summary').click()
    const row = deleted.getByTestId('recently-deleted-row').filter({ hasText: id })
    await row.getByTestId('recently-deleted-restore').click()
    await expect(deleted.getByText(`Restored “`)).toBeVisible({ timeout: 15_000 })
  })
})

test.describe('market data import', () => {
  test('CSV import: unknown series rejected per-row, known series lands', async ({ page }) => {
    const id = uniqCanonicalId('1Y')

    // Create the target series first (import rejects unknown canonical ids).
    await gotoReady(page, '/quote-book')
    await page.getByRole('button', { name: '+ New series' }).click()
    const dialog = page.getByRole('dialog', { name: 'New series' })
    await dialog.getByLabel('canonical_id').fill(id)
    await dialog.getByLabel('asset_class').fill('RATES')
    await dialog.getByLabel('currency').fill('USD')
    await dialog.getByRole('button', { name: 'Create series' }).click()
    await expect(dialog).toHaveCount(0)

    await gotoReady(page, '/market-data/import')
    await page.getByRole('button', { name: 'CSV upload' }).click()
    const csv = [
      'canonical_id,as_of,value',
      `${id},2026-01-05,0.0333`,
      `${id},2026-01-06,0.0334`,
      `USD.ZZQQWW.9Y,2026-01-05,0.9`,
    ].join('\n')
    await page.getByLabel('CSV file').setInputFiles({
      name: 'e2e-import.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(csv, 'utf-8'),
    })
    await page.getByRole('button', { name: 'Upload CSV' }).click()

    // Partial import: 2 in, 1 rejected with a per-row reason.
    await expect(page.getByText(/Partial import|Import complete/)).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText('Imported', { exact: false }).first()).toBeVisible()
    await expect(page.getByText(/does not exist|unknown series/i).first()).toBeVisible()

    // The imported value is visible in the Quote Book with a csv source chip.
    await gotoReady(page, '/quote-book')
    await page.getByText(id, { exact: true }).click()
    await expect(page.getByText('3.3400%').first()).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('Imported', { exact: true }).first()).toBeVisible()

    // Clean up the series.
    await page.getByLabel(`delete ${id}`).click()
    await page.getByRole('dialog', { name: 'Delete series' }).getByLabel('confirm delete').click()
  })

  test('manual entry: add a value to a REAL series via the import screen', async ({ page }) => {
    // The US Treasury series are loaded by default.
    const seriesId = `${SEEDED.ustQuotePrefix}10Y.YIELD`
    await gotoReady(page, '/market-data/import')
    await page.getByLabel('canonical_id row 1').selectOption(seriesId)
    await page.getByLabel('as_of row 1').fill('2020-01-02')
    // Rate series take percent in the manual form: 1.23 is stored as 0.0123.
    await page.getByLabel('value row 1').pressSequentially('1.23')
    await page.getByRole('button', { name: /Import|Submit/ }).last().click()
    await expect(page.getByText(/Import complete/)).toBeVisible({ timeout: 30_000 })
  })
})

test.describe('time series lab', () => {
  test('renders a chart for a real UST yield series', async ({ page }) => {
    await gotoReady(page, '/market-data/timeseries')
    await page.getByPlaceholder('Search series...').fill('USD.RATES.UST.OFFICIAL.10Y')
    const row = page.getByText(`${SEEDED.ustQuotePrefix}10Y.YIELD`).first()
    await expect(row).toBeVisible({ timeout: 20_000 })
    await row.click()
    // An ECharts canvas appears with the series plotted.
    await expect(page.locator('canvas').first()).toBeVisible({ timeout: 20_000 })
  })
})

test.describe('real-data As-Of default', () => {
  test('pricing form As-Of defaults to the example date (BoE OIS when loaded, else US Treasury)', async ({
    page,
    request,
  }) => {
    const latest_date = await exampleDate(request)
    expect(latest_date, 'real data ingested').toBeTruthy()
    await gotoReady(page, '/products/ir-swap/new')
    const asOf = page.locator(
      '#trade-asof',
    )
    await expect(asOf).toHaveValue(latest_date as string, { timeout: 20_000 })
  })
})
