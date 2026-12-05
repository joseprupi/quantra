/**
 * Validate picks the surface just fitted. A saved equity surface of another
 * underlying and date exists before the workbench opens; the journey loads the
 * seeded synthetic sheet "Index C", selects that other surface in step 4 by
 * hand (a mismatch line shows), fits forwards, calibrates eSSVI, and checks
 * that step 4 switched to the fitted surface and that Validate sends it
 * inline and is not refused.
 *
 * Synthetic data only (seeded option sheet, the frontend's synthetic SVI
 * calibration fixture for the other surface).
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect } from '@playwright/test'
import { apiPost, capturePricing } from '../lib/api'
import { gotoReady } from '../lib/ui'
import { PORTAL_URL, uniq } from '../lib/stack'

const here = path.dirname(fileURLToPath(import.meta.url))
const CALIBRATION = path.resolve(
  here,
  '../../src/pages/market-data/vol-workbench/equity/fixtures/synthetic_ndx_like_svi_calibrate_result.json',
)

interface SheetMeta {
  id: string
  name: string
  kind: string
  as_of_date: string
  lines: number
  discount_curve_id?: string | null
}

test('validate after calibrate uses the fitted surface, not another saved one', async ({ page, request }) => {
  test.setTimeout(300_000)
  const list = await request.get(`${PORTAL_URL}/v1/option-sheets?kind=synthetic&limit=200`)
  test.skip(list.status() === 404, 'backend without /v1/option-sheets')
  expect(list.status()).toBe(200)
  const sheets = ((await list.json()) as { items: SheetMeta[] }).items
  const sheet = sheets.find((s) => s.name.startsWith('Index C'))
  expect(sheet, 'the seeded "Index C" option sheet').toBeTruthy()
  expect(sheet!.discount_curve_id, 'the seeded sheet references its discounting curve').toBeTruthy()

  // A saved surface of another underlying and date, before the page opens.
  const fx = JSON.parse(readFileSync(CALIBRATION, 'utf8')) as { vol_surface_spec_svi: { payload: Record<string, unknown> } }
  const otherName = uniq('E2E other underlying SVI')
  const other = await apiPost(request, '/v1/vol-surfaces', {
    name: otherName,
    kind: 'SviVolSpec',
    payload: {
      ...fx.vol_surface_spec_svi.payload,
      provenance: { method: 'SviPerExpiry', as_of_date: '2026-09-30', underlying_id: 'NDX_SYN', licensed: false },
    },
  })
  expect(other.status, JSON.stringify(other.json)).toBe(201)
  const otherId = String((other.json as { id: string }).id)
  expect(sheet!.as_of_date).not.toBe('2026-09-30')

  await gotoReady(page, `/vol-workbench?area=equity&sheet=${sheet!.id}`)
  await expect(page.getByTestId('eq-lines')).toHaveText(String(sheet!.lines), { timeout: 30_000 })
  await expect(page.getByTestId('eq-discount-curve')).toHaveValue(sheet!.discount_curve_id!, { timeout: 15_000 })

  // Step 4 on open: nothing selected, buttons off with a reason.
  const surfaceSelect = page.getByTestId('eq-validate-surface')
  await expect(surfaceSelect).toHaveValue('')
  await expect(page.getByTestId('eq-run-validate')).toBeDisabled()
  await expect(page.getByTestId('eq-validate-disabled-reason')).toContainText('Choose a surface, or calibrate one in step 2')

  // The other surface chosen by hand: its date and underlying show, with a warning.
  await expect(surfaceSelect.locator(`option[value="saved:${otherId}"]`)).toHaveText(
    `${otherName} · SviVolSpec · NDX_SYN · as of 2026-09-30`,
    { timeout: 15_000 },
  )
  await surfaceSelect.selectOption(`saved:${otherId}`)
  await expect(page.getByTestId('eq-validate-surface-mismatch')).toContainText(`dated 2026-09-30 (sheet ${sheet!.as_of_date})`)

  // Forwards, then eSSVI.
  const fwdP = capturePricing(page, '/v1/calibrate-implied-forwards')
  await page.getByTestId('eq-run-forwards').click()
  const fwd = await fwdP
  expect(fwd.status, JSON.stringify(fwd.responseBody).slice(0, 400)).toBe(200)

  await page.getByTestId('eq-method').selectOption('Ssvi')
  const calP = capturePricing(page, '/v1/calibrate-vol-surface')
  await page.getByTestId('eq-run-calibrate').click()
  const cal = await calP
  expect(cal.status, JSON.stringify(cal.responseBody).slice(0, 400)).toBe(200)
  const save = cal.responseBody.save as Array<{ name: string; kind: string }>
  expect(save.length).toBeGreaterThan(0)

  // Step 4 now holds the surface just fitted.
  await expect(surfaceSelect).toHaveValue('inline:0')
  await expect(page.getByTestId('eq-validate-surface-mismatch')).toHaveCount(0)
  // Calibrate table: no "grid points filled 0", calendar cells all named.
  await expect(page.getByTestId('eq-calibrate-expiries')).not.toContainText('grid points filled 0')
  await expect(page.getByTestId('eq-calibrate-expiries')).not.toContainText('(0 violations)')

  const valP = capturePricing(page, '/v1/validate-vol-surface')
  await page.getByTestId('eq-run-validate').click()
  const val = await valP
  const sent = val.requestBody.surface as { id?: string; name?: string; kind?: string }
  expect(sent.id, 'the fitted surface is sent inline').toBeUndefined()
  expect(sent.name).toBe(save[0].name)
  expect(JSON.stringify(val.responseBody)).not.toContain('equity_vol_invalid_request')
  expect(val.status, JSON.stringify(val.responseBody).slice(0, 400)).toBe(200)
  await expect(page.getByTestId('eq-validate-result')).toBeVisible({ timeout: 60_000 })
})
