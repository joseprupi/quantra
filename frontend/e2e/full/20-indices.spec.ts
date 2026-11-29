/**
 * Indices: seeded real overnight indices visible; custom IBOR index CRUD.
 * (Using the custom index in a curve and in a swap float leg is covered by
 * 30-curves and 60-swap.)
 */
import { test, expect } from '@playwright/test'
import { gotoReady, fieldFor } from '../lib/ui'
import { SEEDED, uniq } from '../lib/stack'
import { createIborIndex } from '../lib/journeys'

test.describe('indices', () => {
  test('seeded overnight indices (SONIA / SOFR) are listed', async ({ page }) => {
    await gotoReady(page, '/indices')
    await expect(page.getByText(SEEDED.soniaIndexId, { exact: true }).first()).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.getByText(SEEDED.sofrIndexId, { exact: true }).first()).toBeVisible()
  })

  test('index lifecycle: create -> edit + Save -> reload -> delete -> Restore', async ({ page }) => {
    const id = uniq('E2EIBOR').toUpperCase().replace(/[^A-Z0-9_]/g, '_')
    await createIborIndex(page, {
      id,
      family: 'Euribor',
      tenorNumber: 3,
      tenorUnit: 'Months',
      calendar: 'TARGET',
      dayCounter: 'Actual360',
    })
    const editorUrl = page.url()

    // Edit the description: unsaved until Save; the ID is fixed once saved.
    await expect(page.getByTestId('idx-id')).toBeDisabled()
    await fieldFor(page, 'Description').fill('e2e edited')
    await expect(page.getByTestId('entity-status')).toContainText('Unsaved changes')
    await page.getByTestId('entity-save').click()
    await expect(page.getByTestId('entity-status')).toContainText('Saved')
    await page.reload()
    await expect(fieldFor(page, 'Description')).toHaveValue('e2e edited', { timeout: 15_000 })

    // Delete from the list (row menu + dialog): the list offers Restore.
    await gotoReady(page, '/indices')
    await page.getByRole('button', { name: `Actions for ${id}`, exact: true }).click()
    await page.getByTestId('row-delete').click()
    await page.getByTestId('row-delete-confirm').click()
    await expect(page.getByTestId('deleted-notice')).toContainText(id)
    await expect(page.getByRole('link', { name: id, exact: true })).toHaveCount(0)
    await page.getByTestId('deleted-notice').getByRole('button', { name: 'Restore' }).click()
    await expect(page.getByTestId('restored-notice')).toBeVisible()
    await expect(page.getByRole('link', { name: id, exact: true })).toBeVisible()
    await page.goto(editorUrl)
    await expect(page.getByTestId('entity-title')).toHaveText(id)
  })

  test('index ID is required and limited to letters, digits, _ - .', async ({ page }) => {
    await gotoReady(page, '/indices/new')
    await page.getByTestId('entity-save').click()
    await expect(page.getByTestId('entity-validation')).toContainText('Index ID is required')
    await page.getByTestId('idx-id').fill('bad id/é')
    await page.getByTestId('entity-save').click()
    await expect(page.getByTestId('entity-validation')).toContainText('only letters')
    await expect(page).toHaveURL(/\/indices\/new$/)
  })

  test('custom index persists server-side (fresh browser sees it)', async ({ page, browser }) => {
    const id = uniq('E2EPERSIST').toUpperCase().replace(/[^A-Z0-9_]/g, '_')
    await createIborIndex(page, { id, family: 'USDLibor', tenorNumber: 6, tenorUnit: 'Months' })
    const ctx = await browser.newContext()
    const fresh = await ctx.newPage()
    try {
      await fresh.goto(`${process.env.E2E_PORTAL_URL || 'http://localhost:5173'}/indices`)
      await expect(fresh.getByText(id, { exact: true }).first()).toBeVisible({ timeout: 20_000 })
    } finally {
      await ctx.close()
    }
  })
})
