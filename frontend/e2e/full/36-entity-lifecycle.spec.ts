/**
 * The shared entity lifecycle on credit curves, vol surfaces and option
 * sheets: own address, nothing written before Save, typed numbers stored as
 * typed, unsaved-changes guard, Delete with Restore, Escape closes dialogs.
 */
import { test, expect } from '@playwright/test'
import { gotoReady } from '../lib/ui'
import { API_URL, uniq } from '../lib/stack'
import { saveEntity } from '../lib/journeys'

test('credit curve: New writes nothing, spreads in bp, Save, guard, Delete + Restore', async ({ page, request }) => {
  const name = uniq('E2E credit')
  const id = name.replace(/[^A-Za-z0-9]+/g, '_')
  const writes: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('/v1/credit-curves') && r.method() !== 'GET') writes.push(r.method())
  })
  await gotoReady(page, '/credit-curves')
  await page.getByTestId('entity-list-new').click()
  await expect(page).toHaveURL(/\/credit-curves\/new$/)
  await page.getByTestId('entity-name').fill(name)
  await page.getByTestId('cc-id').fill('bad id/?')
  await page.getByTestId('entity-save').click()
  await expect(page.getByTestId('entity-validation')).toContainText('only letters')
  await page.getByTestId('cc-id').fill(id)
  const spread = page.getByLabel('Spread 1 (bp)')
  await spread.click()
  await spread.press('ControlOrMeta+a')
  await spread.pressSequentially('12.5')
  await expect(spread).toHaveValue('12.5')
  expect(writes).toEqual([])
  await saveEntity(page, /\/credit-curves\/[0-9a-f-]{36}$/)
  expect(writes).toEqual(['POST'])

  const uuid = page.url().split('/').pop() as string
  const row = (await (await request.get(`${API_URL}/credit-curves/${uuid}`)).json()) as {
    body: { points: Array<{ spread: number }> }
  }
  expect(row.body.points[0].spread).toBeCloseTo(0.00125, 12)

  // Unsaved edits: the back link asks first.
  await page.locator('#cc-recovery').fill('35')
  await expect(page.getByTestId('entity-status')).toContainText('Unsaved changes')
  await page.getByRole('link', { name: /Back to credit curves/ }).click()
  await expect(page.getByText('Discard unsaved changes?')).toBeVisible()
  await page.getByRole('button', { name: 'Stay' }).click()
  await page.getByTestId('entity-save').click()
  await expect(page.getByTestId('entity-status')).toContainText('Saved')

  // Delete from the editor, Restore from the list.
  await page.getByTestId('entity-menu').click()
  await page.getByTestId('entity-delete').click()
  await page.getByTestId('entity-delete-confirm').click()
  await expect(page).toHaveURL(/\/credit-curves$/)
  await expect(page.getByTestId('deleted-notice')).toContainText(name)
  await page.getByTestId('deleted-notice').getByRole('button', { name: 'Restore' }).click()
  await expect(page.getByTestId('restored-notice')).toBeVisible()
  await expect(page.getByRole('link', { name, exact: true })).toBeVisible()
})

test('vol surface: the open surface is in the address; reload and Back work', async ({ page }) => {
  await gotoReady(page, '/vol-workbench')
  await page.getByRole('button', { name: 'New Surface' }).click()
  await expect(page).toHaveURL(/surface=new/)
  const volId = uniq('e2e_addr')
  await page.getByPlaceholder('Surface name').fill(volId)
  await page.getByRole('button', { name: 'Save surface' }).click()
  await expect(page).toHaveURL(new RegExp(`surface=${volId}`), { timeout: 15_000 })
  await page.reload()
  await expect(page.getByText(/Working on:/)).toContainText(volId, { timeout: 20_000 })
  await page.getByText(/Back to/).first().click()
  await expect(page).not.toHaveURL(/surface=/)
  await page.goBack()
  await expect(page.getByText(/Working on:/)).toContainText(volId, { timeout: 20_000 })
})

test('option sheet drawer: address, reload, Escape', async ({ page }) => {
  await gotoReady(page, '/market-data/option-sheets')
  const firstRow = page.locator('[data-testid^="os-row-"]').first()
  await expect(firstRow).toBeVisible({ timeout: 20_000 })
  await firstRow.click()
  await expect(page).toHaveURL(/\?sheet=/)
  await page.reload()
  await expect(page.getByRole('dialog', { name: 'Option sheet' })).toBeVisible({ timeout: 20_000 })
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Option sheet' })).toHaveCount(0)
  await expect(page).not.toHaveURL(/\?sheet=/)
})
