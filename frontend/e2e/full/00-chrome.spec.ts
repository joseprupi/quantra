/**
 * App chrome: navigation crawl, data banner, About panel, header links and
 * small-screen menu, not-found page, tab titles, backup export. Read-only journeys (safe to run in parallel with
 * everything else).
 */
import { test, expect } from '@playwright/test'
import { gotoReady } from '../lib/ui'
import { waitForRealData } from '../lib/api'

const TOP_LEVEL_PAGES: Array<{ path: string; marker: string | RegExp }> = [
  { path: '/', marker: /Quantra|Products|Pricing/i },
  { path: '/quote-book', marker: /Quote Book/i },
  { path: '/indices', marker: /Indices/i },
  { path: '/market-data/timeseries', marker: /Time Series/i },
  { path: '/market-data/import', marker: /Import/i },
  { path: '/calendar', marker: /Calendar/i },
  { path: '/yield-curves', marker: /Yield Curves/i },
  { path: '/inflation-curves', marker: /Inflation Curves/i },
  { path: '/credit-curves', marker: /Credit Curves/i },
  { path: '/curve-sets', marker: /Curve Sets/i },
  { path: '/vol-workbench', marker: /Vol|Surface/i },
  { path: '/vol-surfaces', marker: /Vol surfaces/i },
  { path: '/models/swaption', marker: /Model/i },
  { path: '/products/fixed-rate-bond', marker: /Fixed Rate Bond/i },
  { path: '/products/floating-rate-bond', marker: /Floating Rate Bond/i },
  { path: '/products/ir-swap', marker: /Swap/i },
  { path: '/products/inflation-swaps', marker: /Inflation Swap/i },
  { path: '/products/swaption', marker: /Swaption/i },
  { path: '/products/cds', marker: /CDS/i },
  { path: '/products/equity-options', marker: /Equity Option/i },
  { path: '/settings', marker: /Data and backup/i },
]

test.describe('chrome & navigation', () => {
  test('every top-level page renders (no blank/error screen)', async ({ page }) => {
    const consoleErrors: string[] = []
    page.on('pageerror', (e) => consoleErrors.push(String(e)))
    for (const { path, marker } of TOP_LEVEL_PAGES) {
      await gotoReady(page, path)
      await expect(
        page.locator('main, [class*="max-w"]').first(),
        `${path} should render content`,
      ).toBeVisible()
      await expect(page.getByText(marker).first(), `${path} marker`).toBeVisible({
        timeout: 15_000,
      })
      // Every page names itself in the browser tab (product pages follow
      // when they adopt the shared editor).
      if (!path.startsWith('/products/')) await expect(page).toHaveTitle(/· Quantra$/)
    }
    expect(consoleErrors, `uncaught page errors during crawl:\n${consoleErrors.join('\n')}`).toEqual([])
  })

  test('data banner says up to which date public data is loaded', async ({
    page,
    request,
  }) => {
    await waitForRealData(request)
    await gotoReady(page, '/')
    const banner = page.getByTestId('self-hosted-banner')
    await expect(banner).toBeVisible()
    await expect(banner).toContainText(/Public market data loaded up to \d{4}-\d{2}-\d{2}/, { timeout: 15_000 })
  })

  test('About panel shows web client / backend / engine versions', async ({ page }) => {
    await gotoReady(page, '/')
    await page.getByRole('button', { name: 'About Quantra' }).click()
    const panel = page.getByRole('dialog').or(page.locator('[aria-label="About Quantra"]')).last()
    await expect(panel.getByText(/Web client/i)).toBeVisible()
    await expect(panel.getByText(/Backend/i).first()).toBeVisible()
    await expect(panel.getByText(/Pricing engine/i)).toBeVisible()
    // Versions resolve (GET /v1/version) — "Unavailable" would be a defect.
    await expect(panel.getByText('Unavailable')).toHaveCount(0, { timeout: 15_000 })
    await expect(panel.getByText('BSD 3-Clause')).toBeVisible()
    await expect(panel.getByRole('link', { name: 'github.com/joseprupi/quantra' })).toHaveAttribute('href', 'https://github.com/joseprupi/quantra')
    // Escape closes it.
    await page.keyboard.press('Escape')
    await expect(page.locator('[aria-label="About Quantra"][role="dialog"]')).toHaveCount(0)
  })

  test('header links point at the docs and the platform repository', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await gotoReady(page, '/')
    await expect(page.getByRole('link', { name: 'Docs' }).first()).toHaveAttribute('href', 'https://quantra.io/docs')
    await expect(page.getByRole('link', { name: 'GitHub' }).first()).toHaveAttribute('href', /github\.com\/joseprupi\/quantra$/)
  })

  test('single user: no login page, the old /login address lands on Home', async ({ page }) => {
    await page.goto('/login')
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByRole('button', { name: 'Sign out' })).toHaveCount(0)
  })

  test('narrow screens get a menu button that navigates', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await gotoReady(page, '/')
    await page.getByTestId('nav-menu-button').click()
    await page.locator('#mobile-nav').getByRole('link', { name: 'Credit curves', exact: true }).click()
    await expect(page).toHaveURL(/\/credit-curves$/)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow, 'no horizontal scroll at phone width').toBeLessThanOrEqual(1)
  })

  test('an unknown address shows a not-found page with the way home', async ({ page }) => {
    await gotoReady(page, '/no-such-page')
    await expect(page.getByTestId('not-found')).toContainText('Page not found')
    await page.getByRole('link', { name: 'Go to Home' }).click()
    await expect(page).toHaveURL(/\/$/)
  })

  test('Data and backup: the backup downloads a JSON with every entity type', async ({ page }) => {
    await gotoReady(page, '/settings')
    const downloadPromise = page.waitForEvent('download', { timeout: 60_000 })
    await page.getByTestId('backup-export').click()
    const download = await downloadPromise
    expect(download.suggestedFilename()).toMatch(/\.json$/)
    const stream = await download.createReadStream()
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk as Buffer)
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>
    expect(Array.isArray(parsed.curves), 'backup carries curves[]').toBe(true)
    expect(Array.isArray(parsed.indices), 'backup carries indices[]').toBe(true)
    expect(Array.isArray(parsed.optionSheets), 'backup carries optionSheets[]').toBe(true)
  })
})
