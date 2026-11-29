/**
 * Curve sets: create a set, add discount + forward references to saved
 * curves, save, and verify membership round-trips from the list.
 */
import { test, expect } from '@playwright/test'
import { fieldFor, gotoReady, selectByTextContains } from '../lib/ui'
import { waitForRealData } from '../lib/api'
import { SEEDED, uniq } from '../lib/stack'
import { fillYieldCurveForm, saveCurve, saveEntity } from '../lib/journeys'

test.beforeEach(async ({ request }) => {
  await waitForRealData(request)
})

test('create a curve set with discount + forward members', async ({ page }) => {
  // A forward-role curve to reference (the seeded curves are discount-role).
  const fwdName = uniq('E2E fwd curve')
  await gotoReady(page, '/yield-curves/new')
  await fillYieldCurveForm(page, {
    name: fwdName,
    currency: 'USD',
    deposits: [{ ratePct: 4.0, tenorNumber: 6, tenorUnit: 'Months' }],
  })
  // Role: forward (the role select is on the curve settings panel).
  await fieldFor(page, 'Curve Family').selectOption({ label: 'Forward (IBOR)' })
  await saveCurve(page, fwdName)

  // New curve set: nothing is written until Save.
  const setName = uniq('E2E curve set')
  await gotoReady(page, '/curve-sets')
  const writes: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('/v1/curve-sets') && r.method() !== 'GET') writes.push(r.method())
  })
  await page.getByTestId('entity-list-new').click()
  await expect(page).toHaveURL(/\/curve-sets\/new$/)
  await page.getByTestId('entity-name').fill(setName)
  await fieldFor(page, 'Currency').selectOption('USD')

  // Add a discount reference -> pick the REAL seeded US Treasury curve
  // (loaded by default).
  await page.getByRole('button', { name: '+ Discount' }).click()
  await selectByTextContains(fieldFor(page, 'Standalone Curve'), SEEDED.usdTreasuryCurveName)

  // Add a forward reference -> our forward curve.
  await page.getByRole('button', { name: '+ Forward' }).click()
  await selectByTextContains(fieldFor(page, 'Standalone Curve'), fwdName)
  expect(writes, 'no write before Save').toEqual([])

  await saveEntity(page, /\/curve-sets\/[0-9a-f-]{36}$/)
  expect(writes, 'exactly one write: the create').toEqual(['POST'])

  // Membership round-trips: reopen from the list; both refs present.
  await gotoReady(page, '/curve-sets')
  await page.getByRole('link', { name: setName, exact: true }).click()
  await expect(page.getByText(SEEDED.usdTreasuryCurveName).first()).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText(fwdName).first()).toBeVisible()
})

test('renaming a curve set to a name in use is refused with a clear message', async ({ page }) => {
  const a = uniq('E2E set A')
  const b = uniq('E2E set B')
  for (const name of [a, b]) {
    await gotoReady(page, '/curve-sets/new')
    await page.getByTestId('entity-name').fill(name)
    await saveEntity(page, /\/curve-sets\/[0-9a-f-]{36}$/)
  }
  await page.getByTestId('entity-name').fill(a)
  await page.getByTestId('entity-save').click()
  await expect(page.getByTestId('error-banner')).toContainText(`A curve set named “${a}” already exists`)
  await expect(page.getByTestId('entity-title')).toHaveText(b)
})
