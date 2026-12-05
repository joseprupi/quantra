/**
 * Vol workbench sampler: with several curve sets, the sampler starts on the
 * set that forwards the swap index's float index (not the first set in the
 * list), and a set without that curve is named in plain words. Uses the
 * seeded examples (QUANTRA_SEED_EXAMPLES=1): "Example · USD curve set"
 * (SOFR only) and "Example · EUR curve set" (ESTR + Euribor 6M), and the EUR
 * swaption surface.
 */
import { test, expect, type APIRequestContext } from '@playwright/test'
import { fieldFor, gotoReady, selectByTextContains } from '../lib/ui'
import { apiGet } from '../lib/api'

const SURFACE = 'Example · EUR swaption normal vol'

async function examplesSeeded(request: APIRequestContext): Promise<boolean> {
  const sets = (await apiGet(request, '/v1/curve-sets?limit=50')) as { items: Array<{ name: string }> }
  const names = sets.items.map(s => s.name)
  const surfaces = (await apiGet(request, '/v1/vol-surfaces?limit=50')) as { items: Array<{ name: string }> }
  return (
    names.includes('Example · USD curve set') &&
    names.includes('Example · EUR curve set') &&
    surfaces.items.some(s => s.name.startsWith(SURFACE))
  )
}

test('sampler picks the curve set that forwards the float index and names a missing curve', async ({ page, request }) => {
  test.skip(!(await examplesSeeded(request)), 'install seeded without the examples')
  const samples: Array<{ curves: string[] }> = []
  page.on('request', r => {
    if (r.url().includes('/v1/vol-surfaces/sample') && r.method() === 'POST') {
      const body = JSON.parse(r.postData() || '{}') as { pricing?: { curves?: Array<{ id: string }> } }
      samples.push({ curves: (body.pricing?.curves ?? []).map(c => c.id) })
    }
  })
  await gotoReady(page, '/vol-workbench')
  await page.getByText(SURFACE).first().click()
  const curveSet = fieldFor(page, 'Curve Set')
  await expect(fieldFor(page, 'Float Index ID')).toHaveValue('EURIBOR_6M', { timeout: 20_000 })
  // The USD set is listed first; the sampler starts on a set with a Euribor 6M
  // curve instead (the EUR example, or an EUR set another journey made).
  const selected = () => curveSet.evaluate(e => (e as HTMLSelectElement).selectedOptions[0]?.textContent ?? '')
  await expect.poll(selected, { timeout: 20_000 }).not.toBe('')
  expect(await selected()).not.toContain('USD')
  await expect(page.getByTestId('sampler-forwarding-note')).toHaveCount(0)
  // The auto-run sampled on that set: more than the one USD curve.
  await expect.poll(() => samples.at(-1)?.curves.length ?? 0, { timeout: 30_000 }).toBeGreaterThan(1)

  await selectByTextContains(curveSet, 'Example · USD curve set')
  const note = page.getByTestId('sampler-forwarding-note')
  await expect(note).toContainText('“Example · USD curve set” has no curve that forwards EURIBOR_6M')
  await expect(note).toContainText('Choose “')

  await selectByTextContains(curveSet, 'Example · EUR curve set')
  await expect(note).toHaveCount(0)
})
