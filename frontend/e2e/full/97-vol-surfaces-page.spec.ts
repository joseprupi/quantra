/**
 * Volatility → Vol surfaces: the list of every saved surface (swaption and
 * equity, editor shapes and engine fits), the detail page on the shared
 * editor frame (constant surfaces editable, History, Delete / Restore, Used
 * by), and the doors to the Vol workbench in both directions.
 *
 * Surfaces are created through the API with unique names, so the journeys
 * run on any stack (seeded or not) and never touch existing data.
 */
import { test, expect, type APIRequestContext } from '@playwright/test'
import { gotoReady } from '../lib/ui'
import { apiGet, apiPost } from '../lib/api'
import { uniq } from '../lib/stack'
import { clickSave, deleteFromEditor, expectUnsaved, openRow, restoreFromNotice } from '../lib/entity'

async function createSurface(request: APIRequestContext, name: string, kind: string, payload: Record<string, unknown>): Promise<string> {
  const { status, json } = await apiPost(request, '/v1/vol-surfaces', { name, kind, payload })
  expect(status, `create ${name} -> ${JSON.stringify(json).slice(0, 300)}`).toBe(201)
  return String(json.id)
}

const REF = '2026-11-19'

test('menu: Vol surfaces list, one Vol workbench entry, models', async ({ page }) => {
  await gotoReady(page, '/')
  const nav = page.getByRole('navigation', { name: 'Main' })
  await nav.getByRole('button', { name: 'Volatility' }).click()
  await expect(nav.getByRole('link', { name: 'Vol surfaces' })).toHaveAttribute('href', '/vol-surfaces')
  await expect(nav.getByRole('link', { name: 'Vol workbench' })).toHaveAttribute('href', '/vol-workbench')
  await expect(nav.getByRole('link', { name: 'Swaption models' })).toBeVisible()
  await nav.getByRole('link', { name: 'Vol surfaces' }).click()
  await expect(page).toHaveURL(/\/vol-surfaces$/)
  await expect(page.getByRole('heading', { name: 'Vol surfaces' })).toBeVisible()
})

test('list shows swaption and equity kinds; a constant surface edits, saves, deletes and restores', async ({ page, request }) => {
  const swo = uniq('e2e_vs_const')
  const eq = uniq('e2e_vs_svi')
  const swoId = await createSurface(request, swo, 'SwaptionVolSpec', {
    base: { reference_date: REF, constant_vol: 0.0072, volatility_type: 'Normal', calendar: 'TARGET', day_counter: 'Actual365Fixed', business_day_convention: 'ModifiedFollowing' },
  })
  await createSurface(request, eq, 'SviVolSpec', {
    base: { reference_date: REF, calendar: 'NullCalendar', business_day_convention: 'Unadjusted', day_counter: 'Actual365Fixed' },
    slices: [{ expiry: '2027-11-19', forward: 100, a: 0.01, b: 0.1, sigma: 0.2, rho: -0.5, m: 0.0 }],
    provenance: { method: 'SviPerExpiry', underlying_id: 'E2E_SYN', as_of_date: REF },
  })

  await gotoReady(page, '/vol-surfaces')
  await page.getByTestId('entity-list-search').fill('e2e_vs_')
  const swoRow = page.getByTestId('entity-list-row').filter({ has: page.getByRole('link', { name: swo, exact: true }) })
  const eqRow = page.getByTestId('entity-list-row').filter({ has: page.getByRole('link', { name: eq, exact: true }) })
  await expect(swoRow.getByTestId('vs-kind-chip')).toHaveText('Swaption · constant', { timeout: 20_000 })
  await expect(eqRow.getByTestId('vs-kind-chip')).toHaveText('Equity · SVI')
  await expect(eqRow).toContainText('E2E_SYN')

  // Engine fit: read only, workbench + validate links into the equity area.
  await openRow(page, eq)
  await expect(page.getByTestId('entity-title')).toHaveText(eq)
  await expect(page.getByTestId('vs-readonly-note')).toBeVisible()
  await expect(page.getByTestId('vs-slices')).toContainText('-0.5')
  await expect(page.getByTestId('vs-validate')).toHaveAttribute('href', /area=equity&vol_surface=[0-9a-f-]{36}&step=validate/)
  await page.getByTestId('vs-validate').click()
  await expect(page.getByTestId('eq-validate-surface')).toHaveValue(/^saved:[0-9a-f-]{36}$/, { timeout: 20_000 })
  await expect(page.getByTestId('eq-validate-preselected')).toContainText(eq)

  // Constant swaption surface: edit the vol (bp), save, History, Open in workbench.
  await gotoReady(page, `/vol-surfaces/${swoId}`)
  const vol = page.getByTestId('vs-constant-vol')
  await expect(vol).toHaveValue('72')
  await vol.fill('80')
  await expectUnsaved(page)
  await clickSave(page)
  const row = (await apiGet(request, `/v1/vol-surfaces/${swoId}`)) as { payload: { base: { constant_vol: number } }; version: number }
  expect(row.payload.base.constant_vol).toBeCloseTo(0.008, 12)
  expect(row.version).toBe(2)
  await expect(page.getByTestId('vs-used-by')).toContainText('Nothing saved uses it.')
  await expect(page.getByTestId('vs-open-workbench')).toHaveAttribute('href', `/vol-workbench?surface=${encodeURIComponent(swo)}`)
  await page.getByTestId('vs-open-workbench').click()
  await expect(page.getByText(/Working on:/)).toContainText(swo, { timeout: 20_000 })
  await expect(page.getByTestId('surface-open-in-list')).toHaveAttribute('href', `/vol-surfaces/${swoId}`)

  // Delete from the detail page, Restore from the list.
  await page.getByTestId('surface-open-in-list').click()
  await expect(page.getByTestId('entity-title')).toHaveText(swo)
  await deleteFromEditor(page, /\/vol-surfaces$/)
  await restoreFromNotice(page, swo)
})

test('workbench: area switch, link to every saved surface, ?surface=<row id> opens the surface', async ({ page, request }) => {
  const name = uniq('e2e_vs_rowid')
  const id = await createSurface(request, name, 'SwaptionVolSpec', {
    base: { reference_date: REF, constant_vol: 0.0065, volatility_type: 'Normal', calendar: 'TARGET', day_counter: 'Actual365Fixed', business_day_convention: 'ModifiedFollowing' },
  })
  await gotoReady(page, '/vol-workbench')
  // The swaption area: the five-step pipeline over the saved surfaces.
  await expect(page.getByRole('heading', { name: 'Swaption vol from a quote cube' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Saved surfaces' })).toBeVisible()
  await expect(page.getByTestId('vol-area-sampler')).toHaveAttribute('aria-selected', 'true')
  await page.getByTestId('vol-area-equity').click()
  await expect(page).toHaveURL(/area=equity/)
  await expect(page.getByTestId('equity-vol-workbench')).toBeVisible()
  await expect(page.getByTestId('vol-workbench-all-surfaces')).toHaveAttribute('href', '/vol-surfaces')

  await gotoReady(page, `/vol-workbench?surface=${id}`)
  await expect(page).toHaveURL(new RegExp(`surface=${name}`), { timeout: 20_000 })
  await expect(page.getByText(/Working on:/)).toContainText(name)
})
