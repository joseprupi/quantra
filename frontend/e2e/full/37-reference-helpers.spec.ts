/**
 * The reference-entity helpers the product journeys use (credit curve,
 * inflation index with fixings) work against the editors.
 */
import { test, expect } from '@playwright/test'
import { uniq } from '../lib/stack'
import { createCreditCurve, createInflationIndex } from '../lib/journeys'

test('createCreditCurve and createInflationIndex', async ({ page }) => {
  const id = uniq('e2e_cc').replace(/[^A-Za-z0-9_]/g, '_')
  await createCreditCurve(page, { id, name: `E2E ${id}`, currency: 'USD', flatHazardPct: 2 })
  await expect(page.getByTestId('entity-title')).toHaveText(`E2E ${id}`)
  const idx = uniq('E2ECPI').toUpperCase().replace(/[^A-Z0-9_]/g, '_')
  await createInflationIndex(page, {
    id: idx,
    familyName: 'EUHICP',
    currency: 'EUR',
    fixings: [
      { date: '2026-01-01', value: 100.1 },
      { date: '2026-02-01', value: 100.4 },
    ],
  })
  await expect(page.getByText('100.4')).toBeVisible()
})
